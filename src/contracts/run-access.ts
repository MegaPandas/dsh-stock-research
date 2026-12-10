import type {
  ArtifactCommitInput,
  ArtifactVersion,
  DecisionDraftValidation,
} from "./artifacts.js";
import type { ArtifactRef, ResearchScope, SourceRef } from "./data.js";
import type {
  ReplayEvidenceSource,
  ReplayRunInput,
  ReplaySnapshot,
} from "./replay.js";
import type {
  ArtifactCommitResult,
  AttemptFailureResult,
  AttemptTarget,
  BlockReasonInput,
  BlockRunResult,
  ClaimResult,
  CancelRunResult,
  CancelTaskInput,
  CancelTaskResult,
  OpenRunInput,
  ResearchRun,
  RecoverAttemptsResult,
  RedoTaskResult,
  ResumeRunInput,
  ResumeRunResult,
  RoleDispatchContext,
  RunInputCatalog,
  RunOperation,
  RoleContinuation,
  RunView,
  StageReviewInput,
  StageReviewResult,
  TaskAttempt,
  TaskFailure,
  TaskOperation,
  ValuationCalculationRegistration,
} from "./runs.js";
import type { ContentRef } from "./storage.js";
import type { TaskService } from "./workflow.js";
import type {
  EvidenceCall,
  EvidenceInput,
  EvidenceQuery,
  MemoryInputCall,
  MemoryInputQuery,
  MemoryInputRegistration,
  MemorySnapshotEntry,
  RegisteredEvidenceRecord,
  RunEvidence,
} from "./task-data.js";
import type { ValuationCalculation } from "./valuation.js";

export interface RunReferenceAttempt {
  /** Latest attempt whose references have not been withdrawn by redo or cancellation. */
  current: boolean;
  failed: boolean;
  inputRefs: ArtifactRef[];
}

/** Fixed metadata for one synchronous operation; registered attempts only. */
export interface RunReferenceContext {
  runId: string;
  scope: ResearchScope;
  evidence: RunEvidence[];
  artifacts: ResearchRun["artifacts"];
  outputRefs: ArtifactRef[];
  inputCatalog: RunInputCatalog;
  continuedCalculationIds(): ReadonlySet<string>;
  continuedAttempts(taskId: string, attempt: number): readonly number[];
  attempt(taskId: string, attempt: number): RunReferenceAttempt;
}

export interface RunReader {
  priorResearchCandidates(
    scope: ResearchScope,
  ): Pick<ResearchRun, "runId" | "scope" | "status" | "completedAt">[];
  view(operation: Pick<RunOperation, "runId">): RunView;
  /** Read status, including completed research from supported historical versions. */
  readRunView(runId: string): RunView;
  readRunWithReports(runId: string): {
    view: RunView;
    reports: ArtifactVersion[];
  };
  readAttempt(
    operation: Pick<TaskOperation, "runId" | "taskId" | "attempt">,
  ): TaskAttempt;
  /** Bound sessions of selected current attempts, including settled attempts. */
  readCurrentAttemptSessions(
    runId: string,
    targets: readonly AttemptTarget[],
  ): string[];
  readArtifact(ref: ArtifactRef): ArtifactVersion;
  readEvidence<T>(
    ref: Pick<SourceRef, "runId" | "evidenceId">,
  ): RegisteredEvidenceRecord<T>;
  readInput<T>(runId: string, ref: ContentRef): T;
  readInputs<T>(runId: string, refs: readonly ContentRef[]): T[];
  inputCatalog(runId: string): RunInputCatalog;
  readDefinition(runId: string): OpenRunInput["definition"];
  replaySnapshot(runId: string): ReplaySnapshot | null;
  referenceContext(runId: string): RunReferenceContext;
}

export interface RunChanges {
  /** Receipt-bearing transaction invalidation; callbacks must not mutate runs or throw. */
  subscribe(runId: string, notify: () => void): () => void;
}

