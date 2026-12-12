import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import type {
  AgentReport,
  AgentReportKind,
  PricingForecastLocator,
} from "../../src/contracts/agent-reports.js";
import type { ArtifactRef, ResearchScope } from "../../src/contracts/data.js";
import type { ResearchRunView } from "../../src/app/research-view.js";
import type { TaskDefinition } from "../../src/contracts/workflow.js";
import {
  initialInput,
  lastToolResult,
  lastToolText,
  toolCall,
} from "./quick-host.js";
import { gate, textResponse } from "./runtime-host.js";
import {
  agentAnalysisReport,
  operatingForecast,
  reportSubmission,
} from "./analysis-report.js";
import { calculationRequest, valuationRecord } from "./valuation.js";

interface AgentContext {
  brief?: { questions: string[] };
  materials: unknown[];
  dataCatalog: { id: string }[];
  reportCatalog: { id: string; role: string; kind: string; title: string }[];
  requiredRisks: { issueId: string }[];
  referencePrice: { value: number; unit: string } | null;
}

type ResearchTaskInfo = Pick<TaskDefinition, "id" | "executor">;

export interface RoleInput {
  scope: ResearchScope;
  task: { id: string; role: string; objective: string };
  context: AgentContext;
}

export function isMainResearchRequest(request: GenerateOptions): boolean {
  return (
    request.tools?.some(({ name }) => name === "stock_start_research") === true
  );
}

export interface MainResearchRequest {
  kind: "fresh" | "resume" | "redo" | "replay" | "update";
  jobId?: string;
  security?: string;
  date?: string;
  mode?: "quick" | "deep";
  runId?: string;
  view?: ResearchRunView;
  tasks?: ResearchTaskInfo[];
  operationId?: string;
}

export function mainResearchRequest(
  request: GenerateOptions,
): MainResearchRequest {
  const message = request.messages.findLast(
    (message) =>
      message.role === "user" &&
      ["user", "stock-research"].includes(message.source?.kind ?? ""),
  )!;
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  const marker = "Research request: ";
  if (text.includes(marker))
    return JSON.parse(text.slice(text.lastIndexOf(marker) + marker.length));
  const security =
    /(?:SZ\.\d{6}|SH\.\d{6}|CN:\d{6}\.(?:SZ|SH)|(?:NASDAQ|NYSE):[A-Z][A-Z0-9-]*)/.exec(
      text,
    )?.[0];
  if (security === undefined)
    throw new Error(`Fixture cannot infer research security from ${text}`);
  const date = /\d{4}-\d{2}-\d{2}/.exec(text)?.[0];
  return {
    kind: "fresh",
    security,
    ...(date === undefined ? {} : { date }),
    mode: /deep|深度/.test(text) ? "deep" : "quick",
  };
}

