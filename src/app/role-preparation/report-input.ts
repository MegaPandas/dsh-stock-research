import {
  agentReportSchemas,
  PRICING_SECTIONS,
  type AgentReportContent,
  calculatedReportSections,
  type AgentReportKind,
  type PricingForecastLocator,
  type ValuationSelection,
} from "../../contracts/agent-reports.js";
import type { ArtifactRef } from "../../contracts/data.js";
import { ResearchError } from "../../contracts/errors.js";
import type { ReportDraftInput } from "../../host/report-draft.js";
import type { RunReader } from "../../contracts/run-access.js";
import { createValuationReader } from "../../services/valuation/records.js";
import {
  materializeTargetPrice,
  materializeValuation,
} from "../../services/valuation/reports.js";

export function roleReportInput(
  kind: AgentReportKind,
  runs: Pick<RunReader, "referenceContext" | "inputCatalog" | "readInput">,
  runId: string,
  valuationEnabled: boolean,
  analysisSection?: "operatingForecasts" | "operatingFacts",
  reportRefs?: ReadonlyMap<string, ArtifactRef>,
  pricing?: AgentReportContent<"pricing">,
): ReportDraftInput {
  const schema = agentReportSchemas[kind];
  const sections = calculatedReportSections({
    summary: schema.properties.summary,
    ...schema.properties.content.properties,
  });
  if (!valuationEnabled) delete sections.valuation;
  if (analysisSection !== "operatingForecasts")
    delete sections.operatingForecasts;
  if (analysisSection !== "operatingFacts") delete sections.operatingFacts;
  if (pricing) for (const key of PRICING_SECTIONS) delete sections[key];
  function resolveForecast(forecast: PricingForecastLocator) {
    const artifact = reportRefs?.get(forecast.taskId);
    if (artifact === undefined)
      throw new ResearchError(
        "INVALID_INPUT",
        `pricingForecasts: ${forecast.taskId} is not a fixed input report.`,
      );
    return { ...forecast, artifact };
  }
  return {
    sections,
    ...(pricing && {
      fixedContent: Object.fromEntries(
        PRICING_SECTIONS.filter((key) => Object.hasOwn(pricing, key)).map(
          (key) => [key, pricing[key]],
        ),
      ),
    }),
    resolve(input) {
      const resolved = { ...input };
      const calculations = createValuationReader(runs, runId);
      if (input.valuation !== undefined && input.valuation !== null)
        resolved.valuation = materializeValuation(
          calculations,
          input.valuation as ValuationSelection,
        );
      if (input.targetPrice !== undefined && input.targetPrice !== null)
        resolved.targetPrice = materializeTargetPrice(
          calculations,
          (input.targetPrice as { calculationId: string }).calculationId,
        );
      if (input.targetPriceScenarios !== undefined)
        resolved.targetPriceScenarios = (
          input.targetPriceScenarios as {
            calculationId: string;
            condition: string;
            pricingForecasts?: PricingForecastLocator[];
          }[]
        ).map(({ calculationId, condition, pricingForecasts }) => ({
          condition,
          targetPrice: materializeTargetPrice(calculations, calculationId),
          ...(pricingForecasts === undefined
            ? {}
            : { pricingForecasts: pricingForecasts.map(resolveForecast) }),
        }));
      if (input.pricingForecasts !== undefined)
        resolved.pricingForecasts = (
          input.pricingForecasts as PricingForecastLocator[]
        ).map(resolveForecast);
      return resolved;
    },
  };
}
