import type { OperatingForecast } from "../../contracts/agent-reports.js";
import { ResearchError } from "../../contracts/errors.js";
import type { EvidenceData } from "../../contracts/query.js";
import type {
  RunReader,
  RunReferenceContext,
} from "../../contracts/run-access.js";
import type { TaskOperation } from "../../contracts/runs.js";
import type { RegisteredEvidenceRecord } from "../../contracts/task-data.js";
import { parseLocalDate } from "../../contracts/time.js";
import { comparableOperatingPeriod } from "../../contracts/operating-period.js";
import { EvidenceTimeError, verifyEvidence } from "../../evidence/checks.js";
import { numberField } from "../../evidence/fields.js";

function invalid(detail: string): never {
  throw new ResearchError("INVALID_INPUT", `operatingForecasts: ${detail}`);
}

function verifyObservation(
  scope: RunReferenceContext["scope"],
  evidence: RegisteredEvidenceRecord<EvidenceData>,
  evidenceId: string,
  runId: string,
  rowIndex: number,
  field: string,
) {
  const selector = `/data/rows/${rowIndex}/values/${field.replaceAll("~", "~0").replaceAll("/", "~1")}`;
  const { envelope, snapshotAt } = evidence;
  try {
    verifyEvidence(
      scope,
      envelope,
      { runId, evidenceId, selector },
      numberField(envelope, selector),
      [],
      snapshotAt,
    );
  } catch (error) {
    if (!(error instanceof EvidenceTimeError)) throw error;
    return error.message;
  }
  return null;
}

export function validateOperatingForecasts(
  runs: Pick<RunReader, "readEvidence">,
  context: RunReferenceContext,
  operation: TaskOperation,
  entries: readonly OperatingForecast[],
  limitations: readonly string[],
): void {
  const attempts = new Set([
    operation.attempt,
    ...context.continuedAttempts(operation.taskId, operation.attempt),
  ]);
  const tables = context.evidence.filter(
    ({ taskId, attempt, callId }) =>
      taskId === operation.taskId &&
      attempts.has(attempt) &&
      callId.startsWith("collection:financial."),
  );
  if (entries.length === 0) {
    if (limitations.length === 0)
      invalid(
        "Explain in handoff.limitations why an operating forecast is unavailable.",
      );
    const hasBaseline = tables.some(({ evidenceId }) => {
      const evidence = runs.readEvidence<EvidenceData>({
        runId: operation.runId,
        evidenceId,
      });
      const data = evidence.envelope.data;
      return (
        "table" in data &&
        evidence.envelope.dataset === "fundamentals" &&
        data.rows.some(
          (row, index) =>
            row.date <= context.scope.date &&
            Object.entries(row.values).some(
              ([field, value]) =>
                value !== null &&
                !field.startsWith("HISTORY_") &&
                !data.columns[field]?.price &&
                verifyObservation(
                  context.scope,
                  evidence,
                  evidenceId,
                  operation.runId,
                  index,
                  field,
                ) === null,
            ),
        )
      );
    });
    if (hasBaseline)
      invalid(
        "Include at least one forecast with a comparable observed baseline.",
      );
    return;
  }
  const seen = new Set<string>();
  for (const { unit, baseline, forecast } of entries) {
    const start = parseLocalDate(baseline.periodEnd);
    const end = parseLocalDate(forecast.periodEnd);
    if (start > context.scope.date || end <= context.scope.date)
      invalid(
        "Use a baseline period ending by the research date and a forecast period ending after it.",
      );
    if (
      forecast.expectedDisclosureDate !== null &&
      parseLocalDate(forecast.expectedDisclosureDate) < end
    )
      invalid("Expected disclosure cannot precede the forecast period end.");
    if (
      !Number.isFinite(forecast.low) ||
      !Number.isFinite(forecast.high) ||
      forecast.low > forecast.high
    )
      invalid("Forecast bounds must form a finite ordered interval.");
    if (forecast.periodStart !== undefined)
      parseLocalDate(forecast.periodStart);
    const key = JSON.stringify([
      baseline.table,
      baseline.field,
      forecast.periodStart,
      end,
    ]);
    if (seen.has(key)) invalid("Submit one forecast per metric and period.");
    seen.add(key);
    if (
      !baseline.table.startsWith("financial.") ||
      baseline.field.startsWith("HISTORY_")
    )
      invalid("Select a baseline field from a fixed operating table.");
    const registered = tables.find(
      ({ callId }) => callId === `collection:${baseline.table}`,
    );
    if (registered === undefined)
      invalid(`Unknown operating table ${baseline.table}.`);
    const ref = { runId: operation.runId, evidenceId: registered.evidenceId };
    const evidence = runs.readEvidence<EvidenceData>(ref);
    const { envelope } = evidence;
    const table = envelope.data;
    if (!("table" in table) || envelope.dataset !== "fundamentals")
      invalid("The selected evidence is not a fundamentals table.");
    if (!Number.isSafeInteger(baseline.rowIndex) || baseline.rowIndex < 0)
      invalid("Baseline rowIndex must be a nonnegative integer.");
    const row = table.rows[baseline.rowIndex];
    const column = table.columns[baseline.field];
    if (
      row === undefined ||
      column === undefined ||
      column.price ||
      column.unit !== unit ||
      row.date !== start ||
      (row.publishedDate ?? null) !== baseline.publishedDate ||
      row.availableAt !== baseline.availableAt ||
      row.values[baseline.field] !== baseline.value
    )
      invalid(
        "Baseline row, unit, observation date, availability and value must match the saved operating table.",
      );
    if (!comparableOperatingPeriod(table.basis, row, forecast.periodStart, end))
      invalid(
        "Use a comparable reporting period. Specify periodStart only for source_reported_period and derived_period_metrics, and match the same year-to-date endpoint for cumulative tables.",
      );
    const timingGap = verifyObservation(
      context.scope,
      evidence,
      ref.evidenceId,
      ref.runId,
      baseline.rowIndex,
      baseline.field,
    );
    if (timingGap !== null) invalid(timingGap);
  }
}
