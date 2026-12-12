import { isDeepStrictEqual } from "node:util";
import { ResearchError } from "../../contracts/errors.js";
import {
  COMPLETED_RESEARCH_VERSION,
  RUN_STATE_VERSION,
  type CompletedResearch,
  type ResearchRun,
  type RunView,
  type TaskAttempt,
  type TaskState,
} from "../../contracts/runs.js";
import type { RunDefinition } from "../../contracts/workflow.js";
import type { ArtifactRef } from "../../contracts/data.js";
import { validateRunDefinition } from "../definition.js";
import { ARTIFACT_KINDS } from "../../contracts/artifacts.js";
import { COLLECTION_NODES } from "../../contracts/collection.js";

function invalid(field: string): never {
  throw new ResearchError(
    "STORAGE_FAILED",
    `Invalid stored run state: ${field}.`,
  );
}
function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    invalid(field);
  return value as Record<string, unknown>;
}
function array(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) invalid(field);
  return value;
}
function string(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string") invalid(field);
}
function nullableString(value: unknown, field: string): void {
  if (value !== null) string(value, field);
}
function positive(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    invalid(field);
}
function number(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(field);
}
function oneOf(
  value: unknown,
  choices: readonly string[],
  field: string,
): void {
  if (typeof value !== "string" || !choices.includes(value)) invalid(field);
}
function strings(value: unknown, field: string): void {
  for (const item of array(value, field)) string(item, field);
}
function contentRef(value: unknown, field: string): void {
  const ref = object(value, field);
  oneOf(ref.kind, ["input", "evidence", "artifact"], `${field}.kind`);
  string(ref.id, `${field}.id`);
  if (ref.kind === "artifact") positive(ref.revision, `${field}.revision`);
}
function inputRef(value: unknown, field: string): void {
  contentRef(value, field);
  if (object(value, field).kind !== "input")
    invalid(`${field} must reference an input`);
}
function artifactRef(value: unknown, field: string): void {
  const ref = object(value, field);
  string(ref.runId, `${field}.runId`);
  string(ref.artifactId, `${field}.artifactId`);
  positive(ref.revision, `${field}.revision`);
}
function artifactRefs(value: unknown, field: string): void {
  for (const ref of array(value, field)) artifactRef(ref, field);
}
function attemptTargets(value: unknown, field: string): void {
  for (const entry of array(value, field)) {
    const target = object(entry, field);
    string(target.taskId, `${field}.taskId`);
    positive(target.attempt, `${field}.attempt`);
  }
}
function failure(value: unknown, field: string): void {
  const reason = object(value, field);
  string(reason.code, `${field}.code`);
  string(reason.message, `${field}.message`);
}
function scope(value: unknown, field: string): void {
  const scope = object(value, field);
  const security = object(scope.security, `${field}.security`);
  for (const key of ["id", "symbol", "exchange", "currency", "timeZone"])
    string(security[key], `${field}.security.${key}`);
  oneOf(security.market, ["US", "CN"], `${field}.security.market`);
  string(scope.date, `${field}.date`);
  string(scope.cutoff, `${field}.cutoff`);
}
function lineage(value: unknown, runId: unknown): void {
  if (value === null) return;
  const saved = object(value, "lineage");
  string(saved.sourceRunId, "lineage.sourceRunId");
  if (saved.sourceRunId === runId)
    invalid("lineage cannot reference the same run");
  positive(saved.sourceRevision, "lineage.sourceRevision");
  inputRef(saved.snapshotRef, "lineage.snapshotRef");
}
function stageDefinition(value: unknown): void {
  const stage = object(value, "stage");
  string(stage.id, "stage.id");
  strings(stage.taskIds, "stage.taskIds");
  strings(stage.beforeTasks, "stage.beforeTasks");
  if (stage.dispatch !== undefined)
    oneOf(stage.dispatch, ["together"], "stage.dispatch");
}
function definition(value: unknown): RunDefinition {
  const definition = object(value, "definition");
  scope(definition.scope, "definition.scope");
  oneOf(definition.mode, ["quick", "deep"], "definition.mode");
  for (const value of array(definition.tasks, "definition.tasks")) {
    const task = object(value, "definition task");
    string(task.id, "definition task.id");
    const executor = object(task.executor, "definition task.executor");
    oneOf(executor.kind, ["role", "service"], "definition task.executor.kind");
    if (executor.kind === "role") {
      oneOf(
        executor.role,
        ["analyst", "discussion", "manager"],
        "definition task.executor.role",
      );
      string(executor.specialty, "definition task.executor.specialty");
    } else {
      oneOf(
        executor.service,
        ["collection", "digest", "finalize"],
        "definition task.executor.service",
      );
      if (executor.service === "collection")
        oneOf(executor.node, COLLECTION_NODES, "definition task.executor.node");
    }
    strings(task.dependsOn, "definition task.dependsOn");
    strings(task.inputTasks, "definition task.inputTasks");
    for (const kind of array(task.outputKinds, "definition task.outputKinds"))
      oneOf(kind, ARTIFACT_KINDS, "definition task.outputKinds");
    number(task.instructionVersion, "definition task.instructionVersion");
    if (task.valuation !== undefined)
      oneOf(
        task.valuation,
        ["research", "pricing", "decision"],
        "definition task.valuation",
      );
    for (const value of array(
      task.dataRequirements,
      "definition task.dataRequirements",
    )) {
      const requirement = object(value, "data requirement");
      oneOf(
        requirement.dataset,
        ["market", "fundamentals", "macro", "returns", "research"],
        "data requirement.dataset",
      );
      strings(requirement.fields, "data requirement.fields");
      if (typeof requirement.requiredForDecision !== "boolean")
        invalid("data requirement.requiredForDecision");
    }
  }
  if (definition.stages !== undefined)
    for (const value of array(definition.stages, "definition.stages"))
      stageDefinition(value);
  const result = definition as unknown as RunDefinition;
  try {
    validateRunDefinition(result);
  } catch (cause) {
    throw new ResearchError(
      "STORAGE_FAILED",
      "Invalid stored run task graph.",
      { cause },
    );
  }
  return result;
}
function attempt(value: unknown): void {
  const attempt = object(value, "attempt");
  positive(attempt.number, "attempt.number");
  if (attempt.continuedFrom !== undefined)
    positive(attempt.continuedFrom, "attempt.continuedFrom");
  oneOf(
    attempt.status,
    ["running", "succeeded", "failed", "invalidated", "cancelled"],
    "attempt.status",
  );
  artifactRefs(attempt.inputRefs, "attempt.inputRefs");
  artifactRefs(attempt.outputRefs, "attempt.outputRefs");
  number(attempt.instructionVersion, "attempt.instructionVersion");
  if (attempt.instructionRef !== undefined)
    inputRef(attempt.instructionRef, "attempt.instructionRef");
  nullableString(attempt.sessionId, "attempt.sessionId");
  string(attempt.startedAt, "attempt.startedAt");
  nullableString(attempt.endedAt, "attempt.endedAt");
  if (attempt.failure !== null) failure(attempt.failure, "attempt.failure");
}
function stageReview(value: unknown, field: string): void {
  const review = object(value, field);
  string(review.stageId, `${field}.stageId`);
  oneOf(review.verdict, ["accepted", "rejected"], `${field}.verdict`);
  string(review.feedback, `${field}.feedback`);
  artifactRefs(review.refs, `${field}.refs`);
  string(review.identity, `${field}.identity`);
  string(review.recordedAt, `${field}.recordedAt`);
  string(review.requestId, `${field}.requestId`);
}
function blockReasons(value: unknown): void {
  for (const entry of array(value, "blockReasons")) {
    const reason = object(entry, "block reason");
    string(reason.id, "block reason.id");
    nullableString(reason.taskId, "block reason.taskId");
    if (reason.attempt !== null)
      positive(reason.attempt, "block reason.attempt");
    failure(reason, "block reason");
  }
}

