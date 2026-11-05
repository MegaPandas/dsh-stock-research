import type { RunReader } from "../contracts/run-access.js";
import type { AttemptTarget } from "../contracts/runs.js";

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
