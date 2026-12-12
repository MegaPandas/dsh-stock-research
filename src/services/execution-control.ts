import type { RunAccess, RunReader } from "../contracts/run-access.js";
import type { ScheduledTarget } from "./scheduler/index.js";
import { ResearchError } from "../contracts/errors.js";
import type {
  AttemptTarget,
  CancelRunResult,
  CancelTaskInput,
  CancelTaskResult,
  RecoverAttemptsResult,
  RedoTaskResult,
  RunOperation,
} from "../contracts/runs.js";

/** Select explicit targets and executions invalidated before a control error. */
export function executionStopPredicate(
  runs: Pick<RunReader, "readAttempt">,
  runId: string,
  targets: readonly AttemptTarget[],
  cancelled: boolean,
): (operation: AttemptTarget & { runId: string }) => boolean {
  const attempts = new Map<string, Set<number>>();
  for (const { taskId, attempt } of targets) {
    let selected = attempts.get(taskId);
    if (selected === undefined) {
      selected = new Set();
      attempts.set(taskId, selected);
    }
    selected.add(attempt);
  }
  return (operation) => {
    if (operation.runId !== runId) return false;
    if (cancelled || attempts.get(operation.taskId)?.has(operation.attempt))
      return true;
    const { status } = runs.readAttempt(operation);
    return status === "invalidated" || status === "cancelled";
  };
}

export interface ExecutionOwner {
  stop(
    runId: string,
    targets: readonly AttemptTarget[],
    cancelled: boolean,
    /** Present after a successful branch mutation, including settled attempts. */
    affectedTasks?: readonly string[],
  ): Promise<void>;
  /** True while any selected attempt remains owned or has a live host session. */
  isExecuting(runId: string, targets: readonly AttemptTarget[]): boolean;
  close(): Promise<void>;
}

type ControlRuns = Pick<
  RunAccess,
  "view" | "redo" | "cancel" | "cancelTask" | "recoverInterrupted"
>;
type StopBarrier = Promise<PromiseSettledResult<void>>;

async function finishStops(stops: readonly Promise<void>[]): Promise<void> {
  const failures = (await Promise.allSettled(stops)).flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, "Could not stop research executions.", {
      cause: failures[0],
    });
}

/** Coordinate execution owners; durable state and invalidation stay with RunService. */
export class ExecutionControl {
  readonly #owners: ExecutionOwner[];
  readonly #barriers = new Map<string, Set<StopBarrier>>();
  #closed = false;

  constructor(
    private readonly runs: ControlRuns,
    owners: readonly ExecutionOwner[],
  ) {
    this.#owners = [...owners];
  }

  /** Owners register during composition and remain owned until close completes. */
  register(owner: ExecutionOwner): void {
    this.#owners.push(owner);
  }