export type RunViewSource = Pick<
  RunView,
  "runId" | "lineage" | "status" | "blockReasons" | "stageReviews"
> & {
  definition: Pick<RunDefinition, "scope" | "mode" | "stages" | "brief">;
  tasks: (Pick<TaskState, "taskId" | "status" | "outputRefs"> & {
    attempts: Pick<TaskAttempt, "failure">[];
  })[];
  artifacts: { ref: ArtifactRef; kind: string }[];
};

/** v4 and pre-archive v5 share these historical fields. */
export function legacyCompletedRun(
  value: unknown,
): (RunViewSource & { status: "completed" }) | undefined {
  const run = object(value, "run");
  if (
    run.status !== "completed" ||
    (run.stateVersion !== 4 && run.stateVersion !== 5)
  )
    return undefined;
  string(run.completedAt, "completedAt");
  lineage(run.lineage, run.runId);
  const definition = object(run.definition, "definition");
  scope(definition.scope, "definition.scope");
  oneOf(definition.mode, ["quick", "deep"], "definition.mode");
  const taskIds = new Set<string>();
  for (const value of array(run.tasks, "tasks")) {
    const task = object(value, "task");
    string(task.taskId, "task.taskId");
    if (taskIds.has(task.taskId)) invalid("duplicate task state");
    taskIds.add(task.taskId);
    oneOf(task.status, ["succeeded"], "task.status");
    const attempts = array(task.attempts, "task.attempts");
    const latest = object(attempts.at(-1), "latest attempt");
    if (latest.failure !== null) failure(latest.failure, "attempt.failure");
    artifactRefs(task.outputRefs, "task.outputRefs");
  }
  for (const value of array(run.artifacts, "artifacts")) {
    const artifact = object(value, "artifact");
    artifactRef(artifact.ref, "artifact.ref");
    string(artifact.kind, "artifact.kind");
  }
  if (definition.stages !== undefined) {
    for (const value of array(definition.stages, "definition.stages")) {
      stageDefinition(value);
      const stage = value as NonNullable<RunDefinition["stages"]>[number];
      if (
        [...stage.taskIds, ...stage.beforeTasks].some((id) => !taskIds.has(id))
      )
        invalid("stage refers to an unknown task");
    }
    for (const value of array(run.stageReviews, "stageReviews"))
      stageReview(value, "stage review");
  }
  blockReasons(run.blockReasons);
  return value as RunViewSource & { status: "completed" };
}

