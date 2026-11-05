import type { RunReferenceContext } from "../../contracts/run-access.js";
import type { ResearchRun } from "../../contracts/runs.js";

export function referenceContext(run: ResearchRun): RunReferenceContext {
  const tasks = new Map(run.tasks.map((task) => [task.taskId, task]));
  return {
    runId: run.runId,
    scope: run.scope,
    evidence: run.evidence,
    artifacts: run.artifacts,
    outputRefs: run.tasks.flatMap((task) => task.outputRefs),
    attempt(taskId, number) {
      const task = tasks.get(taskId)!;
      const attempt = task.attempts[number - 1]!;
      return {
        current:
          task.attempts.at(-1) === attempt &&
          attempt.status !== "invalidated" &&
          attempt.status !== "cancelled",
        failed: attempt.status === "failed",
        inputRefs: attempt.inputRefs,
      };
    },
  };
}
