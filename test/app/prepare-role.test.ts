import { type GenerateOptions, type StreamChunk } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import {
  validateJsonSchemaValue,
  type ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import { afterEach, describe, expect, it } from "vitest";
import { createQuickInput } from "../../src/app/plan/quick.js";
import { createDeepInput } from "../../src/app/plan/deep.js";
import { createReplayInput } from "../../src/app/replay-input.js";
import { attachCollection } from "../../src/app/collection-snapshot.js";
import type { CollectionSnapshot } from "../../src/contracts/collection.js";
import { completeCollectionTasks } from "../fixtures/collection-tasks.js";
import type { ResearchScope } from "../../src/contracts/data.js";
import { prepareResearchRole } from "../../src/app/role-preparation/index.js";
import { RESEARCH_MODELS_INPUT } from "../../src/app/research-models.js";
import {
  CALCULATION_RULES,
  ROLE_PROMPTS,
} from "../../src/app/research-prompts.js";
import {
  VALUATION_METHODS_INPUT,
  type ValuationMethods,
} from "../../src/app/valuation-methods.js";
import {
  calculationRequest,
  valuationRecord,
  valuationSelection,
} from "../fixtures/valuation.js";
import { createResearchPlugin } from "../../src/runtime.js";
import { ArtifactService } from "../../src/services/artifact-submission/index.js";
import { NumberService } from "../../src/services/numbers/index.js";
import { analysis } from "../fixtures/dispatch-host.js";
import { MARKET_FIXTURE } from "../fixtures/market.js";
import { runtimeHost, textResponse } from "../fixtures/runtime-host.js";
import {
  initialInput,
  lastToolResult,
  toolCall,
} from "../fixtures/quick-host.js";
import {
  analysisReport,
  agentAnalysisReport,
  analysisSubmission,
  operatingForecast,
  operatingPacket,
  reportHandoff,
  reportSubmission,
} from "../fixtures/analysis-report.js";

const cleanups: (() => Promise<void>)[] = [];
async function host(
  respond?: (request: GenerateOptions) => AsyncIterable<StreamChunk>,
) {
  const h = await runtimeHost(respond === undefined ? {} : { respond });
  cleanups.push(h.close);
  await h.ctx.plugin(
    createResearchPlugin((context, parent) =>
      prepareResearchRole(h.ctx.stockResearch, context, parent),
    ),
    h.config(),
  );
  const runtime = h.ctx.stockResearch;
  const sources = runtime.queries
    .health(h.scope)
    .sources.map(({ dataset, provider, capability }) => ({
      dataset,
      provider,
      capability,
    }));
  const input = createQuickInput(h.scope, runtime.policy, sources);
  // Public-to-fundamentals dispatch is exercised with actual public submissions in public-role.test.ts.
  const fundamentals = input.definition.tasks.find(
    ({ id }) => id === "analysis.fundamentals",
  )!;
  fundamentals.dependsOn = fundamentals.dependsOn.filter(
    (id) => id !== "analysis.public",
  );
  fundamentals.inputTasks = fundamentals.inputTasks.filter(
    (id) => id !== "analysis.public",
  );
  return {
    ctx: h.ctx,
    runtime,
    input,
    scope: h.scope,
    agentOptions: h.agentOptions,
    adapter: h.adapter as { readonly requests: GenerateOptions[] },
  };
}
function openPrepared(
  h: Awaited<ReturnType<typeof host>>,
  owner: string,
  input: Parameters<typeof h.runtime.runs.open>[1],
  requestId: string,
) {
  const opened = h.runtime.runs.open(owner, input, requestId);
  completeCollectionTasks(h.runtime.runs, opened.runId, owner);
  return opened;
}
function prompt(provision: ReturnType<typeof prepareResearchRole>) {
  const block = provision.prompt[0]!;
  if (block.type !== "text") throw new Error("Expected application text input");
  return JSON.parse(block.text);
}
function collection(scope: ResearchScope): CollectionSnapshot {
  const envelope = {
    ...structuredClone(MARKET_FIXTURE),
    asOf: "2024-01-03T21:00:00.000Z",
    availableAt: "2024-01-03T21:00:00.000Z",
    retrievedAt: scope.cutoff,
    cutoff: scope.cutoff,
    gaps: [],
  };
  return {
    schemaVersion: 1,
    scope,
    failures: [],
    packets: [
      {
        id: "market.daily",
        envelope: {
          ...envelope,
          source: { ...envelope.source, provider: "yahoo" },
          data: {
            table: "market.daily",
            title: "日线",
            columns: {
              close: { label: "收盘价", unit: "USD/share", price: true },
            },
            currency: "USD",
            adjustment: "unadjusted",
            interval: "1d",
            rows: MARKET_FIXTURE.data.bars.slice(0, 2).map((bar) => ({
              date: bar.date,
              asOf: bar.asOf,
              availableAt: bar.availableAt,
              complete: bar.sessionComplete,
              values: { close: bar.close },
            })),
          },
        },
      },
      {
        id: "financial.indicators",
        envelope: {
          ...envelope,
          dataset: "fundamentals",
          source: { ...envelope.source, provider: "sec" },
          data: {
            table: "financial.indicators",
            title: "财务指标",
            columns: { revenue: { label: "营收", unit: "USD" } },
            rows: [
              {
                date: "2023-12-31",
                asOf: "2023-12-31T00:00:00.000Z",
                availableAt: scope.cutoff,
                complete: true,
                values: { revenue: 100 },
              },
            ],
          },
        },
      },
      {
        id: "macro.dgs10",
        envelope: {
          ...envelope,
          dataset: "macro",
          source: { ...envelope.source, provider: "fred" },
          data: {
            table: "macro.dgs10",
            title: "美国十年期国债收益率",
            columns: { value: { label: "收益率", unit: "percent" } },
            rows: [
              {
                date: "2024-01-03",
                asOf: "2024-01-03T00:00:00.000Z",
                availableAt: scope.cutoff,
                complete: true,
                values: { value: 4 },
              },
            ],
          },
        },
      },
    ],
  };
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("persisted research role preparation", () => {
  it("provides the recorded model options in the role execution contract", async () => {
    const h = await host();
    const agentOptions = {
      provider: "runtime-fixture",
      model: "recorded-role-model",
      maxTokens: 512,
    };
    h.input.inputs.push({
      name: RESEARCH_MODELS_INPUT,
      content: { research: agentOptions },
    });
    const { runId } = openPrepared(h, "owner", h.input, "open-models");
    const context = h.runtime.runs.dispatchForCall(
      { runId, identity: "owner" },
      "analysis.market",
      "claim-market",
    );
    const provision = prepareResearchRole(h.runtime, context);
    expect(provision.agentOptions).toEqual(agentOptions);
  });

  it("reads and replays the saved method catalogue without substituting the installed copy", async () => {
    const h = await host();
    const captured = h.input.inputs.find(
      ({ name }) => name === VALUATION_METHODS_INPUT,
    )!.content as ValuationMethods;
    captured.version = "saved-methods";
    captured.methods[0]!.name = "Saved FCFF method";
    captured.conventions.commonEquityBridge = "Saved equity-bridge conventions";
    h.input.versions.prompts.valuationMethods = captured.version;
    const { runId } = openPrepared(h, "owner", h.input, "open-methods");
    captured.methods[0]!.name = "Caller mutation";
    const prepare = (id: string, taskId: string) =>
      prepareResearchRole(
        h.runtime,
        h.runtime.runs.dispatchForCall(
          { runId: id, identity: "owner" },
          taskId,
          `claim-${taskId}`,
        ),
      );
    const first = prepare(runId, "analysis.fundamentals");
    expect(prompt(first).context.valuationMethods).toMatchObject({
      version: "saved-methods",
      methods: expect.arrayContaining([
        expect.objectContaining({ name: "Saved FCFF method" }),
      ]),
    });
    for (const field of ["selectionBasis", "stageGuidance", "typeOverlays"])
      expect(prompt(first).context.valuationMethods).not.toHaveProperty(field);
    const exec = { signal: new AbortController().signal } as ToolRunContext;
    const read = (provision: typeof first) =>
      provision.tools
        .find(({ name }) => name === "stock_read_valuation_method")!
        .execute({ methodId: "fcff_dcf" }, exec);
    const result = await read(first);
    expect(result).toMatchObject({
      version: "saved-methods",
      conventions: {
        commonEquityBridge: "Saved equity-bridge conventions",
      },
      method: { name: "Saved FCFF method", requiredInputs: expect.any(Array) },
      sources: expect.arrayContaining([expect.objectContaining({ id: "D06" })]),
    });
    const guide = (provision: typeof first) =>
      provision.tools
        .find(({ name }) => name === "stock_read_valuation_method")!
        .execute({ methodId: null }, exec);
    const savedGuide = await guide(first);
    expect(savedGuide).toMatchObject({
      version: "saved-methods",
      selectionBasis: captured.selectionBasis,
      stageGuidance: captured.stageGuidance,
    });
    expect(
      prepare(runId, "analysis.market").tools.some(
        ({ name }) => name === "stock_read_valuation_method",
      ),
    ).toBe(false);
    const replay = openPrepared(
      h,
      "owner",
      createReplayInput(h.runtime.runs, runId),
      "replay-methods",
    );
    const replayed = prepare(replay.runId, "analysis.fundamentals");
    expect(await read(replayed)).toEqual(result);
    expect(await guide(replayed)).toEqual(savedGuide);
  });

  it("returns a missing valuation section to the original fundamental role for correction", async () => {
    let calls = 0;
    const h = await host(async function* (request) {
      if (++calls === 2) {
        yield* toolCall("stock_calculate_valuation", calculationRequest());
        return;
      }
      const report = agentAnalysisReport();
      const input = initialInput<{ scope: ResearchScope }>(request);
      report.content.operatingForecasts = [operatingForecast(input.scope)];
      if (calls > 1) {
        report.content.valuation = valuationRecord(
          input.scope.date,
          input.scope.security.currency,
          true,
        );
        report.content.valuation.methods[0]!.calculations[0]!.calculationId =
          lastToolResult<{ calculationId: string }>(request).calculationId;
      }
      yield* reportSubmission(report, `valuation-${calls}`);
    });
    const snapshot = collection(h.scope);
    snapshot.packets.push(operatingPacket(h.scope));
    attachCollection(h.input, snapshot);
    const { runId } = openPrepared(h, "owner", h.input, "open-valuation");
    const parent = await h.runtime.createAgent(
      h.agentOptions("valuation-coordinator"),
      { kind: "coordinator", runIds: [runId] },
      [],
    );
    const result = await h.runtime.dispatch.dispatch(
      parent.agent,
      runId,
      "analysis.fundamentals",
      "dispatch-valuation",
      new AbortController().signal,
    );
    expect(result).toMatchObject({ status: "succeeded", failure: null });
    expect(calls).toBe(3);
    expect(
      h.runtime.runs.readArtifact(result.refs[0]!).content.payload,
    ).toMatchObject({
      report: {
        content: {
          valuation: {
            methods: [
              {
                methodId: "comparable_multiples",
                calculations: [
                  expect.objectContaining({
                    calculationId: expect.any(String),
                  }),
                ],
                valueRange: { low: 192, high: 240, unit: "USD/share" },
              },
            ],
          },
        },
      },
    });
    await parent.dispose();
  });

  it.each(["analysis.market", "analysis.macro", "analysis.public"])(
    "excludes valuation writes from %s without altering the draft on rejection",
    async (taskId) => {
      const h = await host();
      const { runId } = openPrepared(h, "owner", h.input, "open-role-input");
      const provision = prepareResearchRole(
        h.runtime,
        h.runtime.runs.dispatchForCall(
          { runId, identity: "owner" },
          taskId,
          "prepare-role-input",
        ),
      );
      const write = provision.tools.find(
        ({ name }) => name === "stock_write_report",
      )!;
      expect(write.parameters.properties).not.toHaveProperty("valuation");
      const exec = { signal: new AbortController().signal } as ToolRunContext;
      await expect(
        write.execute({ summary: "Rejected update", valuation: null }, exec),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      const read = await provision.tools
        .find(({ name }) => name === "stock_read_report_draft")!
        .execute({ sections: null }, exec);
      expect(read).toMatchObject({ draft: { content: {} } });
      expect((read as { draft: object }).draft).not.toHaveProperty("summary");
      expect(
        (read as { availableSections: string[] }).availableSections,
      ).not.toContain("valuation");
    },
  );

  it.each([100, 160])(
    "validates and saves an operating forecast for revenue %d with the original valuation draft",
    async (revenue) => {
      const h = await host();
      h.input.definition.tasks.find(
        ({ id }) => id === "analysis.fundamentals",
      )!.instructionVersion = 3;
      const snapshot = collection(h.scope);
      const packet = operatingPacket(h.scope, revenue);
      packet.envelope.data.basis = "source_reported_period";
      packet.envelope.data.rows[0]!.periodStart = `${packet.envelope.data.rows[0]!.date.slice(0, 4)}-07-01`;
      snapshot.packets.push(packet);
      attachCollection(h.input, snapshot);
      const { runId } = openPrepared(
        h,
        "owner",
        h.input,
        "open-late-calculation",
      );
      const context = h.runtime.runs.dispatchForCall(
        { runId, identity: "owner" },
        "analysis.fundamentals",
        "prepare-fundamentals",
      );
      const provision = prepareResearchRole(h.runtime, context);
      expect(prompt(provision).context.valuationCalculations).toEqual([]);
      const handle = await h.runtime.createAgent(
        h.agentOptions("late-calculation"),
        {
          kind: "task",
          runId,
          taskId: context.claim.taskId,
          attempt: context.claim.attempt,
        },
        [],
      );
      try {
        const exec = {
          agent: handle.agent,
          callId: "late-calculation",
          signal: new AbortController().signal,
          concludeTurn: () => undefined,
        } as unknown as ToolRunContext;
        const execute = (name: string, value: unknown) =>
          provision.tools
            .find((tool) => tool.name === name)!
            .execute(value, exec);
        const calculation = (await execute(
          "stock_calculate_valuation",
          calculationRequest(),
        )) as { calculationId: string };
        const report = agentAnalysisReport();
        const selection = valuationSelection(
          valuationRecord(h.scope.date, h.scope.security.currency),
        );
        selection.methods[0]!.calculationIds = [calculation.calculationId];
        await execute("stock_write_report", {
          summary: report.summary,
          ...report.content,
          valuation: selection,
        });
        await execute("stock_write_handoff", reportHandoff(report));
        await expect(execute("stock_submit", {})).rejects.toMatchObject({
          code: "INVALID_INPUT",
          message: expect.stringContaining("operatingForecasts"),
        });
        await execute("stock_write_report", { operatingForecasts: [] });
        await execute("stock_write_handoff", reportHandoff(report));
        await expect(execute("stock_submit", {})).rejects.toMatchObject({
          code: "INVALID_INPUT",
          message: expect.stringContaining("at least one forecast"),
        });
        const forecast = operatingForecast(h.scope, revenue);
        await execute("stock_write_report", {
          operatingForecasts: [
            {
              ...forecast,
              baseline: { ...forecast.baseline, value: revenue + 1 },
            },
          ],
        });
        await execute("stock_write_handoff", reportHandoff(report));
        await expect(execute("stock_submit", {})).rejects.toMatchObject({
          code: "INVALID_INPUT",
          message: expect.stringContaining(
            "must match the saved operating table",
          ),
        });
        await execute("stock_write_report", {
          operatingForecasts: [
            {
              ...forecast,
              forecast: {
                ...forecast.forecast,
                low: forecast.forecast.high + 1,
              },
            },
          ],
        });
        await execute("stock_write_handoff", reportHandoff(report));
        await expect(execute("stock_submit", {})).rejects.toMatchObject({
          code: "INVALID_INPUT",
          message: expect.stringContaining("finite ordered interval"),
        });
        const year = forecast.forecast.periodEnd.slice(0, 4);
        for (const period of [{}, { periodStart: `${year}-01-01` }]) {
          await execute("stock_write_report", {
            operatingForecasts: [
              { ...forecast, forecast: { ...forecast.forecast, ...period } },
            ],
          });
          await execute("stock_write_handoff", reportHandoff(report));
          await expect(execute("stock_submit", {})).rejects.toMatchObject({
            code: "INVALID_INPUT",
            message: expect.stringContaining("periodStart"),
          });
        }
        forecast.forecast.periodStart = `${year}-07-01`;
        await execute("stock_write_report", { operatingForecasts: [forecast] });
        await execute("stock_write_handoff", reportHandoff(report));
        expect(await execute("stock_submit", {})).toEqual({
          status: "submitted",
        });
        const ref = h.runtime.runs
          .view({ runId })
          .tasks.find(({ taskId }) => taskId === context.claim.taskId)!
          .outputRefs[0]!;
        const saved = h.runtime.runs.readArtifact(ref).content;
        expect(saved.body).toContain("## 经营预测");
        expect(saved.body).toContain(`${revenue} ${forecast.unit}`);
        expect(saved.payload).toMatchObject({
          report: {
            content: {
              operatingForecasts: [forecast],
              valuation: {
                methods: [
                  {
                    calculations: [
                      expect.objectContaining({
                        calculationId: calculation.calculationId,
                      }),
                    ],
                    valueRange: { low: 192, high: 240, unit: "USD/share" },
                  },
                ],
              },
            },
          },
        });
      } finally {
        await handle.dispose();
      }
    },
  );

  it("rejects a missing recorded valuation catalogue", async () => {
    const h = await host();
    delete h.input.versions.prompts.valuationMethods;
    h.input.inputs = h.input.inputs.filter(
      ({ name }) => name !== VALUATION_METHODS_INPUT,
    );
    const { runId } = openPrepared(h, "owner", h.input, "open-missing-methods");
    const context = h.runtime.runs.dispatchForCall(
      { runId, identity: "owner" },
      "analysis.fundamentals",
      "claim-missing-methods",
    );
    expect(() => prepareResearchRole(h.runtime, context)).toThrowError(
      expect.objectContaining({ code: "VERSION_UNAVAILABLE" }),
    );
  });
  it("provides direct input once and omits it from the lookup catalog", async () => {
    const h = await host();
    const debate = h.input.definition.tasks.find(
      (task) => task.id === "debate.1.bull",
    )!;
    debate.dependsOn = ["analysis.market"];
    debate.inputTasks = ["analysis.market"];
    const { runId } = openPrepared(h, "owner", h.input, "open-reader");
    const operation = { runId, identity: "owner" };
    const market = h.runtime.runs.claim(operation, "analysis.market", "market");
    const content = analysis();
    content.inputRefs = market.inputRefs;
    new ArtifactService(
      h.runtime.runs,
      new NumberService(h.runtime.runs),
    ).submitArtifact(
      { ...market, identity: "worker", sessionId: null },
      [content],
      "save-reader",
    );
    const provision = prepareResearchRole(
      h.runtime,
      h.runtime.runs.dispatchForCall(
        operation,
        "debate.1.bull",
        "debate-reader",
      ),
    );
    const input = prompt(provision);
    expect(input.context.materials).toEqual([
      { title: content.title, body: content.body },
    ]);
    expect(input.context.reportCatalog).toEqual([]);
    expect(provision.tools.map(({ name }) => name)).not.toContain(
      "stock_read_report",
    );
    expect(input.context.referencePrice).toBeNull();
    expect(JSON.stringify(input)).not.toContain(runId);
  });

  it("assigns equity benchmarks to market and external prices and rates to macro", async () => {
    const h = await host();
    const snapshot = collection(h.scope);
    for (const [id, title, unit, dataset, attributes] of [
      [
        "benchmark.shanghai.daily",
        "上证指数日线",
        "index",
        "market",
        { assetCode: "CN:000001.SH", assetType: "index" },
      ],
      [
        "benchmark.gold.daily",
        "现货黄金日线",
        "USD/troy_ounce",
        "market",
        { assetCode: "XAU/USD", assetType: "gold", instrument: "spot" },
      ],
      [
        "benchmark.bondYields",
        "中美10年期收益率",
        "percent",
        "macro",
        undefined,
      ],
    ] as const) {
      const envelope = structuredClone(snapshot.packets[0]!.envelope);
      envelope.dataset = dataset;
      envelope.data = {
        table: id,
        title,
        interval: "1d",
        columns: { close: { label: title, unit } },
        basis: "source_reported",
        ...(attributes && { attributes: { ...attributes } }),
        rows: [
          {
            date: "2024-01-03",
            asOf: envelope.asOf,
            availableAt: null,
            complete: true,
            values: { close: 100 },
          },
        ],
      };
      snapshot.packets.push({ id, envelope });
    }
    attachCollection(h.input, snapshot);
    const { runId } = openPrepared(h, "owner", h.input, "open-benchmarks");
    for (const [taskId, expected] of [
      ["analysis.market", ["market.daily", "benchmark.shanghai.daily"]],
      [
        "analysis.macro",
        ["macro.dgs10", "benchmark.gold.daily", "benchmark.bondYields"],
      ],
    ] as const) {
      const context = h.runtime.runs.dispatchForCall(
        { runId, identity: "owner" },
        taskId,
        taskId,
      );
      const prepared = prompt(prepareResearchRole(h.runtime, context));
      expect(
        prepared.context.dataCatalog.map((source: { id: string }) => source.id),
      ).toEqual(expected);
      if (taskId === "analysis.market") continue;
      expect(prepared.context.dataCatalog).toContainEqual(
        expect.objectContaining({
          id: "benchmark.gold.daily",
          title: "现货黄金日线",
          interval: "1d",
          basis: "source_reported",
        }),
      );
      const gold = h.runtime.runs
        .referenceContext(runId)
        .evidence.find(
          (entry) =>
            entry.taskId === taskId &&
            entry.callId === "collection:benchmark.gold.daily",
        )!;
      expect(
        h.runtime.runs.readEvidence({ runId, evidenceId: gold.evidenceId })
          .envelope.data,
      ).toMatchObject({
        attributes: {
          assetCode: "XAU/USD",
          assetType: "gold",
          instrument: "spot",
        },
        columns: { close: { label: "现货黄金日线", unit: "USD/troy_ounce" } },
      });
    }
  });

  it("shares the appropriate collected datasets with the additional deep analysts", async () => {
    const h = await host();
    const input = attachCollection(
      createDeepInput(h.scope, h.runtime.policy, []),
      collection(h.scope),
    );
    const { runId } = openPrepared(h, "owner", input, "open-deep");
    for (const [taskId, table] of [
      ["analysis.business", "financial.indicators"],
      ["analysis.geopolitics", "macro.dgs10"],
      ["analysis.sentiment", "market.daily"],
    ] as const) {
      const context = h.runtime.runs.dispatchForCall(
        { runId, identity: "owner" },
        taskId,
        taskId,
      );
      const prepared = prompt(prepareResearchRole(h.runtime, context));
      expect(
        prepared.context.dataCatalog.map((source: { id: string }) => source.id),
      ).toEqual([table]);
      expect(prepared.task.id).toBe(taskId);
      expect(prepared).not.toHaveProperty("fixedQueries");
      expect(JSON.stringify(prepared)).not.toContain('"rows":');
    }
  });

  it("withholds market valuations from fundamentals while exposing historical operating observations", async () => {
    const h = await host();
    const snapshot = collection(h.scope);
    const packet = structuredClone(snapshot.packets[1]!);
    packet.id = "financial.metrics";
    packet.envelope.source.provider = "stock-research";
    const data = packet.envelope.data;
    data.table = packet.id;
    data.currency = h.scope.security.currency;
    data.columns = {
      NET_INCOME_TTM: { label: "Synthetic TTM net income", unit: "USD" },
      HISTORY_PE_TTM_MEDIAN: { label: "Synthetic median PE", unit: "multiple" },
    };
    const row = data.rows[0]!;
    data.rows = [
      {
        ...row,
        date: "2023-09-30",
        periodStart: "2023-01-01",
        values: { NET_INCOME_TTM: 20, HISTORY_PE_TTM_MEDIAN: null },
      },
      {
        ...row,
        date: "2023-12-31",
        periodStart: "2023-01-01",
        values: { NET_INCOME_TTM: 30, HISTORY_PE_TTM_MEDIAN: null },
      },
      {
        ...row,
        date: h.scope.date,
        periodStart: h.scope.date,
        values: { NET_INCOME_TTM: null, HISTORY_PE_TTM_MEDIAN: 15 },
      },
    ];
    const history = structuredClone(packet);
    history.id = "valuation.history";
    history.envelope.data.table = history.id;
    history.envelope.data.columns = {
      TOTAL_SHARES: { label: "Shares outstanding", unit: "shares" },
      TOTAL_MARKET_CAP: { label: "Market cap", unit: "USD" },
      PE_TTM: { label: "PE", unit: "multiple" },
    };
    history.envelope.data.rows = [
      {
        ...row,
        date: h.scope.date,
        values: { TOTAL_SHARES: 100, TOTAL_MARKET_CAP: 1500, PE_TTM: 15 },
      },
    ];
    snapshot.packets.push(packet, history);
    const decision = h.input.definition.tasks.find(
      ({ id }) => id === "manager.decision",
    )!;
    decision.dependsOn = ["data.fundamentals"];
    decision.inputTasks = ["data.fundamentals"];
    const secondInput = structuredClone(h.input);
    attachCollection(h.input, snapshot);
    const { runId } = openPrepared(h, "owner", h.input, "derived");
    const context = h.runtime.runs.dispatchForCall(
      { runId, identity: "owner" },
      "analysis.fundamentals",
      "fundamentals",
    );
    const provision = prepareResearchRole(h.runtime, context);
    const prepared = prompt(provision);
    expect(prepared.context.financialMetrics).toMatchObject({
      table: "financial.metrics",
      currency: "USD",
      amountUnit: "unit",
      sharesUnit: "unit",
      columns: { NET_INCOME_TTM: data.columns.NET_INCOME_TTM },
      observations: [
        { date: "2023-12-31", index: 1, values: { NET_INCOME_TTM: 30 } },
      ],
    });
    expect(prepared.context.dataCatalog).toContainEqual(
      expect.objectContaining({ id: "financial.metrics", recordCount: 3 }),
    );
    expect(prepared.context.dataCatalog).toContainEqual(
      expect.objectContaining({ id: "valuation.history" }),
    );
    const describe = provision.tools.find(
      (tool) => tool.name === "stock_describe_collection",
    )!;
    const read = provision.tools.find(
      (tool) => tool.name === "stock_read_collection",
    )!;
    const exec = { signal: new AbortController().signal } as ToolRunContext;
    const shareSchema = await describe.execute({ table: history.id }, exec);
    expect(shareSchema).toMatchObject({
      data: {
        columns: { TOTAL_SHARES: history.envelope.data.columns.TOTAL_SHARES },
      },
    });
    expect(shareSchema).not.toHaveProperty("data.columns.TOTAL_MARKET_CAP");
    expect(shareSchema).not.toHaveProperty("data.columns.PE_TTM");
    const request = {
      table: packet.id,
      fields: ["NET_INCOME_TTM"],
      offset: 0,
      limit: 1,
      dateFrom: null,
      dateTo: null,
    };
    await expect(read.execute(request, exec)).resolves.toMatchObject({
      data: { rows: [{ index: 0, values: { NET_INCOME_TTM: 20 } }] },
    });
    await expect(
      read.execute({ ...request, fields: ["HISTORY_PE_TTM_MEDIAN"] }, exec),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const shareRequest = {
      ...request,
      table: history.id,
      fields: ["TOTAL_SHARES"],
    };
    const shares = await read.execute(shareRequest, exec);
    expect(shares).toMatchObject({
      data: { rows: [{ index: 0, values: { TOTAL_SHARES: 100 } }] },
    });
    const prepare = (runId: string, taskId: string) =>
      prepareResearchRole(
        h.runtime,
        h.runtime.runs.dispatchForCall(
          { runId, identity: "owner" },
          taskId,
          taskId,
        ),
      );
    const firstDecision = prompt(prepare(runId, decision.id));
    expect(
      firstDecision.context.financialMetrics.observations.at(-1).values,
    ).toEqual({ HISTORY_PE_TTM_MEDIAN: 15 });

    snapshot.packets[0]!.envelope.data.rows.at(-1)!.values.close = 24;
    data.rows[2]!.values.HISTORY_PE_TTM_MEDIAN = 30;
    history.envelope.data.rows[0]!.values.TOTAL_MARKET_CAP = 3000;
    history.envelope.data.rows[0]!.values.PE_TTM = 30;
    attachCollection(secondInput, snapshot);
    const secondRun = openPrepared(h, "owner", secondInput, "price-changed");
    const second = prepare(secondRun.runId, "analysis.fundamentals");
    expect(prompt(second)).toEqual(prepared);
    const secondRead = second.tools.find(
      ({ name }) => name === "stock_read_collection",
    )!;
    await expect(secondRead.execute(shareRequest, exec)).resolves.toEqual(
      shares,
    );
    const secondDecision = prompt(prepare(secondRun.runId, decision.id));
    expect(
      secondDecision.context.financialMetrics.observations.at(-1).values,
    ).toEqual({ HISTORY_PE_TTM_MEDIAN: 30 });
  });

  it("registers only the current task's fixed datasets without duplicating history in the prompt", async () => {
    const h = await host();
    attachCollection(h.input, collection(h.scope));
    const { runId } = openPrepared(h, "owner", h.input, "open");
    const context = h.runtime.runs.dispatchForCall(
      { runId, identity: "owner" },
      "analysis.market",
      "market",
    );
    const provision = prepareResearchRole(h.runtime, context);
    const prepared = prompt(provision);
    expect(prepared.context.dataCatalog).toHaveLength(1);
    const source = prepared.context.dataCatalog[0]!;
    expect(source).toMatchObject({
      id: "market.daily",
      recordCount: 2,
      range: { from: "2024-01-02", to: "2024-01-03" },
      quality: {
        stale: false,
        historicalKnowledge: "verified",
        missingValues: 0,
      },
    });
    for (const field of [
      "latest",
      "columns",
      "candidateClaims",
      "gaps",
      "source",
      "attributes",
      "sourceRef",
    ])
      expect(source).not.toHaveProperty(field);
    const registered = h.runtime.runs.referenceContext(runId).evidence[0]!;
    expect(
      h.runtime.runs.readEvidence({ runId, evidenceId: registered.evidenceId })
        .envelope.data,
    ).toMatchObject({
      table: "market.daily",
      rows: [{ values: { close: 10 } }, { values: { close: 12 } }],
    });
    const read = provision.tools.find(
      (tool) => tool.name === "stock_read_collection",
    )!;
    const exec = { signal: new AbortController().signal } as ToolRunContext;
    const rows = await read.execute(
      {
        table: "market.daily",
        fields: ["close"],
        offset: 0,
        limit: 1,
        dateFrom: null,
        dateTo: null,
      },
      exec,
    );
    expect(rows).toMatchObject({
      data: { rows: [{ index: 0, values: { close: 10 } }] },
    });
    expect(rows).not.toHaveProperty("candidateClaims");
    expect(rows).not.toHaveProperty("sourceRef");
    await expect(
      provision.tools
        .find((tool) => tool.name === "stock_describe_collection")!
        .execute({ table: "financial.indicators" }, exec),
    ).rejects.toMatchObject({ code: "DATA_INSUFFICIENT" });
    expect(JSON.stringify(prepared)).not.toContain('"rows":');
    expect(prompt(prepareResearchRole(h.runtime, context))).toEqual(prepared);
    expect(h.runtime.runs.referenceContext(runId).evidence).toHaveLength(1);
  });
  it("prepares the saved policy, instructions and exact upstream artifact contents", async () => {
    const h = await host();
    const fundamentals = h.input.definition.tasks.find(
      (task) => task.id === "analysis.fundamentals",
    )!;
    fundamentals.dependsOn = ["analysis.market"];
    fundamentals.inputTasks = ["analysis.market"];
    const captured = h.input.inputs[0]!.content as {
      policy: { secCiks: Record<string, string> };
    };
    captured.policy.secCiks[h.scope.security.id] = "0000123456";
    const { runId } = openPrepared(h, "owner", h.input, "open");
    captured.policy.secCiks = {};
    const operation = { runId, identity: "owner" };
    const market = h.runtime.runs.claim(operation, "analysis.market", "market");
    const content = analysis();
    content.inputRefs = market.inputRefs;
    new ArtifactService(
      h.runtime.runs,
      new NumberService(h.runtime.runs),
    ).submitArtifact(
      { ...market, identity: "worker", sessionId: null },
      [content],
      "save",
    );
    const context = h.runtime.runs.dispatchForCall(
      operation,
      "analysis.fundamentals",
      "fundamentals",
    );
    h.input.instructions!.find(
      (item) => item.taskId === "analysis.fundamentals",
    )!.instruction = "Caller mutation";
    const provision = prepareResearchRole(h.runtime, context);
    const prepared = prompt(provision);
    expect(prepared.task.objective).toContain("12 reporting periods");
    expect(prepared).not.toHaveProperty("inputRefs");
    expect(prepared.context.materials).toEqual([
      { title: content.title, body: content.body },
    ]);
    expect(prepared.scope).toEqual(h.scope);
    expect(prepared).not.toHaveProperty("secIssuerConfigured");
    expect(provision.agentPreset).toBeUndefined();
    expect(provision.systemPrompt).toBe(
      `${ROLE_PROMPTS.analyst}\n${CALCULATION_RULES}`,
    );
    expect(provision.tools.map(({ name }) => name).sort()).toEqual([
      "stock_calculate_valuation",
      "stock_read_report_draft",
      "stock_read_valuation_calculation",
      "stock_read_valuation_method",
      "stock_submit",
      "stock_write_handoff",
      "stock_write_report",
    ]);
    const save = provision.tools.find(
      (tool) => tool.name === "stock_submit",
    )!.parameters;
    expect(validateJsonSchemaValue(save, {})).toEqual([]);
    expect(
      validateJsonSchemaValue(save, agentAnalysisReport()).length,
    ).toBeGreaterThan(0);
    expect(
      validateJsonSchemaValue(save, {
        requestId: "save",
        contents: [{ ...analysis(), kind: "risk", payload: { issues: [] } }],
      }).length,
    ).toBeGreaterThan(0);
    expect(
      provision.tools.some((tool) => tool.name === "stock_check_numbers"),
    ).toBe(false);
    for (const tool of provision.tools.filter(
      (tool) =>
        ![
          "stock_read_run",
          "stock_read_artifact",
          "stock_read_evidence",
          "stock_check_numbers",
          "stock_save_report",
        ].includes(tool.name),
    )) {
      expect(tool.parameters.properties ?? {}).not.toHaveProperty("source");
      expect(tool.parameters.properties ?? {}).not.toHaveProperty("runId");
    }
    expect(
      provision.tools.some(
        (tool) =>
          tool.name.startsWith("stock_get_") || tool.name === "stock_research",
      ),
    ).toBe(false);
    expect(
      provision.tools.some((tool) =>
        [
          "stock_read_run",
          "stock_read_artifact",
          "stock_read_evidence",
        ].includes(tool.name),
      ),
    ).toBe(false);
    expect(prepared.context.dataCatalog).toEqual([]);
    expect(prepared).not.toHaveProperty("sourceCatalogue");
  });

  it("keeps claim-fixed instructions and read-only tools in replay preparation", async () => {
    const h = await host();
    const { runId } = openPrepared(h, "owner", h.input, "open");
    const operation = { runId, identity: "owner" };
    const first = h.runtime.runs.dispatchForCall(
      operation,
      "analysis.market",
      "first",
    );
    const original = prompt(prepareResearchRole(h.runtime, first));
    h.runtime.runs.failAttempt(
      { ...first.claim, identity: "worker", sessionId: null },
      { code: "MODEL_FAILED", message: "Fixture failure" },
      "failed",
    );
    h.runtime.runs.resume(
      operation,
      {
        resolvedReasonIds: [],
        instructions: [
          {
            taskId: "analysis.market",
            instruction: "Revised necessary market request",
          },
        ],
      },
      "resume",
    );
    const second = h.runtime.runs.dispatchForCall(
      operation,
      "analysis.market",
      "second",
    );
    expect(prompt(prepareResearchRole(h.runtime, first)).task.objective).toBe(
      original.task.objective,
    );
    expect(prompt(prepareResearchRole(h.runtime, second)).task).toMatchObject({
      objective: "Revised necessary market request",
    });
    const replay = openPrepared(
      h,
      "owner",
      { replay: { runId }, versions: h.input.versions },
      "replay",
    );
    const context = h.runtime.runs.dispatchForCall(
      { ...replay, identity: "owner" },
      "analysis.market",
      "claim",
    );
    const provision = prepareResearchRole(h.runtime, context);
    expect(prompt(provision)).toMatchObject({
      task: { objective: "Revised necessary market request" },
      context: { dataCatalog: original.context.dataCatalog },
    });
    expect(
      provision.tools.some(
        (tool) =>
          tool.name.startsWith("stock_get_") || tool.name === "stock_research",
      ),
    ).toBe(false);
    expect(provision.tools.some((tool) => tool.name === "stock_recall")).toBe(
      false,
    );
    expect(prompt(provision)).not.toHaveProperty("replay");
  });

  it.each(["missing", "unsupported", "malformed"] as const)(
    "rejects %s application snapshots explicitly",
    async (problem) => {
      const h = await host();
      if (problem === "missing") h.input.inputs = [];
      else if (problem === "unsupported")
        h.input.inputs[0]!.content = { schemaVersion: 1 };
      else h.input.inputs[0]!.content = { schemaVersion: 2, policy: {} };
      const { runId } = openPrepared(h, "owner", h.input, "open");
      const context = h.runtime.runs.dispatchForCall(
        { runId, identity: "owner" },
        "analysis.market",
        "claim",
      );
      expect(() => prepareResearchRole(h.runtime, context)).toThrowError(
        expect.objectContaining({
          code:
            problem === "malformed" ? "STORAGE_FAILED" : "VERSION_UNAVAILABLE",
        }),
      );
    },
  );

  it("rejects an unrecorded initial instruction without substituting the current template", async () => {
    const h = await host();
    delete h.input.instructions;
    const { runId } = openPrepared(h, "owner", h.input, "open");
    const context = h.runtime.runs.dispatchForCall(
      { runId, identity: "owner" },
      "analysis.market",
      "claim",
    );
    expect(() => prepareResearchRole(h.runtime, context)).toThrowError(
      expect.objectContaining({ code: "VERSION_UNAVAILABLE" }),
    );
  });

  it("loads the saved public role policy and submits native business JSON with scoped tools", async () => {
    let calls = 0;
    const h = await host(async function* () {
      if (++calls > 1) {
        yield* textResponse("Gap analysis submitted.");
        return;
      }
      yield* analysisSubmission(analysisReport(), "save");
    });
    const savedPrompt =
      "Saved application analyst policy; preserve missing evidence.";
    const profile = h.input.inputs[0]!.content as {
      prompts: { analyst: string };
    };
    profile.prompts.analyst = savedPrompt;
    const { runId } = openPrepared(h, "owner", h.input, "open");
    const parent = await h.runtime.createAgent(
      h.agentOptions("application-coordinator"),
      { kind: "coordinator", runIds: [runId] },
      [],
    );
    const result = await h.runtime.dispatch.dispatch(
      parent.agent,
      runId,
      "analysis.market",
      "dispatch",
      new AbortController().signal,
    );
    expect(result).toMatchObject({ status: "succeeded", failure: null });
    expect(h.adapter.requests).toHaveLength(1);
    expect(
      h.adapter.requests[0]!.tools?.find(
        ({ name }) => name === "stock_write_report",
      )!.parameters.properties,
    ).not.toHaveProperty("valuation");
    expect(
      h.adapter.requests[0]!.tools?.map((tool) => tool.name).sort(),
    ).toEqual(
      [
        "stock_read_report_draft",
        "stock_submit",
        "stock_write_handoff",
        "stock_write_report",
      ].sort(),
    );
    const systemMessages = h.adapter.requests[0]!.messages.filter(
      (message) => message.role === "system",
    );
    expect(systemMessages).toHaveLength(1);
    expect(JSON.stringify(systemMessages)).toContain(savedPrompt);
    expect(JSON.stringify(systemMessages)).not.toContain(ROLE_PROMPTS.analyst);
    expect(h.runtime.runs.readArtifact(result.refs[0]!).content).toMatchObject({
      kind: "analysis",
      payload: { schemaVersion: 3, report: agentAnalysisReport() },
      claims: [],
    });
    expect(h.ctx.agents.get(SessionId(result.sessionId!))).toBeUndefined();
    expect(h.ctx.sessions.get(SessionId(result.sessionId!))).toBeUndefined();
    await parent.dispose();
  });

  it("publishes the six business sections and a code-selected closing price without model references", async () => {
    const report = analysisReport();
    report.current_state = ["人工快照最近完整日线收盘为12美元/股。"];
    const h = await host(async function* () {
      yield* analysisSubmission(report, "stage-analysis");
    });
    attachCollection(h.input, collection(h.scope));
    const { runId } = openPrepared(h, "owner", h.input, "open-stage");
    const parent = await h.runtime.createAgent(
      h.agentOptions("stage-coordinator"),
      { kind: "coordinator", runIds: [runId] },
      [],
    );
    const result = await h.runtime.dispatch.dispatch(
      parent.agent,
      runId,
      "analysis.market",
      "dispatch-stage",
      new AbortController().signal,
    );
    expect(result.status).toBe("succeeded");
    const artifact = h.runtime.runs.readArtifact(result.refs[0]!);
    expect(artifact.content.payload).toEqual({
      schemaVersion: 3,
      report: agentAnalysisReport(report),
      stageHandoff: reportHandoff(agentAnalysisReport(report)),
    });
    expect(artifact.content.body).toContain(report.assessment);
    expect(artifact.content.body).toContain(report.analysis_model.mechanism);
    expect(artifact.content.body).not.toContain("{{number:");
    expect(artifact.content.claims).toEqual([
      expect.objectContaining({
        id: "market.close",
        value: 12,
        unit: "USD/share",
        kind: "observed",
      }),
    ]);
    const request = JSON.stringify(h.adapter.requests[0]!.messages);
    for (const hidden of [
      runId,
      "sourceRef",
      "candidateClaims",
      "inputRefs",
      "draftFile",
    ])
      expect(request).not.toContain(hidden);
    const input = prompt(
      prepareResearchRole(
        h.runtime,
        h.runtime.runs.dispatchForCall(
          { runId, identity: parent.agent.id },
          "analysis.market",
          JSON.stringify(["dispatch", "dispatch-stage"]),
        ),
      ),
    );
    expect(input.context.coverage.availableOutsideTask).toEqual([
      "financial.indicators",
      "macro.dgs10",
    ]);
    expect(h.runtime.runs.referenceContext(runId).evidence).toHaveLength(1);
    await parent.dispose();
  });

  it.each(["missing", "incomplete", "after-cutoff", "late-available"] as const)(
    "keeps the business report when the latest closing price is %s",
    async (condition) => {
      const h = await host(async function* () {
        yield* analysisSubmission(
          analysisReport(),
          `without-anchor-${condition}`,
        );
      });
      const snapshot = collection(h.scope);
      const latest = snapshot.packets[0]!.envelope.data.rows.at(-1)!;
      if (condition === "missing") latest.values.close = null;
      if (condition === "incomplete") latest.complete = false;
      if (condition === "after-cutoff")
        latest.asOf = "2024-01-04T00:00:00.000Z";
      if (condition === "late-available")
        latest.availableAt = "2024-01-04T00:00:00.000Z";
      attachCollection(h.input, snapshot);
      const { runId } = openPrepared(h, "owner", h.input, `open-${condition}`);
      const parent = await h.runtime.createAgent(
        h.agentOptions(`no-anchor-${condition}`),
        { kind: "coordinator", runIds: [runId] },
        [],
      );
      const result = await h.runtime.dispatch.dispatch(
        parent.agent,
        runId,
        "analysis.market",
        `dispatch-${condition}`,
        new AbortController().signal,
      );
      expect(result.status).toBe("succeeded");
      expect(
        h.runtime.runs.readArtifact(result.refs[0]!).content.claims,
      ).toEqual([]);
      await parent.dispose();
    },
  );

  it.each(["24", "unknown"])(
    "rejects non-current role protocol %s",
    async (version) => {
      const h = await host();
      h.input.versions.prompts.roles = version;
      const { runId } = openPrepared(
        h,
        "owner",
        h.input,
        "unknown-role-protocol",
      );
      const context = h.runtime.runs.dispatchForCall(
        { runId, identity: "owner" },
        "analysis.market",
        "unknown",
      );
      expect(() => prepareResearchRole(h.runtime, context)).toThrowError(
        expect.objectContaining({ code: "VERSION_UNAVAILABLE" }),
      );
    },
  );
});
