import {
  ToolCallId,
  type GenerateOptions,
  type StreamChunk,
} from "@deepseek-ai/dsh-llm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeTool } from "../fixtures/tool-execution.js";
import type {
  ReportPayload,
  ResearchArtifactInput,
} from "../../src/contracts/artifact-payloads.js";
import { readCollection } from "../../src/app/collection-input.js";
import { initialInput, quickHost } from "../fixtures/quick-host.js";
import type { ResearchObservationView } from "../../src/app/research-view.js";
import {
  workflowModel,
  isMainResearchRequest,
} from "../fixtures/research-workflow.js";
import { textResponse } from "../fixtures/runtime-host.js";
import { expectRoleTools } from "../fixtures/role-tools.js";

const cleanups: (() => Promise<void>)[] = [];
const fetch = vi.fn<typeof globalThis.fetch>(
  async () =>
    new Response(
      JSON.stringify({
        code: 0,
        data: {
          sz002594: {
            day: [["2024-01-03", "190", "192", "193", "189", "100"]],
          },
        },
      }),
    ),
);

beforeEach(() => {
  fetch.mockClear();
  vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2024-01-03T08:00:00.000Z"));
});
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

describe("stock-deep command and resume", () => {
  it("opens deep and resumes all tasks with plan, risk responses and retained source gaps", async () => {
    let opening = true;
    const model = workflowModel();
    const h = await quickHost(async function* (
      request: GenerateOptions,
    ): AsyncIterable<StreamChunk> {
      if (!opening || !isMainResearchRequest(request)) {
        yield* model.respond(request);
        return;
      }
      const chunks: StreamChunk[] = [];
      for await (const chunk of model.respond(request)) chunks.push(chunk);
      if (
        chunks.some(
          (chunk) =>
            chunk.type === "block-end" &&
            chunk.block.type === "tool-call" &&
            chunk.block.name === "stock_review_stage",
        )
      ) {
        yield* textResponse("分析产物已准备，阶段验收待继续执行。");
      } else yield* chunks;
    });
    cleanups.push(h.close);
    const first = await h.executeAndWait("/stock-deep SZ.002594 2024-01-03");
    expect(first?.result.kind).toBe("error");
    const job = h.ctx.jobs
      .list(h.outside.agent.id)
      .find(({ kind }) => kind === "stock-research")!;
    const observed = await executeTool(h.ctx.tools, {
      agent: h.outside.agent,
      callId: ToolCallId("observe-deep"),
      name: "stock_read_research",
      arguments: { jobId: job.id },
      signal: new AbortController().signal,
    });
    expect(observed.isError).toBe(false);
    const observation = observed.value as unknown as ResearchObservationView;
    expect(observation.job.id).toBe(job.id);
    expect(observation.runId).toBeDefined();
    const before = h.runtime.runs.view({ runId: observation.runId! });
    expect(observation.view).toMatchObject({
      runId: before.runId,
      scope: before.scope,
      mode: "deep",
      status: "active",
    });
    expect(observation.view!.tasks).toEqual(
      before.tasks.map(({ taskId, status, attempt }) => ({
        taskId,
        status,
        attempt,
      })),
    );
    expect(observation.view).not.toHaveProperty("stageReviews");
    expect(before.mode).toBe("deep");
    expect(before.status).toBe("active");
    const analyses = before.tasks.filter(({ taskId }) =>
      taskId.startsWith("analysis."),
    );
    expect(analyses).toHaveLength(6);
    expect(
      analyses.every(
        ({ status, attempt }) => status === "succeeded" && attempt === 1,
      ),
    ).toBe(true);
    expect(
      before.tasks
        .filter(
          ({ taskId }) =>
            !taskId.startsWith("analysis.") && !taskId.startsWith("data."),
        )
        .every(({ status }) => status === "pending"),
    ).toBe(true);
    expect(
      before.tasks
        .filter(({ taskId }) => taskId.startsWith("data."))
        .map(({ taskId, status, attempt }) => ({ taskId, status, attempt })),
    ).toEqual([
      { taskId: "data.market", status: "succeeded", attempt: 1 },
      { taskId: "data.fundamentals", status: "succeeded", attempt: 1 },
      { taskId: "data.macro", status: "succeeded", attempt: 1 },
    ]);
    expect(before.stages!.find(({ id }) => id === "analysis")).toMatchObject({
      readyForReview: true,
      accepted: false,
    });
    expect(before.blockReasons).toEqual([]);
    const collection = readCollection(h.runtime.runs, before.runId)!;
    expect(collection.packets).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    opening = false;
    const result = await h.executeAndWait(
      `/stock-resume ${before.runId} ${JSON.stringify({
        resolvedReasonIds: before.blockReasons.map((reason) => reason.id),
        instructions: [],
      })}`,
    );
    expect(result?.result.kind, result?.result.text).toBe("success");
    const view = h.runtime.runs.view({ runId: before.runId });
    expect(view.scope).toEqual(before.scope);
    expect(view.mode).toBe("deep");
    expect(view.status).toBe("completed");
    expect(view.tasks).toHaveLength(22);
    expect(
      view.tasks.every(
        (task) => task.status === "succeeded" && task.attempt === 1,
      ),
    ).toBe(true);
    expect(model.state.taskIds).toHaveLength(22);
    expect(model.state.taskIds.filter((id) => id.startsWith("data."))).toEqual([
      "data.market",
      "data.fundamentals",
      "data.macro",
    ]);
    const roleRequests = h.adapter.requests.filter(
      (request) => !isMainResearchRequest(request),
    );
    expect(roleRequests.length).toBeGreaterThan(0);
    for (const request of roleRequests) expectRoleTools(request);
    expect(readCollection(h.runtime.runs, view.runId)).toEqual(collection);
    expect(fetch).toHaveBeenCalledTimes(3);
    const contentFor = (id: string) =>
      view.tasks
        .find((task) => task.taskId === id)!
        .outputRefs.map(
          (ref) =>
            h.runtime.runs.readArtifact(ref).content as ResearchArtifactInput,
        );
    const decisionInput = roleRequests
      .map((request) =>
        initialInput<{
          task: { id: string };
          context: { earlierIssues: unknown[] };
        }>(request),
      )
      .find(({ task }) => task.id === "manager.decision")!;
    expect(decisionInput.context.earlierIssues).toEqual(
      expect.arrayContaining([
        {
          taskId: "digest.debate.1",
          disagreements: [
            "[debate.1.bull] 来源历史版本能否核实？",
            "[debate.1.bear] 来源历史版本能否核实？",
          ],
          openQuestions: [],
        },
        {
          taskId: "digest.analysis",
          disagreements: [],
          openQuestions: expect.arrayContaining([
            "[analysis.fundamentals] 来源历史版本能否核实？",
          ]),
        },
      ]),
    );
    const plan = contentFor("manager.research")[0]!;
    for (const side of ["bull", "bear"] as const) {
      expect(contentFor(`debate.1.${side}`)[0]).toMatchObject({
        kind: "debate",
        payload: {
          schemaVersion: 3,
          side,
          report: {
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
            },
          },
        },
      });
    }
    expect(plan).toMatchObject({
      kind: "plan",
      payload: {
        report: {
          summary: "记录多空分歧和待核实事项。",
          content: {
            questions: ["bull", "bear"].map((side) => ({
              question: `[debate.1.${side}] 来源历史版本能否核实？`,
              whyItMatters: "决定当时可知信息的比较范围。",
              nextStep: "核对原披露时间和对应版本。",
            })),
            constraints: ["采用同一统计期间和价格口径。"],
          },
        },
      },
    });
    const final = contentFor("finalize");
    expect(final.map((content) => content.kind).sort()).toEqual([
      "decision",
      "report",
    ]);
    const report = final.find((content) => content.kind === "report")!
      .payload as ReportPayload;
    const risks = ["risk.finance", "risk.valuation", "risk.events"].flatMap(
      (id) => {
        const content = contentFor(id)[0]!;
        if (content.kind !== "risk") throw new Error("Expected risk artifact");
        return content.payload.issues;
      },
    );
    expect(risks.map((risk) => risk.issueId).sort()).toEqual([
      "risk.events.1",
      "risk.finance.1",
      "risk.valuation.1",
    ]);
    expect(
      [...report.decision.riskResponses].sort((a, b) =>
        a.issueId.localeCompare(b.issueId),
      ),
    ).toEqual(
      risks
        .map((risk) => ({
          issueId: risk.issueId,
          disposition: "unresolved",
          reason: "人工场景明确保留尚未解决的风险。",
        }))
        .sort((a, b) => a.issueId.localeCompare(b.issueId)),
    );
    expect(report.sections).toContainEqual(
      view.tasks.find((task) => task.taskId === "manager.research")!
        .outputRefs[0],
    );
    expect(report.decision.validation.dataQuality).toContainEqual(
      expect.objectContaining({
        kind: "source",
        gap: expect.objectContaining({
          code: "unverified_time",
          field: "/data/rows",
        }),
      }),
    );
    expect(h.ctx.agents.list()).toEqual([h.outside.agent]);
    for (const agent of h.created)
      expect(h.ctx.sessions.get(agent.id)).toBeUndefined();
  });
});