export function assertCompletedResearch(
  value: unknown,
  runId: string,
): asserts value is CompletedResearch {
  const record = object(value, "completedResearch");
  if (record.version !== COMPLETED_RESEARCH_VERSION)
    throw new ResearchError(
      "VERSION_UNAVAILABLE",
      `Unsupported completed research version: ${String(record.version)}`,
    );
  const view = object(record.view, "completedResearch.view");
  if (view.runId !== runId)
    invalid("completed research belongs to another run");
  oneOf(view.status, ["completed"], "completedResearch.view.status");
  lineage(view.lineage, runId);
  scope(view.scope, "completedResearch.view.scope");
  oneOf(view.mode, ["quick", "deep"], "completedResearch.view.mode");
  if (array(view.readyTasks, "readyTasks").length !== 0)
    invalid("completed research has ready tasks");
  for (const value of array(view.tasks, "tasks")) {
    const task = object(value, "task");
    string(task.taskId, "task.taskId");
    oneOf(task.status, ["succeeded"], "task.status");
    positive(task.attempt, "task.attempt");
    if (task.failure !== null) failure(task.failure, "task.failure");
    artifactRefs(task.outputRefs, "task.outputRefs");
  }
  if (view.currentDigest !== null)
    artifactRef(view.currentDigest, "currentDigest");
  blockReasons(view.blockReasons);
  if (view.stages !== undefined)
    for (const value of array(view.stages, "stages")) {
      stageDefinition(value);
      const stage = object(value, "stage");
      if (stage.readyForReview !== false || typeof stage.accepted !== "boolean")
        invalid("completed research stage status");
      artifactRefs(stage.refs, "stage.refs");
      if (stage.latestReview !== undefined)
        stageReview(stage.latestReview, "stage.latestReview");
    }
  if (view.stageReviews !== undefined)
    for (const value of array(view.stageReviews, "stageReviews"))
      stageReview(value, "stage review");
  for (const value of array(
    record.reportRefs,
    "completedResearch.reportRefs",
  )) {
    artifactRef(value, "completedResearch.reportRefs");
    if (object(value, "report ref").runId !== runId)
      invalid("completed research report belongs to another run");
  }
}

