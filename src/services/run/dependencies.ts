import type { ArtifactDependencies } from "../../contracts/artifacts.js";
import { ResearchError } from "../../contracts/errors.js";
import type {
  ClaimResult,
  CancelTaskResult,
  RedoTaskResult,
  ResearchRun,
} from "../../contracts/runs.js";
import { artifactKey } from "../../contracts/artifact-identity.js";
import { continuedCalculationIds, isCurrentAttempt } from "./references.js";

export function affectedTaskIds(run: ResearchRun, taskId: string): Set<string> {
  const tasks = new Map(run.tasks.map((task) => [task.taskId, task]));
  const dependents = new Map<string, Set<string>>();
  const owners = new Map<string, string>();
  const artifacts = new Map(
    run.artifacts.map(({ ref, dependencies }) => [
      artifactKey(ref),
      dependencies,
    ]),
  );
  function edge(upstream: string, downstream: string) {
    if (upstream === downstream) return;
    let next = dependents.get(upstream);
    if (next === undefined) {
      next = new Set();
      dependents.set(upstream, next);
    }
    next.add(downstream);
  }
  for (const task of run.tasks)
    for (const ref of task.outputRefs)
      owners.set(artifactKey(ref), task.taskId);
  for (const task of run.definition.tasks)
    for (const dependency of task.dependsOn) edge(dependency, task.id);
  // Cancellation clears current outputs; retain its disclosed branch for explicit redo.
  for (const receipt of run.receipts) {
    if (receipt.action !== "cancel_task") continue;
    const cancelled = receipt.result as CancelTaskResult;
    const target = tasks.get(cancelled.taskId)!;
    if (target.cancellationId !== cancelled.cancellationId) continue;
    for (const id of cancelled.affectedTasks)
      if (tasks.get(id)!.cancellationId === cancelled.cancellationId)
        edge(cancelled.taskId, id);
  }
  const calculations = new Map(
    run.inputs
      .filter((input) => input.calculation !== undefined)
      .map((input) => [input.ref.id, input.calculation!]),
  );
  let evidenceOwners: Map<string, string> | undefined;
  const adoptCalculations = (ids: string[], taskId: string) => {
    for (const id of ids) edge(calculations.get(id)!.taskId, taskId);
  };
  const continued = continuedCalculationIds(run);
  for (const [id, calculation] of calculations) {
    const task = tasks.get(calculation.taskId)!;
    if (
      task.attempts.at(-1)?.number === calculation.attempt ||
      continued.has(id)
    )
      adoptCalculations(calculation.dependencies, calculation.taskId);
  }
  for (const task of run.tasks) {
    if (task.status === "pending" || task.status === "cancelled") continue;
    const outputs = task.outputRefs.map((ref) =>
      artifacts.get(artifactKey(ref))!,
    );
    const latest = task.attempts.at(-1)!;
    if (task.status === "running" && latest.continuedFrom !== undefined)
      for (const ref of task.attempts[latest.continuedFrom - 1]!.outputRefs)
        adoptCalculations(
          artifacts.get(artifactKey(ref))!.calculationIds,
          task.taskId,
        );
    for (const dependencies of outputs) {
      adoptCalculations(dependencies.calculationIds, task.taskId);
      for (const ref of dependencies.evidenceRefs) {
        if (ref.runId !== run.runId) continue;
        evidenceOwners ??= new Map(
          run.evidence.map(({ evidenceId, taskId }) => [evidenceId, taskId]),
        );
        edge(evidenceOwners.get(ref.evidenceId)!, task.taskId);
      }
    }
    const inputs = [
      ...latest.inputRefs,
      ...outputs.flatMap((dependencies) => dependencies.inputRefs),
    ];
    for (const ref of inputs) {
      const owner = owners.get(artifactKey(ref));
      if (owner !== undefined) edge(owner, task.taskId);
    }
  }
  const affected = new Set([taskId]);
  const queue = [taskId];
  for (let index = 0; index < queue.length; index++) {
    for (const downstream of dependents.get(queue[index]!) ?? []) {
      if (affected.has(downstream)) continue;
      affected.add(downstream);
      queue.push(downstream);
    }
  }
  return affected;
}

export function assertFreshInputs(
  run: ResearchRun,
  taskId: string,
  attempt: number,
  dependencies: readonly ArtifactDependencies[],
): void {
  const evidenceIds = new Set<string>();
  for (const dependency of dependencies)
    for (const ref of dependency.evidenceRefs)
      if (ref.runId === run.runId) evidenceIds.add(ref.evidenceId);
  if (evidenceIds.size > 0) {
    const tasks = new Map(run.tasks.map((task) => [task.taskId, task]));
    for (const evidence of run.evidence) {
      if (!evidenceIds.delete(evidence.evidenceId)) continue;
      if (!isCurrentAttempt(tasks.get(evidence.taskId)!, evidence.attempt))
        throw new ResearchError(
          "STALE_ATTEMPT",
          `Task ${taskId} adopted evidence from a superseded attempt.`,
        );
      if (evidenceIds.size === 0) break;
    }
    if (evidenceIds.size > 0)
      throw new ResearchError(
        "INVALID_ARTIFACT",
        `Task ${taskId} adopted evidence not registered in the run.`,
      );
  }
  const inputs = new Set(
    dependencies.flatMap(({ inputRefs }) => inputRefs.map(artifactKey)),
  );
  if (inputs.size === 0) return;
  // An extra dependency becomes known at submission; compare it with redos since claim.
  for (let index = run.receipts.length - 1; index >= 0; index--) {
    const receipt = run.receipts[index]!;
    if (receipt.action === "claim") {
      const claimed = receipt.result as ClaimResult;
      if (claimed.taskId === taskId && claimed.attempt === attempt) return;
    }
    if (receipt.action !== "redo" && receipt.action !== "cancel_task") continue;
    const redone = receipt.result as RedoTaskResult | CancelTaskResult;
    if (redone.invalidatedRefs.some((ref) => inputs.has(artifactKey(ref))))
      throw new ResearchError(
        "STALE_ATTEMPT",
        `Task ${taskId} adopted an input invalidated after its attempt was claimed.`,
      );
  }
}
