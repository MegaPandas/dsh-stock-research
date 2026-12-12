import type { OpenRunInput } from "../../contracts/runs.js";
import type {
  RunDefinition,
  StageDefinition,
  TaskDefinition,
} from "../../contracts/workflow.js";
import type {
  SourceDescription,
  SourceCodeVersions,
} from "../../contracts/sources.js";
import type { QueryPolicy } from "../../contracts/query.js";
import { captureApplicationInput } from "./capture.js";
import { VALUATION_METHODS_INPUT } from "../../contracts/valuation.js";
import VALUATION_METHODS from "../../valuation/methods.json" with { type: "json" };
import {
  PUBLIC_ANALYST_PROMPT,
  PUBLIC_RESEARCH_BRIEF,
  PUBLIC_RESEARCH_PROMPT_INPUT,
  PUBLIC_RESEARCH_TASK,
  PUBLIC_SEARCH_LIMITS,
} from "../public-research.js";
import { COORDINATOR_PROMPT } from "../coordinator-prompt.js";
import { captureQuickSnapshots } from "./snapshots.js";
import {
  ANALYST_COLLECTION_NODES,
  APPLICATION_INPUT_NAME,
  QUICK_SNAPSHOTS_INPUT,
  type QuickQuerySnapshot,
} from "./protocol.js";
import { researchVersions } from "./versions.js";

export const DIGEST_RISK_RULE =
  "riskSummaries must cover each issueId in context.requiredRisks exactly once; return [] when that list is empty. Analyst-stage risks have no risk-review issueId; do not invent identifiers. Preserve their meaning, handoff questions and upstream attribution in keyPoints or openQuestions.";

