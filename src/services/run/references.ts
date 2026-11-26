import type { RunReferenceContext } from "../../contracts/run-access.js";
import { artifactKey } from "../../contracts/artifact-identity.js";
import type {
  ResearchRun,
  TaskAttempt,
  TaskState,
} from "../../contracts/runs.js";

export function isCurrentAttempt(task: TaskState, number: number): boolean {
  const attempt = task.attempts.at(-1);
  return (
    attempt?.number === number &&
    attempt.status !== "invalidated" &&
    attempt.status !== "cancelled"
  );
}

export function continuedAttempts(
  task: TaskState,
  attempt: TaskAttempt,
): TaskAttempt[] {
  const previous: TaskAttempt[] = [];
  for (let number = attempt.continuedFrom; number !== undefined;) {
    const saved = task.attempts[number - 1]!;
    previous.push(saved);
    number = saved.continuedFrom;
  }
  return previous;
}

export function continuedCalculationIds(run: ResearchRun): Set<string> {
  const retained = new Set<string>();
  let artifacts: Map<string, ResearchRun["artifacts"][number]> | undefined;
  let calculations:
    | Map<string, NonNullable<ResearchRun["inputs"][number]["calculation"]>>
    | undefined;
  for (const task of run.tasks) {
    const latest = task.attempts.at(-1);
    if (
      latest?.continuedFrom === undefined ||
      (task.status !== "running" && task.status !== "succeeded")
    )
      continue;
    const predecessors = continuedAttempts(task, latest);
    const attempts = new Set(predecessors.map(({ number }) => number));
    const visited = new Set<string>();
    const current = latest.number;
    const artifactIndex = (artifacts ??= new Map(
      run.artifacts.map((entry) => [artifactKey(entry.ref), entry]),
    ));
    const calculationIndex = (calculations ??= new Map(
      run.inputs.flatMap(({ ref, calculation }) =>
        calculation === undefined ? [] : [[ref.id, calculation] as const],
      ),
    ));
    function retain(id: string) {
      if (visited.has(id)) return;
      visited.add(id);
      const calculation = calculationIndex.get(id)!;
      if (calculation.taskId !== task.taskId) return;
      if (attempts.has(calculation.attempt)) retained.add(id);
      else if (calculation.attempt !== current) return;
      for (const dependency of calculation.dependencies) retain(dependency);
    }
    const reportAttempt = task.status === "running" ? predecessors[0]! : latest;
    for (const ref of reportAttempt.outputRefs)
      for (const id of artifactIndex.get(artifactKey(ref))!.dependencies
        .calculationIds)
        retain(id);
  }
  return retained;
}

export function referenceContext(run: ResearchRun): RunReferenceContext {
  const tasks = new Map(run.tasks.map((task) => [task.taskId, task]));
  let retained: ReadonlySet<string> | undefined;
  return {
    runId: run.runId,
    scope: run.scope,
    evidence: run.evidence,
    artifacts: run.artifacts,
    outputRefs: run.tasks.flatMap((task) => task.outputRefs),
    inputCatalog: { versions: run.versions, inputs: run.inputs },
    continuedCalculationIds: () => (retained ??= continuedCalculationIds(run)),
    continuedAttempts(taskId, number) {
      const task = tasks.get(taskId)!;
      return continuedAttempts(task, task.attempts[number - 1]!).map(
        ({ number }) => number,
      );
    },
    attempt(taskId, number) {
      const task = tasks.get(taskId)!;
      const attempt = task.attempts[number - 1]!;
      return {
        current: isCurrentAttempt(task, number),
        failed: attempt.status === "failed",
        inputRefs: attempt.inputRefs,
      };
    },
  };
}