export interface RunLifecycle {
  open(
    identity: string,
    input: OpenRunInput | ReplayRunInput,
    requestId: string,
  ): { runId: string };
  reviewStage(
    operation: RunOperation,
    input: StageReviewInput,
    requestId: string,
  ): StageReviewResult;
  claim(
    operation: RunOperation,
    taskId: string,
    requestId: string,
  ): ClaimResult;
  hasClaimReceipt(operation: RunOperation, requestId: string): boolean;
  hasStageDispatchReceipt(
    operation: RunOperation,
    stageId: string,
    requestId: string,
  ): boolean;
  recordStageDispatch(
    operation: RunOperation,
    stageId: string,
    requestId: string,
  ): void;
  dispatchForCall(
    operation: RunOperation,
    taskId: string,
    requestId: string,
    continuation?: RoleContinuation,
  ): RoleDispatchContext;
  bindTaskSession(operation: TaskOperation & { sessionId: string }): void;
  cancel(operation: RunOperation, requestId: string): CancelRunResult;
  cancelTask(
    operation: RunOperation,
    input: CancelTaskInput,
    requestId: string,
  ): CancelTaskResult;
  resume(
    operation: RunOperation,
    input: ResumeRunInput,
    requestId: string,
  ): ResumeRunResult;
  redo(
    operation: RunOperation,
    taskId: string,
    requestId: string,
    reason?: string | null,
    instruction?: string | null,
  ): RedoTaskResult;
  recoverInterrupted(
    operation: RunOperation,
    targets: readonly AttemptTarget[],
    failure: TaskFailure,
    requestId: string,
  ): RecoverAttemptsResult;
}

export interface RunCommands {
  artifactForCall(
    operation: TaskOperation,
    contents: unknown,
    requestId: string,
  ): ArtifactCommitResult | null;
  commitArtifact(
    operation: TaskOperation,
    artifacts: readonly ArtifactCommitInput[],
    requestId: string,
    decisionValidation?: DecisionDraftValidation,
  ): ArtifactCommitResult;
  finalize(
    operation: TaskOperation,
    decision: ArtifactCommitInput,
    report: ArtifactCommitInput,
    requestId: string,
  ): ArtifactCommitResult;
  claimService(
    operation: RunOperation,
    taskId: string,
    service: TaskService,
    requestId: string,
  ): ClaimResult;
  claimServiceForCall(
    operation: RunOperation,
    taskId: string,
    service: TaskService,
    requestId: string,
  ): { claim: ClaimResult; replayed: boolean };
  serviceForCall(
    operation: TaskOperation,
    requestId: string,
    action: "commit_artifact" | "finalize",
  ): {
    result: ArtifactCommitResult | null;
    context: Pick<ResearchRun, "scope" | "definition" | "tasks">;
  };
  failAttempt(
    operation: TaskOperation,
    failure: TaskFailure,
    requestId: string,
  ): AttemptFailureResult;
  failServiceAttempt(
    operation: TaskOperation,
    failure: TaskFailure,
    requestId: string,
  ): AttemptFailureResult | null;
  block(
    operation: RunOperation,
    reasons: readonly BlockReasonInput[],
    requestId: string,
  ): BlockRunResult;
  evidenceForCall(
    operation: TaskOperation,
    query: EvidenceQuery,
    callId: string,
    source?: ReplayEvidenceSource | null,
  ): EvidenceCall;
  recordEvidence<T>(
    operation: TaskOperation,
    query: EvidenceQuery,
    input: EvidenceInput<T>,
    callId: string,
  ): SourceRef;
  replayEvidence(
    operation: TaskOperation,
    query: EvidenceQuery,
    callId: string,
    source?: ReplayEvidenceSource | null,
  ): SourceRef;
  memoryInputForCall(
    operation: TaskOperation,
    query: MemoryInputQuery,
    callId: string,
    source?: MemoryInputRegistration | null,
  ): MemoryInputCall;
  recordMemoryInput<T>(
    operation: TaskOperation,
    query: MemoryInputQuery,
    entries: readonly MemorySnapshotEntry<T>[],
    callId: string,
  ): MemoryInputRegistration;
  replayMemoryInput(
    operation: TaskOperation,
    query: MemoryInputQuery,
    callId: string,
    source?: MemoryInputRegistration | null,
  ): MemoryInputRegistration;
  valuationCalculationForCall(
    operation: TaskOperation,
    request: ValuationCalculation["request"],
    callId: string,
  ): ValuationCalculation | null;
  recordValuationCalculation(
    operation: TaskOperation,
    calculation: Omit<
      ValuationCalculation,
      "kind" | "calculationId" | "runId" | "taskId" | "attempt" | "createdAt"
    >,
    dependencies: readonly string[],
    callId: string,
  ): ValuationCalculationRegistration;
}

/** Complete capability set held by composition; consumers select the methods they use. */
export interface RunAccess
  extends RunReader, RunChanges, RunCommands, RunLifecycle {
  projectionFailure(runId: string): RunProjectionFailure | undefined;
  repairProjections(runId: string): void;
}

export interface RunProjectionFailure {
  readonly revision: number;
  readonly cause: unknown;
}
