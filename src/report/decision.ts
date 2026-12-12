import type { DecisionResult, Rating } from "../contracts/artifact-payloads.js";
import type {
  PricingForecastReference,
  ValuationRecord,
} from "../contracts/agent-reports.js";
import type { ArtifactVersion, NumericClaim } from "../contracts/artifacts.js";
import type { ArtifactRef, ISOTime } from "../contracts/data.js";
import {
  forecastPeriodText,
  formatNumber,
  inline,
  numberText,
  valueText,
} from "./render.js";
import { PRICE_RATING_POLICY } from "../contracts/rating-policy.js";
import {
  priceRating,
  priceRatingThresholds,
} from "../valuation/rating-policy.js";
import { renderValuation } from "./valuation.js";

const RATINGS: Record<Rating, string> = {
  strong_buy: "强烈买入",
  buy: "买入",
  hold: "持有",
  sell: "卖出",
  strong_sell: "强烈卖出",
  overweight: "增持",
  neutral: "中性",
  underweight: "减持",
};
const DISPOSITIONS = {
  accepted: "已采纳",
  mitigated: "已缓解",
  constrained: "纳入决策约束",
  unresolved: "待解决",
} as const;
const MULTIPLES = {
  pe: "PE",
  pb: "PB",
  ps: "PS",
  pcf: "P/CF",
  ev_ebitda: "EV/EBITDA",
  ev_revenue: "EV/Revenue",
};

function priceDirection(base: number, value: number): string {
  return value > base ? "上涨" : value < base ? "下跌" : "持平";
}

function pricingCitation(ref: PricingForecastReference) {
  return `定价引用 ${inline(ref.table)} 的 ${inline(ref.field)}，预测期${ref.periodStart === undefined ? "截至" : "为"} ${forecastPeriodText(ref)}。[基本面报告版本 ${ref.artifact.revision}](${artifactPath(ref.artifact)})`;
}

function pricingScenarios(
  result: DecisionResult,
  base: NumericClaim | null,
): string[] {
  const content = result.report?.content;
  if (content === undefined || "rating" in content) return [];
  const target = content.targetPrice;
  const sensitivities = target?.sensitivities ?? [];
  const scenarios = content.targetPriceScenarios ?? [];
  const currency = target?.currency ?? scenarios[0]?.targetPrice.currency;
  const unit = base?.unit ?? `${currency}/share`;
  const prices = [
    ...(target === null ? [] : [target.value]),
    ...sensitivities.map(({ perShareValue }) => perShareValue),
    ...scenarios.map(({ targetPrice }) => targetPrice.value),
  ].filter((value) => value >= 0);
  const price = (value: number) => {
    if (value < 0) return `普通股剩余价值 ${valueText(value, unit)}`;
    const formatted = valueText(value, unit);
    if (base === null) return formatted;
    return `${formatted}（${priceDirection(base.value, value)}，${RATINGS[priceRating(base.value, value)!]}）`;
  };
  const lines = (content.pricingForecasts ?? []).map(pricingCitation);
  if (content.targetPriceLimitation !== undefined && target === null)
    lines.push(`目标价依据不足。 ${content.targetPriceLimitation}`);
  if (base !== null && prices.length > 1) {
    const direction = priceDirection(base.value, prices[0]!);
    const rating = priceRating(base.value, prices[0]!);
    const stableDirection = prices.every(
      (value) => priceDirection(base.value, value) === direction,
    );
    const stableRating = prices.every(
      (value) => priceRating(base.value, value) === rating,
    );
    lines.push(
      `在已计算、可定价的情景中，价格方向${stableDirection ? "一致" : "随情景变化"}，评级${stableRating ? "一致" : "随情景变化"}。`,
    );
  }
  const model = target?.multipleModel;
  if (base !== null && model !== undefined) {
    const solveMultiple = (price: number) =>
      (price - model.intercept) / model.slope;
    const threshold = solveMultiple(base.value);
    if (Number.isFinite(threshold) && threshold > 0)
      lines.push(
        `维持其余定价输入时，${MULTIPLES[model.type]} 达到 ${valueText(threshold, "multiple")} 时，目标价等于基准股价。`,
      );
    const switches = priceRatingThresholds(base.value).flatMap(
      ({ changePercent, price }) => {
        const multiple = solveMultiple(price);
        return Number.isFinite(multiple) && multiple > 0
          ? [
              `${valueText(changePercent, "percent")} 对应 ${valueText(multiple, "multiple")}`,
            ]
          : [];
      },
    );
    if (switches.length > 0)
      lines.push(`同一模型下的评级切换倍数为${switches.join("、")}。`);
  }
  if (sensitivities.length > 0 || scenarios.length > 0)
    lines.push(
      "",
      ...[
        ...sensitivities.map(
          ({ label, path, value, basis, perShareValue }) =>
            `- ${inline(label)}（${inline(path)} = ${formatNumber(value)}） · ${price(perShareValue)}。 ${inline(basis)}`,
        ),
        ...scenarios.map(({ condition, targetPrice, pricingForecasts = [] }) =>
          [
            `- ${inline(condition)} · ${price(targetPrice.value)} · ${inline(targetPrice.method)}。`,
            ...pricingForecasts.map(pricingCitation),
          ].join(" "),
        ),
      ],
    );
  return lines;
}