function receipt(value: unknown): void {
  const receipt = object(value, "receipt");
  string(receipt.scope, "receipt.scope");
  string(receipt.requestId, "receipt.requestId");
  oneOf(
    receipt.action,
    [
      "open",
      "claim",
      "dispatch_stage",
      "commit_artifact",
      "finalize",
      "fail_attempt",
      "cancel",
      "cancel_task",
      "block",
      "resume",
      "redo",
      "recover_attempts",
      "record_evidence",
      "record_memory_input",
      "record_valuation_calculation",
      "replay_evidence",
      "replay_memory_input",
      "review_stage",
    ],
    "receipt.action",
  );
  inputRef(receipt.request, "receipt.request");
  const result = object(receipt.result, "receipt.result");
  string(result.runId, "receipt.result.runId");
  if (
    receipt.action === "claim" ||
    receipt.action === "commit_artifact" ||
    receipt.action === "finalize" ||
    receipt.action === "fail_attempt"
  ) {
    string(result.taskId, "receipt.result.taskId");
    positive(result.attempt, "receipt.result.attempt");
  }
  if (receipt.action === "claim") {
    artifactRefs(result.inputRefs, "receipt.result.inputRefs");
    number(result.instructionVersion, "receipt.result.instructionVersion");
    if (result.instructionRef !== undefined)
      inputRef(result.instructionRef, "receipt.result.instructionRef");
  } else if (
    receipt.action === "commit_artifact" ||
    receipt.action === "finalize"
  ) {
    artifactRefs(result.refs, "receipt.result.refs");
  } else if (receipt.action === "cancel") {
    oneOf(result.status, ["cancelled"], "receipt.result.status");
    attemptTargets(result.stopAttempts, "receipt.result.stopAttempts");
  } else if (receipt.action === "block") {
    oneOf(result.status, ["blocked"], "receipt.result.status");
    strings(result.reasonIds, "receipt.result.reasonIds");
  } else if (receipt.action === "resume") {
    oneOf(result.status, ["active", "blocked"], "receipt.result.status");
    strings(result.revisedTasks, "receipt.result.revisedTasks");
    strings(result.remainingReasonIds, "receipt.result.remainingReasonIds");
  } else if (receipt.action === "redo" || receipt.action === "cancel_task") {
    string(result.taskId, "receipt.result.taskId");
    if (receipt.action === "cancel_task") {
      string(result.cancellationId, "receipt.result.cancellationId");
      if (
        typeof result.attempt !== "number" ||
        !Number.isSafeInteger(result.attempt) ||
        result.attempt < 0
      )
        invalid("receipt.result.attempt");
    }
    oneOf(result.status, ["active", "blocked"], "receipt.result.status");
    strings(result.affectedTasks, "receipt.result.affectedTasks");
    attemptTargets(result.stopAttempts, "receipt.result.stopAttempts");
    artifactRefs(result.invalidatedRefs, "receipt.result.invalidatedRefs");
  } else if (receipt.action === "recover_attempts") {
    attemptTargets(result.failedAttempts, "receipt.result.failedAttempts");
  } else if (receipt.action === "review_stage") {
    stageReview(result.review, "receipt.result.review");
  } else if (
    receipt.action === "record_evidence" ||
    receipt.action === "replay_evidence"
  ) {
    string(result.evidenceId, "receipt.result.evidenceId");
    string(result.selector, "receipt.result.selector");
  } else if (receipt.action === "record_valuation_calculation") {
    string(result.calculationId, "receipt.result.calculationId");
  } else if (
    receipt.action === "record_memory_input" ||
    receipt.action === "replay_memory_input"
  ) {
    inputRef(result.inputRef, "receipt.result.inputRef");
  }
}

