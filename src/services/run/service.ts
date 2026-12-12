import { isDeepStrictEqual } from "node:util";
import type { TaskService } from "../../contracts/workflow.js";
import type {
  RunAccess,
  RunProjectionFailure,
  RunReferenceContext,
} from "../../contracts/run-access.js";
import type { ValuationCalculation } from "../../contracts/valuation.js";
import {
  COMPLETED_RESEARCH_VERSION,
  RUN_STATE_VERSION,
  type ValuationCalculationRegistration,
} from "../../contracts/runs.js";
import type {
  ArtifactCommitInput,
  ArtifactVersion,
  DecisionDraftValidation,
} from "../../contracts/artifacts.js";
import type {
  ArtifactRef,
  ISOTime,
  ResearchScope,
  SourceRef,
} from "../../contracts/data.js";
import { ResearchError } from "../../contracts/errors.js";
import type {
  ReplayEvidenceRequest,
  ReplayEvidenceSource,
  ReplayMemoryRequest,
  ReplayRunInput,
  ReplaySnapshot,
} from "../../contracts/replay.js";
import type {
  ArtifactCommitResult,
  AttemptFailureResult,
  AttemptTarget,
  BlockReasonInput,
  BlockRunResult,
  CancelRunResult,
  CancelTaskInput,
  CancelTaskResult,
  ClaimResult,
  CompletedResearch,
  OpenRunInput,
  ReceiptAction,
  ResearchRun,
  RecoverAttemptsResult,
  RedoTaskResult,
  ResumeRunInput,
  ResumeRunResult,
  RunOperation,
  RunInputCatalog,
  RunReceipt,
  RunState,
  RunView,
  RunWriteResult,
  RoleDispatchContext,
  RoleContinuation,
  TaskAttempt,
  TaskFailure,
  TaskInstructionSnapshot,
  TaskOperation,
  TaskState,
  StageReviewInput,
  StageReviewResult,
  StageView,
  SyncRunProjections,
} from "../../contracts/runs.js";
import type {
  ContentReader,
  ContentRef,
  ContentWriter,
} from "../../contracts/storage.js";
import type { StageDefinition } from "../../contracts/workflow.js";
import type {
  EvidenceCall,
  EvidenceInput,
  EvidenceQuery,
  MemoryInputCall,
  MemoryInputQuery,
  MemoryInputRegistration,
  MemoryInputSnapshot,
  MemorySnapshotEntry,
  RegisteredEvidenceRecord,
} from "../../contracts/task-data.js";
import type { RunStore } from "../../runs/store.js";
import { validateRunDefinition } from "../definition.js";
import {
  assertCompletedResearch,
  assertStoredRun,
  legacyCompletedRun,
  type RunViewSource,
} from "./state.js";
import { referenceContext } from "./references.js";
import {
  blockRun,
  cancelRun,
  cancelTask,
  currentAttempt,
  latestInstruction,
  recoverAttempts,
  redoRun,
  resumeRun,
  taskState,
} from "./control.js";
import { assertFreshInputs } from "./dependencies.js";
import { artifactKey } from "../../contracts/artifact-identity.js";
import { persistEvidence, persistMemoryInput } from "./data.js";
import { prepareReplay, type PreparedReplay } from "./replay-inputs.js";
import {
  selectReplayEvidence,
  selectReplayMemory,
  type ReplayDataReader,
} from "./replay-data.js";

function controlScope(identity: string): string {
  return JSON.stringify([identity]);
}
function taskScope(operation: TaskOperation): string {
  return JSON.stringify([
    operation.identity,
    operation.taskId,
    operation.attempt,
  ]);
}

function assertRequest(
  previous: unknown,
  request: unknown,
  requestId: string,
): void {
  // Compare persisted JSON values; object key order is not request identity.
  if (!isDeepStrictEqual(previous, JSON.parse(JSON.stringify(request))))
    throw new ResearchError(
      "REQUEST_CONFLICT",
      `Request ${requestId} has different content.`,
    );
}
function ready(run: ResearchRun, task: TaskState): boolean {
  if (
    run.status !== "active" ||
    (task.status !== "pending" && task.status !== "failed")
  )
    return false;
  const definition = run.definition.tasks.find(
    (definition) => definition.id === task.taskId,
  )!;
  return (
    definition.dependsOn.every(
      (id) => taskState(run, id).status === "succeeded",
    ) &&
    (run.definition.stages ?? [])
      .filter((stage) => stage.beforeTasks.includes(task.taskId))
      .every((stage) => stageView(run, stage).accepted)
  );
}
function equalRefs(
  left: readonly ArtifactRef[],
  right: readonly ArtifactRef[],
): boolean {
  const keys = new Set(left.map(artifactKey));
  return (
    keys.size === left.length &&
    left.length === right.length &&
    right.every((ref) => keys.has(artifactKey(ref)))
  );
}
function stageView(run: RunViewSource, stage: StageDefinition): StageView {
  const tasks = stage.taskIds.map((id) => taskState(run, id));
  const refs = tasks.flatMap((task) => task.outputRefs);
  const complete = tasks.every((task) => task.status === "succeeded");
  const downstreamStarted = stage.beforeTasks.some((id) => {
    const status = taskState(run, id).status;
    return status === "running" || status === "succeeded";
  });
  const latestReview = run.stageReviews!.findLast(
    (review) => review.stageId === stage.id,
  );
  return {
    ...stage,
    refs,
    readyForReview:
      (run.status === "active" || run.status === "blocked") &&
      complete &&
      !downstreamStarted,
    accepted:
      complete &&
      latestReview?.verdict === "accepted" &&
      equalRefs(latestReview.refs, refs),
    ...(latestReview === undefined ? {} : { latestReview }),
  };
}