function artifactPath(ref: ArtifactRef): string {
  return `artifacts/${encodeURIComponent(ref.artifactId)}/${ref.revision}.json`;
}
function appendix(title: string, contents: string[]): string[] {
  return contents.length === 0
    ? []
    : [
        "",
        "<details>",
        `<summary>${title}</summary>`,
        "",
        ...contents,
        "",
        "</details>",
      ];
}

export function renderDecisionReport(
  result: DecisionResult,
  prices: {
    base: NumericClaim | null;
    target: NumericClaim | null;
    baseline?: ValuationRecord | null | undefined;
  },
  sections: readonly ArtifactVersion[],
  publicSearchAsOf: ISOTime | null = null,
  captureTimes: readonly { node: string; capturedAt: ISOTime }[] = [],
): string {
  const lines = [
    `# 决策报告 ${inline(result.securityId)}`,
    "",
    `**评级：${result.rating === null ? "未评级" : RATINGS[result.rating]}** · 判断期限：${result.horizonEndDate}`,
    ...(result.ratingPolicy === PRICE_RATING_POLICY
      ? [
          "评级口径：六个月绝对价格变动；买入 >15%，增持 >5% 至15%，中性 -5% 至5%，减持 -15% 至 <-5%，卖出 <-15%。",
        ]
      : []),
    "",
    `固定数据截止：${result.cutoff}（观测范围）`,
    ...captureTimes.map(
      ({ node, capturedAt }) =>
        `数据采集时点（${inline(node)}）：${capturedAt}`,
    ),
    ...(publicSearchAsOf === null ? [] : [`公开检索截至：${publicSearchAsOf}`]),
    "",
    prices.base === null
      ? "基准价格：未设定"
      : `基准价格：${numberText(prices.base)}`,
  ];
  const baseline = prices.baseline;
  const primary = baseline?.methods[0];
  if (baseline != null && primary?.valueRange != null) {
    const { low, high, unit } = primary.valueRange;
    const range =
      low === high
        ? valueText(low, unit)
        : `${valueText(low, unit)} 至 ${valueText(high, unit)}`;
    lines.push(
      `基本面研究日价值（${baseline.valuationDate}，${inline(primary.methodId)}）：${range}`,
    );
  }
  if (prices.target !== null)
    lines.push(`目标价格：${numberText(prices.target)}`);
  if (result.computedReturn !== null) {
    const estimated =
      prices.base?.kind === "estimated" || prices.target?.kind === "estimated";
    const label =
      result.ratingPolicy === PRICE_RATING_POLICY
        ? "预期价格变动（不含股息）"
        : estimated
          ? "预期收益（基于估计）"
          : "预期收益";
    lines.push(`${label}：${valueText(result.computedReturn, "ratio")}`);
  }
  const list = (title: string, items: string[]): void => {
    if (items.length > 0)
      lines.push("", `## ${title}`, "", ...items.map((item) => `- ${item}`));
  };
  const thesis = result.thesis.map((thesis) => thesis.text);
  const summary = result.report?.summary;
  list("核心判断", summary === undefined ? thesis.slice(0, 1) : [summary]);
  const content = result.report?.content;
  if (content && "questionAnswers" in content)
    list(
      "研究问题",
      (content.questionAnswers ?? []).map(
        ({ question, answer }) => `**${inline(question)}** ${answer}`,
      ),
    );
  const pricing = pricingScenarios(result, prices.base);
  if (pricing.length > 0) lines.push("", "## 定价情景", "", ...pricing);
  list("关键风险", result.risks);
  list("何时需要重新评估", result.invalidationConditions);
  const limitations = [...new Set(result.limitations)];
  if (summary === undefined && thesis.length === 0)
    list("已知情况与限制", limitations);
  lines.push(
    ...appendix("详细论据与适用范围", [
      ...(summary === undefined ? thesis.slice(1) : thesis).map(
        (item) => `- ${item}`,
      ),
      ...((summary !== undefined || thesis.length > 0) && limitations.length > 0
        ? [
            "",
            "### 数据范围与限制",
            "",
            ...limitations.map((item) => `- ${item}`),
          ]
        : []),
    ]),
  );
  lines.push(
    ...appendix(
      "风险处置明细",
      result.riskResponses.map(
        (response) =>
          `- ${inline(response.issueId)}（${DISPOSITIONS[response.disposition]}）：${response.reason}`,
      ),
    ),
  );
  const estimates = (
    [
      ["基准价格", prices.base],
      ["目标价格", prices.target],
    ] as const
  ).flatMap(([label, claim]) =>
    claim?.kind === "estimated"
      ? [
          `### ${label}的估计依据`,
          "",
          `方法：${inline(claim.method)}`,
          "",
          ...claim.assumptions.map((assumption) => `- ${inline(assumption)}`),
        ]
      : [],
  );
  const valuation =
    result.report !== undefined && "valuation" in result.report.content
      ? result.report.content.valuation
      : undefined;
  lines.push(
    ...appendix("估值假设", [...estimates, ...renderValuation(valuation)]),
  );
  lines.push(
    ...appendix("研究过程与数据依据", [
      ...sections.map(
        (section) =>
          `- [${inline(section.content.title)}](${artifactPath(section.ref)}) · 版本 ${section.ref.revision}`,
      ),
      "",
      "[完整决策与核验记录](decision.json)",
      "",
      `定档时间：${result.finalizedAt}`,
    ]),
  );
  return `${lines.join("\n")}\n`.replace(/\{\{number\b/g, "&#123;&#123;number");
}
