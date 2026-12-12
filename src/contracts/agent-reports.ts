import type { JsonSchema, JsonValue } from "./json.js";
import { AMOUNT_SCALES, type AmountUnit } from "./valuation.js";

type ReportSchema = JsonSchema;

type SchemaValue<Schema> = Schema extends { oneOf: (infer Branch)[] }
  ? SchemaValue<Branch>
  : Schema extends { enum: (infer Value)[] }
    ? Value
    : Schema extends {
          type: "object";
          properties: infer Properties;
          required: (infer Required)[];
        }
      ? {
          -readonly [Key in Extract<keyof Properties, Required>]: SchemaValue<
            Properties[Key]
          >;
        } & {
          -readonly [Key in Exclude<keyof Properties, Required>]?: SchemaValue<
            Properties[Key]
          >;
        }
      : Schema extends { type: "array"; items: infer Item }
        ? SchemaValue<Item>[]
        : Schema extends { type: "string" }
          ? string
          : Schema extends { type: "number" }
            ? number
            : Schema extends { type: "null" }
              ? null
              : keyof Schema extends never
                ? JsonValue
                : never;

function object<const Properties extends Record<string, ReportSchema>>(
  properties: Properties,
) {
  return {
    type: "object" as const,
    properties,
    required: Object.keys(properties) as (keyof Properties & string)[],
    additionalProperties: false,
  };
}

const text = (description: string) => ({
  type: "string" as const,
  description,
});
const array = <Item extends ReportSchema>(items: Item) => ({
  type: "array" as const,
  items,
});
const texts = (description: string) => array(text(description));
const choices = <const Values extends string[]>(...values: Values) => ({
  type: "string" as const,
  enum: values,
});
const nullable = <Value extends ReportSchema>(value: Value) => ({
  oneOf: [value, { type: "null" as const }],
});
function withOptional<
  const Required extends Record<string, ReportSchema>,
  const Optional extends Record<string, ReportSchema>,
>(required: Required, optional: Optional) {
  return { ...object(required), properties: { ...required, ...optional } };
}

export const AGENT_SUMMARY_MAX_CHARACTERS = 600;
export const AGENT_SUMMARY_TARGET_CHARACTERS = AGENT_SUMMARY_MAX_CHARACTERS / 2;
export const DIGEST_MAX_CHARACTERS = 9000;
export const DIGEST_TARGET_CHARACTERS = DIGEST_MAX_CHARACTERS / 2;

const scenario = object({
  conditions: texts("Business conditions required for this scenario."),
  expectation: text("Expected changes and their impact on the company."),
});
const outlook = object({
  horizon: text("Forecast start and end periods or time horizon."),
  baseCase: scenario,
  alternativeCases: array(scenario),
  watchPoints: texts("Specific signals of a change in the scenario."),
});
const risks = array(
  object({
    factor: text("Adverse factor."),
    impact: text("How this factor causes losses."),
    trigger: text("Conditions that trigger or materially increase the risk."),
  }),
);
const envelope = <Content extends ReportSchema>(content: Content) =>
  object({
    summary: text(
      `Conclusions, key drivers and conditions that would change the assessment for downstream roles. Target ${AGENT_SUMMARY_TARGET_CHARACTERS} Unicode characters; maximum ${AGENT_SUMMARY_MAX_CHARACTERS}.`,
    ),
    content,
  });

export const valuationSelectionSchema = object({
  companyProfile: text(
    "Business type, development stage and supporting rationale.",
  ),
  methods: array(
    object({
      methodId: text("Built-in method ID; the first method is primary."),
      suitability: text("Method applicability and selection rationale."),
      calculationIds: texts(
        "Research-date calculation IDs. Fundamentals must include a calculated method; explain uncomputed alternatives in limitations.",
      ),
      limitations: texts("Missing inputs and limitations of the results."),
    }),
  ),
  targetPriceBasis: nullable(
    text(
      "Rationale for the target-date scenario, interim distributions, financing and share count. Null when no target price is set.",
    ),
  ),
});
export type ValuationSelection = SchemaValue<typeof valuationSelectionSchema>;

const amountUnit = {
  type: "string" as const,
  enum: Object.keys(AMOUNT_SCALES) as AmountUnit[],
};

