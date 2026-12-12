import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { AgentReport } from "../../contracts/agent-reports.js";
import type { StageHandoff } from "../../contracts/stage-handoff.js";
import type { RoleDispatchContext } from "../../contracts/runs.js";
import type { ArtifactRef } from "../../contracts/data.js";
import { createReportDraft } from "../../host/report-draft.js";
import { assembleAgentArtifact } from "../../services/agent-artifacts.js";
import type { ArtifactNumber } from "../../services/artifact-inputs.js";
import { validateRoleValuation } from "../../valuation/report-policy.js";
import { referencePrice, type RegisteredTable } from "../reference-price.js";
import type { ValuationMethods } from "../valuation-methods.js";
import { latestPublicSearchTime } from "./public-search.js";
import type { ResearchData } from "../../contracts/research.js";
import { parseLocalDate } from "../../contracts/time.js";
import { ResearchError } from "../../contracts/errors.js";
import { roleReportInput } from "./report-input.js";
import type { RoleServices } from "./services.js";

export type RoleReportKind =
  "analysis" | "debate" | "risk" | "plan" | "pricing" | "decision_draft";

export interface RoleReportSeed {
  report?: AgentReport<RoleReportKind>;
  stageHandoff?: StageHandoff;
  publicSearchAsOf?: string;
}

export function prepareRoleReport(
  services: Pick<RoleServices, "runs" | "submitReport">,
  { claim, definition, scope }: RoleDispatchContext,
  kind: RoleReportKind,
  inputs: {
    inputRefs: readonly ArtifactRef[];
    reportRefs: ReadonlyMap<string, ArtifactRef>;
    tables: readonly RegisteredTable[];
    price: ArtifactNumber | null;
    valuationMethods?: ValuationMethods;
    publicRole: boolean;
    disagreements?: string[];
    pricing?: AgentReport<"pricing">["content"];
  },
  previous?: RoleReportSeed,
) {
  const { inputRefs, tables, price, valuationMethods, publicRole } = inputs;
  const labels = {
    analysis: publicRole
      ? "公开信息与产品竞争分析"
      : `${definition.executor.specialty}阶段分析`,
    debate: definition.executor.specialty === "bull" ? "多方讨论" : "空方讨论",
    risk: "风控分析",
    plan: "分歧处理与研究计划",
    pricing: "定价方案",
    decision_draft: "经理决策",
  };
  let submittedReport: AgentReport<RoleReportKind> | undefined;
  let submittedHandoff: StageHandoff | undefined;
  let publicSearchAsOf = previous?.publicSearchAsOf;
  const accept = async (
    report: AgentReport<RoleReportKind>,
    exec: ToolRunContext,
    stageHandoff?: StageHandoff,
  ) => {
    if (inputs.disagreements?.length) {
      const questions = new Set(
        (report as AgentReport<"plan">).content.questions.map(
          (item) => item.question,
        ),
      );
      for (const point of inputs.disagreements)
        if (!questions.has(point))
          throw new ResearchError(
            "INVALID_INPUT",
            `questions: missing fixed disagreement: ${point}`,
          );
    }
    if (publicRole) {
      const facts =
        (report as AgentReport<"analysis">).content.operatingFacts ?? [];
      if (facts.length > 0) {
        const reference = services.runs.referenceContext(claim.runId);
        const attempts = new Set([
          claim.attempt,
          ...reference.continuedAttempts(claim.taskId, claim.attempt),
        ]);
        const links = new Set(
          reference.evidence
            .filter(
              (item) =>
                item.taskId === claim.taskId && attempts.has(item.attempt),
            )
            .flatMap(({ evidenceId }) => {
              const { request, envelope } =
                services.runs.readEvidence<ResearchData>({
                  runId: claim.runId,
                  evidenceId,
                });
              return request.dataset === "research"
                ? envelope.data.items.map((item) => item.url)
                : [];
            }),
        );
        for (const fact of facts)
          if (
            !links.has(fact.sourceUrl) ||
            parseLocalDate(fact.periodEnd) > scope.date
          )
            throw new ResearchError(
              "INVALID_INPUT",
              "Operating facts must cite a saved search URL and an observation period ending by the research date.",
            );
      }
    }
    if (valuationMethods !== undefined)
      validateRoleValuation(
        report,
        definition.valuation,
        scope,
        valuationMethods.methods.map(({ id }) => id),
      );
    const artifact = assembleAgentArtifact(
      kind,
      report,
      {
        taskId: claim.taskId,
        specialty: definition.executor.specialty,
        title: `${scope.security.symbol} ${labels[kind]}`,
        inputRefs: [...inputRefs],
        reportRefs: inputs.reportRefs,
        currency: scope.security.currency,
        referencePrice: price,
        scope,
      },
      kind === "analysis" ? referencePrice(tables, scope) : [],
      stageHandoff,
    );
    if (publicRole) {
      publicSearchAsOf = latestPublicSearchTime(
        services.runs,
        claim,
        publicSearchAsOf,
      );
      if (
        publicSearchAsOf !== undefined &&
        artifact.kind === "analysis" &&
        "schemaVersion" in artifact.payload &&
        artifact.payload.schemaVersion === 3
      ) {
        artifact.payload.publicSearchAsOf = publicSearchAsOf;
        artifact.body = `公开检索截至：${publicSearchAsOf}\n\n${artifact.body}`;
      }
    }
    submittedReport = report;
    submittedHandoff = stageHandoff;
    return services.submitReport([artifact], `submit:${exec.callId}`, exec);
  };
  const submission = createReportDraft(kind, accept, {
    ...(previous?.report === undefined ? {} : { seed: previous.report }),
    handoff:
      previous?.stageHandoff === undefined
        ? {}
        : { seed: previous.stageHandoff },
    requiredContentSections: [
      ...(claim.taskId === "manager.decision" &&
      definition.instructionVersion >= 3
        ? ["thesisSources"]
        : []),
      ...(definition.valuation === undefined ? [] : ["valuation"]),
      ...(claim.taskId === "analysis.fundamentals" &&
      definition.instructionVersion >= 3
        ? ["operatingForecasts"]
        : []),
    ],
    input: roleReportInput(
      kind,
      services.runs,
      claim.runId,
      valuationMethods !== undefined,
      publicRole
        ? "operatingFacts"
        : claim.taskId === "analysis.fundamentals"
          ? "operatingForecasts"
          : undefined,
      inputs.reportRefs,
      inputs.pricing,
    ),
  });
  return {
    tools: submission.tools,
    continuation(): RoleReportSeed {
      return {
        ...(submittedReport === undefined ? {} : { report: submittedReport }),
        ...(submittedHandoff === undefined
          ? {}
          : { stageHandoff: submittedHandoff }),
        ...(publicSearchAsOf === undefined ? {} : { publicSearchAsOf }),
      };
    },
  };
}
