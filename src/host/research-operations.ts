import type {
  ArtifactCommitResult,
  CancelTaskInput,
  CancelTaskResult,
  RedoTaskResult,
} from "../contracts/runs.js";
import type { DecisionService } from "../services/decisions.js";
import type { DigestService } from "../services/digest/index.js";
import type { CollectionRunService } from "../services/collection-run/index.js";
import type { ExecutionControl } from "../services/execution-control.js";
import type { BoundCaller } from "./bindings.js";
import type {
  DispatchBridge,
  DispatchResult,
  StageDispatchResult,
} from "./dispatch/index.js";

export interface ResearchTaskRequest {
  runId: string;
  taskId: string;
  requestId: string;
}
export interface ResearchStageRequest {
  runId: string;
  stageId: string;
  requestId: string;
}
export interface ResearchFollowupRequest extends ResearchTaskRequest {
  message: string;
  resumeSearch: boolean;
}
export interface ResearchRedoRequest extends ResearchTaskRequest {
  reason: string | null;
  instruction?: string | null;
}
export type ResearchCancelRequest = ResearchTaskRequest & CancelTaskInput;

export interface DispatchOperations {
  dispatchTask(
    request: ResearchTaskRequest,
    caller: BoundCaller,
    signal: AbortSignal,
    background?: boolean,
  ): Promise<DispatchResult>;
  dispatchStage(
    request: ResearchStageRequest,
    caller: BoundCaller,
    signal: AbortSignal,
    background?: boolean,
  ): Promise<StageDispatchResult>;
  followupTask(
    request: ResearchFollowupRequest,
    caller: BoundCaller,
    signal: AbortSignal,
    background?: boolean,
  ): Promise<DispatchResult>;
  redoTask(
    request: ResearchRedoRequest,
    caller: BoundCaller,
    signal: AbortSignal,
  ): Promise<RedoTaskResult>;
  cancelTask(
    request: ResearchCancelRequest,
    caller: BoundCaller,
    signal: AbortSignal,
  ): Promise<CancelTaskResult>;
}
export interface ServiceTaskOperations {
  makeDigest(
    request: ResearchTaskRequest,
    caller: BoundCaller,
    signal: AbortSignal,
  ): Promise<ArtifactCommitResult>;
  decide(
    request: ResearchTaskRequest,
    caller: BoundCaller,
    signal: AbortSignal,
  ): Promise<ArtifactCommitResult>;
}
export type ResearchOperations = DispatchOperations &
  ServiceTaskOperations &
  CollectionTaskOperations;
export interface CollectionTaskOperations {
  collectTask(
    request: ResearchTaskRequest,
    caller: BoundCaller,
    signal: AbortSignal,
  ): Promise<ArtifactCommitResult>;
}

/** Requests and run permissions are established by the calling entry point. */
export function createDispatchOperations(
  bridge: Pick<DispatchBridge, "dispatch" | "dispatchStage" | "followup">,
  control: Pick<ExecutionControl, "redo" | "cancelTask">,
): DispatchOperations {
  return {
    dispatchTask(request, caller, signal, background = false) {
      return bridge.dispatch(
        caller.agent,
        request.runId,
        request.taskId,
        request.requestId,
        signal,
        background,
      );
    },
    dispatchStage(request, caller, signal, background = false) {
      return bridge.dispatchStage(
        caller.agent,
        request.runId,
        request.stageId,
        request.requestId,
        signal,
        background,
      );
    },
    followupTask(request, caller, signal, background = false) {
      return bridge.followup(
        caller.agent,
        request.runId,
        request.taskId,
        request.message,
        request.requestId,
        request.resumeSearch,
        signal,
        background,
      );
    },
    redoTask(request, caller, signal) {
      signal.throwIfAborted();
      return control.redo(
        { runId: request.runId, identity: caller.agent.id },
        request.taskId,
        request.requestId,
        request.reason,
        request.instruction ?? null,
      );
    },
    cancelTask(request, caller, signal) {
      signal.throwIfAborted();
      return control.cancelTask(
        { runId: request.runId, identity: caller.agent.id },
        {
          taskId: request.taskId,
          expectedAttempt: request.expectedAttempt,
          reason: request.reason,
        },
        request.requestId,
      );
    },
  };
}

export function createServiceTaskOperations(
  digests: Pick<DigestService, "makeDigest">,
  decisions: Pick<DecisionService, "decide">,
  control: Pick<ExecutionControl, "admit">,
): ServiceTaskOperations {
  return {
    makeDigest(request, caller, signal) {
      return control.admit(request.runId, request.taskId, signal, () =>
        digests.makeDigest(
          { runId: request.runId, identity: caller.agent.id },
          request.taskId,
          request.requestId,
          signal,
        ),
      );
    },
    async decide(request, caller, signal) {
      return decisions.decide(
        { runId: request.runId, identity: caller.agent.id },
        request.taskId,
        request.requestId,
        signal,
      );
    },
  };
}

export function createCollectionTaskOperations(
  collections: Pick<CollectionRunService, "collect">,
  control: Pick<ExecutionControl, "admit">,
): CollectionTaskOperations {
  return {
    collectTask(request, caller, signal) {
      return control.admit(request.runId, request.taskId, signal, () =>
        collections.collect(
          { runId: request.runId, identity: caller.agent.id },
          request.taskId,
          request.requestId,
          signal,
        ),
      );
    },
  };
}