function runView<Status extends RunView["status"]>(
  run: RunViewSource & { status: Status },
  readyTasks: string[],
): RunView & { status: Status } {
  const currentRefs = new Set(
    run.tasks.flatMap((task) => task.outputRefs.map(artifactKey)),
  );
  const digest = run.artifacts.findLast(
    (artifact) =>
      artifact.kind === "digest" && currentRefs.has(artifactKey(artifact.ref)),
  );
  return {
    runId: run.runId,
    lineage: run.lineage,
    scope: run.definition.scope,
    mode: run.definition.mode,
    ...(run.definition.brief && { brief: run.definition.brief }),
    status: run.status,
    readyTasks,
    tasks: run.tasks.map((task) => ({
      taskId: task.taskId,
      status: task.status,
      attempt: task.attempts.length,
      outputRefs: task.outputRefs,
      failure: task.attempts.at(-1)?.failure ?? null,
    })),
    currentDigest: digest?.ref ?? null,
    blockReasons: run.blockReasons,
    ...(run.definition.stages === undefined
      ? {}
      : {
          stages: run.definition.stages.map((stage) => stageView(run, stage)),
          stageReviews: run.stageReviews!,
        }),
  };
}

function businessReportRefs(run: RunViewSource): ArtifactRef[] {
  const hidden = new Set(
    run.artifacts
      .filter(({ kind }) => kind === "collection" || kind === "digest")
      .map(({ ref }) => artifactKey(ref)),
  );
  return run.tasks.flatMap(({ outputRefs }) =>
    outputRefs.filter((ref) => !hidden.has(artifactKey(ref))),
  );
}

function completedResearch(
  run: RunViewSource & { status: "completed" },
): CompletedResearch {
  return {
    version: COMPLETED_RESEARCH_VERSION,
    view: runView(run, []),
    reportRefs: businessReportRefs(run),
  };
}

function readCompletedResearch(
  run: ResearchRun,
): CompletedResearch | undefined {
  if (run.completedResearch !== undefined) {
    assertCompletedResearch(run.completedResearch, run.runId);
    return run.completedResearch;
  }
  const legacy = legacyCompletedRun(run);
  return legacy === undefined ? undefined : completedResearch(legacy);
}

function findReceipt(
  run: ResearchRun,
  scope: string,
  action: ReceiptAction,
  requestId: string,
) {
  return run.receipts.find(
    (receipt) =>
      receipt.scope === scope &&
      receipt.action === action &&
      receipt.requestId === requestId,
  );
}

function evidenceReplayRequest(
  query: EvidenceQuery,
  source: ReplayEvidenceSource | null,
): ReplayEvidenceRequest {
  return {
    query,
    source:
      source === null
        ? null
        : { runId: source.runId, evidenceId: source.evidenceId },
  };
}

function freshData(run: ResearchRun): void {
  if (run.lineage !== null)
    throw new ResearchError(
      "INVALID_INPUT",
      "Replay inputs must be selected from the saved catalog.",
    );
}

function initialInstructions(input: OpenRunInput) {
  const tasks = new Map(input.definition.tasks.map((task) => [task.id, task]));
  const seen = new Set<string>();
  return (input.instructions ?? []).map((instruction) => {
    if (seen.has(instruction.taskId))
      throw new ResearchError(
        "INVALID_INPUT",
        `Duplicate initial instruction for ${instruction.taskId}.`,
      );
    seen.add(instruction.taskId);
    const task = tasks.get(instruction.taskId);
    if (task === undefined)
      throw new ResearchError(
        "INVALID_INPUT",
        `Unknown initial instruction task ${instruction.taskId}.`,
      );
    return { ...instruction, version: task.instructionVersion };
  });
}

export class RunService implements RunAccess {
  readonly #restored = new Set<string>();
  readonly #listeners = new Map<string, Set<() => void>>();
  readonly #projectionFailures = new Map<string, RunProjectionFailure>();

  constructor(
    private readonly store: RunStore<RunState>,
    private readonly now: () => ISOTime,
    private readonly syncProjections: SyncRunProjections,
  ) {}

