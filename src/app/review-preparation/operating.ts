import type { OperatingForecast } from "../../contracts/agent-reports.js";
import type {
  CollectedTableData,
  CollectionSnapshot,
} from "../../contracts/collection.js";
import type { ResearchScope } from "../../contracts/data.js";
import { valueText } from "../../report/render.js";

export function compareOperatingForecasts(
  forecasts: readonly OperatingForecast[],
  original: readonly CollectedTableData[],
  actuals: CollectionSnapshot | null,
  scope: ResearchScope,
) {
  return forecasts.map((forecast) => {
    const { baseline, metric, unit } = forecast;
    const { periodEnd, expectedDisclosureDate, low, high } = forecast.forecast;
    const priorTable = original.find(({ table }) => table === baseline.table);
    const priorRow = priorTable?.rows[baseline.rowIndex];
    const packet = actuals?.packets.find(({ id }) => id === baseline.table);
    const data = packet?.envelope.data;
    const actual = data?.rows.find(({ date }) => date === periodEnd);
    const value = actual?.values[baseline.field];
    const comparableBasis =
      priorTable !== undefined &&
      priorRow?.date === baseline.periodEnd &&
      data?.basis === priorTable.basis &&
      data?.columns[baseline.field]?.unit === unit &&
      (data?.basis !== "year_to_date" ||
        periodEnd.slice(5) === baseline.periodEnd.slice(5));
    const available =
      actual?.complete === true &&
      actual.asOf <= scope.cutoff &&
      (actual.availableAt === null
        ? actual.publishedDate != null && actual.publishedDate < scope.date
        : actual.availableAt <= scope.cutoff);
    const context = {
      metric,
      unit,
      periodEnd,
      low,
      high,
      baseline: baseline.value,
      table: baseline.table,
      field: baseline.field,
    };
    if (
      packet !== undefined &&
      comparableBasis &&
      available &&
      typeof value === "number"
    )
      return {
        ...context,
        status: "observed" as const,
        actual: value,
        forecastError: Math.max(low - value, value - high, 0),
        baselineError: Math.abs(value - baseline.value),
        availableAt: actual.availableAt,
        publishedDate: actual.publishedDate ?? null,
        source: packet.envelope.source.provider,
        retrievedAt: packet.envelope.retrievedAt,
        historicalKnowledge: packet.envelope.historicalKnowledge,
      };
    const pending =
      periodEnd >= scope.date ||
      (expectedDisclosureDate !== null && expectedDisclosureDate >= scope.date);
    return {
      ...context,
      status: pending ? ("pending" as const) : ("unavailable" as const),
      expectedDisclosureDate,
      reason: pending
        ? "截至复盘日，预测期间或预计披露时间尚未届满。"
        : actual === undefined
          ? "快照缺少该报告期的观测。"
          : !comparableBasis
            ? "快照缺少同口径、同单位的观测。"
            : "快照缺少数值或无法确认该观测在复盘截止前已披露。",
    };
  });
}

export type OperatingComparison = ReturnType<
  typeof compareOperatingForecasts
>[number];

export function renderOperatingComparisons(
  comparisons: readonly OperatingComparison[],
): string {
  if (comparisons.length === 0) return "";
  return [
    "## 经营预测复核",
    "",
    ...comparisons.map((comparison) => {
      const { metric, periodEnd, low, high, unit, baseline, table, field } =
        comparison;
      const range =
        low === high
          ? valueText(low, unit)
          : `${valueText(low, unit)}至${valueText(high, unit)}`;
      const premise = `- ${metric}（${periodEnd}，${table}/${field}）原预测 ${range}，沿用可比观测为 ${valueText(baseline, unit)}。`;
      if (comparison.status !== "observed")
        return `${premise} ${comparison.status === "pending" ? "待披露" : "实际值不可用"}。${comparison.reason}${comparison.expectedDisclosureDate === null ? "" : `预计披露日为 ${comparison.expectedDisclosureDate}。`}`;
      const actual = `实际值 ${valueText(comparison.actual, unit)}，沿用原观测的误差为 ${valueText(comparison.baselineError, unit)}。来源为 ${comparison.source}，采集于 ${comparison.retrievedAt}。${comparison.historicalKnowledge === "unverified" ? "源站历史修订口径未验证。" : ""}`;
      if (low === high)
        return `${premise} ${actual} 点预测误差为 ${valueText(comparison.forecastError, unit)}。`;
      return `${premise} ${actual} ${comparison.forecastError === 0 ? "预测区间覆盖实际值。" : `距预测区间 ${valueText(comparison.forecastError, unit)}。`}`;
    }),
  ].join("\n");
}