/** Exact calculation data for reports; localized text is produced by renderers. */
export const valuationCalculationSnapshotSchema = object({
  calculationId: text("Immutable calculation ID."),
  engineVersion: text("Recorded calculation engine version."),
  amountUnit,
  shareUnit: amountUnit,
  inputs: array(
    object({
      path: text("Input JSON Pointer in the recorded request."),
      value: {},
      kind: choices("observed", "normalized", "assumed"),
      basis: text("Recorded provenance rationale."),
    }),
  ),
  assumptions: texts("Recorded calculation assumptions."),
  steps: array(
    object({
      label: text("Recorded engine step label."),
      value: { type: "number" },
      unit: text("Recorded step unit."),
    }),
  ),
  perShareValues: array({ type: "number" }),
  sensitivities: array(
    object({
      label: text("Recorded scenario label."),
      path: text("Changed input JSON Pointer."),
      value: { type: "number" },
      basis: text("Recorded scenario rationale."),
      perShareValues: array({ type: "number" }),
    }),
  ),
  diagnostics: texts("Recorded engine diagnostics."),
});
export type ValuationCalculationSnapshot = SchemaValue<
  typeof valuationCalculationSnapshotSchema
>;

export const valuationRecordSchema = object({
  companyProfile: text(
    "Business type, development stage and supporting rationale.",
  ),
  currency: text("Security currency shared by the recorded calculations."),
  valuationDate: text(
    "Research date, YYYY-MM-DD; all valueRange results are valued at this date.",
  ),
  targetDate: text(
    "Target date six months after the research date: context.valuationMethods.targetDate.",
  ),
  methods: array(
    object({
      methodId: text(
        "Built-in method ID. The first method is primary; others are cross-checks.",
      ),
      suitability: text("Method applicability and selection rationale."),
      calculations: array(valuationCalculationSnapshotSchema),
      valueRange: nullable(
        object({
          low: { type: "number" },
          high: { type: "number" },
          unit: text("Security currency per share, e.g. CNY/share."),
        }),
      ),
      limitations: texts(
        "Analyst's missing inputs, applicability limits and their effects; engine diagnostics remain in calculation snapshots.",
      ),
    }),
  ),
  targetPriceBasis: nullable(
    text(
      "Manager's rationale for the target-price scenario, dividends, financing, share count and the relationship between research-date value and target-date price. Null when no target price is set.",
    ),
  ),
});
export type ValuationRecord = SchemaValue<typeof valuationRecordSchema>;

const targetPriceRecordSchema = withOptional(
  {
    value: {
      type: "number",
      description:
        "Nonnegative target price in the security's currency for context.decisionPolicy.horizonEndDate.",
    },
    method: text("Valuation method for the target price."),
    assumptions: texts("Specific valuation assumptions; at least one item."),
  },
  {
    calculationId: text("ID of the calculation producing the target price."),
    currency: text("Security currency for target-date per-share values."),
    sensitivities: array(
      object({
        label: text("Saved conditional scenario label."),
        path: text("Changed input JSON Pointer."),
        value: { type: "number" },
        basis: text("Condition or rationale for the change."),
        perShareValue: { type: "number" },
      }),
    ),
    multipleModel: object({
      type: choices("pe", "pb", "ps", "pcf", "ev_ebitda", "ev_revenue"),
      slope: { type: "number" },
      intercept: { type: "number" },
    }),
  },
);
const forecastStart = {
  periodStart: text(
    "Forecast period start, YYYY-MM-DD. Required for source_reported_period and derived_period_metrics. Omit for fixed-basis tables.",
  ),
};
const forecastCoordinates = {
  taskId: text("Task ID of the fixed fundamentals report."),
  table: text("Forecast baseline table ID."),
  field: text("Forecast baseline field ID."),
  periodEnd: text("Forecast period end, YYYY-MM-DD."),
};
const pricingForecastLocator = withOptional(forecastCoordinates, forecastStart);
const pricingForecastReference = withOptional(
  {
    ...forecastCoordinates,
    artifact: object({
      runId: text("Run containing the forecast."),
      artifactId: text("Fixed fundamentals report ID."),
      revision: { type: "number" },
    }),
  },
  forecastStart,
);
export type PricingForecastLocator = SchemaValue<typeof pricingForecastLocator>;
export type PricingForecastReference = SchemaValue<
  typeof pricingForecastReference
>;

/** Model drafts select calculations; stored reports contain materialized results. */
export function calculatedReportSections<
  Sections extends Record<string, unknown>,
>(sections: Sections): Record<string, Sections[keyof Sections] | ReportSchema> {
  const properties = { ...sections } as Record<
    string,
    Sections[keyof Sections] | ReportSchema
  >;
  if (properties.valuation !== undefined)
    properties.valuation = nullable(valuationSelectionSchema);
  if (properties.targetPrice !== undefined)
    properties.targetPrice = nullable(
      object({
        calculationId: text(
          "ID of a purpose=target_price calculation with one nonnegative per-share result for the six-month target date.",
        ),
      }),
    );
  if (properties.targetPriceScenarios !== undefined)
    properties.targetPriceScenarios = array(
      withOptional(
        {
          calculationId: text(
            "ID of the saved target-date calculation for this scenario.",
          ),
          condition: text(
            "Specific observable condition under which this pricing scenario applies.",
          ),
        },
        {
          pricingForecasts: {
            ...array(pricingForecastLocator),
            description:
              "Cite the fixed forecasts used in this scenario when available. Copy their locators from context.availablePricingForecasts.",
          },
        },
      ),
    );
  if (properties.pricingForecasts !== undefined)
    properties.pricingForecasts = {
      ...array(pricingForecastLocator),
      description:
        "Cite fixed forecasts for the central targetPrice only. Omit when targetPrice is null. Put conditional citations inside each scenario.",
    };
  return properties;
}