export function assertStoredRun(value: unknown): asserts value is ResearchRun {
  const run = object(value, "run");
  if (run.stateVersion !== RUN_STATE_VERSION)
    throw new ResearchError(
      "VERSION_UNAVAILABLE",
      `Unsupported run state version: ${String(run.stateVersion)}`,
    );
  lineage(run.lineage, run.runId);
  const savedDefinition = definition(run.definition);
  scope(run.scope, "scope");
  oneOf(run.mode, ["quick", "deep"], "mode");
  if (
    !isDeepStrictEqual(run.scope, savedDefinition.scope) ||
    run.mode !== savedDefinition.mode
  )
    invalid("scope or mode differs from definition");
  contentRef(run.definitionRef, "definitionRef");
  for (const value of array(run.inputs, "inputs")) {
    const input = object(value, "input");
    string(input.name, "input.name");
    contentRef(input.ref, "input.ref");
    if (input.instruction !== undefined) {
      const instruction = object(input.instruction, "input.instruction");
      string(instruction.taskId, "input.instruction.taskId");
      number(instruction.version, "input.instruction.version");
      inputRef(input.ref, "instruction input.ref");
    }
    if (input.memory !== undefined) {
      const memory = object(input.memory, "input.memory");
      string(memory.taskId, "input.memory.taskId");
      positive(memory.attempt, "input.memory.attempt");
      string(memory.callId, "input.memory.callId");
      inputRef(input.ref, "memory input.ref");
    }
    if (input.calculation !== undefined) {
      const calculation = object(input.calculation, "input.calculation");
      string(calculation.taskId, "input.calculation.taskId");
      positive(calculation.attempt, "input.calculation.attempt");
      for (const dependency of array(
        calculation.dependencies,
        "input.calculation.dependencies",
      ))
        string(dependency, "input.calculation.dependencies[]");
      inputRef(input.ref, "calculation input.ref");
    }
  }
  oneOf(run.status, ["active", "blocked", "completed", "cancelled"], "status");
  const taskIds = new Set(savedDefinition.tasks.map((task) => task.id));
  for (const value of array(run.tasks, "tasks")) {
    const task = object(value, "task");
    if (typeof task.taskId !== "string" || !taskIds.delete(task.taskId))
      invalid("task.taskId");
    oneOf(
      task.status,
      ["pending", "running", "succeeded", "failed", "cancelled"],
      "task.status",
    );
    const attempts = array(task.attempts, "task.attempts");
    for (let index = 0; index < attempts.length; index++) {
      const value = attempts[index];
      attempt(value);
      const recorded = object(value, "attempt");
      if (recorded.number !== index + 1)
        invalid("attempt numbers must follow their recorded order");
      if (recorded.continuedFrom !== undefined) {
        if (index === 0 || recorded.continuedFrom !== index)
          invalid("continued attempt must follow its predecessor");
        const previous = object(
          attempts[index - 1],
          "continuation predecessor",
        );
        if (
          previous.status !== "invalidated" ||
          array(previous.outputRefs, "continuation predecessor outputs")
            .length === 0
        )
          invalid(
            "continued attempt requires a previously published predecessor",
          );
      }
    }
    artifactRefs(task.outputRefs, "task.outputRefs");
    if (task.cancellationId !== undefined) {
      string(task.cancellationId, "task.cancellationId");
      if (task.status !== "cancelled")
        invalid("cancellation requires a cancelled task");
    }
    const latest = attempts.at(-1);
    if (
      task.status === "running" ||
      task.status === "succeeded" ||
      task.status === "failed"
    ) {
      if (
        latest === undefined ||
        object(latest, "attempt").status !== task.status
      )
        invalid("task status differs from its current attempt");
    }
    if (task.status === "succeeded") {
      if (
        !isDeepStrictEqual(
          task.outputRefs,
          object(latest, "attempt").outputRefs,
        )
      )
        invalid("task outputs differ from its current attempt");
    } else if (array(task.outputRefs, "task.outputRefs").length !== 0)
      invalid("unfinished task has current outputs");
    if (
      task.status !== "running" &&
      latest !== undefined &&
      object(latest, "attempt").status === "running"
    )
      invalid("unfinished attempt has no running task");
  }
  if (taskIds.size !== 0) invalid("missing task state");
  const evidenceIds = new Set<string>();
  for (const entry of array(run.evidence, "evidence")) {
    const evidence = object(entry, "evidence entry");
    string(evidence.evidenceId, "evidence entry.evidenceId");
    string(evidence.taskId, "evidence entry.taskId");
    positive(evidence.attempt, "evidence entry.attempt");
    string(evidence.callId, "evidence entry.callId");
    evidenceIds.add(evidence.evidenceId);
  }
  for (const value of array(run.artifacts, "artifacts")) {
    const artifact = object(value, "artifact");
    artifactRef(artifact.ref, "artifact.ref");
    oneOf(artifact.kind, ARTIFACT_KINDS, "artifact.kind");
    string(artifact.taskId, "artifact.taskId");
    positive(artifact.attempt, "artifact.attempt");
    string(artifact.createdAt, "artifact.createdAt");
    const dependencies = object(artifact.dependencies, "artifact.dependencies");
    artifactRefs(dependencies.inputRefs, "artifact.dependencies.inputRefs");
    strings(
      dependencies.calculationIds,
      "artifact.dependencies.calculationIds",
    );
    for (const value of array(
      dependencies.evidenceRefs,
      "artifact.dependencies.evidenceRefs",
    )) {
      const ref = object(value, "artifact dependency evidence");
      string(ref.runId, "artifact dependency evidence.runId");
      string(ref.evidenceId, "artifact dependency evidence.evidenceId");
      if (ref.runId === run.runId && !evidenceIds.has(ref.evidenceId))
        invalid("artifact dependency refers to unregistered local evidence");
    }
  }
  if (savedDefinition.stages !== undefined) {
    for (const value of array(run.stageReviews, "stageReviews")) {
      stageReview(value, "stage review");
      const review = object(value, "stage review");
      if (!savedDefinition.stages.some((stage) => stage.id === review.stageId))
        invalid("stage review refers to an unknown stage");
      for (const ref of array(review.refs, "stage review.refs"))
        if (object(ref, "stage review ref").runId !== run.runId)
          invalid("stage review output belongs to another run");
    }
  } else if (run.stageReviews !== undefined)
    invalid("stage reviews require a staged definition");
  let openReceipts = 0;
  for (const value of array(run.receipts, "receipts")) {
    receipt(value);
    const item = object(value, "receipt");
    const result = object(item.result, "receipt.result");
    if (result.runId !== run.runId)
      invalid("receipt result belongs to another run");
    if (item.action === "cancel_task") {
      const known = new Set(savedDefinition.tasks.map((task) => task.id));
      if (
        !known.has(result.taskId as string) ||
        (result.affectedTasks as string[]).some((id) => !known.has(id))
      )
        invalid("cancellation refers to an unknown task");
    }
    if (item.action === "open") openReceipts++;
  }
  if (openReceipts !== 1) invalid("exactly one open receipt is required");
  const versions = object(run.versions, "versions");
  string(versions.plugin, "versions.plugin");
  string(versions.mode, "versions.mode");
  for (const key of ["prompts", "skills", "adapters", "normalization"])
    for (const value of Object.values(object(versions[key], `versions.${key}`)))
      string(value, `versions.${key}`);
  string(run.createdAt, "createdAt");
  string(run.updatedAt, "updatedAt");
  nullableString(run.completedAt, "completedAt");
  blockReasons(run.blockReasons);
}
