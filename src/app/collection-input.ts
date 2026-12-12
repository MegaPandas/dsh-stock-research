import z from "@deepseek-ai/schemastery";
import type {
  CollectionPacket,
  CollectionSnapshot,
} from "../contracts/collection.js";
import type { DataEnvelope, ISOTime } from "../contracts/data.js";
import { ResearchError } from "../contracts/errors.js";
import type { EvidenceData } from "../contracts/query.js";
import type { ReplayEvidenceSource } from "../contracts/replay.js";
import type { TaskOperation } from "../contracts/runs.js";
import type { RunCommands, RunReader } from "../contracts/run-access.js";
import { extractCandidates } from "../services/candidates.js";
import { collectionSummary } from "../services/collection/view.js";
import { readQuickSnapshots } from "./quick-snapshots.js";
import { COLLECTION_INPUT } from "./collection-snapshot.js";
import { collectionNodeForTable } from "../contracts/collection-node.js";
import { ANALYST_COLLECTION_NODES } from "./plan/protocol.js";

const text = z.string().pattern(/\S/).required();
const schema = z
  .object({
    schemaVersion: z.const(1).required(),
    scope: z.any().required(),
    packets: z
      .array(z.object({ id: text, envelope: z.any().required() }).required())
      .required(),
    failures: z
      .array(
        z
          .object({ id: text, provider: text, code: text, detail: text })
          .required(),
      )
      .required(),
  })
  .required();

export function readCollection(
  runs: Pick<RunReader, "inputCatalog" | "readInput">,
  runId: string,
  nodes: readonly CollectionSnapshot[] = [],
): CollectionSnapshot | null {
  const saved = runs
    .inputCatalog(runId)
    .inputs.filter((input) => input.name === COLLECTION_INPUT);
  if (saved.length === 0) return null;
  if (saved.length !== 1)
    throw new ResearchError(
      "STORAGE_FAILED",
      "Duplicate deterministic collection inputs.",
    );
  const value = runs.readInput<unknown>(runId, saved[0]!.ref);
  if (
    typeof value === "object" &&
    value !== null &&
    "schemaVersion" in value &&
    value.schemaVersion !== 1
  )
    throw new ResearchError(
      "VERSION_UNAVAILABLE",
      "The collection snapshot version is unavailable.",
    );
  try {
    z.resolve(value, schema, {});
    const base = value as CollectionSnapshot;
    return nodes.length === 0
      ? base
      : {
          schemaVersion: 1,
          scope: base.scope,
          ...(base.capturedAt === undefined
            ? {}
            : { capturedAt: base.capturedAt }),
          packets: [
            ...base.packets,
            ...nodes.flatMap(({ packets }) => packets),
          ],
          failures: [
            ...base.failures,
            ...nodes.flatMap(({ failures }) => failures),
          ],
        };
  } catch (cause) {
    throw new ResearchError(
      "STORAGE_FAILED",
      "Invalid deterministic collection snapshot.",
      { cause },
    );
  }
}

function belongsToTask(
  taskId: string,
  dataset: DataEnvelope<unknown>["dataset"],
  id: string,
): boolean {
  if (dataset !== "market" && dataset !== "fundamentals" && dataset !== "macro")
    return false;
  const node = collectionNodeForTable(id, dataset);
  const assigned = ANALYST_COLLECTION_NODES[taskId];
  return node === assigned || (node === "required" && assigned === "market");
}

/** Register prepared inputs before the role starts; no query or network capability is exposed. */
export function registerCollectionSources(
  runs: Pick<
    RunReader,
    | "inputCatalog"
    | "readInput"
    | "view"
    | "replaySnapshot"
    | "referenceContext"
    | "readEvidence"
  > &
    Pick<RunCommands, "evidenceForCall" | "recordEvidence" | "replayEvidence">,
  operation: TaskOperation,
  snapshot: CollectionSnapshot | null,
  captureTimes: ReadonlyMap<string, ISOTime> = new Map(),
) {
  const packets: {
    id: string;
    envelope: DataEnvelope<EvidenceData>;
    parameters: Record<string, unknown>;
  }[] =
    snapshot === null
      ? readQuickSnapshots(runs, operation.runId)
          .filter((item) => item.taskId === operation.taskId)
          .map((item, index) => ({
            id: `saved.${index}`,
            envelope: item.envelope,
            parameters: item.request.parameters,
          }))
      : snapshot.packets
          .filter((packet) =>
            belongsToTask(operation.taskId, packet.envelope.dataset, packet.id),
          )
          .map((packet) => ({
            ...packet,
            parameters: { table: packet.id, collectionVersion: 1 },
          }));
  if (!packets.length) return [];
  const scope = runs.view(operation).scope;
  const replay =
    snapshot === null ? null : runs.replaySnapshot(operation.runId);
  const originalTask = replay?.tasks.find(
    (task) => task.taskId === operation.taskId,
  );
  const originalEvidence =
    replay === null ? [] : runs.referenceContext(replay.sourceRunId).evidence;
  return packets.map((packet) => {
    const envelope = structuredClone(packet.envelope);
    envelope.cutoff = scope.cutoff;
    envelope.ageMs = Date.parse(scope.cutoff) - Date.parse(envelope.asOf);
    const query = {
      dataset: envelope.dataset,
      provider: envelope.source.provider,
      parameters: packet.parameters,
    };
    const callId = `collection:${packet.id}`;
    const snapshotAt = captureTimes.get(packet.id) ?? snapshot?.capturedAt;
    let source: ReplayEvidenceSource | null = null;
    if (replay !== null) {
      const selected = originalEvidence.filter(
        (entry) =>
          entry.taskId === operation.taskId &&
          entry.attempt === originalTask?.attempt &&
          entry.callId === callId,
      );
      if (selected.length !== 1)
        throw new ResearchError(
          "DATA_INSUFFICIENT",
          `The original task ${operation.taskId} has no unique saved collection input for ${packet.id}.`,
        );
      source = {
        runId: replay.sourceRunId,
        evidenceId: selected[0]!.evidenceId,
      };
    }
    const existing = runs.evidenceForCall(operation, query, callId, source);
    const sourceRef =
      existing.sourceRef ??
      (existing.lineage === null
        ? runs.recordEvidence(
            operation,
            query,
            {
              envelope,
              candidates: extractCandidates(envelope),
              ...(snapshotAt === undefined ? {} : { snapshotAt }),
            },
            callId,
          )
        : runs.replayEvidence(operation, query, callId, source));
    const saved = runs.readEvidence<EvidenceData>(sourceRef);
    const { data } = saved.envelope;
    const capture = snapshotAt === undefined ? {} : { capturedAt: snapshotAt };
    const summary =
      "table" in data
        ? {
            ...collectionSummary(packet.id, { ...saved.envelope, data }),
            ...capture,
          }
        : {
            id: packet.id,
            dataset: saved.envelope.dataset,
            ...capture,
            recordCount:
              "bars" in data
                ? data.bars.length
                : "observations" in data
                  ? data.observations.length
                  : 0,
            quality: {
              stale: saved.envelope.stale,
              historicalKnowledge: saved.envelope.historicalKnowledge,
            },
          };
    return { sourceRef, saved, summary };
  });
}

export function collectionDirectory(packets: readonly CollectionPacket[]) {
  return packets.map(({ id, envelope }) => collectionSummary(id, envelope));
}
