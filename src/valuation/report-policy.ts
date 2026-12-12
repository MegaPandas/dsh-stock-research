import type {
  AgentReport,
  ValuationRecord,
} from "../contracts/agent-reports.js";
import type { ResearchScope } from "../contracts/data.js";
import { ResearchError } from "../contracts/errors.js";
import { decisionPolicy } from "./rating-policy.js";
import { parseLocalDate } from "../contracts/time.js";
import type { TaskDefinition } from "../contracts/workflow.js";

function invalid(detail: string): never {
  throw new ResearchError("INVALID_INPUT", `valuation: ${detail}`);
}

/** Business constraints for valuation dates, value objects and required sections. */
export function validateValuationRecord(record: ValuationRecord): void {
  parseLocalDate(record.valuationDate);
  parseLocalDate(record.targetDate);
  if (record.methods.length === 0)
    invalid(
      "Select at least one method and record its suitability or missing inputs.",
    );
  for (const method of record.methods) {
    const range = method.valueRange;
    if (range === null) {
      if (
        method.limitations.length === 0 &&
        !method.calculations.some(({ diagnostics }) => diagnostics.length > 0)
      )
        invalid(
          `${method.methodId} requires a limitation explaining the unavailable value range.`,
        );
      continue;
    }
    if (
      !Number.isFinite(range.low) ||
      !Number.isFinite(range.high) ||
      range.low > range.high
    )
      invalid(`${method.methodId} requires a finite ordered value range.`);
    if (
      !method.calculations.some(
        ({ inputs, steps }) => inputs.length > 0 && steps.length > 0,
      )
    )
      invalid(
        `${method.methodId} requires inputs with provenance and calculation steps for a numeric range.`,
      );
  }
}

export function validateRoleValuation(
  report: AgentReport,
  requirement: TaskDefinition["valuation"],
  scope: ResearchScope,
  methodIds: readonly string[],
): void {
  const decision =
    requirement === "decision" || requirement === "pricing"
      ? (report as AgentReport<"decision_draft" | "pricing">).content
      : undefined;
  if (decision?.targetPrice === null && !decision.targetPriceLimitation?.trim())
    invalid(
      "A decision requires a six-month target price or targetPriceLimitation identifying the missing input and what would allow pricing.",
    );
  if (!("valuation" in report.content) || report.content.valuation == null) {
    if (requirement !== undefined && decision?.targetPrice !== null)
      invalid(
        "Write the valuation section with calculated results, assumptions and method limitations.",
      );
    return;
  }
  const record = report.content.valuation;
  if (record.currency !== scope.security.currency)
    invalid("Valuation currency must match the research security.");
  if (
    record.valuationDate !== scope.date ||
    record.targetDate !== decisionPolicy(scope.date).horizonEndDate
  )
    invalid(
      "Use the research date and six-month target date supplied in context.valuationMethods.",
    );
  for (const method of record.methods) {
    if (!methodIds.includes(method.methodId))
      invalid(
        `Unknown method ${method.methodId} in this run's recorded catalogue.`,
      );
    if (method.valueRange !== null) {
      const unit = `${scope.security.currency}/share`;
      if (method.valueRange.unit !== unit)
        invalid(`${method.methodId} must use ${unit}.`);
      if (method.valueRange.low < 0)
        invalid("Common-share price ranges must be nonnegative.");
    }
  }
  if (decision?.targetPrice != null) {
    if (record.targetPriceBasis === null)
      invalid(
        "Explain the target-price scenario and the relationship between valuation-date value and target-date price in targetPriceBasis.",
      );
    if (!record.methods.some(({ valueRange }) => valueRange !== null))
      invalid("Include at least one calculated research-date value range.");
  }
}