  subscribe(runId: string, notify: () => void): () => void {
    let listeners = this.#listeners.get(runId);
    if (listeners === undefined) {
      listeners = new Set();
      this.#listeners.set(runId, listeners);
    }
    const entry = () => notify();
    listeners.add(entry);
    return () => {
      listeners.delete(entry);
      if (listeners.size === 0 && this.#listeners.get(runId) === listeners)
        this.#listeners.delete(runId);
    };
  }

  open(
    identity: string,
    input: OpenRunInput | ReplayRunInput,
    requestId: string,
  ): { runId: string } {
    const scope = controlScope(identity);
    const key = JSON.stringify([scope, requestId]);
    const existing = this.store.findCreation(key);
    if (existing !== null) {
      return this.inspect(existing, (run, contents) => {
        const receipt = findReceipt(run, scope, "open", requestId);
        if (receipt === undefined)
          throw new ResearchError(
            "STORAGE_FAILED",
            `Run ${existing} does not contain the matching creation receipt.`,
          );
        return this.replay(receipt, input, contents) as { runId: string };
      });
    }
    let prepared: OpenRunInput;
    let replay: PreparedReplay | null = null;
    if ("replay" in input) {
      replay = this.inspect(input.replay.runId, (source, contents) =>
        prepareReplay(source, input.versions, <T>(ref: ContentRef) =>
          contents.readContent<T>(ref),
        ),
      );
      prepared = replay.input;
    } else {
      validateRunDefinition(input.definition);
      prepared = input;
    }
    const instructions =
      replay === null ? initialInstructions(prepared) : replay.instructions;
    const timestamp = this.now();
    const run = this.store.create(
      {
        date: prepared.definition.scope.date,
        securityId: prepared.definition.scope.security.id,
        mode: prepared.definition.mode,
      },
      (runId, writer) => {
        const definitionRef = writer.input(() => prepared.definition);
        const inputs: RunState["inputs"] = prepared.inputs.map((item) => ({
          name: item.name,
          ref: writer.input(() => item.content),
        }));
        for (const instruction of instructions) {
          const ref = writer.input((): TaskInstructionSnapshot => ({
            ...instruction,
            previous: null,
            baseDefinition: definitionRef,
            recordedAt: timestamp,
          }));
          inputs.push({
            name: `instruction:${instruction.taskId}`,
            ref,
            instruction: {
              taskId: instruction.taskId,
              version: instruction.version,
            },
          });
        }
        const lineage =
          replay === null
            ? null
            : {
                sourceRunId: replay.snapshot.sourceRunId,
                sourceRevision: replay.snapshot.sourceRevision,
                snapshotRef: writer.input(() => replay.snapshot),
              };
        const request = writer.input(() => input);
        return {
          stateVersion: RUN_STATE_VERSION,
          lineage,
          scope: prepared.definition.scope,
          mode: prepared.definition.mode,
          definition: prepared.definition,
          definitionRef,
          inputs,
          status: "active",
          tasks: prepared.definition.tasks.map((task) => ({
            taskId: task.id,
            status: "pending",
            attempts: [],
            outputRefs: [],
          })),
          artifacts: [],
          evidence: [],
          receipts: [
            { scope, action: "open", requestId, request, result: { runId } },
          ],
          versions: prepared.versions,
          createdAt: timestamp,
          updatedAt: timestamp,
          completedAt: null,
          blockReasons: [],
          ...(prepared.definition.stages === undefined
            ? {}
            : { stageReviews: [] }),
        };
      },
      key,
    );
    this.#restored.add(run.runId);
    return { runId: run.runId };
  }

  view(operation: Pick<RunOperation, "runId">): RunView {
    return this.executionView(this.read(operation.runId));
  }

  priorResearchCandidates(scope: ResearchScope) {
    const securityId = scope.security.id;
    return this.store.listRunIds(securityId).flatMap((runId) => {
      const run = this.store.read(runId);
      if (
        run.scope.security.id !== securityId ||
        run.status !== "completed" ||
        run.lineage !== null
      )
        return [];
      const { scope, status, completedAt } = run;
      return [{ runId, scope, status, completedAt }];
    });
  }

  readRunView(runId: string): RunView {
    const run = this.store.read(runId);
    return (
      readCompletedResearch(run)?.view ?? this.executionView(this.restore(run))
    );
  }

  readRunWithReports(runId: string): {
    view: RunView;
    reports: ArtifactVersion[];
  } {
    return this.store.inspect(runId, (run, contents) => {
      const completed = readCompletedResearch(run);
      const { view, reportRefs } = completed ?? {
        view: this.executionView(this.restore(run)),
        reportRefs: businessReportRefs(run),
      };
      const reports = contents.readContents<ArtifactVersion>(
        reportRefs.map(({ artifactId, revision }) => ({
          kind: "artifact",
          id: artifactId,
          revision,
        })),
      );
      return { view, reports };
    });
  }

  private executionView(run: ResearchRun): RunView {
    return runView(
      run,
      run.tasks.filter((task) => ready(run, task)).map((task) => task.taskId),
    );
  }

  reviewStage(
    operation: RunOperation,
    input: StageReviewInput,
    requestId: string,
  ): StageReviewResult {
    return this.mutate<StageReviewResult>(
      operation,
      controlScope(operation.identity),
      "review_stage",
      requestId,
      input,
      (run) => {
        if (run.status === "completed" || run.status === "cancelled")
          throw new ResearchError(
            "ACCESS_DENIED",
            `Run ${run.runId} is ${run.status}.`,
          );
        const stage = run.definition.stages?.find(
          (stage) => stage.id === input.stageId,
        );
        if (stage === undefined)
          throw new ResearchError(
            "INVALID_INPUT",
            `Unknown stage ${input.stageId}.`,
          );
        const view = stageView(run, stage);
        if (!view.readyForReview)
          throw new ResearchError(
            "TASK_NOT_READY",
            `Stage ${input.stageId} review requires complete outputs and no running or succeeded downstream task.`,
          );
        if (!equalRefs(input.refs, view.refs))
          throw new ResearchError(
            "STALE_ATTEMPT",
            `Stage ${input.stageId} review must reference exactly its current outputs.`,
          );
        if (input.verdict !== "accepted" && input.verdict !== "rejected")
          throw new ResearchError(
            "INVALID_INPUT",
            "Unknown stage review verdict.",
          );
        if (input.feedback.trim().length === 0)
          throw new ResearchError(
            "INVALID_INPUT",
            "A stage review requires feedback.",
          );
        const review = {
          ...structuredClone(input),
          identity: operation.identity,
          recordedAt: run.updatedAt,
          requestId,
        };
        run.stageReviews!.push(review);
        return { runId: run.runId, review };
      },
    );
  }

  claim(
    operation: RunOperation,
    taskId: string,
    requestId: string,
  ): ClaimResult {
    return this.claimTask(operation, taskId, requestId).result;
  }

  private claimTask(
    operation: RunOperation,
    taskId: string,
    requestId: string,
    executor?: "role" | TaskService,
    continuation?: RoleContinuation,
  ) {
    return this.transact<ClaimResult>(
      operation,
      controlScope(operation.identity),
      "claim",
      requestId,
      { taskId, ...(continuation === undefined ? {} : { continuation }) },
      (run) => {
        const task = taskState(run, taskId);
        if (!ready(run, task))
          throw new ResearchError(
            "TASK_NOT_READY",
            `Task ${taskId} is not ready in run ${run.runId}.`,
          );
        const definition = run.definition.tasks.find(
          (definition) => definition.id === taskId,
        )!;
        const inputRefs = definition.inputTasks.flatMap(
          (id) => taskState(run, id).outputRefs,
        );
        const attempt = task.attempts.length + 1;
        if (continuation !== undefined) {
          const previous = task.attempts.at(-1);
          const withdrawal = run.receipts.findLast(
            (receipt) =>
              (receipt.action === "redo" || receipt.action === "cancel_task") &&
              (receipt.result as RedoTaskResult).affectedTasks.includes(taskId),
          );
          if (
            previous?.number !== continuation.attempt ||
            previous.status !== "invalidated" ||
            previous.outputRefs.length === 0 ||
            withdrawal?.action !== "redo" ||
            withdrawal.scope !== controlScope(operation.identity) ||
            withdrawal.requestId !== continuation.redoRequestId ||
            (withdrawal.result as RedoTaskResult).taskId !== taskId
          )
            throw new ResearchError(
              "STALE_ATTEMPT",
              `Task ${taskId} no longer has the expected continuation attempt.`,
            );
        }
        const revised = latestInstruction(run, taskId);
        const instruction =
          revised === undefined ? {} : { instructionRef: revised.ref };
        task.status = "running";
        task.attempts.push({
          number: attempt,
          ...(continuation === undefined
            ? {}
            : { continuedFrom: continuation.attempt }),
          status: "running",
          inputRefs,
          outputRefs: [],
          instructionVersion: definition.instructionVersion,
          ...instruction,
          sessionId: null,
          startedAt: run.updatedAt,
          endedAt: null,
          failure: null,
        });
        return {
          runId: run.runId,
          taskId,
          attempt,
          inputRefs,
          instructionVersion: definition.instructionVersion,
          ...instruction,
        };
      },
      executor === undefined
        ? undefined
        : (run) => {
            const task = run.definition.tasks.find(
              (task) => task.id === taskId,
            );
            const matches =
              executor === "role"
                ? task?.executor.kind === "role"
                : task?.executor.kind === "service" &&
                  task.executor.service === executor;
            if (!matches)
              throw new ResearchError(
                "INVALID_INPUT",
                `Task ${taskId} is not a ${executor}${executor === "role" ? "" : " service"} task.`,
              );
          },
    );
  }

  commitArtifact(
    operation: TaskOperation,
    artifacts: readonly ArtifactCommitInput[],
    requestId: string,
    decisionValidation?: DecisionDraftValidation,
  ): ArtifactCommitResult {
    return this.submit(
      operation,
      artifacts,
      requestId,
      false,
      decisionValidation,
    );
  }

  artifactForCall(
    operation: TaskOperation,
    contents: unknown,
    requestId: string,
  ): ArtifactCommitResult | null {
    return this.inspect(operation.runId, (run, reader) => {
      const receipt = findReceipt(
        run,
        taskScope(operation),
        "commit_artifact",
        requestId,
      );
      if (receipt === undefined) return null;
      const saved = reader.readContent<{ artifacts: ArtifactCommitInput[] }>(
        receipt.request,
      );
      assertRequest(
        saved.artifacts.map(({ content }) => content),
        contents,
        requestId,
      );
      this.tryProject(run, reader);
      return receipt.result as ArtifactCommitResult;
    });
  }

  finalize(
    operation: TaskOperation,
    decision: ArtifactCommitInput,
    report: ArtifactCommitInput,
    requestId: string,
  ): ArtifactCommitResult {
    return this.submit(operation, [decision, report], requestId, true);
  }

  claimService(
    operation: RunOperation,
    taskId: string,
    service: TaskService,
    requestId: string,
  ): ClaimResult {
    return this.claimTask(operation, taskId, requestId, service).result;
  }

  claimServiceForCall(
    operation: RunOperation,
    taskId: string,
    service: TaskService,
    requestId: string,
  ): { claim: ClaimResult; replayed: boolean } {
    const { result: claim, replayed } = this.claimTask(
      operation,
      taskId,
      requestId,
      service,
    );
    return { claim, replayed };
  }

  hasClaimReceipt(operation: RunOperation, requestId: string): boolean {
    return (
      findReceipt(
        this.read(operation.runId),
        controlScope(operation.identity),
        "claim",
        requestId,
      ) !== undefined
    );
  }

  hasStageDispatchReceipt(
    operation: RunOperation,
    stageId: string,
    requestId: string,
  ): boolean {
    return this.inspect(operation.runId, (run, contents) => {
      const receipt = findReceipt(
        run,
        controlScope(operation.identity),
        "dispatch_stage",
        requestId,
      );
      if (receipt === undefined) return false;
      this.replay(receipt, { stageId }, contents);
      return true;
    });
  }

  recordStageDispatch(
    operation: RunOperation,
    stageId: string,
    requestId: string,
  ): void {
    this.mutate(
      operation,
      controlScope(operation.identity),
      "dispatch_stage",
      requestId,
      { stageId },
      () => ({ runId: operation.runId }),
    );
  }

  dispatchForCall(
    operation: RunOperation,
    taskId: string,
    requestId: string,
    continuation?: RoleContinuation,
  ): RoleDispatchContext {
    const {
      result: claim,
      run,
      replayed,
    } = this.claimTask(operation, taskId, requestId, "role", continuation);
    const definition = run.definition.tasks.find(
      (task) => task.id === taskId,
    )! as RoleDispatchContext["definition"];
    return {
      claim,
      scope: run.scope,
      ...(run.definition.brief && { brief: run.definition.brief }),
      definition: {
        ...definition,
        executor: definition.executor,
        instructionVersion: claim.instructionVersion,
      },
      attempt: taskState(run, taskId).attempts[claim.attempt - 1]!,
      replayed,
    };
  }

  /** Read the exact claimed attempt, including invalidated historical attempts. */
  readAttempt(
    operation: Pick<TaskOperation, "runId" | "taskId" | "attempt">,
  ): TaskAttempt {
    return taskState(this.read(operation.runId), operation.taskId).attempts[
      operation.attempt - 1
    ]!;
  }

  readCurrentAttemptSessions(
    runId: string,
    targets: readonly AttemptTarget[],
  ): string[] {
    const current = new Map(
      this.read(runId).tasks.map((task) => [task.taskId, task.attempts.at(-1)]),
    );
    return targets.flatMap(({ taskId, attempt }) => {
      const latest = current.get(taskId);
      return latest?.number === attempt && latest.sessionId !== null
        ? [latest.sessionId]
        : [];
    });
  }

  /** Associate an actual host child before its first input can execute. */
  bindTaskSession(operation: TaskOperation & { sessionId: string }): void {
    this.store.commit(operation.runId, (run) => {
      const { attempt } = currentAttempt(run, operation);
      attempt.sessionId = operation.sessionId;
      run.updatedAt = this.now();
      return run;
    });
  }

  serviceForCall(
    operation: TaskOperation,
    requestId: string,
    action: "commit_artifact" | "finalize",
  ): {
    result: ArtifactCommitResult | null;
    context: Pick<ResearchRun, "scope" | "definition" | "tasks">;
  } {
    return this.inspect(operation.runId, (run, contents) => {
      const context = {
        scope: run.scope,
        definition: run.definition,
        tasks: run.tasks,
      };
      const receipt = findReceipt(run, taskScope(operation), action, requestId);
      if (receipt !== undefined) {
        this.tryProject(run, contents);
        return { result: receipt.result as ArtifactCommitResult, context };
      }
      currentAttempt(run, operation);
      return { result: null, context };
    });
  }

  failAttempt(
    operation: TaskOperation,
    failure: TaskFailure,
    requestId: string,
  ): AttemptFailureResult {
    return this.mutate<AttemptFailureResult>(
      operation,
      taskScope(operation),
      "fail_attempt",
      requestId,
      { failure },
      (run) => {
        const { task, attempt } = currentAttempt(run, operation);
        task.status = "failed";
        attempt.status = "failed";
        attempt.endedAt = run.updatedAt;
        attempt.sessionId = operation.sessionId;
        attempt.failure = failure;
        return {
          runId: run.runId,
          taskId: task.taskId,
          attempt: attempt.number,
        };
      },
    );
  }

  failServiceAttempt(
    operation: TaskOperation,
    failure: TaskFailure,
    requestId: string,
  ): AttemptFailureResult | null {
    const run = this.read(operation.runId);
    const attempt = taskState(run, operation.taskId).attempts.at(-1)!;
    if (
      (run.status !== "active" && run.status !== "blocked") ||
      attempt.number !== operation.attempt ||
      attempt.status !== "running"
    )
      return null;
    return this.failAttempt(operation, failure, requestId);
  }

  cancel(operation: RunOperation, requestId: string): CancelRunResult {
    return this.mutate<CancelRunResult>(
      operation,
      controlScope(operation.identity),
      "cancel",
      requestId,
      {},
      cancelRun,
    );
  }

  cancelTask(
    operation: RunOperation,
    input: CancelTaskInput,
    requestId: string,
  ): CancelTaskResult {
    return this.mutate<CancelTaskResult>(
      operation,
      controlScope(operation.identity),
      "cancel_task",
      requestId,
      input,
      (run) =>
        cancelTask(run, input, JSON.stringify([operation.identity, requestId])),
    );
  }

  block(
    operation: RunOperation,
    reasons: readonly BlockReasonInput[],
    requestId: string,
  ): BlockRunResult {
    return this.mutate<BlockRunResult>(
      operation,
      controlScope(operation.identity),
      "block",
      requestId,
      { reasons },
      (run) => blockRun(run, reasons),
    );
  }

  resume(
    operation: RunOperation,
    input: ResumeRunInput,
    requestId: string,
  ): ResumeRunResult {
    return this.mutate<ResumeRunResult>(
      operation,
      controlScope(operation.identity),
      "resume",
      requestId,
      { input },
      (run, writer) => resumeRun(run, input, writer),
    );
  }

  redo(
    operation: RunOperation,
    taskId: string,
    requestId: string,
    reason: string | null = null,
    instruction: string | null = null,
  ): RedoTaskResult {
    return this.mutate<RedoTaskResult>(
      operation,
      controlScope(operation.identity),
      "redo",
      requestId,
      { taskId, reason, instruction },
      (run, contents) => {
        const result = redoRun(run, taskId);
        if (instruction !== null)
          resumeRun(
            run,
            { resolvedReasonIds: [], instructions: [{ taskId, instruction }] },
            contents,
          );
        return result;
      },
    );
  }

  recoverInterrupted(
    operation: RunOperation,
    targets: readonly AttemptTarget[],
    failure: TaskFailure,
    requestId: string,
  ): RecoverAttemptsResult {
    return this.mutate<RecoverAttemptsResult>(
      operation,
      controlScope(operation.identity),
      "recover_attempts",
      requestId,
      { targets, failure },
      (run) => recoverAttempts(run, targets, failure),
    );
  }

  evidenceForCall(
    operation: TaskOperation,
    query: EvidenceQuery,
    callId: string,
    source: ReplayEvidenceSource | null = null,
  ): EvidenceCall {
    return this.inspect(operation.runId, (run, contents) => {
      if (source !== null && run.lineage === null)
        throw new ResearchError(
          "INVALID_INPUT",
          "An original evidence selection requires a replay run.",
        );
      const { scope, lineage, result } = this.taskDataCall<SourceRef>(
        run,
        operation,
        run.lineage === null ? "record_evidence" : "replay_evidence",
        run.lineage === null ? query : evidenceReplayRequest(query, source),
        callId,
        contents,
      );
      return { scope, lineage, sourceRef: result };
    });
  }

  memoryInputForCall(
    operation: TaskOperation,
    query: MemoryInputQuery,
    callId: string,
    source: MemoryInputRegistration | null = null,
  ): MemoryInputCall {
    return this.inspect(operation.runId, (run, contents) => {
      if (source !== null && run.lineage === null)
        throw new ResearchError(
          "INVALID_INPUT",
          "An original memory selection requires a replay run.",
        );
      const { scope, lineage, result } =
        this.taskDataCall<MemoryInputRegistration>(
          run,
          operation,
          run.lineage === null ? "record_memory_input" : "replay_memory_input",
          run.lineage === null ? query : { query, source },
          callId,
          contents,
        );
      return {
        scope,
        lineage,
        inputRef: result === null ? null : result.inputRef,
      };
    });
  }

  recordEvidence<T>(
    operation: TaskOperation,
    query: EvidenceQuery,
    input: EvidenceInput<T>,
    callId: string,
  ): SourceRef {
    return this.mutate<SourceRef>(
      operation,
      taskScope(operation),
      "record_evidence",
      callId,
      query,
      (run, writer) => {
        freshData(run);
        return persistEvidence(run, writer, operation, query, input, callId);
      },
    );
  }

  recordMemoryInput<T>(
    operation: TaskOperation,
    query: MemoryInputQuery,
    entries: readonly MemorySnapshotEntry<T>[],
    callId: string,
  ): MemoryInputRegistration {
    return this.mutate<MemoryInputRegistration>(
      operation,
      taskScope(operation),
      "record_memory_input",
      callId,
      query,
      (run, writer) => {
        freshData(run);
        return persistMemoryInput(
          run,
          writer,
          operation,
          query,
          entries,
          callId,
        );
      },
    );
  }

  recordValuationCalculation(
    operation: TaskOperation,
    calculation: Omit<
      ValuationCalculation,
      "kind" | "calculationId" | "runId" | "taskId" | "attempt" | "createdAt"
    >,
    dependencies: readonly string[],
    callId: string,
  ): ValuationCalculationRegistration {
    return this.mutate<ValuationCalculationRegistration>(
      operation,
      taskScope(operation),
      "record_valuation_calculation",
      callId,
      { calculation, dependencies },
      (run, writer) => {
        currentAttempt(run, operation);
        const ref = writer.input((calculationId): ValuationCalculation => ({
          ...calculation,
          kind: "valuation-calculation",
          calculationId,
          runId: run.runId,
          taskId: operation.taskId,
          attempt: operation.attempt,
          createdAt: run.updatedAt,
        }));
        run.inputs.push({
          name: "valuation-calculation",
          ref,
          calculation: {
            taskId: operation.taskId,
            attempt: operation.attempt,
            dependencies: [...dependencies],
          },
        });
        return { runId: run.runId, calculationId: ref.id };
      },
    );
  }

  valuationCalculationForCall(
    operation: TaskOperation,
    request: ValuationCalculation["request"],
    callId: string,
  ): ValuationCalculation | null {
    return this.inspect(operation.runId, (run, contents) => {
      const receipt = findReceipt(
        run,
        taskScope(operation),
        "record_valuation_calculation",
        callId,
      );
      if (receipt === undefined) {
        currentAttempt(run, operation);
        return null;
      }
      const saved = contents.readContent<{
        calculation: { request: ValuationCalculation["request"] };
      }>(receipt.request);
      if (!isDeepStrictEqual(saved.calculation.request, request))
        throw new ResearchError(
          "REQUEST_CONFLICT",
          `Request ${callId} has different content.`,
        );
      return contents.readContent<ValuationCalculation>({
        kind: "input",
        id: (receipt.result as ValuationCalculationRegistration).calculationId,
      });
    });
  }

  replayEvidence(
    operation: TaskOperation,
    query: EvidenceQuery,
    callId: string,
    source: ReplayEvidenceSource | null = null,
  ): SourceRef {
    const prepared = this.evidenceForCall(operation, query, callId, source);
    if (prepared.lineage === null)
      throw new ResearchError(
        "INVALID_INPUT",
        "Saved evidence replay requires a derived run.",
      );
    if (prepared.sourceRef !== null) return prepared.sourceRef;
    const selected = selectReplayEvidence(
      this.replaySnapshot(operation.runId)!,
      operation.taskId,
      prepared.scope,
      query,
      source,
      this.replayReads(),
    );
    const { candidateClaims, ...envelope } = selected.record.envelope;
    const candidates = candidateClaims.map(({ source, ...candidate }) => ({
      ...candidate,
      selector: source.selector,
    }));
    return this.mutate<SourceRef>(
      operation,
      taskScope(operation),
      "replay_evidence",
      callId,
      evidenceReplayRequest(query, source),
      (run, writer) =>
        persistEvidence(
          run,
          writer,
          operation,
          query,
          {
            envelope,
            candidates,
            ...(selected.record.snapshotAt === undefined
              ? {}
              : { snapshotAt: selected.record.snapshotAt }),
          },
          callId,
          selected.source,
        ),
    );
  }

  replayMemoryInput(
    operation: TaskOperation,
    query: MemoryInputQuery,
    callId: string,
    source: MemoryInputRegistration | null = null,
  ): MemoryInputRegistration {
    const prepared = this.memoryInputForCall(operation, query, callId, source);
    if (prepared.lineage === null)
      throw new ResearchError(
        "INVALID_INPUT",
        "Saved memory replay requires a derived run.",
      );
    if (prepared.inputRef !== null)
      return { runId: operation.runId, inputRef: prepared.inputRef };
    const selected = selectReplayMemory(
      this.replaySnapshot(operation.runId)!,
      operation.taskId,
      prepared.scope,
      query,
      source,
      this.replayReads(),
    );
    return this.mutate<MemoryInputRegistration>(
      operation,
      taskScope(operation),
      "replay_memory_input",
      callId,
      { query, source },
      (run, writer) =>
        persistMemoryInput(
          run,
          writer,
          operation,
          query,
          selected.record.entries,
          callId,
          selected.source,
        ),
    );
  }

  readEvidence<T>(
    ref: Pick<SourceRef, "runId" | "evidenceId">,
  ): RegisteredEvidenceRecord<T> {
    return this.store.readContent(ref.runId, {
      kind: "evidence",
      id: ref.evidenceId,
    });
  }

  readInput<T>(runId: string, ref: ContentRef): T {
    return this.store.readContent(runId, ref);
  }

  readInputs<T>(runId: string, refs: readonly ContentRef[]): T[] {
    return this.store.readContents(runId, refs);
  }

  inputCatalog(runId: string): RunInputCatalog {
    const { versions, inputs } = this.read(runId);
    return structuredClone({ versions, inputs });
  }

  readDefinition(runId: string): OpenRunInput["definition"] {
    return structuredClone(this.read(runId).definition);
  }

  replaySnapshot(runId: string): ReplaySnapshot | null {
    return this.inspect(runId, ({ lineage }, contents) =>
      lineage === null
        ? null
        : contents.readContent<ReplaySnapshot>(lineage.snapshotRef),
    );
  }

  referenceContext(runId: string): RunReferenceContext {
    return referenceContext(this.read(runId));
  }

  readArtifact(ref: ArtifactRef): ArtifactVersion {
    return this.store.readContent(ref.runId, {
      kind: "artifact",
      id: ref.artifactId,
      revision: ref.revision,
    });
  }

  projectionFailure(runId: string): RunProjectionFailure | undefined {
    return this.#projectionFailures.get(runId);
  }

  repairProjections(runId: string): void {
    const failure = this.inspect(runId, (run, contents) =>
      this.tryProject(run, contents),
    );
    if (failure !== undefined) throw failure.cause;
  }

  private tryProject(
    run: ResearchRun,
    contents: ContentReader,
  ): RunProjectionFailure | undefined {
    try {
      this.project(run, contents);
    } catch (cause) {
      const failure = { revision: run.revision, cause };
      this.#projectionFailures.set(run.runId, failure);
      return failure;
    }
    this.#projectionFailures.delete(run.runId);
    return undefined;
  }

  private project(run: ResearchRun, contents: ContentReader): void {
    const currentRefs = new Set(
      run.tasks.flatMap((task) => task.outputRefs.map(artifactKey)),
    );
    this.syncProjections(
      {
        runId: run.runId,
        revision: run.revision,
        artifactRefs: run.artifacts
          .filter(
            (artifact) =>
              artifact.kind !== "collection" &&
              currentRefs.has(artifactKey(artifact.ref)),
          )
          .map((artifact) => artifact.ref),
      },
      contents,
    );
  }

  private submit(
    operation: TaskOperation,
    artifacts: readonly ArtifactCommitInput[],
    requestId: string,
    finalize: boolean,
    decisionValidation?: DecisionDraftValidation,
  ): ArtifactCommitResult {
    const action = finalize ? "finalize" : "commit_artifact";
    const contents = artifacts.map(({ content }) => content);
    return this.mutate<ArtifactCommitResult>(
      operation,
      taskScope(operation),
      action,
      requestId,
      { artifacts },
      (run, writer) => {
        const { task, attempt } = currentAttempt(run, operation);
        const definition = run.definition.tasks.find(
          (definition) => definition.id === task.taskId,
        )!;
        const finalTask =
          definition.executor.kind === "service" &&
          definition.executor.service === "finalize";
        if (finalTask !== finalize)
          throw new ResearchError(
            "INVALID_ARTIFACT",
            `Task ${task.taskId} requires the ${finalTask ? "finalize" : "artifact"} submission entry.`,
          );
        if (
          contents.length !== definition.outputKinds.length ||
          new Set(contents.map((content) => content.kind)).size !==
            contents.length ||
          contents.some(
            (content) => !definition.outputKinds.includes(content.kind),
          )
        )
          throw new ResearchError(
            "INVALID_ARTIFACT",
            `Task ${task.taskId} must publish its complete declared output set.`,
          );
        assertFreshInputs(
          run,
          task.taskId,
          attempt.number,
          artifacts.map(({ dependencies }) => dependencies),
        );
        if (
          finalize &&
          (run.status !== "active" ||
            run.tasks.some(
              (other) => other !== task && other.status !== "succeeded",
            ))
        )
          throw new ResearchError(
            "DATA_INSUFFICIENT",
            "Finalization requires an active run and all other tasks succeeded.",
          );
        const refs = artifacts.map(({ content, dependencies }) => {
          const previous = run.artifacts.findLast(
            (artifact) =>
              artifact.taskId === task.taskId && artifact.kind === content.kind,
          );
          const stored = writer.artifact(
            previous === undefined
              ? null
              : {
                  kind: "artifact",
                  id: previous.ref.artifactId,
                  revision: previous.ref.revision,
                },
            (ref): ArtifactVersion => ({
              ref: {
                runId: run.runId,
                artifactId: ref.id,
                revision: ref.revision,
              },
              taskId: task.taskId,
              attempt: attempt.number,
              producerSessionId: operation.sessionId,
              createdAt: run.updatedAt,
              schemaVersion: 1,
              ...(content.kind === "decision_draft" &&
              decisionValidation !== undefined
                ? { decisionValidation }
                : {}),
              content,
            }),
          );
          const ref = {
            runId: run.runId,
            artifactId: stored.id,
            revision: stored.revision,
          };
          run.artifacts.push({
            ref,
            kind: content.kind,
            taskId: task.taskId,
            attempt: attempt.number,
            createdAt: run.updatedAt,
            dependencies,
          });
          return ref;
        });
        task.status = "succeeded";
        task.outputRefs = refs;
        attempt.status = "succeeded";
        attempt.outputRefs = refs;
        attempt.endedAt = run.updatedAt;
        attempt.sessionId = operation.sessionId;
        if (finalize) {
          run.status = "completed";
          run.completedAt = run.updatedAt;
          run.completedResearch = completedResearch({
            ...run,
            status: "completed",
          });
        }
        return {
          runId: run.runId,
          taskId: task.taskId,
          attempt: attempt.number,
          refs,
        };
      },
    );
  }

  private taskDataCall<Result extends SourceRef | MemoryInputRegistration>(
    run: ResearchRun,
    operation: TaskOperation,
    action:
      | "record_evidence"
      | "record_memory_input"
      | "replay_evidence"
      | "replay_memory_input",
    query:
      | EvidenceQuery
      | MemoryInputQuery
      | ReplayEvidenceRequest
      | ReplayMemoryRequest,
    callId: string,
    contents: ContentReader,
  ): {
    scope: ResearchScope;
    lineage: RunState["lineage"];
    result: Result | null;
  } {
    const receipt = findReceipt(run, taskScope(operation), action, callId);
    if (receipt !== undefined)
      return {
        scope: run.scope,
        lineage: run.lineage,
        result: this.replay(receipt, query, contents) as Result,
      };
    currentAttempt(run, operation);
    return { scope: run.scope, lineage: run.lineage, result: null };
  }

  private replayReads(): ReplayDataReader {
    const sources = new Map<
      string,
      { run: ResearchRun; contents: ContentReader }
    >();
    const source = (runId: string) => {
      let current = sources.get(runId);
      if (current === undefined) {
        current = this.inspect(runId, (run, contents) => ({ run, contents }));
        sources.set(runId, current);
      }
      return current;
    };
    const queries = <Q>(
      refs: readonly (ReplayEvidenceSource | MemoryInputRegistration)[],
    ): { scope: ResearchScope; query: Q }[] => {
      const groups = new Map<
        string,
        { ref: ReplayEvidenceSource | MemoryInputRegistration; index: number }[]
      >();
      refs.forEach((ref, index) => {
        let group = groups.get(ref.runId);
        if (group === undefined) {
          group = [];
          groups.set(ref.runId, group);
        }
        group.push({ ref, index });
      });
      const result: { scope: ResearchScope; query: Q }[] = [];
      for (const [runId, group] of groups) {
        const { run, contents } = source(runId);
        const receipts = group.map(({ ref }) =>
          run.receipts.find((entry) =>
            "evidenceId" in ref
              ? (entry.action === "record_evidence" ||
                  entry.action === "replay_evidence") &&
                "evidenceId" in entry.result &&
                entry.result.evidenceId === ref.evidenceId
              : (entry.action === "record_memory_input" ||
                  entry.action === "replay_memory_input") &&
                "inputRef" in entry.result &&
                isDeepStrictEqual(entry.result.inputRef, ref.inputRef),
          )!,
        );
        const bodies = contents.readContents<Q | { query: Q }>(
          receipts.map((receipt) => receipt.request),
        );
        group.forEach(({ index }, item) => {
          const action = receipts[item]!.action;
          const body = bodies[item]!;
          result[index] = {
            scope: run.scope,
            query:
              action === "replay_evidence" || action === "replay_memory_input"
                ? (body as { query: Q }).query
                : (body as Q),
          };
        });
      }
      return result;
    };
    return {
      artifact: (ref) =>
        source(ref.runId).contents.readContent<ArtifactVersion>({
          kind: "artifact",
          id: ref.artifactId,
          revision: ref.revision,
        }),
      evidence: (ref) =>
        source(ref.runId).contents.readContent<
          RegisteredEvidenceRecord<unknown>
        >({
          kind: "evidence",
          id: ref.evidenceId,
        }),
      memory: (ref) =>
        source(ref.runId).contents.readContent<MemoryInputSnapshot<unknown>>(
          ref.inputRef,
        ),
      evidenceQueries: (refs) => queries<EvidenceQuery>(refs),
      memoryQueries: (refs) => queries<MemoryInputQuery>(refs),
    };
  }

  private mutate<Result extends RunWriteResult>(
    operation: RunOperation,
    scope: string,
    action: ReceiptAction,
    requestId: string,
    request: unknown,
    apply: (run: ResearchRun, writer: ContentWriter) => Result,
  ): Result {
    return this.transact(operation, scope, action, requestId, request, apply)
      .result;
  }

  private transact<Result extends RunWriteResult>(
    operation: RunOperation,
    scope: string,
    action: ReceiptAction,
    requestId: string,
    request: unknown,
    apply: (run: ResearchRun, writer: ContentWriter) => Result,
    validate?: (run: ResearchRun) => void,
  ): { result: Result; run: ResearchRun; replayed: boolean } {
    const repairsViews =
      action === "commit_artifact" ||
      action === "finalize" ||
      action === "cancel_task" ||
      action === "redo";
    let result!: Result;
    let contents!: ContentReader;
    let replayed = false;
    let publishing = false;
    try {
      const committed = this.store.commit(operation.runId, (run, writer) => {
        this.restore(run);
        validate?.(run);
        contents = writer;
        const receipt = findReceipt(run, scope, action, requestId);
        if (receipt !== undefined) {
          result = this.replay(receipt, request, writer) as Result;
          replayed = true;
          return null;
        }
        run.updatedAt = this.now();
        result = apply(run, writer);
        const input = writer.input(() => request);
        run.receipts.push({ scope, action, requestId, request: input, result });
        publishing = true;
        return run;
      });
      // Collection outputs have no convenience files. Historical artifacts
      // still matter because redo and cancellation can leave files to remove.
      if (
        repairsViews &&
        (replayed ||
          committed.artifacts.some(({ kind }) => kind !== "collection"))
      )
        this.tryProject(committed, contents);
      return { result, run: committed, replayed };
    } finally {
      // A manifest directory sync can fail after publication.
      if (publishing)
        for (const notify of this.#listeners.get(operation.runId) ?? [])
          notify();
    }
  }

  private replay(
    receipt: RunReceipt,
    request: unknown,
    contents: ContentReader,
  ): RunWriteResult {
    const previous = contents.readContent(receipt.request);
    assertRequest(previous, request, receipt.requestId);
    return receipt.result;
  }

  private read(runId: string): ResearchRun {
    return this.restore(this.store.read(runId));
  }

  private inspect<Result>(
    runId: string,
    inspect: (run: ResearchRun, contents: ContentReader) => Result,
  ): Result {
    return this.store.inspect(runId, (run, contents) =>
      inspect(this.restore(run), contents),
    );
  }

  private restore(run: ResearchRun): ResearchRun {
    const runId = run.runId;
    if (!this.#restored.has(runId)) {
      assertStoredRun(run);
      this.#restored.add(runId);
    }
    return run;
  }
}