export const SHARED_BRIEFS = {
  "data.market": "Capture the fixed market data node for this run.",
  "data.fundamentals": "Capture the fixed fundamentals data node for this run.",
  "data.macro": "Capture the fixed macro data node for this run.",
  "analysis.public": PUBLIC_RESEARCH_BRIEF,
  "analysis.market":
    "Produce a market-analysis stage memo from fixed snapshots. Read the latest 60 daily, 52 weekly and 36 monthly stock bars and source-provided moving averages from the collection catalog. Explain trends, price/volume and relative strength using source-provided bars and indicators. For A-shares, compare matching daily/weekly/monthly series for the Shanghai Composite, Shenzhen Component, CSI 300 and ChiNext. Use price structure and volume to define base and alternative paths over an explicit horizon, with confirmation/counterevidence signals and price, volume and relative-strength conditions. Explain possible changes in market expectations and alternative interpretations; price/volume inferences are not observed consensus. Fundamentals and public-information specialties supply business drivers; macro supplies rate, FX, gold and dollar-index transmission. For US stocks, use cataloged data. Use close from the latest completed daily bar; explain prices by period completion and adjustment basis.",
  "analysis.fundamentals":
    "Produce a fundamentals stage memo from fixed snapshots. For A-shares, read key financial metrics, single-quarter data and detailed statements for the latest 12 reporting periods using comparable reporting bases. Inspect debt, leases, minority interests and depreciation before declaring valuation inputs missing. Trace a material historical change in earnings or cash flow between two dated comparable periods to its observed drivers. Quantify contributions where disclosed and identify what remains unexplained. Test the explanation against another period or a competing explanation. Identify which drivers still operate at the cutoff, with current evidence. In outlook, forecast a named operating metric for a specific reporting period: give the latest comparable observation and its unit, a base estimate or range, alternative assumption and its effect, next observable release and a result that would overturn the base case. Record operatingForecasts with fixed observation coordinates and a comparable future disclosure. Relate a change in each decisive business driver to the forecast range. Use these assumptions to forecast earnings or cash flows and save a research-date per-share valuation. Justify inputs independently of the subject stock's price and trading multiples. Use context.publicOperatingFacts for dated business observations, cite their sources and identify any gaps in coverage of historical periods. Distinguish consolidated/parent-attributable figures, cumulative/single-quarter figures and announcement dates. Hand off calculation IDs, values, assumptions and sensitivities for downstream pricing. For US stocks, use cataloged data.",
  "analysis.macro":
    "Produce a macro stage memo from fixed snapshots. For A-shares, use China's GDP, CPI/PPI, manufacturing and nonmanufacturing PMI, M0/M1/M2, total social financing, LPR, industrial output, retail sales, investment, imports and exports. Explain conditions and changes using source-defined monthly, quarterly and cumulative bases. Describe growth, inflation, credit, rates and FX, then transmission to the company through demand, costs, financing and currency conversion, with necessary conditions. Distinguish aggregate observations, industry transmission and company variables. Give base and alternative paths over an explicit horizon, risks and watch signals for downstream business and valuation analysis. Read fixed daily/weekly/monthly snapshots of XAU/USD, DXY, USD/CNY, USD/CNH, EUR/USD and USD/JPY, plus the latest 60 source-provided daily observations of Chinese and US 10-year sovereign yields. Use spot FX and retain quote direction. Yield units are percent; keep missing country values null. For US macro, use cataloged data. Retain each series' units and latest observation period.",
  "digest.debate.1": `Combine the original analysis digest and this round's bull/bear claims. Identify each side's evidence, counterevidence and disagreements that determine the judgment. ${DIGEST_RISK_RULE}`,
  "debate.1.bull":
    "Independently build a bull case from the analysis digest: supporting claims, mechanisms, counterevidence and conditions, identifying variables that determine upside. Test whether favorable factors are priced in. Explain underpriced improvements in expectations, catalysts and their effects on earnings or valuation multiples. Read original reports through the catalog for detail; submit your claims and responses.",
  "debate.1.bear":
    "Independently build a bear case from the same analysis digest: opposing claims, mechanisms and invalidation conditions, identifying variables that determine downside. Test whether adverse factors are priced in. Explain underpriced deterioration in expectations and its effects on earnings or valuation multiples, and conditions under which recovering expectations invalidate the bear case. Read original reports through the catalog for detail; submit your claims and responses.",
  "manager.decision":
    "Draft the investment decision from the risk digest, explaining business drivers, valuation, risk tradeoffs and conditions that change the judgment. For context.decisionPolicy, price only scenarios supported by a saved operating forecast and defensible pricing inputs. Set targetPrice=null with targetPriceLimitation when a central price cannot be supported. Use pricingForecasts to cite the fixed metric and period underlying each priced case. Save separately justified alternatives in targetPriceScenarios. Cite supporting report task IDs in thesisSources for each thesis. Compare priorResearch when present, attributing revisions to new evidence, model changes and market pricing separately. Test whether plausible changes cross the current price and rating boundaries. Read upstream calculations and complete any missing research-date or target-date calculations. The code determines the benchmark price, horizon and rating. Read the original fundamentals report. Carry its historical explanation, current driver and dated operating forecast into the thesis. Compare its saved research-date value with the benchmark, stating what operating or pricing assumptions could reconcile the two. Bridge that baseline to the six-month target: identify each material change in operations or market pricing, its evidence, timing and counterevidence. Preserve the original forecast when comparing with market expectations and identify any revision separately. Give a dated checkpoint and the operating outcome that would change the decision. Address every risk issueId and specify investor holding, exposure, exit and reassessment conditions. Correct reported field errors before resubmitting.",
  finalize:
    "Publish decision and report as a pair under the fixed business contract, preserving the validated manager draft's business content, fixed references and risk responses.",
} as const;

