import { isDeepStrictEqual } from "node:util";
import type {
  AgentReport,
  ValuationRecord,
  ValuationSelection,
} from "../../contracts/agent-reports.js";
import type { DecisionProposal } from "../../contracts/artifact-payloads.js";
import type { NumericClaim } from "../../contracts/artifacts.js";
import type { ResearchScope } from "../../contracts/data.js";
import { ResearchError } from "../../contracts/errors.js";
import { decisionPolicy } from "../../valuation/rating-policy.js";
import type { ValuationCalculation } from "../../contracts/valuation.js";
import type { TaskDefinition } from "../../contracts/workflow.js";
import type { ValuationReader } from "./records.js";
import { validateRoleValuation } from "../../valuation/report-policy.js";
import { valuationCalculationSnapshot } from "../../valuation/report-snapshot.js";

type CalculationReader = Pick<ValuationReader, "scope" | "read">;

function invalid(message: string): never {
  throw new ResearchError("INVALID_INPUT", `valuation: ${message}`);
}

function materializeMethod(
  scope: ResearchScope,
  read: (id: string) => ValuationCalculation,
  selection: ValuationSelection["methods"][number],
): ValuationRecord["methods"][number] {
  const records = selection.calculationIds.map((id) => {
    const record = read(id);
    if (
      record.request.methodId !== selection.methodId ||
      record.request.purpose !== "valuation" ||
      record.valueDate !== scope.date
    )
      invalid(
        "Valuation methods must reference matching research-date calculations.",
      );
    return record;
  });
  const values = records
    .flatMap(({ result }) => result.perShareValues)
    .filter((value) => value >= 0);
  if (records.length === 0 && selection.limitations.length === 0)
    invalid("Explain missing inputs when a method has no calculation.");
  return {
    methodId: selection.methodId,
    suitability: selection.suitability,
    calculations: records.map(valuationCalculationSnapshot),
    valueRange:
      values.length === 0
        ? null
        : {
            low: Math.min(...values),
            high: Math.max(...values),
            unit: `${scope.security.currency}/share`,
          },
    limitations: [...selection.limitations],
  };
}

export function materializeValuation(
  calculations: CalculationReader,
  selection: ValuationSelection,
): ValuationRecord {
  const { scope, read } = calculations;
  return {
    companyProfile: selection.companyProfile,
    currency: scope.security.currency,
    valuationDate: scope.date,
    targetDate: decisionPolicy(scope.date).horizonEndDate,
    methods: selection.methods.map((method) =>
      materializeMethod(scope, read, method),
    ),
    targetPriceBasis: selection.targetPriceBasis,
  };
}

export function materializeTargetPrice(
  calculations: CalculationReader,
  calculationId: string,
): NonNullable<AgentReport<"decision_draft">["content"]["targetPrice"]> {
  const { scope, read } = calculations;
  return targetPrice(scope, read(calculationId));
}

function targetPrice(
  scope: ResearchScope,
  record: ValuationCalculation,
): NonNullable<AgentReport<"decision_draft">["content"]["targetPrice"]> {
  if (
    record.request.purpose !== "target_price" ||
    record.valueDate !== decisionPolicy(scope.date).horizonEndDate ||
    record.result.perShareValues.length !== 1 ||
    record.result.perShareValues[0]! < 0
  )
    invalid(
      "A target price requires one nonnegative target-date calculated per-share value. A negative equity residual supports solvency analysis; calculate an applicable common-share pricing scenario for the target price.",
    );
  const { request, result } = record;
  const value = result.perShareValues[0]!;
  const sensitivities = record.sensitivities.map(
    ({ label, path, value, basis, result }) => ({
      label,
      path,
      value,
      basis,
      perShareValue: result.perShareValues[0]!,
    }),
  );
  const comparableMetric = result.steps.find(
    ({ label }) => label === "Comparable metric",
  );
  let multipleModel: NonNullable<
    AgentReport<"decision_draft">["content"]["targetPrice"]
  >["multipleModel"];
  if (
    request.methodId === "comparable_multiples" &&
    comparableMetric !== undefined
  ) {
    const slope = comparableMetric.value / result.shares;
    const intercept =
      "bridge" in request.inputs
        ? value - slope * request.inputs.multiples[0]!
        : 0;
    multipleModel = { type: request.inputs.multipleType, slope, intercept };
  }
  return {
    calculationId: record.calculationId,
    currency: record.currency,
    value,
    method: `${record.request.methodId}; engine=${record.engineVersion}`,
    assumptions: [...record.request.assumptions],
    ...(sensitivities.length === 0 ? {} : { sensitivities }),
    ...(multipleModel === undefined ? {} : { multipleModel }),
  };
}