/** External model script only; the SDK, tools, DAG, adapters and finalizer are real. */
export function workflowModel(
  options: {
    pauseFundamentals?: ReturnType<typeof gate<GenerateOptions>>;
    repairManager?: boolean;
    missingManagerTarget?: { kind: "omitted" | "null"; repair: boolean };
    pricingMode?: "sensitivity" | "conditional" | "unavailable";
    rejectStage?: string;
    questions?: string[];
  } = {},
) {
  const calls = new Map<string, number>();
  const calculations = new Map<string, string>();
  const forecastLocators = new Map<string, PricingForecastLocator[]>();
  const state: {
    runId?: string;
    marketRef?: ArtifactRef;
    taskIds: string[];
    released: boolean;
    managerFeedback?: string;
    reviewedStages: string[];
    rejectedStages: string[];
  } = { taskIds: [], released: false, reviewedStages: [], rejectedStages: [] };
  const main = new Map<
    string,
    {
      prompt: number;
      view?: ResearchRunView;
      reportCatalog?: { ref: ArtifactRef; taskId: string; kind: string }[];
      lastAction?: string;
      pendingRedo?: string;
      inspected: Set<string>;
      finalReport?: string;
    }
  >();

  async function* respond(
    request: GenerateOptions,
  ): AsyncIterable<StreamChunk> {
    const session = String(request.sessionId);
    const call = (calls.get(session) ?? 0) + 1;
    calls.set(session, call);
    if (isMainResearchRequest(request)) {
      const prompt = request.messages.findLastIndex(
        (message) =>
          message.role === "user" &&
          ["user", "stock-research"].includes(message.source?.kind ?? ""),
      );
      let current = main.get(session);
      const invoke = (name: string, args: unknown) => {
        current!.lastAction = name;
        return toolCall(name, args, `${name}-${call}`);
      };
      if (current === undefined || current.prompt !== prompt) {
        const input = mainResearchRequest(request);
        if (input.kind === "update" && current !== undefined) {
          current.prompt = prompt;
        } else {
          current = {
            prompt,
            inspected: new Set(),
            ...(input.view === undefined ? {} : { view: input.view }),
          };
          main.set(session, current);
        }
        if (input.kind === "fresh") {
          yield* invoke("stock_start_research", {
            security: input.security,
            ...(input.date === undefined ? {} : { date: input.date }),
            mode: input.mode,
            ...(options.questions && { questions: options.questions }),
            requestId: `open-${call}`,
          });
          return;
        }
        if (input.runId !== undefined) state.runId = input.runId;
        if (state.runId === undefined) {
          yield* textResponse("后台研究未完成，请检查通知中的失败原因。");
          return;
        }
        yield* invoke("stock_read_run", { runId: state.runId });
        return;
      } else {
        let feedback: {
          runId?: string;
          view?: ResearchRunView;
          reportCatalog?: { ref: ArtifactRef; taskId: string; kind: string }[];
          stageId?: string;
          verdict?: "accepted" | "rejected";
          kind?: string;
          context?: { runId: string; view: ResearchRunView };
          artifact?: {
            ref: ArtifactRef;
            content: { kind: string; body: string };
          };
        };
        try {
          feedback = lastToolResult(request);
        } catch {
          yield* textResponse(lastToolText(request));
          return;
        }
        if (current.lastAction === "stock_start_research") {
          yield* textResponse("研究已在后台启动，等待阶段通知。");
          return;
        } else if (current.lastAction === "stock_read_run") {
          current.view = feedback.view!;
          current.reportCatalog = feedback.reportCatalog!;
        } else if (current.lastAction === "stock_review_stage") {
          const stage = current.view!.stages.find(
            ({ id }) => id === feedback.stageId,
          )!;
          stage.accepted = feedback.verdict === "accepted";
        } else if (current.lastAction === "stock_read_artifact") {
          if (feedback.artifact?.content.kind === "report")
            current.finalReport = feedback.artifact.content.body;
        } else if (current.lastAction === "stock_redo_task") {
          state.runId = feedback.context!.runId;
          current.view = feedback.context!.view;
          yield* textResponse("修订已在后台启动，等待阶段通知。");
          return;
        }
      }
      const view = current.view!;
      state.runId = view.runId;
      const marketRef = current.reportCatalog?.find(
        ({ taskId }) => taskId === "analysis.market",
      )?.ref;
      if (marketRef !== undefined) state.marketRef = marketRef;
      else delete state.marketRef;
      for (const task of view.tasks)
        if (task.status !== "pending" && !state.taskIds.includes(task.taskId))
          state.taskIds.push(task.taskId);
      if (view.status === "completed") {
        if (current.finalReport === undefined) {
          const reportRef = current.reportCatalog!.find(
            ({ kind }) => kind === "report",
          )!.ref;
          yield* invoke("stock_read_artifact", { ref: reportRef });
        } else
          yield* textResponse(
            `运行 ${view.runId} 已完成。\n\n${current.finalReport}`,
          );
        return;
      }
      if (
        view.status !== "active" ||
        view.tasks.some(({ status }) => status === "failed")
      ) {
        yield* textResponse(`运行 ${view.runId} 尚未完成，请检查具体失败。`);
        return;
      }
      if (current.pendingRedo !== undefined) {
        const taskId = current.pendingRedo;
        delete current.pendingRedo;
        yield* invoke("stock_redo_task", {
          runId: view.runId,
          taskId,
          reason: "补充阶段验收指出的问题。",
          requestId: `redo-${call}`,
        });
        return;
      }
      const stage = view.stages?.find(
        ({ readyForReview, accepted }) => readyForReview && !accepted,
      );
      if (stage !== undefined) {
        const unseen = stage.refs.find(
          (ref) => !current.inspected.has(JSON.stringify(ref)),
        );
        if (unseen !== undefined) {
          current.inspected.add(JSON.stringify(unseen));
          yield* invoke("stock_read_artifact", { ref: unseen });
          return;
        }
        const reject =
          options.rejectStage === stage.id &&
          !state.rejectedStages.includes(stage.id);
        if (reject) {
          state.rejectedStages.push(stage.id);
          current.pendingRedo = stage.taskIds[0]!;
        } else state.reviewedStages.push(stage.id);
        yield* invoke("stock_review_stage", {
          runId: view.runId,
          stageId: stage.id,
          verdict: reject ? "rejected" : "accepted",
          feedback: reject
            ? "需要补充分析依据。"
            : "已检查报告覆盖、依据与风险。",
          refs: stage.refs,
          requestId: `review-${call}`,
        });
        return;
      }
      yield* textResponse(`运行 ${view.runId} 正在后台推进，等待阶段通知。`);
      return;
    }

    const role = initialInput<RoleInput>(request);
    const scopeKey = JSON.stringify([
      role.scope.security.id,
      role.scope.cutoff,
    ]);
    if (call === 1 && !state.taskIds.includes(role.task.id))
      state.taskIds.push(role.task.id);
    if (role.task.role === "digest") {
      const report: AgentReport<"digest"> = {
        summary: "产品组合与终端价格共同决定盈利变化。",
        content: {
          keyPoints: ["固定研究输入"],
          disagreements: [],
          riskSummaries: role.context.requiredRisks.map((risk) => ({
            issueId: risk.issueId,
            text: `${risk.issueId}人工风险综述`,
          })),
          openQuestions: [],
        },
      };
      yield* toolCall("stock_submit", report);
      return;
    }
    if (
      role.task.id === "analysis.fundamentals" &&
      call === 1 &&
      options.pauseFundamentals !== undefined
    ) {
      const pause = options.pauseFundamentals;
      const aborted = () => pause.aborted.resolve();
      request.signal?.addEventListener("abort", aborted, { once: true });
      pause.started.resolve(request);
      try {
        await pause.released.promise;
        request.signal?.throwIfAborted();
      } finally {
        state.released = true;
        request.signal?.removeEventListener("abort", aborted);
      }
    }
    const repairManager =
      options.repairManager && role.task.id === "manager.pricing";
    const missingManagerTarget =
      role.task.id === "manager.pricing"
        ? options.missingManagerTarget
        : undefined;
    const calculates =
      request.tools?.some(({ name }) => name === "stock_calculate_valuation") &&
      (role.task.id === "analysis.fundamentals" ||
        (role.task.id === "manager.pricing" &&
          options.pricingMode !== "unavailable"));
    if (calculates && !calculations.has(session)) {
      if (call === 1) {
        const calculation = calculationRequest(
          role.task.id === "manager.pricing" ? "target_price" : "valuation",
        );
        if (
          role.task.id === "manager.pricing" &&
          options.pricingMode === "sensitivity"
        )
          calculation.sensitivities.push({
            label: "估值回落",
            path: "/inputs/multiples/0",
            value: 18,
            basis: "若渠道增速低于预期，采用18倍PE。",
          });
        yield* toolCall("stock_calculate_valuation", calculation, "calculate");
        return;
      }
      calculations.set(
        session,
        lastToolResult<{ calculationId: string }>(request).calculationId,
      );
    }
    const reportCall = call - (calculates ? 1 : 0);
    if (
      (repairManager || missingManagerTarget !== undefined) &&
      reportCall === 2
    )
      state.managerFeedback = lastToolText(request);
    if (
      reportCall > 1 &&
      !((repairManager || missingManagerTarget?.repair) && reportCall === 2)
    ) {
      yield* textResponse("产物已提交。");
      return;
    }
    if (role.task.id.startsWith("analysis.")) {
      const report = agentAnalysisReport();
      if (role.task.id === "analysis.fundamentals") {
        const forecast = operatingForecast(role.scope);
        const tables = role.context.dataCatalog.map(({ id }) => id);
        if (tables.includes("financial.indicators")) {
          forecast.baseline.table = "financial.indicators";
          forecast.baseline.field = "TOTALOPERATEREVE";
          forecast.baseline.availableAt = null;
          forecast.baseline.publishedDate = "2023-10-30";
        }
        report.content.operatingForecasts = tables.includes(
          forecast.baseline.table,
        )
          ? [forecast]
          : [];
        if (report.content.operatingForecasts.length === 0)
          report.content.handoff.limitations = [
            "固定快照未提供可核验的经营基准。",
          ];
        forecastLocators.set(
          scopeKey,
          report.content.operatingForecasts.map(({ baseline, forecast }) => ({
            taskId: role.task.id,
            table: baseline.table,
            field: baseline.field,
            periodEnd: forecast.periodEnd,
          })),
        );
      }
      if (role.task.id === "analysis.fundamentals")
        report.content.valuation = valuationRecord(
          role.scope.date,
          role.scope.security.currency,
          calculates,
        );
      if (calculates)
        report.content.valuation!.methods[0]!.calculations[0]!.calculationId =
          calculations.get(session)!;
      if (request.tools?.some(({ name }) => name === "stock_write_report"))
        yield* reportSubmission(
          report,
          "submit-report",
          request.tools.some(({ name }) => name === "stock_write_handoff"),
        );
      else yield* toolCall("stock_submit", report);
      return;
    }

    let report: AgentReport<AgentReportKind>;
    if (role.task.id.startsWith("debate.")) {
      const analysis = agentAnalysisReport();
      report = {
        summary: "本方围绕产品组合及价格竞争展开判断。",
        content: {
          arguments: [
            {
              claim: "产品组合决定利润率的变化。",
              mechanism: "高价产品占比提高能够改善单车利润。",
              conditions: ["高价产品交付增长。"],
            },
          ],
          responses: [],
          outlook: analysis.content.outlook,
          risks: analysis.content.risks,
          openQuestions: analysis.content.handoff.openQuestions,
        },
      };
    } else if (role.task.id === "manager.research") {
      report = {
        summary: "记录多空分歧和待核实事项。",
        content: {
          questions: (
            role.context.materials[0] as AgentReport<"digest">
          ).content.disagreements.map((question) => ({
            question,
            whyItMatters: "决定当时可知信息的比较范围。",
            nextStep: "核对原披露时间和对应版本。",
          })),
          constraints: ["采用同一统计期间和价格口径。"],
        },
      };
    } else if (role.task.id.startsWith("risk.")) {
      report = {
        summary: "终端折扣变化影响利润兑现。",
        content: {
          issues:
            role.task.id === "risk.main"
              ? []
              : [
                  {
                    description: `${role.task.id}人工风险`,
                    impact: "折扣扩大压缩单车利润。",
                    trigger: "主销车型终端优惠提高。",
                    constraint: "估值纳入较低利润假设。",
                    recommendation: "跟踪主销产品终端价格。",
                  },
                ],
        },
      };
    } else if (role.task.id === "manager.pricing") {
      report = {
        summary: "六个月目标定价。",
        content: {
          impliedExpectations: "基准价格对应较低盈利增长。",
          priceDrivers: "产品组合影响未来盈利。",
          valuation: valuationRecord(
            role.scope.date,
            role.scope.security.currency,
            true,
          ),
          targetPrice: {
            value: 230.4,
            ...(calculates
              ? { calculationId: calculations.get(session)! }
              : {}),
            method: "盈利增长情景估值。",
            assumptions: ["新产品组合改善支持目标市值。"],
          },
        },
      };
      if (calculates) {
        const context = role.context as unknown as {
          valuationCalculations: { calculationId: string; purpose: string }[];
        };
        (
          report as AgentReport<"pricing">
        ).content.valuation!.methods[0]!.calculations[0]!.calculationId =
          context.valuationCalculations.find(
            ({ purpose }) => purpose === "valuation",
          )!.calculationId;
      }
      if (
        options.pricingMode === "conditional" ||
        options.pricingMode === "unavailable"
      ) {
        const decision = report as AgentReport<"pricing">;
        const computed = decision.content.targetPrice!;
        decision.summary = "目标价取决于待披露的渠道盈利。";
        decision.content.targetPrice = null;
        decision.content.valuation = null;
        decision.content.targetPriceLimitation =
          "新渠道尚未披露分部利润。下一期财报若披露分部毛利率，则可更新盈利预测。";
        if (options.pricingMode === "conditional")
          decision.content.targetPriceScenarios = [
            {
              condition: "下一期披露的新渠道毛利率达到25%",
              targetPrice: computed,
            },
          ];
      }
    } else if (role.task.id === "manager.decision") {
      report = {
        summary: "产品组合改善支持买入判断。",
        content: {
          thesis: ["产品组合改善带动盈利。"],
          ...(role.context.brief && {
            questionAnswers: role.context.brief.questions.map((question) => ({
              question,
              answer: "需核实渠道数据。",
            })),
          }),
          thesisSources: [["analysis.fundamentals"]],
          risks: [],
          riskResponses: role.context.requiredRisks.map((risk) => ({
            issueId: risk.issueId,
            disposition: "unresolved",
            reason: "人工场景明确保留尚未解决的风险。",
          })),
          invalidationConditions: [],
          limitations: [],
        },
      };
    } else throw new Error(`Unexpected role task ${role.task.id}`);
    if (repairManager && reportCall === 1) {
      yield* toolCall("stock_write_report", {
        targetPrice: { calculationId: calculations.get(session), value: -1 },
      });
      return;
    }
    if (missingManagerTarget !== undefined && reportCall === 1) {
      const content = report.content as {
        targetPrice?: unknown;
        valuation: { targetPriceBasis: string | null };
      };
      if (missingManagerTarget.kind === "null") {
        content.targetPrice = null;
        content.valuation.targetPriceBasis = null;
      } else delete content.targetPrice;
    }
    if (request.tools?.some(({ name }) => name === "stock_write_report"))
      yield* reportSubmission(
        report,
        `submit-${call}`,
        request.tools.some(({ name }) => name === "stock_write_handoff"),
        role.task.id === "manager.pricing" &&
          (forecastLocators.get(scopeKey)?.length ?? 0) > 0
          ? forecastLocators.get(scopeKey)
          : undefined,
      );
    else yield* toolCall("stock_submit", report, "submit");
  }
  return { state, respond };
}