export function researchTask(
  id: string,
  executor: TaskDefinition["executor"],
  dependsOn: string[],
  outputKinds: TaskDefinition["outputKinds"],
): TaskDefinition {
  return {
    id,
    executor,
    dependsOn: [...dependsOn],
    inputTasks: [...dependsOn],
    outputKinds: [...outputKinds],
    dataRequirements:
      id === "analysis.market"
        ? [{ dataset: "market", fields: ["close"], requiredForDecision: true }]
        : [],
    instructionVersion:
      id.startsWith("digest.") ||
      id === "analysis.fundamentals" ||
      id === "manager.decision"
        ? 3
        : 2,
  };
}

export const DEBATE_STAGE: StageDefinition = {
  id: "debate.1",
  taskIds: ["debate.1.bull", "debate.1.bear"],
  beforeTasks: ["digest.debate.1"],
  dispatch: "together",
};

export function debateTasks(analysts: readonly string[]): TaskDefinition[] {
  return [
    researchTask(
      "digest.analysis",
      { kind: "service", service: "digest" },
      [...analysts],
      ["digest"],
    ),
    researchTask(
      "debate.1.bull",
      { kind: "role", role: "discussion", specialty: "bull" },
      ["digest.analysis"],
      ["debate"],
    ),
    researchTask(
      "debate.1.bear",
      { kind: "role", role: "discussion", specialty: "bear" },
      ["digest.analysis"],
      ["debate"],
    ),
    researchTask(
      "digest.debate.1",
      { kind: "service", service: "digest" },
      ["digest.analysis", "debate.1.bull", "debate.1.bear"],
      ["digest"],
    ),
  ];
}

export function analystTask(
  id: string,
  upstream: string[] = [],
): TaskDefinition {
  const node = ANALYST_COLLECTION_NODES[id];
  return {
    ...researchTask(
      id,
      {
        kind: "role",
        role: "analyst",
        specialty: id.slice("analysis.".length),
      },
      node ? [`data.${node}`, ...upstream] : upstream,
      ["analysis"],
    ),
    ...(id === "analysis.fundamentals"
      ? { valuation: "research" as const }
      : {}),
  };
}

export function collectionTasks(): TaskDefinition[] {
  return (["market", "fundamentals", "macro"] as const).map((node) =>
    researchTask(
      `data.${node}`,
      { kind: "service", service: "collection", node },
      [],
      ["collection"],
    ),
  );
}

/** Both static plans capture the same application, source and prompt contracts. */
export function captureResearchInput(
  definition: RunDefinition,
  modeVersion: string,
  briefs: Readonly<Record<string, string>>,
  policy: QueryPolicy,
  sources: readonly SourceDescription[],
  snapshots: readonly QuickQuerySnapshot[],
  publicSearchLimit: number = PUBLIC_SEARCH_LIMITS.maxSearches,
): OpenRunInput {
  const versions: Record<string, SourceCodeVersions> = {};
  for (const source of sources)
    if (source.capability !== null)
      versions[`${source.dataset}/${source.provider}`] = source.capability;
  return {
    definition: structuredClone(definition),
    versions: researchVersions(modeVersion, versions),
    inputs: [
      {
        name: APPLICATION_INPUT_NAME,
        content: captureApplicationInput(policy, sources, publicSearchLimit),
      },
      { name: "prompt:coordinator", content: COORDINATOR_PROMPT },
      {
        name: VALUATION_METHODS_INPUT,
        content: structuredClone(VALUATION_METHODS),
      },
      ...(definition.tasks.some(({ id }) => id === PUBLIC_RESEARCH_TASK)
        ? [
            {
              name: PUBLIC_RESEARCH_PROMPT_INPUT,
              content: PUBLIC_ANALYST_PROMPT,
            },
          ]
        : []),
      ...(snapshots.length === 0
        ? []
        : [
            {
              name: QUICK_SNAPSHOTS_INPUT,
              content: captureQuickSnapshots(snapshots),
            },
          ]),
    ],
    instructions: definition.tasks.map(({ id }) => ({
      taskId: id,
      instruction: briefs[id]!,
    })),
  };
}
