import { continueChild } from "./child-continuation.js";
import { admitChild } from "./admission.js";
import { randomUUID } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent, AgentOptions } from "@deepseek-ai/dsh-agent";
import {
  errorChain,
  HarnessError,
  type ContentBlock,
} from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import type {
  SubagentActivation,
  SubagentActivationSpec,
  SubagentResult,
} from "@deepseek-ai/dsh-subagent";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { ArtifactRef } from "../../contracts/data.js";
import { ExecutionStopped, ResearchError } from "../../contracts/errors.js";
import type {
  AttemptTarget,
  RoleDispatchContext,
  TaskAttempt,
  TaskFailure,
  TaskOperation,
} from "../../contracts/runs.js";
import type { RunAccess } from "../../contracts/run-access.js";
import type { ScheduledTarget } from "../../services/scheduler/index.js";
import {
  executionStopPredicate,
  type ExecutionControl,
  type ExecutionOwner,
} from "../../services/execution-control.js";
import {
  dispatchClaimRequestId,
  RunDispatchPlanner,
} from "../../services/run-dispatch.js";
import type { ResearchSessions } from "../sessions/index.js";
import { observeModelCalls } from "../model-events.js";

export interface RoleProvision {
  followup?(
    next: RoleDispatchContext,
    options: { resumeSearch: boolean },
  ): RoleProvision;
  agentPreset?: string;
  agentOptions?: AgentOptions;
  /** Application-owned input for this activation, including a follow-up. */
  prompt: ContentBlock[];
  tools: readonly ToolDefinition[];
  systemPrompt?: string;
}
export const ROLE_PROMPT_SECTION = "stock:research-role";
export type PrepareRole = (
  context: RoleDispatchContext,
  parent: Agent,
) => RoleProvision;
export interface DispatchResult {
  runId: string;
  taskId: string;
  attempt: number;
  status: TaskAttempt["status"];
  sessionId: string | null;
  refs: ArtifactRef[];
  failure: TaskFailure | null;
}
export interface StageDispatchResult {
  runId: string;
  stageId: string;
  results: DispatchResult[];
}
interface RoleSession {
  parent: Agent;
  childId: SessionId;
  provision: RoleProvision;
  attempt: number;
}
interface FollowupReceipt {
  parent: Agent;
  runId: string;
  requestId: string;
  payload: string;
  taskId: string;
  settled: boolean;
  result: Promise<DispatchResult>;
}
interface StageReceipt {
  parent: Agent;
  runId: string;
  requestId: string;
  stageId: string;
  result: Promise<StageDispatchResult>;
}
interface OwnedAttempt {
  runId: string;
  taskId: string;
  attempt: number;
  controller: AbortController;
  result: Promise<DispatchResult>;
  drained: Promise<unknown[]>;
}

function attemptKey(runId: string, target: AttemptTarget): string {
  return JSON.stringify([runId, target.taskId, target.attempt]);
}
function executionFailure(cause: unknown, signal: AbortSignal): TaskFailure {
  return {
    code:
      cause instanceof ResearchError
        ? cause.code
        : cause instanceof HarnessError
          ? cause.code
          : signal.aborted
            ? "CANCELLED"
            : "HOST_FAILED",
    message: cause instanceof Error ? cause.message : String(cause),
  };
}

// DSH 0.2.2-rc.2 flattened the activation request and removed drainChildren.
function startChild(ctx: Context, spec: SubagentActivationSpec) {
  const subagents = ctx.subagents;
  if (typeof subagents.drainChildren === "function")
    return subagents.startActivation(spec);
  const { request, ...activation } = spec;
  const modern = subagents as typeof subagents & {
    startActivation(
      spec: typeof activation & typeof request,
    ): Promise<SubagentActivation>;
  };
  return modern.startActivation({ ...activation, ...request });
}

type DispatchRuns = Pick<
  RunAccess,
  | "readDefinition"
  | "view"
  | "readAttempt"
  | "readCurrentAttemptSessions"
  | "hasClaimReceipt"
  | "hasStageDispatchReceipt"
  | "recordStageDispatch"
  | "dispatchForCall"
  | "bindTaskSession"
  | "failServiceAttempt"
>;

/** Own host execution lifetimes; task readiness and invalidation belong to RunService. */
export class DispatchBridge implements ExecutionOwner {
  readonly #active = new Map<string, OwnedAttempt>();
  readonly #roleSessions = new Map<string, RoleSession>();
  readonly #followupReceipts: FollowupReceipt[] = [];
  readonly #stageReceipts: StageReceipt[] = [];
  readonly #unlistenParent: () => void;
  readonly #planning: RunDispatchPlanner;
  #closed = false;

