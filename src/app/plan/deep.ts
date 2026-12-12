import type { ResearchScope } from "../../contracts/data.js";
import type { OpenRunInput } from "../../contracts/runs.js";
import type {
  StageDefinition,
  TaskDefinition,
} from "../../contracts/workflow.js";
import type { SourceDescription } from "../../contracts/sources.js";
import type { QueryPolicy } from "../../contracts/query.js";
import type { QuickQuerySnapshot } from "./protocol.js";
import { PUBLIC_SEARCH_LIMITS } from "../public-research.js";
import {
  analystTask,
  debateTasks,
  DEBATE_STAGE,
  pricingTask,
  captureResearchInput,
  collectionTasks,
  DIGEST_RISK_RULE,
  researchTask as task,
  SHARED_BRIEFS,
} from "./inputs.js";

export const DEEP_MODE_VERSION = "deep/13";
const ANALYSTS = [
  "analysis.market",
  "analysis.fundamentals",
  "analysis.macro",
  "analysis.industry",
  "analysis.quality",
  "analysis.public",
];
const RISKS = ["risk.finance", "risk.valuation", "risk.events"];
export const DEEP_RESEARCH_STAGES: readonly StageDefinition[] = [
  { id: "analysis", taskIds: [...ANALYSTS], beforeTasks: ["digest.analysis"] },
  DEBATE_STAGE,
  {
    id: "manager.research",
    taskIds: ["manager.research"],
    beforeTasks: ["digest.plan"],
  },
  {
    id: "manager.pricing",
    taskIds: ["manager.pricing"],
    beforeTasks: [...RISKS],
  },
  { id: "risk", taskIds: [...RISKS], beforeTasks: ["digest.risk"] },
  {
    id: "manager.decision",
    taskIds: ["manager.decision"],
    beforeTasks: ["finalize"],
  },
];
const BRIEFS = {
  ...SHARED_BRIEFS,
  "analysis.market":
    SHARED_BRIEFS["analysis.market"] +
    " Cover trading participation and sentiment from the same observations.",
  "analysis.macro":
    SHARED_BRIEFS["analysis.macro"] +
    " Cover trade and policy exposure through demand, costs, FX and financing.",
  "analysis.industry":
    "Use the fixed public report to describe industry supply, demand, products and competition. Hand off operating drivers and evidence gaps to fundamentals.",
  "analysis.quality":
    "Review earnings quality, cash conversion and nonrecurring items using the fixed financial statements. Hand off comparable figures and adjustments to fundamentals.",
  "digest.analysis": `Combine the six analyses' core judgments, drivers, outlooks and key disagreements. Identify specific questions affecting the debate; preserve factual periods and business definitions. ${DIGEST_RISK_RULE}`,
  "manager.research":
    "Record each attributed disagreement from the debate digest in questions using its exact text as question. Use whyItMatters for its effect on the fixed assumptions or forecast, and nextStep for the disposition or outstanding check. Use constraints for remaining limits.",
  "digest.plan":
    "Hand off the research manager's conclusions and outstanding checks.",
  "risk.finance":
    "Review financial quality, solvency and liquidity risks against the fixed pricing proposal and plan. Provide loss mechanisms, triggers, investor exposure or position constraints, and recommendations for reassessment or exit. Treat company capex, inventory and credit actions as observations. Read original reports as needed.",
  "risk.valuation":
    "Review valuation assumptions, price bases and drawdown scenarios against the fixed pricing proposal and plan. Provide risk impact, triggers, investor portfolio-exposure constraints, and recommendations for reassessment or exit. Read original reports as needed.",
  "risk.events":
    "Review event, policy, timeline and trading-execution risks against the fixed pricing proposal and plan. Provide event milestones, loss mechanisms, triggers, and recommendations for investor monitoring, exposure changes or exit. Read original reports as needed.",
  "digest.risk": `Combine the plan digest and three risk reviews to identify risks and open questions affecting the decision. Summarize each risk's key impact, trigger or action constraint in one entry; retain full detail in the original report. Supply fixed inputs for the portfolio manager's itemized responses. ${DIGEST_RISK_RULE}`,
} as const;

export function createDeepInput(
  scope: ResearchScope,
  policy: QueryPolicy,
  sources: readonly SourceDescription[],
  snapshots: readonly QuickQuerySnapshot[] = [],
  publicSearchLimit: number = PUBLIC_SEARCH_LIMITS.maxSearches,
): OpenRunInput {
  const tasks: TaskDefinition[] = [
    ...collectionTasks(),
    ...ANALYSTS.map((id) => {
      if (id === "analysis.fundamentals")
        return analystTask(id, [
          "analysis.public",
          "analysis.industry",
          "analysis.quality",
        ]);
      if (id === "analysis.industry")
        return analystTask(id, ["analysis.public"]);
      return analystTask(id);
    }),
  ];
  tasks.push(
    ...debateTasks(ANALYSTS),
    task(
      "manager.research",
      { kind: "role", role: "manager", specialty: "research" },
      ["digest.debate.1"],
      ["plan"],
    ),
    task(
      "digest.plan",
      { kind: "service", service: "digest" },
      ["digest.debate.1", "manager.research"],
      ["digest"],
    ),
    pricingTask("digest.plan"),
  );
  for (const id of RISKS)
    tasks.push(
      task(
        id,
        { kind: "role", role: "discussion", specialty: id },
        ["digest.plan", "manager.pricing"],
        ["risk"],
      ),
    );
  tasks.push(
    task(
      "digest.risk",
      { kind: "service", service: "digest" },
      ["digest.plan", ...RISKS],
      ["digest"],
    ),
    {
      ...task(
        "manager.decision",
        { kind: "role", role: "manager", specialty: "decision" },
        ["digest.risk", "manager.pricing"],
        ["decision_draft"],
      ),
      valuation: "decision",
    },
    task(
      "finalize",
      { kind: "service", service: "finalize" },
      ["digest.risk", "manager.decision"],
      ["decision", "report"],
    ),
  );
  return captureResearchInput(
    { scope, mode: "deep", tasks },
    DEEP_MODE_VERSION,
    BRIEFS,
    policy,
    sources,
    snapshots,
    publicSearchLimit,
  );
}