// Optional in stored reports; the current application requires it for valuation owners.
function withValuation<const Properties extends Record<string, ReportSchema>>(
  properties: Properties,
) {
  return {
    ...object(properties),
    properties: { ...properties, valuation: nullable(valuationRecordSchema) },
  };
}

export const operatingForecastSchema = object({
  metric: text("Name of the operating metric being forecast."),
  unit: text("Exact baseline table column unit, also used for the forecast."),
  baseline: object({
    table: text("Fixed operating collection table ID."),
    field: text("Column ID for the same metric as the forecast."),
    rowIndex: {
      type: "number" as const,
      description: "Zero-based integer from the fixed collection row.",
    },
    periodEnd: text("Observed comparable reporting period end, YYYY-MM-DD."),
    value: { type: "number" as const },
    publishedDate: nullable(
      text("Source-provided disclosure date, or null when unavailable."),
    ),
    availableAt: nullable(
      text(
        "Observation disclosure timestamp as recorded, or null when unavailable.",
      ),
    ),
  }),
  forecast: withOptional(
    {
      periodEnd: text("Future comparable reporting period end, YYYY-MM-DD."),
      low: { type: "number" as const },
      high: { type: "number" as const },
      expectedDisclosureDate: nullable(
        text("Expected disclosure date, YYYY-MM-DD, or null when unknown."),
      ),
    },
    forecastStart,
  ),
  mechanism: text(
    "Derive the range from the comparable baseline and traceable evidence. Cite the underlying driver observations and their periods.",
  ),
  invalidation: text(
    "Specific observable event or threshold that would invalidate the forecast.",
  ),
});
export type OperatingForecast = SchemaValue<typeof operatingForecastSchema>;

const analysisContentSchema = withValuation({
  currentState: texts(
    "Key facts, period changes and business implications; at least one item.",
  ),
  analysisModel: object({
    drivers: texts(
      "Main business variables driving outcomes; at least one item.",
    ),
    mechanism: text("How the variables interact and affect the company."),
    assumptions: texts("Assumptions required by the model."),
    alternativeExplanations: texts(
      "Other substantive explanations for the same observations.",
    ),
  }),
  outlook,
  risks,
  handoff: object({
    implications: texts("Business conclusions for downstream research."),
    openQuestions: texts("Unresolved questions that affect the assessment."),
    limitations: texts(
      "Specific evidence gaps and their effects on the assessment.",
    ),
  }),
});

const pricingOptions = {
  targetPriceScenarios: array(
    withOptional(
      {
        condition: text(
          "Specific observable condition under which this pricing scenario applies.",
        ),
        targetPrice: targetPriceRecordSchema,
      },
      { pricingForecasts: array(pricingForecastReference) },
    ),
  ),
  targetPriceLimitation: text(
    "When targetPrice is null, identify the missing input or unsupported assumption and the specific observation that would allow pricing.",
  ),
  pricingForecasts: array(pricingForecastReference),
};

export const PRICING_SECTIONS = [
  "valuation",
  "targetPrice",
  "targetPriceLimitation",
  "targetPriceScenarios",
  "pricingForecasts",
] as const;

