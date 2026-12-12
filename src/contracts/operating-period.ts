import type { CollectionRow } from "./collection.js";

const DAY_MS = 86_400_000;

export function reportingPeriod(start: string, end: string) {
  const days = (Date.parse(end) - Date.parse(start)) / DAY_MS + 1;
  if (days >= 70 && days <= 110) return "quarter";
  if (days >= 330 && days <= 380) return "year";
  return "other";
}

export function usesPeriodStart(basis: string | undefined): boolean {
  return (
    basis === "source_reported_period" || basis === "derived_period_metrics"
  );
}

export function comparableOperatingPeriod(
  basis: string | undefined,
  baseline: CollectionRow,
  periodStart: string | undefined,
  periodEnd: string,
): boolean {
  if (!usesPeriodStart(basis))
    return (
      periodStart === undefined &&
      (basis !== "year_to_date" ||
        baseline.date.slice(5) === periodEnd.slice(5))
    );
  if (!baseline.periodStart || !periodStart || periodStart > periodEnd)
    return false;
  const prior = reportingPeriod(baseline.periodStart, baseline.date);
  if (prior !== "other")
    return reportingPeriod(periodStart, periodEnd) === prior;
  if (baseline.periodStart === baseline.date) return periodStart === periodEnd;
  // Other cumulative periods must retain both fiscal boundaries.
  return (
    baseline.periodStart.slice(5) === periodStart.slice(5) &&
    baseline.date.slice(5) === periodEnd.slice(5) &&
    Number(baseline.date.slice(0, 4)) -
      Number(baseline.periodStart.slice(0, 4)) ===
      Number(periodEnd.slice(0, 4)) - Number(periodStart.slice(0, 4))
  );
}
