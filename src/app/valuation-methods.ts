import catalogue from "../valuation/methods.json" with { type: "json" };
export { VALUATION_METHODS_INPUT } from "../contracts/valuation.js";
import type { ResearchScope } from "../contracts/data.js";
import type { TaskDefinition } from "../contracts/workflow.js";
import type { CollectionPacket } from "../contracts/collection.js";
import { decisionPolicy } from "../valuation/rating-policy.js";
import { VALUATION_ENGINE_VERSION } from "../contracts/valuation.js";
import { researchTool } from "../host/tool-protocol/errors.js";
import { valuationMethodDetail } from "../tools/valuation.js";
import {
  object,
  objectSchema,
  opaqueObjectSchema,
  resultOutput,
  text,
} from "../host/tool-protocol/parameters.js";

export const VALUATION_METHODS = catalogue;
export type ValuationMethods = typeof catalogue;

export function usesValuationMethods(task: TaskDefinition): boolean {
  return (
    task.valuation !== undefined ||
    (task.executor.kind === "role" &&
      task.executor.role === "discussion" &&
      ["bull", "bear", "risk", "risk.valuation"].includes(
        task.executor.specialty,
      ))
  );
}

export { savedValuationMethods as readValuationMethods } from "../services/valuation/records.js";

/** Project the analyst's operating-data view while retaining original row indices. */
export function operatingCollection<T extends CollectionPacket>(
  packets: readonly T[],
): T[] {
  return packets.flatMap((packet) => {
    const shareHistory = packet.id === "valuation.history";
    if (!shareHistory && packet.id !== "financial.metrics") return [packet];
    const { envelope } = packet;
    const { data } = envelope;
    const columns = Object.fromEntries(
      Object.entries(data.columns).filter(([field]) =>
        shareHistory
          ? field === "TOTAL_SHARES" || field === "FREE_SHARES_A"
          : !field.startsWith("HISTORY_"),
      ),
    );
    if (Object.keys(columns).length === 0) return [];
    const attributes = { ...data.attributes };
    delete attributes.valuationHistoryWindowStart;
    delete attributes.valuationHistoryWindowEnd;
    const rows = data.rows.map((row) => ({
      ...row,
      values: Object.fromEntries(
        Object.entries(row.values).filter(([field]) =>
          Object.hasOwn(columns, field),
        ),
      ),
    }));
    return [
      {
        ...packet,
        envelope: { ...envelope, data: { ...data, columns, rows, attributes } },
      },
    ];
  });
}

/** Supply the latest derived observations, retaining full history in the snapshot. */
export function financialMetricContext(packets: readonly CollectionPacket[]) {
  const packet = packets.find(({ id }) => id === "financial.metrics");
  if (packet === undefined) return undefined;
  const { data } = packet.envelope;
  const latest = (historical: boolean) =>
    data.rows
      .filter((row) =>
        Object.entries(row.values).some(
          ([field, value]) =>
            field.startsWith("HISTORY_") === historical && value !== null,
        ),
      )
      .map(({ date }) => date)
      .sort()
      .at(-1);
  const dates = new Set([latest(false), latest(true)]);
  const observations = data.rows.flatMap((row, index) =>
    dates.has(row.date)
      ? [
          {
            ...row,
            index,
            values: Object.fromEntries(
              Object.entries(row.values).filter(([, value]) => value !== null),
            ),
          },
        ]
      : [],
  );
  const fields = new Set(
    observations.flatMap(({ values }) => Object.keys(values)),
  );
  return {
    table: data.table,
    currency: data.currency,
    amountUnit: "unit",
    sharesUnit: "unit",
    columns: Object.fromEntries(
      Object.entries(data.columns).filter(([field]) => fields.has(field)),
    ),
    observations,
    attributes: data.attributes,
    historicalKnowledge: packet.envelope.historicalKnowledge,
    stale: packet.envelope.stale,
  };
}

export function valuationMethodContext(
  methods: ValuationMethods,
  scope: ResearchScope,
) {
  return {
    version: methods.version,
    calculationEngineVersion: VALUATION_ENGINE_VERSION,
    reviewedAt: methods.reviewedAt,
    valuationDate: scope.date,
    targetDate: decisionPolicy(scope.date).horizonEndDate,
    methods: methods.methods.map(({ id, name }) => ({ id, name })),
  };
}

export function createValuationMethodTool(methods: ValuationMethods) {
  return researchTool({
    name: "stock_read_valuation_method",
    description:
      "Read a method's formulas, conventions, calculationInputSchema, applicability and references before calculating. Use methodId=null for the method-selection guide by business type and development stage.",
    parameters: objectSchema({
      methodId: {
        oneOf: [
          { type: "string", enum: methods.methods.map(({ id }) => id) },
          { type: "null" },
        ],
      },
    }),
    output: resultOutput(opaqueObjectSchema),
    async execute(value, exec) {
      exec.signal.throwIfAborted();
      const input = object(value, ["methodId"]);
      if (input.methodId === null)
        return structuredClone({
          version: methods.version,
          selectionBasis: methods.selectionBasis,
          stageGuidance: methods.stageGuidance,
          typeOverlays: methods.typeOverlays.map(
            ({ feature, methodIds, constraint }) => ({
              feature,
              methodIds,
              constraint,
            }),
          ),
        });
      const methodId = text(input.methodId, "methodId");
      return valuationMethodDetail(methods, methodId);
    },
  });
}
