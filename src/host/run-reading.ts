import type { ArtifactVersion } from "../contracts/artifacts.js";
import type { ArtifactRef } from "../contracts/data.js";
import type { RunReader } from "../contracts/run-access.js";
import type { RunView } from "../contracts/runs.js";
import {
  authorizeRun,
  type ResearchCaller,
  type SessionBindings,
} from "./bindings.js";

export interface RunReadOperations {
  readRun(runId: string, caller: ResearchCaller): RunView;
  readRunWithReports(
    runId: string,
    caller: ResearchCaller,
  ): ReturnType<RunReader["readRunWithReports"]>;
  readArtifact(ref: ArtifactRef, caller: ResearchCaller): ArtifactVersion;
}

export function createRunReadOperations(
  runs: Pick<RunReader, "readRunView" | "readRunWithReports" | "readArtifact">,
  bindings: SessionBindings,
): RunReadOperations {
  return {
    readRun(runId, caller) {
      caller.signal.throwIfAborted();
      const bound = bindings.require(caller.agent);
      authorizeRun(bound.binding, runId);
      return runs.readRunView(runId);
    },
    readRunWithReports(runId, caller) {
      caller.signal.throwIfAborted();
      const bound = bindings.require(caller.agent);
      authorizeRun(bound.binding, runId);
      return runs.readRunWithReports(runId);
    },
    readArtifact(ref, caller) {
      caller.signal.throwIfAborted();
      const bound = bindings.require(caller.agent);
      authorizeRun(bound.binding, ref.runId);
      return runs.readArtifact(ref);
    },
  };
}