  constructor(
    private readonly ctx: Context,
    private readonly runs: DispatchRuns,
    private readonly sessions: ResearchSessions,
    private readonly prepare: PrepareRole,
    private readonly control: ExecutionControl,
  ) {
    this.#planning = new RunDispatchPlanner(runs);
    this.#unlistenParent = ctx.on("agent/disposed", ({ agent }) => {
      for (const [key, session] of this.#roleSessions)
        if (session.parent === agent) this.#roleSessions.delete(key);
      for (let i = this.#followupReceipts.length - 1; i >= 0; i--)
        if (this.#followupReceipts[i]!.parent === agent)
          this.#followupReceipts.splice(i, 1);
      for (let i = this.#stageReceipts.length - 1; i >= 0; i--)
        if (this.#stageReceipts[i]!.parent === agent)
          this.#stageReceipts.splice(i, 1);
    });
    this.control.register(this);
  }

  /** Recheck a planned attempt after stop barriers; start must claim synchronously. */
  async admitScheduled<Result>(
    runId: string,
    targets: readonly ScheduledTarget[],
    signal: AbortSignal,
    start: () => Promise<Result>,
  ): Promise<Result | undefined> {
    const continuations = this.#followupReceipts.filter(
      (receipt) =>
        receipt.runId === runId &&
        !receipt.settled &&
        targets.some(({ taskId }) => receipt.taskId === taskId),
    );
    // Follow-up callers own their results. Admission rechecks canonical state.
    if (continuations.length > 0)
      await Promise.allSettled(continuations.map(({ result }) => result));
    this.#admit(signal);
    return this.control.admitScheduled(runId, targets, signal, () => {
      this.#admit(signal);
      return start();
    });
  }

  dispatch(
    parent: Agent,
    runId: string,
    taskId: string,
    requestId: string,
    signal: AbortSignal,
    background = false,
  ): Promise<DispatchResult> {
    return this.#afterStops(runId, taskId, signal, () => {
      this.#planning.assertIndividual(
        { runId, identity: parent.id },
        taskId,
        requestId,
      );
      return this.#startRole(
        parent,
        runId,
        taskId,
        requestId,
        signal,
        background,
      );
    });
  }

  dispatchStage(
    parent: Agent,
    runId: string,
    stageId: string,
    requestId: string,
    signal: AbortSignal,
    background = false,
  ): Promise<StageDispatchResult> {
    const operation = { runId, identity: parent.id };
    this.runs.hasStageDispatchReceipt(operation, stageId, requestId);
    const receipt = this.#stageReceipts.find(
      (item) =>
        item.parent === parent &&
        item.runId === runId &&
        item.requestId === requestId,
    );
    if (receipt !== undefined) {
      if (receipt.stageId !== stageId)
        return Promise.reject(
          new ResearchError(
            "REQUEST_CONFLICT",
            "Stage request ID was already used for a different stage.",
          ),
        );
      return receipt.result;
    }
    let taskIds: readonly string[];
    // Selection failures are returned through the dispatch promise.
    try {
      taskIds = this.#planning.stageTasks(runId, stageId);
    } catch (cause) {
      return Promise.reject(cause);
    }
    const result = this.#afterStops(runId, taskIds, signal, async () => {
      const requests = this.#planning.stageRequests(
        operation,
        stageId,
        taskIds,
        requestId,
      );
      this.runs.recordStageDispatch(operation, stageId, requestId);
      const outcomes = await Promise.allSettled(
        requests.map(({ taskId, requestId: taskRequestId }) =>
          this.#startRole(
            parent,
            runId,
            taskId,
            taskRequestId,
            signal,
            background,
          ),
        ),
      );
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason] : [],
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(
          failures,
          "Stage dispatch failed after all child executions settled.",
          { cause: failures[0] },
        );
      return {
        runId,
        stageId,
        results: outcomes.map(
          (outcome) =>
            (outcome as PromiseFulfilledResult<DispatchResult>).value,
        ),
      };
    }).finally(() => {
      const index = this.#stageReceipts.findIndex(
        (receipt) =>
          receipt.parent === parent &&
          receipt.runId === runId &&
          receipt.requestId === requestId,
      );
      if (index !== -1) this.#stageReceipts.splice(index, 1);
    });
    this.#stageReceipts.push({ parent, runId, requestId, stageId, result });
    return result;
  }

  followup(
    parent: Agent,
    runId: string,
    taskId: string,
    message: string,
    requestId: string,
    resumeSearch: boolean,
    signal: AbortSignal,
    background = false,
  ): Promise<DispatchResult> {
    const payload = JSON.stringify([taskId, message, resumeSearch]);
    const receipt = this.#followupReceipts.find(
      (item) =>
        item.parent === parent &&
        item.runId === runId &&
        item.requestId === requestId,
    );
    if (receipt !== undefined) {
      if (receipt.payload !== payload)
        return Promise.reject(
          new ResearchError(
            "REQUEST_CONFLICT",
            "Follow-up request ID was already used with different input.",
          ),
        );
      return receipt.result;
    }
    const result = this.#afterStops(runId, taskId, signal, async () => {
      const previous = this.runs
        .view({ runId })
        .tasks.find((task) => task.taskId === taskId);
      if (previous?.status === "succeeded") {
        const finishing = this.#active.get(attemptKey(runId, previous));
        if (finishing !== undefined) await finishing.result;
        signal.throwIfAborted();
      }
      const session = this.#roleSessions.get(JSON.stringify([runId, taskId]));
      const task = this.runs
        .view({ runId })
        .tasks.find((item) => item.taskId === taskId);
      if (
        session === undefined ||
        session.parent !== parent ||
        session.provision.followup === undefined ||
        task?.attempt !== session.attempt ||
        task.status !== "succeeded" ||
        this.#active.has(
          attemptKey(runId, { taskId, attempt: session.attempt }),
        )
      )
        throw new ResearchError(
          "STALE_ATTEMPT",
          "Follow-up requires this host's latest settled successful role session and its original parent.",
        );
      const operation = { runId, identity: parent.id };
      const redoRequestId = JSON.stringify(["followup-redo", requestId]);
      await this.control.redo(
        operation,
        taskId,
        redoRequestId,
        message,
        message,
      );
      signal.throwIfAborted();
      return this.#afterStops(runId, taskId, signal, () =>
        this.#startRole(
          parent,
          runId,
          taskId,
          JSON.stringify(["followup", requestId]),
          signal,
          background,
          { session, resumeSearch, redoRequestId },
        ),
      );
    }).finally(() => {
      owned.settled = true;
    });
    const owned: FollowupReceipt = {
      parent,
      runId,
      requestId,
      payload,
      taskId,
      result,
      settled: false,
    };
    this.#followupReceipts.push(owned);
    return result;
  }

  releaseRun(runId: string): void {
    for (const key of this.#roleSessions.keys())
      if ((JSON.parse(key) as string[])[0] === runId)
        this.#roleSessions.delete(key);
  }

  async #startRole(
    parent: Agent,
    runId: string,
    taskId: string,
    requestId: string,
    signal: AbortSignal,
    background: boolean,
    continuation?: {
      session: RoleSession;
      resumeSearch: boolean;
      redoRequestId: string;
    },
  ): Promise<DispatchResult> {
    const context = this.runs.dispatchForCall(
      { runId, identity: parent.id },
      taskId,
      dispatchClaimRequestId(requestId),
      continuation === undefined
        ? undefined
        : {
            attempt: continuation.session.attempt,
            redoRequestId: continuation.redoRequestId,
          },
    );
    const key = attemptKey(runId, context.claim);
    const existing = this.#active.get(key);
    if (existing !== undefined) return existing.result;
    if (context.attempt.status !== "running")
      return this.#result(context.claim);
    if (context.replayed)
      throw new ResearchError(
        "STALE_ATTEMPT",
        "The running attempt has no execution owned by this host. Confirm interruption before recovering it.",
      );

    const controller = new AbortController();
    let resolveDrain!: (failures: unknown[]) => void;
    const drained = new Promise<unknown[]>((resolve) => {
      resolveDrain = resolve;
    });
    // Publish ownership before asynchronous provisioning can race redo/cancel.
    const result = Promise.resolve()
      .then(() =>
        this.#execute(
          parent,
          context,
          signal,
          controller.signal,
          resolveDrain,
          background,
          continuation,
        ),
      )
      .finally(() => this.#active.delete(key));
    this.#active.set(key, {
      runId,
      taskId,
      attempt: context.claim.attempt,
      controller,
      result,
      drained,
    });
    return result;
  }

  isExecuting(runId: string, targets: readonly AttemptTarget[]): boolean {
    if (targets.some((target) => this.#active.has(attemptKey(runId, target))))
      return true;
    return this.runs
      .readCurrentAttemptSessions(runId, targets)
      .some(
        (sessionId) => this.ctx.agents.get(SessionId(sessionId)) !== undefined,
      );
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#unlistenParent();
    this.#roleSessions.clear();
    this.#followupReceipts.length = 0;
    this.#stageReceipts.length = 0;
    await this.#stop([...this.#active.values()]);
  }

  async #execute(
    parent: Agent,
    context: RoleDispatchContext,
    callerSignal: AbortSignal,
    ownerSignal: AbortSignal,
    resolveDrain: (failures: unknown[]) => void,
    background: boolean,
    continuation?: {
      session: RoleSession;
      resumeSearch: boolean;
    },
  ): Promise<DispatchResult> {
    const signal = AbortSignal.any([callerSignal, ownerSignal]);
    const { claim } = context;
    const childId = continuation?.session.childId ?? SessionId(randomUUID());
    const operation: TaskOperation = {
      ...claim,
      identity: parent.id,
      sessionId: null,
    };
    const cleanupFailures: unknown[] = [];
    let activation: SubagentActivation | undefined;
    let disposal: Promise<PromiseSettledResult<void>[]> | undefined;
    let release: (() => void) | undefined;
    let childFailure: TaskFailure | undefined;
    let provision: RoleProvision | undefined;
    const dispose = () => {
      if (activation !== undefined && disposal === undefined)
        disposal = Promise.allSettled([activation.dispose()]);
    };
    const abort = () => {
      dispose();
    };
    signal.addEventListener("abort", abort, { once: true });
    let execution: PromiseSettledResult<SubagentResult>;
    try {
      try {
        signal.throwIfAborted();
        provision =
          continuation === undefined
            ? this.prepare(context, parent)
            : continuation.session.provision.followup!(context, {
                resumeSearch: continuation.resumeSearch,
              });
        const currentProvision = provision;
        const agentOptions = provision.agentOptions;
        const setup = this.sessions.setup(
          {
            kind: "task",
            runId: claim.runId,
            taskId: claim.taskId,
            attempt: claim.attempt,
            ...(background ? { background } : {}),
          },
          provision.tools,
        );
        release = this.sessions.reserve(childId, async (agentCtx, agent) => {
          if (agentOptions !== undefined) {
            // The SDK merges omitted fields from the live parent; this run owns its exact model snapshot.
            Object.assign(agent.options, agentOptions);
            if (agentOptions.reasoningEffort === undefined)
              delete agent.options.reasoningEffort;
            if (agentOptions.maxTokens === undefined)
              delete agent.options.maxTokens;
          }
          if (currentProvision.systemPrompt !== undefined)
            agentCtx.systemPrompt.section({
              name: ROLE_PROMPT_SECTION,
              order: 0,
              text: currentProvision.systemPrompt,
              complete: true,
              interpolate: false,
            });
          const prepared = await setup(agentCtx, agent);
          prepared?.commit();
          // Local spawn omits diagnostic from its result; retain the SDK error event.
          agentCtx.on("agent/error", ({ error }) => {
            childFailure = {
              ...executionFailure(error, signal),
              message: errorChain(error),
            };
          });
          operation.sessionId = agent.id;
          this.runs.bindTaskSession({ ...operation, sessionId: agent.id });
          observeModelCalls(agent, operation, "role");
        });
        activation = await admitChild(this.ctx, signal, () =>
          continuation === undefined
            ? startChild(this.ctx, {
                provider: "spawn",
                childId,
                label: `${claim.taskId} #${claim.attempt}`,
                delivery: "caller",
                signal,
                request: {
                  parent,
                  ...(agentOptions === undefined ? {} : { agentOptions }),
                  ...(currentProvision.agentPreset === undefined
                    ? {}
                    : { agentPreset: currentProvision.agentPreset }),
                  prompt: currentProvision.prompt,
                },
              })
            : continueChild(
                this.ctx,
                parent,
                childId,
                currentProvision.prompt,
                signal,
              ),
        );
        if (signal.aborted) dispose();
        execution = { status: "fulfilled", value: await activation.result };
      } catch (reason) {
        execution = { status: "rejected", reason };
      } finally {
        dispose();
        if (disposal !== undefined) {
          const [settled] = await disposal;
          if (settled!.status === "rejected")
            cleanupFailures.push(settled!.reason);
        }
        signal.removeEventListener("abort", abort);
        release?.();
      }

      let failure: TaskFailure;
      if (execution.status === "rejected") {
        failure = executionFailure(execution.reason, signal);
      } else if (
        execution.value.stopReason === "error" &&
        childFailure !== undefined
      ) {
        failure = childFailure;
      } else if (execution.value.stopReason === "completed") {
        failure = {
          code: "NO_ARTIFACT",
          message:
            "The role finished without submitting its required artifacts.",
        };
      } else {
        failure = {
          code: `SUBAGENT_${execution.value.stopReason.toUpperCase()}`,
          message:
            execution.value.diagnostic ??
            `The role stopped with ${execution.value.stopReason}.`,
        };
      }
      try {
        this.runs.failServiceAttempt(operation, failure, "dispatch-end");
      } catch (recording) {
        cleanupFailures.push(recording);
        throw new ResearchError(
          "STORAGE_FAILED",
          "Could not record role execution failure.",
          {
            cause: new AggregateError(
              [
                ...(execution.status === "rejected" ? [execution.reason] : []),
                ...cleanupFailures,
              ],
              "Role execution and state recording failed.",
              { cause: recording },
            ),
          },
        );
      }
      if (cleanupFailures.length > 0)
        throw new AggregateError(
          [
            ...(execution.status === "rejected" ? [execution.reason] : []),
            ...cleanupFailures,
          ],
          "Role execution cleanup failed.",
          { cause: cleanupFailures[0] },
        );
      if (execution.status === "rejected") {
        if (
          execution.reason instanceof ExecutionStopped &&
          execution.reason === ownerSignal.reason
        )
          return this.#result(claim);
        throw execution.reason;
      }
      const result = this.#result(claim);
      if (
        result.status === "succeeded" &&
        provision !== undefined &&
        !this.#closed &&
        !signal.aborted &&
        this.ctx.agents.get(parent.id) === parent
      )
        this.#roleSessions.set(JSON.stringify([claim.runId, claim.taskId]), {
          parent,
          childId,
          provision,
          attempt: claim.attempt,
        });
      return result;
    } finally {
      resolveDrain(cleanupFailures);
    }
  }

  #result(
    claim: Pick<TaskOperation, "runId" | "taskId" | "attempt">,
  ): DispatchResult {
    const attempt = this.runs.readAttempt(claim);
    return {
      runId: claim.runId,
      taskId: claim.taskId,
      attempt: claim.attempt,
      status: attempt.status,
      sessionId: attempt.sessionId,
      refs: attempt.outputRefs,
      failure: attempt.failure,
    };
  }

  async stop(
    runId: string,
    targets: readonly AttemptTarget[],
    cancelled: boolean,
    affectedTasks?: readonly string[],
  ): Promise<void> {
    if (cancelled) this.releaseRun(runId);
    else if (affectedTasks !== undefined)
      this.#forgetStoppedSessions(runId, affectedTasks);
    const owned = [...this.#active.values()].filter(
      executionStopPredicate(this.runs, runId, targets, cancelled),
    );
    await this.#stop(owned);
  }

  #forgetStoppedSessions(runId: string, taskIds: readonly string[]): void {
    for (const taskId of taskIds) {
      const key = JSON.stringify([runId, taskId]);
      const session = this.#roleSessions.get(key);
      if (
        session !== undefined &&
        ["invalidated", "cancelled"].includes(
          this.runs.readAttempt({ runId, taskId, attempt: session.attempt })
            .status,
        )
      )
        this.#roleSessions.delete(key);
    }
  }

  async #afterStops<Result>(
    runId: string,
    taskId: string | readonly string[],
    signal: AbortSignal | undefined,
    start: () => Promise<Result>,
  ): Promise<Result> {
    this.#admit(signal);
    return this.control.admit(runId, taskId, signal, () => {
      this.#admit(signal);
      return start();
    });
  }

  #admit(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.#closed)
      throw new ResearchError("ACCESS_DENIED", "Research dispatch is closed.");
  }

  async #stop(owned: readonly OwnedAttempt[]): Promise<void> {
    for (const owner of owned)
      owner.controller.abort(
        new ExecutionStopped("Research execution stopped."),
      );
    const failures = (
      await Promise.all(owned.map((owner) => owner.drained))
    ).flat();
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        "Could not release research executions.",
        { cause: failures[0] },
      );
  }
}