export function validateCalculatedReport(
  calculations: ValuationReader,
  report: AgentReport,
  requirement: TaskDefinition["valuation"],
): void {
  const hasValuation =
    "valuation" in report.content && report.content.valuation != null;
  const hasTarget =
    "targetPrice" in report.content &&
    (report.content.targetPrice !== null ||
      (report.content.targetPriceScenarios?.length ?? 0) > 0);
  if (requirement === undefined && !hasValuation && !hasTarget) return;
  const { scope, read } = calculations;
  validateRoleValuation(
    report,
    requirement,
    scope,
    hasValuation ? calculations.methodIds() : [],
  );
  if ("valuation" in report.content && report.content.valuation != null) {
    const record = report.content.valuation;
    for (const method of record.methods) {
      const expected = materializeMethod(scope, read, {
        ...method,
        calculationIds: method.calculations.map(
          ({ calculationId }) => calculationId,
        ),
      });
      for (const key of ["calculations", "valueRange"] as const)
        if (!isDeepStrictEqual(method[key], expected[key]))
          invalid(
            `Stored ${method.methodId}.${key} must equal the referenced calculation results.`,
          );
    }
    if (
      requirement === "research" &&
      !record.methods.some(({ calculations }) => calculations.length > 0)
    )
      invalid(
        "This task requires at least one saved research-date valuation calculation. Read the financial statement details, select an applicable model, justify forecast assumptions and call stock_calculate_valuation before submitting.",
      );
  }
  if ("targetPrice" in report.content) {
    const { targetPrice: central, targetPriceScenarios = [] } = report.content;
    const targets = [
      ...(central === null ? [] : [central]),
      ...targetPriceScenarios.map(({ targetPrice }) => targetPrice),
    ];
    for (const target of targets) {
      if (
        target.calculationId === undefined ||
        !isDeepStrictEqual(
          target,
          targetPrice(scope, read(target.calculationId)),
        )
      )
        invalid(
          "The target price must be the immutable referenced calculation result.",
        );
    }
  }
}

export function validateCalculatedTarget(
  proposal: DecisionProposal,
  claims: NumericClaim[],
  currency: string,
): void {
  const target = (proposal.report as AgentReport<"decision_draft">).content
    .targetPrice;
  if (target === null) {
    if (proposal.targetPrice !== null)
      invalid("The decision target price must match its calculated report.");
    return;
  }
  const input = proposal.targetPrice;
  if (input === null || input.kind !== "local")
    invalid(
      "The decision target price must reference its local calculated claim.",
    );
  const claim = claims.find(({ id }) => id === input.claimId);
  if (
    claim?.kind !== "estimated" ||
    !isDeepStrictEqual(
      {
        calculationId: claim.calculationId,
        value: claim.value,
        method: claim.method,
        assumptions: claim.assumptions,
        unit: claim.unit,
      },
      {
        calculationId: target.calculationId,
        value: target.value,
        method: target.method,
        assumptions: target.assumptions,
        unit: `${currency}/share`,
      },
    )
  )
    invalid(
      "The decision target price must equal its calculated report and calculationId.",
    );
}