  async admit<Result>(
    runId: string,
    taskId: string | readonly string[],
    signal: AbortSignal | undefined,
    start: () => Promise<Result>,
  ): Promise<Result> {
    this.#requireOpen(signal);
    while (true) {
      const barriers = new Set([
        ...(this.#barriers.get(JSON.stringify([runId, null])) ?? []),
        ...(typeof taskId === "string" ? [taskId] : taskId).flatMap((id) => [
          ...(this.#barriers.get(JSON.stringify([runId, id])) ?? []),
        ]),
      ]);
      // Admission and claim stay in the same synchronous segment.
      if (barriers.size === 0) return start();
      const outcomes = await Promise.all(barriers);
      this.#requireOpen(signal);
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason] : [],
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(failures, "Research stop barriers failed.", {
          cause: failures[0],
        });
    }
  }

  admitScheduled<Result>(
    runId: string,
    targets: readonly ScheduledTarget[],
    signal: AbortSignal,
    start: () => Promise<Result>,
  ): Promise<Result | undefined> {
    return this.admit<Result | undefined>(
      runId,
      targets.map(({ taskId }) => taskId),
      signal,
      () => {
        const view = this.runs.view({ runId });
        if (
          view.status !== "active" ||
          !targets.every(({ taskId, attempt, resumeFinalize }) => {
            const task = view.tasks.find((task) => task.taskId === taskId)!;
            if (resumeFinalize)
              return task.status === "running" && task.attempt === attempt;
            return (
              task.status === "pending" &&
              task.attempt + 1 === attempt &&
              view.readyTasks.includes(taskId)
            );
          })
        )
          return Promise.resolve(undefined);
        return start();
      },
    );
  }

  async redo(
    operation: RunOperation,
    taskId: string,
    requestId: string,
    reason: string | null = null,
    instruction: string | null = null,
  ): Promise<RedoTaskResult> {
    let result: RedoTaskResult;
    try {
      result = this.runs.redo(
        operation,
        taskId,
        requestId,
        reason,
        instruction,
      );
    } catch (cause) {
      return this.#controlFailure(operation.runId, cause);
    }
    await this.#duringStop(operation.runId, result.affectedTasks, () =>
      this.#stopTargets(
        operation.runId,
        result.stopAttempts,
        false,
        result.affectedTasks,
      ),
    );
    return result;
  }

  async cancel(
    operation: RunOperation,
    requestId: string,
  ): Promise<CancelRunResult> {
    let result: CancelRunResult;
    try {
      result = this.runs.cancel(operation, requestId);
    } catch (cause) {
      return this.#controlFailure(operation.runId, cause);
    }
    await this.#duringStop(operation.runId, null, () =>
      this.#stopTargets(operation.runId, result.stopAttempts, true),
    );
    return result;
  }

  async cancelTask(
    operation: RunOperation,
    input: CancelTaskInput,
    requestId: string,
  ): Promise<CancelTaskResult> {
    let result: CancelTaskResult;
    try {
      result = this.runs.cancelTask(operation, input, requestId);
    } catch (cause) {
      return this.#controlFailure(operation.runId, cause);
    }
    await this.#duringStop(operation.runId, result.affectedTasks, () =>
      this.#stopTargets(
        operation.runId,
        result.stopAttempts,
        false,
        result.affectedTasks,
      ),
    );
    return result;
  }

  /** Explicit recovery cannot contradict an owner's live execution. */
  recoverInterrupted(
    operation: RunOperation,
    targets: readonly AttemptTarget[],
    requestId: string,
  ): RecoverAttemptsResult {
    this.#requireOpen();
    if (
      this.#owners.some((owner) => owner.isExecuting(operation.runId, targets))
    )
      throw new ResearchError(
        "STALE_ATTEMPT",
        "The host still owns this attempt; it cannot be recovered as interrupted.",
      );
    return this.runs.recoverInterrupted(
      operation,
      targets,
      {
        code: "HOST_INTERRUPTED",
        message:
          "The user confirmed that the previous host execution was lost.",
      },
      requestId,
    );
  }

  async close(): Promise<void> {
    this.#closed = true;
    await finishStops(this.#owners.map((owner) => owner.close()));
  }

  #stopTargets(
    runId: string,
    targets: readonly AttemptTarget[],
    cancelled: boolean,
    affectedTasks?: readonly string[],
  ): Promise<void> {
    return finishStops(
      this.#owners.map((owner) =>
        owner.stop(runId, targets, cancelled, affectedTasks),
      ),
    );
  }

  async #controlFailure(runId: string, cause: unknown): Promise<never> {
    try {
      // The manifest can be visible before its directory sync completes.
      await this.#duringStop(runId, null, async () => {
        const cancelled = this.runs.view({ runId }).status === "cancelled";
        await this.#stopTargets(runId, [], cancelled);
      });
    } catch (cleanup) {
      throw new AggregateError(
        [cause, cleanup],
        "Run control and execution release failed.",
        { cause: cleanup },
      );
    }
    throw cause;
  }

  async #duringStop(
    runId: string,
    taskIds: readonly string[] | null,
    stop: () => Promise<void>,
  ): Promise<void> {
    const keys =
      taskIds === null
        ? [JSON.stringify([runId, null])]
        : taskIds.map((taskId) => JSON.stringify([runId, taskId]));
    let finish!: (result: PromiseSettledResult<void>) => void;
    const barrier = new Promise<PromiseSettledResult<void>>((resolve) => {
      finish = resolve;
    });
    for (const key of keys) {
      let barriers = this.#barriers.get(key);
      if (barriers === undefined) {
        barriers = new Set();
        this.#barriers.set(key, barriers);
      }
      barriers.add(barrier);
    }
    try {
      await stop();
      finish({ status: "fulfilled", value: undefined });
    } catch (reason) {
      finish({ status: "rejected", reason });
      throw reason;
    } finally {
      for (const key of keys) {
        const barriers = this.#barriers.get(key)!;
        barriers.delete(barrier);
        if (barriers.size === 0) this.#barriers.delete(key);
      }
    }
  }

  #requireOpen(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.#closed)
      throw new ResearchError(
        "ACCESS_DENIED",
        "Research execution control is closed.",
      );
  }
}