export const agentReportSchemas = {
  analysis: envelope({
    ...analysisContentSchema,
    properties: {
      ...analysisContentSchema.properties,
      operatingFacts: array(
        object({
          metric: choices(
            "deliveries",
            "orders",
            "sales_volume",
            "store_count",
            "capacity",
            "product_price",
            "market_share",
          ),
          subject: text("Product, segment or business location measured."),
          periodEnd: text("End date of the observation, YYYY-MM-DD."),
          value: { type: "number" },
          unit: text("Original measurement unit."),
          sourceUrl: text("Exact URL in a fixed public search result."),
        }),
      ),
      operatingForecasts: array(operatingForecastSchema),
    },
  }),
  debate: envelope(
    object({
      arguments: array(
        object({
          claim: text("This side's argument."),
          mechanism: text("How the argument affects the company or its price."),
          conditions: texts("Conditions required for the argument to hold."),
        }),
      ),
      responses: array(
        object({
          point: text("Specific opposing argument from the inputs to address."),
          response: text("This side's response and rationale."),
        }),
      ),
      outlook,
      risks,
      openQuestions: texts(
        "Unresolved questions that determine the disputed conclusion.",
      ),
    }),
  ),
  risk: envelope(
    object({
      issues: array(
        object({
          description: text("Source of loss requiring action."),
          impact: text("Risk impact and transmission mechanism."),
          trigger: text("Conditions that trigger or increase the risk."),
          constraint: text("Proposed decision constraint."),
          recommendation: text("Recommended action."),
        }),
      ),
    }),
  ),
  plan: envelope(
    object({
      questions: array(
        object({
          question: text("Research question to resolve."),
          whyItMatters: text("How the question affects the assessment."),
          nextStep: text(
            "Research steps and checkpoints for resolving the question.",
          ),
        }),
      ),
      constraints: texts("Research scope, data and execution constraints."),
    }),
  ),
  pricing: envelope(
    withOptional(
      {
        valuation: nullable(valuationRecordSchema),
        targetPrice: nullable(targetPriceRecordSchema),
        impliedExpectations: text(
          "Price-implied assumptions or the missing basis for inferring them. Distinguish any observed consensus.",
        ),
        priceDrivers: text(
          "Changes from research-date value to target-date price, or outstanding inputs.",
        ),
      },
      pricingOptions,
    ),
  ),
  decision_draft: envelope(
    withOptional(
      {
        thesis: texts(
          "Main investment rationale and business drivers; at least one item.",
        ),
        targetPrice: nullable(targetPriceRecordSchema),
        risks: texts("Main loss risks determining investment outcomes."),
        riskResponses: array(
          object({
            issueId: text("Risk business ID from the inputs to address."),
            disposition: choices("accepted", "constrained", "unresolved"),
            reason: text(
              "Rationale for accepting the risk, constraining the decision or leaving it unresolved.",
            ),
          }),
        ),
        invalidationConditions: texts(
          "Specific observations that change the investment thesis or trigger exposure adjustments or revaluation.",
        ),
        limitations: texts("Specific evidence gaps affecting the decision."),
      },
      {
        valuation: nullable(valuationRecordSchema),
        questionAnswers: array(
          object({
            question: text(
              "Copy the corresponding context.brief.questions item in its original order.",
            ),
            answer: text("Answer or explain which evidence is missing."),
          }),
        ),
        thesisSources: array(
          texts(
            "Task IDs of the fixed reports supporting the corresponding thesis, in thesis order.",
          ),
        ),
        ...pricingOptions,
      },
    ),
  ),
  digest: envelope(
    object({
      keyPoints: texts(
        "Key facts, mechanisms and forecast conditions for the next stage.",
      ),
      disagreements: texts(
        "Unresolved substantive disagreements and their effects.",
      ),
      riskSummaries: array(
        object({
          issueId: text("Risk business ID from the inputs."),
          text: text(
            "Main risk impact, trigger conditions or decision constraints.",
          ),
        }),
      ),
      openQuestions: texts("Questions for the next stage."),
    }),
  ),
  ask: envelope(
    object({
      explanation: texts(
        "Facts and causal relationships that directly answer the user's question.",
      ),
      limitations: texts("Specific evidence gaps affecting this answer."),
    }),
  ),
  review: envelope(
    object({
      comparisons: array(
        object({
          original: text(
            "Original research conclusion or forecast conditions.",
          ),
          observed: text(
            "Subsequent observations with their periods and measurement basis.",
          ),
          implication: text(
            "How the observations validate or challenge the original conclusion.",
          ),
        }),
      ),
      lessons: texts("Specific lessons from the review."),
      followUp: texts("Research actions to take next."),
    }),
  ),
  coordinator: envelope(object({})),
};

export type AgentReportKind = keyof typeof agentReportSchemas;
export type AgentReport<Kind extends AgentReportKind = AgentReportKind> =
  SchemaValue<(typeof agentReportSchemas)[Kind]>;
export type AgentReportContent<Kind extends AgentReportKind> =
  AgentReport<Kind>["content"];

/** Recorded role protocol 18 included the model's rating and horizon. */
export const legacyDecisionReportSchema = envelope(
  object({
    rating: nullable(
      choices("strong_buy", "buy", "hold", "sell", "strong_sell"),
    ),
    horizonEndDate: text("Saved assessment horizon end date."),
    thesis:
      agentReportSchemas.decision_draft.properties.content.properties.thesis,
    targetPrice:
      agentReportSchemas.decision_draft.properties.content.properties
        .targetPrice,
    risks:
      agentReportSchemas.decision_draft.properties.content.properties.risks,
    riskResponses:
      agentReportSchemas.decision_draft.properties.content.properties
        .riskResponses,
    invalidationConditions:
      agentReportSchemas.decision_draft.properties.content.properties
        .invalidationConditions,
    limitations:
      agentReportSchemas.decision_draft.properties.content.properties
        .limitations,
  }),
);
export type LegacyDecisionAgentReport = SchemaValue<
  typeof legacyDecisionReportSchema
>;
