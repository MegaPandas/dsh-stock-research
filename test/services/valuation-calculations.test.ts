import { prepareArtifactCommit } from "../../src/artifacts/references.js";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "@deepseek-ai/dsh-agent";
import {
  assertSupportedJsonSchema,
  validateJsonSchemaValue,
  type ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import { afterEach, expect, it, vi } from "vitest";
import catalogue from "../../src/valuation/methods.json" with { type: "json" };
import type {
  OpenRunInput,
  RunState,
  TaskOperation,
} from "../../src/contracts/runs.js";
import {
  VALUATION_ENGINE_VERSION,
  type ValuationCalculation,
  type ValuationInputs,
  type ValuationRequest,
} from "../../src/contracts/valuation.js";
import { ROLE_PROMPT_VERSION } from "../../src/app/research-prompts.js";
import { SessionBindings } from "../../src/host/bindings.js";
import { RunStore } from "../../src/runs/store.js";
import { createRunService } from "../../src/services/run/index.js";
import { ArtifactService } from "../../src/services/artifact-submission/index.js";
import { NumberService } from "../../src/services/numbers/index.js";
import { assembleAgentArtifact } from "../../src/services/agent-artifacts.js";
import type { AgentReport } from "../../src/contracts/agent-reports.js";
import type { NumberTarget } from "../../src/contracts/numbers.js";
import type { ResearchArtifactInput } from "../../src/contracts/artifact-payloads.js";
import { calculateValuation } from "../../src/services/valuation/calculate.js";
import {
  materializeTargetPrice,
  materializeValuation,
  validateCalculatedReport,
} from "../../src/services/valuation/reports.js";
import {
  createValuationReader,
  readValuationCalculation,
  valuationCalculationCatalog,
} from "../../src/services/valuation/records.js";
import { DataRoot } from "../../src/storage/data-root.js";
import {
  createValuationTools,
  createValuationCalculationReader,
} from "../../src/tools/valuation.js";
import { createValuationOperations } from "../../src/host/valuation-operations.js";
import { createReportDraft } from "../../src/host/report-draft.js";
import { roleReportInput } from "../../src/app/role-preparation/report-input.js";
import {
  agentAnalysisReport,
  operatingForecast,
} from "../fixtures/analysis-report.js";
import { US_SECURITY } from "../fixtures/market.js";
import { renderValuation } from "../../src/report/valuation.js";
import * as valuationLabels from "../../src/report/valuation-labels.js";
import * as reportFormatting from "../../src/report/render.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
function request(): Extract<
  ValuationRequest,
  { methodId: "comparable_multiples" }
> & {
  inputs: Extract<
    ValuationInputs["comparable_multiples"],
    { multipleType: "ps" }
  >;
} {
  return {
    methodId: "comparable_multiples",
    purpose: "valuation",
    amountUnit: "hundred_million",
    shares: { value: 10, unit: "hundred_million" },
    inputs: {
      multipleType: "ps",
      revenue: 450,
      multiples: [0.3, 0.5],
    },
    assumptions: ["Synthetic revenue and multiples; unchanged shares."],
    provenance: [
      { path: "/inputs", kind: "assumed", basis: "Synthetic scenario." },
      { path: "/shares", kind: "observed", basis: "Synthetic share register." },
    ],
    sensitivities: [
      {
        label: "Higher revenue",
        path: "/inputs/revenue",
        value: 600,
        basis: "Synthetic upside scenario.",
      },
    ],
  };
}
function setup(
  tasks?: OpenRunInput["definition"]["tasks"],
  roleVersion = ROLE_PROMPT_VERSION,
) {
  const path = fs.mkdtempSync(join(tmpdir(), "valuation-calculation-"));
  let root = new DataRoot(path);
  const now = () => "2024-07-01T12:00:00.000Z";
  let runs = createRunService(new RunStore<RunState>(root), now);
  const input: OpenRunInput = {
    definition: {
      scope: {
        security: US_SECURITY,
        date: "2024-06-30",
        cutoff: "2024-06-30T20:00:00.000Z",
      },
      mode: "quick",
      tasks: [
        {
          id: "analysis.fundamentals",
          executor: {
            kind: "role",
            role: "analyst",
            specialty: "fundamentals",
          },
          dependsOn: [],
          inputTasks: [],
          outputKinds: ["analysis"],
          valuation: "research",
          dataRequirements: [],
          instructionVersion: 1,
        },
      ],
    },
    versions: {
      plugin: "1",
      mode: "quick-1",
      prompts: {
        roles: roleVersion,
        valuationEngine: VALUATION_ENGINE_VERSION,
        valuationMethods: catalogue.version,
      },
      skills: {},
      adapters: {},
      normalization: {},
    },
    inputs: [{ name: "stock-research:valuation-methods", content: catalogue }],
  };
  if (tasks !== undefined) input.definition.tasks = tasks;
  const { runId } = runs.open("coordinator", input, "open");
  const claim = runs.claim(
    { runId, identity: "coordinator" },
    input.definition.tasks[0]!.id,
    "claim",
  );
  const operation: TaskOperation = {
    runId,
    taskId: claim.taskId,
    attempt: claim.attempt,
    identity: "worker",
    sessionId: "worker",
  };
  cleanups.push(() => {
    root.close();
    fs.rmSync(path, { recursive: true, force: true });
  });
  return {
    get runs() {
      return runs;
    },
    operation,
    input,
    reopen() {
      root.close();
      root = new DataRoot(path);
      runs = createRunService(new RunStore<RunState>(root), now);
    },
  };
}

function calculationClaims(
  records: readonly { calculationId: string; value: number }[],
): Extract<NumberTarget, { kind: "pending" }> {
  return {
    kind: "pending",
    contentId: "valuation-claims",
    content: {
      kind: "analysis",
      title: "Synthetic valuation claims",
      body: "Synthetic analysis",
      inputRefs: [],
      claims: records.map(({ calculationId, value }, index) => ({
        id: `value-${index}`,
        kind: "estimated",
        value,
        unit: "USD/share",
        calculationId,
        method: "Synthetic PS calculation",
        assumptions: ["Synthetic revenue, multiples and unchanged shares."],
        evidence: [],
      })),
      payload: {},
    },
  };
}

it("shares calculation citation reads across one submission and observes later invalidation", () => {
  const f = setup([roleTask("analysis.fundamentals")]);
  const input = request();
  input.inputs.multiples = [0.5];
  const first = calculateValuation(f.runs, f.operation, input, "first");
  const second = calculateValuation(
    f.runs,
    f.operation,
    {
      ...input,
      inputs: { ...input.inputs, revenue: 900 },
    },
    "second",
  );
  const target = calculationClaims([
    { calculationId: first.calculationId, value: 22.5 },
    { calculationId: second.calculationId, value: 45 },
    { calculationId: first.calculationId, value: 22.5 },
    { calculationId: second.calculationId, value: 45 },
  ]);
  const content: ResearchArtifactInput = {
    ...target.content,
    kind: "analysis",
    payload: {
      findings: [
        {
          text: "Synthetic estimates",
          evidence: [],
          numbers: [{ kind: "local", claimId: "value-0" }],
        },
      ],
      risks: [],
      gaps: [],
    },
  };
  const service = new ArtifactService(f.runs, new NumberService(f.runs));
  const before = f.runs.referenceContext(f.operation.runId);
  const beforeAttempt = f.runs.readAttempt(f.operation);
  const read = vi.spyOn(fs, "readFileSync");
  try {
    expect(
      service
        .validateArtifact(f.operation, [content, content], "draft")
        .artifacts.map(({ content }) => content),
    ).toEqual([content, content]);
    const calculationReads = read.mock.calls.filter(([path]) =>
      [first.calculationId, second.calculationId].some((id) =>
        String(path).endsWith(`/inputs/${id}.json`),
      ),
    );
    // Citation checks and the numeric batch share this submission's fixed records.
    expect(calculationReads).toHaveLength(2);
    // One definition and reference context, plus two registered calculation reads.
    expect(
      read.mock.calls.filter(([path]) =>
        String(path).endsWith("/manifest.json"),
      ),
    ).toHaveLength(4);
  } finally {
    read.mockRestore();
  }
  expect(f.runs.referenceContext(f.operation.runId)).toEqual({
    ...before,
    attempt: expect.any(Function),
    continuedAttempts: expect.any(Function),
    continuedCalculationIds: expect.any(Function),
  });
  expect(f.runs.readAttempt(f.operation)).toEqual(beforeAttempt);
  f.runs.redo(
    { runId: f.operation.runId, identity: "coordinator" },
    f.operation.taskId,
    "redo-citations",
  );
  expect(() =>
    service.validateArtifact(f.operation, [content], "next-draft"),
  ).toThrow(/superseded|unsuccessful/);
});

it("checks each value when distinct claims share immutable calculations", () => {
  const f = setup();
  const firstRequest = request();
  firstRequest.inputs.multiples = [0.5];
  const first = calculateValuation(f.runs, f.operation, firstRequest, "first");
  const secondRequest = request();
  secondRequest.inputs.multiples = [0.5];
  secondRequest.inputs.revenue = 900;
  const second = calculateValuation(
    f.runs,
    f.operation,
    secondRequest,
    "second",
  );
  const result = new NumberService(f.runs).checkNumbers(
    f.operation,
    calculationClaims([
      { calculationId: first.calculationId, value: 22.5 },
      { calculationId: second.calculationId, value: 45 },
      { calculationId: first.calculationId, value: 22.6 },
    ]),
  );
  expect(result.passed).toBe(false);
  expect(result.claims.map(({ passed }) => passed)).toEqual([
    true,
    true,
    false,
  ]);
  expect(result.claims[2]!.issues).toEqual([
    expect.objectContaining({ code: "calculation" }),
  ]);
});

it.each(["redo", "cancel", "cancel_task", "fail"] as const)(
  "rejects previously checked calculations after %s on the next call",
  (action) => {
    const f = setup();
    const supplied = request();
    supplied.inputs.multiples = [0.5];
    const calculation = calculateValuation(f.runs, f.operation, supplied, "ps");
    const target = calculationClaims([
      { calculationId: calculation.calculationId, value: 22.5 },
    ]);
    const numbers = new NumberService(f.runs);
    expect(numbers.checkNumbers(f.operation, target).passed).toBe(true);
    const owner = { runId: f.operation.runId, identity: "coordinator" };
    if (action === "redo") f.runs.redo(owner, f.operation.taskId, "invalidate");
    else if (action === "cancel") f.runs.cancel(owner, "invalidate");
    else if (action === "cancel_task")
      f.runs.cancelTask(
        owner,
        {
          taskId: f.operation.taskId,
          expectedAttempt: f.operation.attempt,
          reason: "Withdraw",
        },
        "invalidate",
      );
    else
      f.runs.failAttempt(
        f.operation,
        { code: "RESEARCH_FAILED", message: "Synthetic failed attempt." },
        "invalidate",
      );
    expect(valuationCalculationCatalog(f.runs, f.operation.runId)).toEqual([]);
    expect(() =>
      readValuationCalculation(
        f.runs,
        f.operation.runId,
        calculation.calculationId,
      ),
    ).toThrow(/superseded|unsuccessful/);
    expect(calculateValuation(f.runs, f.operation, supplied, "ps")).toEqual(
      calculation,
    );
    expect(() => numbers.checkNumbers(f.operation, target)).toThrow(
      /superseded|unsuccessful/,
    );
  },
);

it("reads the just-registered immutable result without rebuilding its validity index", () => {
  const f = setup();
  const reads = vi.spyOn(fs, "readFileSync");
  let saved: ValuationCalculation;
  try {
    saved = calculateValuation(f.runs, f.operation, request(), "ps");
    expect(
      reads.mock.calls.filter(([path]) =>
        String(path).endsWith("/manifest.json"),
      ),
    ).toHaveLength(7);
  } finally {
    reads.mockRestore();
  }
  expect(saved).toMatchObject({
    taskId: f.operation.taskId,
    attempt: f.operation.attempt,
    createdAt: "2024-07-01T12:00:00.000Z",
    result: { perShareValues: [13.5, 22.5] },
  });
  expect(
    readValuationCalculation(f.runs, f.operation.runId, saved.calculationId),
  ).toEqual(saved);
});

it("calculates independent amount/share scales and sensitivity, and persists immutable receipts", () => {
  const f = setup();
  const first = calculateValuation(f.runs, f.operation, request(), "ps");
  expect(first.result.equityValues).toEqual([13_500_000_000, 22_500_000_000]);
  expect(first.result.perShareValues).toEqual([13.5, 22.5]);
  expect(first.result.shares).toBe(1_000_000_000);
  expect(first.sensitivities[0]!.result.perShareValues).toEqual([18, 30]);
  expect(calculateValuation(f.runs, f.operation, request(), "ps")).toEqual(
    first,
  );
  const changed = request();
  changed.inputs.revenue = 600;
  expect(() =>
    calculateValuation(f.runs, f.operation, changed, "ps"),
  ).toThrowError(expect.objectContaining({ code: "REQUEST_CONFLICT" }));
  f.reopen();
  expect(
    readValuationCalculation(f.runs, f.operation.runId, first.calculationId),
  ).toEqual(first);
  f.runs.commitArtifact(
    f.operation,
    [
      prepareArtifactCommit(
        {
          kind: "analysis",
          title: "Synthetic analysis",
          body: "Synthetic analysis",
          inputRefs: [],
          claims: [],
          payload: {},
        },
        [],
      ),
    ],
    "complete",
  );
  expect(calculateValuation(f.runs, f.operation, request(), "ps")).toEqual(
    first,
  );
});

it("rejects foreign and invalidated references while preserving same-call receipts", () => {
  const f = setup();
  const first = calculateValuation(f.runs, f.operation, request(), "ps");
  const foreign = f.runs.open("coordinator", f.input, "foreign");
  expect(() =>
    readValuationCalculation(f.runs, foreign.runId, first.calculationId),
  ).toThrow(/not registered/);
  f.runs.redo(
    { runId: f.operation.runId, identity: "coordinator" },
    f.operation.taskId,
    "redo",
  );
  expect(calculateValuation(f.runs, f.operation, request(), "ps")).toEqual(
    first,
  );
  expect(() =>
    readValuationCalculation(f.runs, f.operation.runId, first.calculationId),
  ).toThrow(/superseded|unsuccessful/);
  expect(() =>
    calculateValuation(f.runs, f.operation, request(), "new-call"),
  ).toThrow();
});

it("reads the current calculation catalogue in order with isolated results after redo", () => {
  const f = setup();
  const first = calculateValuation(f.runs, f.operation, request(), "first");
  const doubled = request();
  doubled.inputs.revenue = 900;
  const second = calculateValuation(f.runs, f.operation, doubled, "second");
  const catalog = () => valuationCalculationCatalog(f.runs, f.operation.runId);
  const selected = catalog();
  expect(
    selected.map(({ calculationId, perShareValues }) => ({
      calculationId,
      perShareValues,
    })),
  ).toEqual([
    { calculationId: first.calculationId, perShareValues: [13.5, 22.5] },
    { calculationId: second.calculationId, perShareValues: [27, 45] },
  ]);
  selected[0]!.perShareValues.push(999);
  expect(catalog()[0]!.perShareValues).toEqual([13.5, 22.5]);
  const owner = { runId: f.operation.runId, identity: "coordinator" };
  f.runs.redo(owner, f.operation.taskId, "redo-catalog");
  expect(catalog()).toEqual([]);
  const claim = f.runs.claim(owner, f.operation.taskId, "next-attempt");
  const next = calculateValuation(
    f.runs,
    { ...f.operation, attempt: claim.attempt },
    request(),
    "next",
  );
  expect(catalog().map(({ calculationId }) => calculationId)).toEqual([
    next.calculationId,
  ]);
});

it("requires one target-date value for target prices", () => {
  const f = setup();
  const valuation = calculateValuation(
    f.runs,
    f.operation,
    request(),
    "valuation",
  );
  expect(() =>
    materializeTargetPrice(
      createValuationReader(f.runs, f.operation.runId),
      valuation.calculationId,
    ),
  ).toThrow(/target price/);
  const target = request();
  target.purpose = "target_price";
  const range = calculateValuation(f.runs, f.operation, target, "target-range");
  expect(() =>
    materializeTargetPrice(
      createValuationReader(f.runs, f.operation.runId),
      range.calculationId,
    ),
  ).toThrow(/target price/);
  target.inputs.multiples = [0.5];
  const single = calculateValuation(
    f.runs,
    f.operation,
    target,
    "target-single",
  );
  expect(
    materializeTargetPrice(
      createValuationReader(f.runs, f.operation.runId),
      single.calculationId,
    ),
  ).toMatchObject({ calculationId: single.calculationId, value: 22.5 });
  expect(single.valueDate).toBe("2024-12-30");
});

function datedCashFlow(): Extract<ValuationRequest, { methodId: "fcff_dcf" }> {
  return {
    ...request(),
    methodId: "fcff_dcf",
    inputs: {
      forecastStartDate: "2024-01-01",
      openingWorkingCapital: 0,
      periods: [
        {
          endDate: "2024-12-31",
          revenue: 100,
          operatingMargin: 0.1,
          taxRate: 0,
          depreciation: 0,
          capex: 0,
          workingCapital: 0,
        },
      ],
      discountRate: 0,
      terminal: { kind: "finite", recovery: 0 },
      bridge: {
        excessCash: 0,
        nonOperatingAssets: 0,
        debt: 0,
        preferredEquity: 0,
        minorityInterest: 0,
        otherClaims: 0,
      },
    },
    sensitivities: [],
  };
}

it("reuses the same forecast while code derives research-date and target-date remaining cash flows", () => {
  const f = setup();
  const input = datedCashFlow();
  const research = calculateValuation(f.runs, f.operation, input, "research");
  const target = calculateValuation(
    f.runs,
    f.operation,
    { ...input, purpose: "target_price" },
    "target",
  );
  expect(research.result.perShareValues[0]).toBeCloseTo(184 / 365, 12);
  expect(target.result.perShareValues[0]).toBeCloseTo(1 / 365, 12);
  expect(target.request.inputs).toEqual(research.request.inputs);
  expect(target.valueDate).toBe("2024-12-30");
});

it("saves negative equity residuals and their diagnostics without treating them as target prices", () => {
  const f = setup();
  const input = datedCashFlow();
  input.inputs.bridge.debt = 100;
  const saved = calculateValuation(f.runs, f.operation, input, "negative");
  expect(saved.result.perShareValues[0]).toBeLessThan(0);
  expect(saved.result.diagnostics.length).toBeGreaterThan(0);
  expect(calculateValuation(f.runs, f.operation, input, "negative")).toEqual(
    saved,
  );
  const selection = {
    companyProfile: "Synthetic debt exceeds operating asset value.",
    methods: [
      {
        methodId: "fcff_dcf",
        suitability: "Synthetic solvency scenario.",
        calculationIds: [saved.calculationId],
        limitations: [],
      },
    ],
    targetPriceBasis: null,
  };
  const report = agentAnalysisReport();
  report.content.valuation = materializeValuation(
    createValuationReader(f.runs, f.operation.runId),
    selection,
  );
  expect(report.content.valuation.methods[0]!.valueRange).toBeNull();
  expect(saved.result.diagnostics).toEqual([
    "Negative equity residual is not a usable target share price; analyze solvency and allocation of claims.",
  ]);
  expect(
    report.content.valuation.methods[0]!.calculations[0]!.diagnostics,
  ).toEqual(saved.result.diagnostics);
  expect(renderValuation(report.content.valuation).join("\n")).toContain(
    "股权残值为负，不能作为目标股价；应分析偿付能力和索取权分配。",
  );
  expect(() =>
    validateCalculatedReport(
      createValuationReader(f.runs, f.operation.runId),
      report,
      "research",
    ),
  ).not.toThrow();
  report.content.valuation.methods[0]!.calculations[0]!.diagnostics = [
    "Unrelated limitation.",
  ];
  expect(() =>
    validateCalculatedReport(
      createValuationReader(f.runs, f.operation.runId),
      report,
      "research",
    ),
  ).toThrow(/calculations/);
  const target = calculateValuation(
    f.runs,
    f.operation,
    { ...input, purpose: "target_price" },
    "negative-target",
  );
  expect(() =>
    materializeTargetPrice(
      createValuationReader(f.runs, f.operation.runId),
      target.calculationId,
    ),
  ).toThrow(/negative equity residual/);
});

it("materializes the target from probability-weighted ordinary shareholder proceeds", () => {
  const { runs, operation } = setup();
  const base = {
    ...request(),
    purpose: "target_price",
    amountUnit: "unit",
    shares: { value: 1, unit: "unit" },
    assumptions: ["Ordinary shares have no obligation to contribute capital."],
    sensitivities: [],
  } as const;
  const scenario = (label: string, fairValue: number, liabilities: number) =>
    calculateValuation(
      runs,
      operation,
      {
        ...base,
        methodId: "adjusted_net_assets",
        inputs: {
          assets: [{ label: "Asset", fairValue, ownership: 1 }],
          liabilities,
          priorityClaims: 0,
          disposalCosts: 0,
        },
      },
      label,
    );
  const liquidation = scenario("Liquidation", 40, 100);
  const survival = scenario("Survival", 200, 0);
  const combined = calculateValuation(
    runs,
    operation,
    {
      ...base,
      methodId: "scenario_dcf_rnpv",
      inputs: {
        kind: "scenarios",
        scenarios: [
          {
            label: "Liquidation",
            calculationId: liquidation.calculationId,
            probability: 0.5,
          },
          {
            label: "Survival",
            calculationId: survival.calculationId,
            probability: 0.5,
          },
        ],
      },
    },
    "combined-target",
  );
  const calculations = createValuationReader(runs, operation.runId);
  expect(calculations.read(liquidation.calculationId).result).toMatchObject({
    equityValues: [-60],
    diagnostics: [expect.stringContaining("Negative equity residual")],
  });
  expect(combined.valueDate).toBe("2024-12-30");
  expect(combined.result.steps).toEqual(
    expect.arrayContaining([
      { label: "Liquidation: equity residual", value: -60, unit: "USD" },
      {
        label: "Liquidation: common shareholder proceeds",
        value: 0,
        unit: "USD",
      },
      {
        label: "Survival: probability-weighted equity",
        value: 100,
        unit: "USD",
      },
    ]),
  );
  expect(
    materializeTargetPrice(calculations, combined.calculationId),
  ).toMatchObject({
    calculationId: combined.calculationId,
    value: 100,
    method: "scenario_dcf_rnpv; engine=3",
  });
});

it("rejects mismatched multiple denominators and equity-value debt bridges", () => {
  const f = setup();
  const input = request();
  const valid = calculateValuation(
    f.runs,
    f.operation,
    {
      ...input,
      inputs: { multipleType: "pcf", operatingCashFlow: 80, multiples: [12.5] },
      sensitivities: [],
    },
    "pcf",
  );
  expect(valid.result.perShareValues).toEqual([100]);
  expect(() =>
    calculateValuation(
      f.runs,
      f.operation,
      {
        ...input,
        inputs: {
          multipleType: "ev_revenue",
          operatingCashFlow: 80,
          multiples: [12.5],
          bridge: datedCashFlow().inputs.bridge,
        },
      },
      "mismatched",
    ),
  ).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
  expect(() =>
    calculateValuation(
      f.runs,
      f.operation,
      {
        ...input,
        inputs: { ...input.inputs, bridge: datedCashFlow().inputs.bridge },
      },
      "equity-bridge",
    ),
  ).toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
});

it("formats report values while preserving exact calculations and range endpoints", () => {
  const f = setup();
  const input = request();
  input.amountUnit = "million";
  input.shares = { value: 100, unit: "million" };
  input.inputs = {
    multipleType: "ps",
    revenue: 773.9999999999999,
    multiples: [1],
  };
  input.sensitivities[0]!.value = 619.1999999999999;
  const saved = calculateValuation(f.runs, f.operation, input, "display");
  const original = structuredClone(saved);
  const valuation = materializeValuation(
    createValuationReader(f.runs, f.operation.runId),
    {
      companyProfile: "Synthetic company",
      methods: [
        {
          methodId: "comparable_multiples",
          suitability: "Revenue comparison",
          calculationIds: [saved.calculationId],
          limitations: [],
        },
      ],
      targetPriceBasis: null,
    },
  );
  const text = renderValuation(valuation).join("\n");
  expect(text).toContain("倍数法经济指标=7.74 亿USD");
  expect(text).toContain("普通股每股价值1=7.74 USD/股");
  expect(text).toContain("研究日价值区间：7.74 USD/股 至 7.74 USD/股。");
  expect(text).toContain("/inputs/revenue=619.2；每股结果=6.192 USD/股");
  expect(text).toContain('"revenue":774');
  expect(text).not.toContain("999999999");
  expect(valuation.methods[0]!.valueRange!.low).toBe(
    saved.result.perShareValues[0],
  );
  expect(saved.result.equityValues[0]).toBe(773999999.9999999);
  expect(saved.request.inputs).toEqual(input.inputs);
  expect(
    readValuationCalculation(f.runs, f.operation.runId, saved.calculationId),
  ).toEqual(original);
  const report = agentAnalysisReport();
  report.content.valuation = valuation;
  expect(() =>
    validateCalculatedReport(
      createValuationReader(f.runs, f.operation.runId),
      report,
      "research",
    ),
  ).not.toThrow();
});

it("shares a calculation index within each report update and refreshes it for later calculations", () => {
  const f = setup();
  const research = calculateValuation(
    f.runs,
    f.operation,
    request(),
    "update-research",
  );
  const targetRequest = request();
  targetRequest.purpose = "target_price";
  targetRequest.inputs.multiples = [0.5];
  const target = calculateValuation(
    f.runs,
    f.operation,
    targetRequest,
    "update-target",
  );
  const input = roleReportInput(
    "decision_draft",
    f.runs,
    f.operation.runId,
    true,
  );
  const selection = {
    companyProfile: "Synthetic company",
    methods: [
      {
        methodId: "comparable_multiples",
        suitability: "Revenue comparison",
        calculationIds: [research.calculationId],
        limitations: [],
      },
    ],
    targetPriceBasis: "Synthetic target-date scenario.",
  };
  const catalog = vi.spyOn(f.runs, "inputCatalog");
  try {
    expect(
      input.resolve({
        valuation: selection,
        targetPrice: { calculationId: target.calculationId },
      }),
    ).toMatchObject({
      valuation: {
        methods: [{ valueRange: { low: 13.5, high: 22.5, unit: "USD/share" } }],
      },
      targetPrice: { calculationId: target.calculationId, value: 22.5 },
    });
    expect(catalog).not.toHaveBeenCalled();
    targetRequest.inputs.revenue = 900;
    const revised = calculateValuation(
      f.runs,
      f.operation,
      targetRequest,
      "update-revised-target",
    );
    catalog.mockClear();
    expect(
      input.resolve({ targetPrice: { calculationId: revised.calculationId } }),
    ).toMatchObject({
      targetPrice: { calculationId: revised.calculationId, value: 45 },
    });
    expect(catalog).not.toHaveBeenCalled();
  } finally {
    catalog.mockRestore();
  }
});

it("enforces explicit research valuation on an independently named task", () => {
  const f = setup([{ ...roleTask("company-value"), valuation: "research" }]);
  const report = agentAnalysisReport();
  const artifacts = new ArtifactService(f.runs, new NumberService(f.runs));
  const unvalued = assembleAgentArtifact("analysis", report, {
    taskId: f.operation.taskId,
    specialty: "fundamentals",
    title: "Missing valuation",
    inputRefs: [],
    currency: "USD",
    referencePrice: null,
    scope: f.input.definition.scope,
  });
  expect(() =>
    artifacts.validateArtifact(f.operation, [unvalued], "missing"),
  ).toThrow(/valuation section/);
  const legacyPayload = {
    findings: [{ text: "Synthetic finding", evidence: [], numbers: [] }],
    risks: [],
    gaps: [],
  };
  expect(() =>
    artifacts.validateArtifact(
      f.operation,
      [{ ...unvalued, payload: legacyPayload }],
      "missing-report",
    ),
  ).toThrow(/requires a report/);
  report.content.valuation = materializeValuation(
    createValuationReader(f.runs, f.operation.runId),
    {
      companyProfile: "Synthetic loss-making company",
      methods: [
        {
          methodId: "fcff_dcf",
          suitability: "Cash-flow model requires an operating forecast.",
          calculationIds: [],
          limitations: ["Forecast inputs have not been estimated."],
        },
      ],
      targetPriceBasis: null,
    },
  );
  const artifact = assembleAgentArtifact("analysis", report, {
    taskId: f.operation.taskId,
    specialty: "fundamentals",
    title: "Uncomputed valuation",
    inputRefs: [],
    currency: "USD",
    referencePrice: null,
    scope: f.runs.view(f.operation).scope,
  });
  expect(() =>
    artifacts.submitArtifact(f.operation, [artifact], "uncomputed"),
  ).toThrow(/at least one saved research-date valuation calculation/);
  expect(f.runs.view(f.operation).tasks[0]).toMatchObject({
    status: "running",
    outputRefs: [],
  });
  const saved = calculateValuation(f.runs, f.operation, request(), "research");
  report.content.valuation = materializeValuation(
    createValuationReader(f.runs, f.operation.runId),
    {
      companyProfile: "Synthetic company",
      methods: [
        {
          methodId: "comparable_multiples",
          suitability: "Revenue comparison",
          calculationIds: [saved.calculationId],
          limitations: [],
        },
      ],
      targetPriceBasis: null,
    },
  );
  const calculated = assembleAgentArtifact("analysis", report, {
    taskId: f.operation.taskId,
    specialty: "fundamentals",
    title: "Calculated valuation",
    inputRefs: [],
    currency: "USD",
    referencePrice: null,
    scope: f.input.definition.scope,
  });
  artifacts.submitArtifact(f.operation, [calculated], "calculated");
  expect(f.runs.view(f.operation).tasks[0]!.status).toBe("succeeded");
});

it("accepts the same calculated report after display wording and precision change", () => {
  const f = setup();
  const saved = calculateValuation(
    f.runs,
    f.operation,
    request(),
    "display-boundary",
  );
  const report = agentAnalysisReport();
  report.content.valuation = materializeValuation(
    createValuationReader(f.runs, f.operation.runId),
    {
      companyProfile: "Synthetic company",
      methods: [
        {
          methodId: "comparable_multiples",
          suitability: "Revenue comparison",
          calculationIds: [saved.calculationId],
          limitations: [],
        },
      ],
      targetPriceBasis: null,
    },
  );
  const original = structuredClone(report);
  const artifact = assembleAgentArtifact("analysis", report, {
    taskId: f.operation.taskId,
    specialty: "fundamentals",
    title: "Calculated analysis",
    inputRefs: [],
    currency: "USD",
    referencePrice: null,
    scope: f.input.definition.scope,
  });
  const service = new ArtifactService(f.runs, new NumberService(f.runs));
  const before = service.validateArtifact(f.operation, [artifact], "before");
  const rendered = renderValuation(report.content.valuation).join("\n");
  const labels = vi
    .spyOn(valuationLabels, "formatValuationStep")
    .mockImplementation(() => "展示术语已调整");
  const precision = vi
    .spyOn(reportFormatting, "formatNumber")
    .mockImplementation((value) => value.toFixed(3));
  try {
    expect(renderValuation(report.content.valuation).join("\n")).not.toBe(
      rendered,
    );
    labels.mockClear();
    precision.mockClear();
    expect(service.validateArtifact(f.operation, [artifact], "after")).toEqual(
      before,
    );
    expect(labels).not.toHaveBeenCalled();
    expect(precision).not.toHaveBeenCalled();
    expect(report).toEqual(original);
    expect(
      readValuationCalculation(f.runs, f.operation.runId, saved.calculationId),
    ).toEqual(saved);
  } finally {
    labels.mockRestore();
    precision.mockRestore();
  }
});

it("shares one calculation read across report, citation and number checks for a submission", () => {
  const f = setup();
  const input = request();
  input.inputs.multiples = [0.5];
  const saved = calculateValuation(
    f.runs,
    f.operation,
    input,
    "shared-submission",
  );
  const report = agentAnalysisReport();
  report.content.valuation = materializeValuation(
    createValuationReader(f.runs, f.operation.runId),
    {
      companyProfile: "Synthetic company",
      methods: [
        {
          methodId: "comparable_multiples",
          suitability: "Revenue comparison",
          calculationIds: [saved.calculationId],
          limitations: [],
        },
      ],
      targetPriceBasis: null,
    },
  );
  const artifact = assembleAgentArtifact("analysis", report, {
    taskId: f.operation.taskId,
    specialty: "fundamentals",
    title: "Calculated analysis",
    inputRefs: [],
    currency: "USD",
    referencePrice: null,
    scope: f.input.definition.scope,
  });
  artifact.claims = calculationClaims([
    { calculationId: saved.calculationId, value: 22.5 },
  ]).content.claims;
  const service = new ArtifactService(f.runs, new NumberService(f.runs));
  const read = vi.spyOn(fs, "readFileSync");
  const catalog = vi.spyOn(f.runs, "inputCatalog");
  try {
    expect(
      service
        .validateArtifact(f.operation, [artifact, artifact], "shared")
        .artifacts.map(({ content }) => content),
    ).toEqual([artifact, artifact]);
    expect(
      read.mock.calls.filter(([path]) =>
        String(path).endsWith(`/inputs/${saved.calculationId}.json`),
      ),
    ).toHaveLength(1);
    expect(catalog).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    catalog.mockRestore();
  }
  f.runs.redo(
    { runId: f.operation.runId, identity: "coordinator" },
    f.operation.taskId,
    "invalidate-shared",
  );
  expect(() =>
    service.validateArtifact(f.operation, [artifact], "stale"),
  ).toThrow(/superseded|unsuccessful/);
});

it("does not infer a required valuation from a reserved task name", () => {
  const f = setup([roleTask("analysis.fundamentals")]);
  const artifact = assembleAgentArtifact("analysis", agentAnalysisReport(), {
    taskId: f.operation.taskId,
    specialty: "fundamentals",
    title: "Ordinary analysis",
    inputRefs: [],
    currency: "USD",
    referencePrice: null,
    scope: f.input.definition.scope,
  });
  const service = new ArtifactService(f.runs, new NumberService(f.runs));
  service.submitArtifact(f.operation, [artifact], "ordinary");
  expect(f.runs.view(f.operation).tasks[0]!.status).toBe("succeeded");
});

it.each(["input", "step", "result", "sensitivity"] as const)(
  "rejects an altered %s in a structured calculation snapshot",
  (field) => {
    const f = setup();
    const saved = calculateValuation(
      f.runs,
      f.operation,
      request(),
      "snapshot-integrity",
    );
    const report = agentAnalysisReport();
    report.content.valuation = materializeValuation(
      createValuationReader(f.runs, f.operation.runId),
      {
        companyProfile: "Synthetic company",
        methods: [
          {
            methodId: "comparable_multiples",
            suitability: "Revenue comparison",
            calculationIds: [saved.calculationId],
            limitations: [],
          },
        ],
        targetPriceBasis: null,
      },
    );
    const snapshot = report.content.valuation.methods[0]!.calculations[0]!;
    if (field === "input") snapshot.inputs[0]!.value = 0;
    else if (field === "step") snapshot.steps[0]!.value = 0;
    else if (field === "result") snapshot.perShareValues[0] = 0;
    else snapshot.sensitivities[0]!.perShareValues[0] = 0;
    expect(() =>
      validateCalculatedReport(
        createValuationReader(f.runs, f.operation.runId),
        report,
        "research",
      ),
    ).toThrow(/calculations/);
    expect(
      readValuationCalculation(f.runs, f.operation.runId, saved.calculationId),
    ).toEqual(saved);
  },
);

it("validates calculated results against their saved calculations", () => {
  const f = setup();
  const saved = calculateValuation(f.runs, f.operation, request(), "ps");
  const valuation = materializeValuation(
    createValuationReader(f.runs, f.operation.runId),
    {
      companyProfile: "Synthetic company",
      methods: [
        {
          methodId: "comparable_multiples",
          suitability: "Revenue comparison",
          calculationIds: [saved.calculationId],
          limitations: [],
        },
      ],
      targetPriceBasis: null,
    },
  );
  expect(valuation.methods[0]!.valueRange).toEqual({
    low: 13.5,
    high: 22.5,
    unit: "USD/share",
  });
  expect(saved.result.steps[0]!.label).toBe("Comparable metric");
  expect(valuation.methods[0]!.calculations[0]!.steps).toContainEqual({
    label: "Comparable metric",
    value: 45000000000,
    unit: "USD",
  });
  expect(valuation.methods[0]!.calculations[0]!.perShareValues).toEqual([
    13.5, 22.5,
  ]);
  const report = agentAnalysisReport();
  report.content.valuation = valuation;
  expect(() =>
    validateCalculatedReport(
      createValuationReader(f.runs, f.operation.runId),
      report,
      "research",
    ),
  ).not.toThrow();
  valuation.methods[0]!.valueRange!.high = 99;
  expect(() =>
    validateCalculatedReport(
      createValuationReader(f.runs, f.operation.runId),
      report,
      "research",
    ),
  ).toThrow(/valueRange/);
  valuation.methods[0]!.valueRange!.high = 22.5;
  valuation.methods[0]!.calculations[0]!.calculationId = "missing";
  expect(() =>
    validateCalculatedReport(
      createValuationReader(f.runs, f.operation.runId),
      report,
      "research",
    ),
  ).toThrow(/not registered/);
  valuation.methods[0]!.calculations[0]!.calculationId = saved.calculationId;
  f.runs.redo(
    { runId: f.operation.runId, identity: "coordinator" },
    f.operation.taskId,
    "redo",
  );
  expect(() =>
    materializeValuation(createValuationReader(f.runs, f.operation.runId), {
      companyProfile: valuation.companyProfile,
      methods: [
        {
          methodId: "comparable_multiples",
          suitability: "Revenue comparison",
          calculationIds: [saved.calculationId],
          limitations: [],
        },
      ],
      targetPriceBasis: null,
    }),
  ).toThrow(/superseded|unsuccessful/);
});

it("calculates selected methods separately and preserves their values and order in the report", async () => {
  const f = setup();
  const bindings = new SessionBindings();
  const agent = { id: "worker" } as Agent;
  bindings.bind(agent, {
    kind: "task",
    runId: f.operation.runId,
    taskId: f.operation.taskId,
    attempt: f.operation.attempt,
  });
  const calculate = createValuationTools(f.runs, bindings).find(
    ({ name }) => name === "stock_calculate_valuation",
  )!;
  const nav: ValuationRequest = {
    ...request(),
    methodId: "adjusted_net_assets",
    inputs: {
      assets: [{ label: "Assets", fairValue: 400, ownership: 1 }],
      liabilities: 50,
      priorityClaims: 0,
      disposalCosts: 0,
    },
    sensitivities: [],
  };
  const methods = [];
  for (const input of [nav, request()]) {
    const saved = (await calculate.execute(input, {
      agent,
      callId: input.methodId,
      signal: new AbortController().signal,
    } as ToolRunContext)) as ValuationCalculation;
    methods.push({
      methodId: input.methodId,
      suitability: "Synthetic method selected by the analyst.",
      calculationIds: [saved.calculationId],
      limitations: [],
    });
  }
  const report = agentAnalysisReport();
  report.content.valuation = materializeValuation(
    createValuationReader(f.runs, f.operation.runId),
    {
      companyProfile: "Synthetic company with asset and revenue inputs.",
      methods,
      targetPriceBasis: null,
    },
  );
  expect(
    report.content.valuation.methods.map(({ methodId, valueRange }) => ({
      methodId,
      valueRange,
    })),
  ).toEqual([
    {
      methodId: "adjusted_net_assets",
      valueRange: { low: 35, high: 35, unit: "USD/share" },
    },
    {
      methodId: "comparable_multiples",
      valueRange: { low: 13.5, high: 22.5, unit: "USD/share" },
    },
  ]);
  expect(methods[0]!.calculationIds).not.toEqual(methods[1]!.calculationIds);
  expect(() =>
    validateCalculatedReport(
      createValuationReader(f.runs, f.operation.runId),
      report,
      "research",
    ),
  ).not.toThrow();
});

it("keeps the native calculation schema compact while enforcing selected-method inputs", async () => {
  const f = setup();
  const bindings = new SessionBindings();
  const agent = { id: "worker" } as Agent;
  bindings.bind(agent, {
    kind: "task",
    runId: f.operation.runId,
    taskId: f.operation.taskId,
    attempt: f.operation.attempt,
  });
  const calculate = createValuationTools(f.runs, bindings).find(
    ({ name }) => name === "stock_calculate_valuation",
  )!;
  assertSupportedJsonSchema(calculate.parameters);
  expect(JSON.stringify(calculate.parameters).length).toBeLessThan(8000);
  expect(calculate.parameters).toMatchObject({
    properties: { inputs: { type: "object", additionalProperties: true } },
  });
  for (const value of [
    { ...request(), methodId: "adjusted_net_assets" },
    { ...request(), inputs: { ...request().inputs, unknown: 1 } },
  ]) {
    expect(validateJsonSchemaValue(calculate.parameters, value)).toEqual([]);
    await expect(
      calculate.execute(value, {
        agent,
        callId: "invalid-inputs",
        signal: new AbortController().signal,
      } as ToolRunContext),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  }
});

it("binds calculation tools to trusted tasks and authorizes all run reads", async () => {
  const f = setup();
  const bindings = new SessionBindings();
  const tools = createValuationTools(f.runs, bindings);
  const task = { id: "worker" } as Agent;
  bindings.bind(task, {
    kind: "task",
    runId: f.operation.runId,
    taskId: f.operation.taskId,
    attempt: f.operation.attempt,
  });
  const coordinator = { id: "coordinator" } as Agent;
  bindings.bind(coordinator, {
    kind: "coordinator",
    runIds: [f.operation.runId],
  });
  const call = (name: string, args: unknown, agent: Agent) =>
    tools
      .find((tool) => tool.name === name)!
      .execute(args, {
        agent,
        callId: name,
        signal: new AbortController().signal,
      } as ToolRunContext);
  const saved = (await call("stock_calculate_valuation", request(), task)) as {
    calculationId: string;
  };
  expect(
    await call(
      "stock_read_valuation_calculation",
      { runId: f.operation.runId, calculationId: saved.calculationId },
      coordinator,
    ),
  ).toMatchObject({ calculationId: saved.calculationId });
  await expect(
    call("stock_calculate_valuation", request(), coordinator),
  ).rejects.toThrow(/ACCESS_DENIED/);
  await expect(
    call("stock_calculate_valuation", request(), { id: "outside" } as Agent),
  ).rejects.toThrow(/ACCESS_DENIED/);
  await expect(
    call(
      "stock_read_valuation_calculation",
      { runId: "foreign", calculationId: saved.calculationId },
      task,
    ),
  ).rejects.toThrow(/ACCESS_DENIED/);
  await expect(
    call(
      "stock_read_valuation_method",
      { runId: "foreign", methodId: "comparable_multiples" },
      task,
    ),
  ).rejects.toThrow(/ACCESS_DENIED/);
});

it("shares calculation receipts with direct operations and restricts scoped reads", async () => {
  const f = setup();
  const bindings = new SessionBindings();
  const task = { id: "worker" } as Agent;
  bindings.bind(task, {
    kind: "task",
    runId: f.operation.runId,
    taskId: f.operation.taskId,
    attempt: f.operation.attempt,
  });
  const operations = createValuationOperations(f.runs, bindings);
  const exec = {
    agent: task,
    callId: "shared",
    signal: new AbortController().signal,
  } as ToolRunContext;
  const saved = operations.calculate(request(), "shared", exec);
  const tools = createValuationTools(f.runs, bindings);
  expect(await tools[0]!.execute(request(), exec)).toEqual(saved);
  const read = createValuationCalculationReader(operations, f.operation.runId);
  expect(
    await read.execute({ calculationId: saved.calculationId }, exec),
  ).toEqual(saved);
  await expect(
    read.execute(
      { calculationId: saved.calculationId, runId: "foreign" },
      exec,
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(() =>
    operations.read("foreign", saved.calculationId, exec),
  ).toThrowError(expect.objectContaining({ code: "ACCESS_DENIED" }));
  const unbound = { ...exec, agent: { id: task.id } as Agent };
  expect(() =>
    operations.calculate(request(), "unbound", unbound),
  ).toThrowError(expect.objectContaining({ code: "ACCESS_DENIED" }));
  expect(() =>
    operations.read(f.operation.runId, saved.calculationId, unbound),
  ).toThrowError(expect.objectContaining({ code: "ACCESS_DENIED" }));
  const aborted = new AbortController();
  const reason = new Error("valuation cancelled");
  aborted.abort(reason);
  const cancelled = { ...exec, signal: aborted.signal };
  expect(() => operations.calculate(request(), "cancelled", cancelled)).toThrow(
    reason,
  );
  expect(() =>
    operations.read(f.operation.runId, saved.calculationId, cancelled),
  ).toThrow(reason);
  await expect(tools[0]!.execute(request(), cancelled)).rejects.toThrow(reason);
  await expect(
    read.execute({ calculationId: saved.calculationId }, cancelled),
  ).rejects.toThrow(reason);
  expect(
    valuationCalculationCatalog(f.runs, f.operation.runId).map(
      ({ calculationId }) => calculationId,
    ),
  ).toEqual([saved.calculationId]);
});

it("resolves calculation references before atomically updating a confirmed draft", async () => {
  const f = setup();
  const saved = calculateValuation(f.runs, f.operation, request(), "valuation");
  const targetRequest = request();
  targetRequest.purpose = "target_price";
  targetRequest.inputs.multiples = [0.4];
  const target = calculateValuation(
    f.runs,
    f.operation,
    targetRequest,
    "target",
  );
  const selection = {
    companyProfile: "Synthetic company",
    methods: [
      {
        methodId: "comparable_multiples",
        suitability: "Revenue comparison",
        calculationIds: [saved.calculationId],
        limitations: [],
      },
    ],
    targetPriceBasis: "Synthetic forward revenue scenario",
  };
  const session = createReportDraft("decision_draft", () => "saved", {
    handoff: {},
    input: roleReportInput("decision_draft", f.runs, f.operation.runId, true),
  });
  const [write, read, , handoff] = session.tools;
  const exec = { signal: new AbortController().signal } as ToolRunContext;
  await write!.execute(
    {
      summary: "Original",
      valuation: selection,
      targetPrice: { calculationId: target.calculationId },
    },
    exec,
  );
  await handoff!.execute(
    {
      keyPoints: ["Saved calculation"],
      disagreements: [],
      risks: [],
      openQuestions: [],
    },
    exec,
  );
  const before = await read!.execute({ sections: null }, exec);
  expect(session.draft().content.targetPrice).toMatchObject({
    value: 18,
    calculationId: target.calculationId,
  });
  expect(session.draft().content.valuation?.methods[0]?.valueRange).toEqual({
    low: 13.5,
    high: 22.5,
    unit: "USD/share",
  });
  for (const patch of [
    {
      summary: "Must not persist",
      valuation: selection,
      targetPrice: { calculationId: "missing" },
    },
    {
      summary: "Must not persist",
      targetPrice: { calculationId: target.calculationId },
      valuation: {
        ...selection,
        methods: [{ ...selection.methods[0], calculationIds: ["missing"] }],
      },
    },
  ]) {
    await expect(write!.execute(patch, exec)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(await read!.execute({ sections: null }, exec)).toEqual(before);
  }
  await write!.execute({ summary: "Updated", valuation: selection }, exec);
  expect(await read!.execute({ sections: ["summary"] }, exec)).toMatchObject({
    draft: { summary: "Updated" },
    handoffConfirmed: false,
  });
});

function roleTask(
  id: string,
  outputKinds: OpenRunInput["definition"]["tasks"][number]["outputKinds"] = [
    "analysis",
  ],
): OpenRunInput["definition"]["tasks"][number] {
  return {
    id,
    executor: { kind: "role", role: "analyst", specialty: "fundamentals" },
    dependsOn: [],
    inputTasks: [],
    outputKinds,
    dataRequirements: [],
    instructionVersion: 1,
  };
}

it("binds a separate pricing report to a saved conditional calculation before any decision", () => {
  const f = setup([
    {
      ...roleTask("manager.pricing", ["pricing"]),
      executor: { kind: "role", role: "manager", specialty: "pricing" },
      valuation: "pricing",
    },
  ]);
  const inputs = request();
  inputs.purpose = "target_price";
  inputs.inputs.multiples = [0.5];
  const { calculationId } = calculateValuation(
    f.runs,
    f.operation,
    inputs,
    "conditional",
  );
  const resolved = roleReportInput(
    "pricing",
    f.runs,
    f.operation.runId,
    true,
  ).resolve({
    targetPriceScenarios: [{ condition: "Margins recover", calculationId }],
  });
  const report: AgentReport<"pricing"> = {
    summary: "Conditional pricing",
    content: {
      impliedExpectations: "Unavailable without a reference price.",
      priceDrivers: "Conditional multiple recovery.",
      valuation: null,
      targetPrice: null,
      targetPriceLimitation: "Waiting for confirmed margins.",
      targetPriceScenarios: resolved.targetPriceScenarios as NonNullable<
        AgentReport<"pricing">["content"]["targetPriceScenarios"]
      >,
    },
  };
  const artifact = assembleAgentArtifact("pricing", report, {
    taskId: f.operation.taskId,
    specialty: "pricing",
    title: "Pricing",
    inputRefs: [],
    currency: "USD",
    scope: f.input.definition.scope,
    referencePrice: null,
  });
  const service = new ArtifactService(f.runs, new NumberService(f.runs));
  if (artifact.kind !== "pricing")
    throw new Error("Expected a pricing artifact");
  const forged = structuredClone(artifact);
  forged.payload.report.content.targetPriceScenarios![0]!.targetPrice.value = 999;
  expect(() =>
    service.validateArtifact(f.operation, [forged], "wrong-price"),
  ).toThrow(/immutable/);
  const ref = service.submitArtifact(f.operation, [artifact], "pricing")
    .refs[0]!;
  expect(f.runs.readArtifact(ref).content).toMatchObject({
    kind: "pricing",
    payload: {
      report: {
        content: {
          targetPriceScenarios: [
            { targetPrice: { calculationId, value: 22.5 } },
          ],
        },
      },
    },
  });
});

it("rechecks saved values and retains only adopted calculations in a real continuation", () => {
  const f = setup([roleTask("A"), roleTask("B")]);
  const owner = { runId: f.operation.runId, identity: "coordinator" };
  const claim = f.runs.claim(owner, "B", "claim-b");
  const upstream = { ...f.operation, taskId: "B", attempt: claim.attempt };
  const source = request();
  source.inputs.multiples = [0.5];
  const part = calculateValuation(f.runs, upstream, source, "part");
  const adopted = calculateValuation(
    f.runs,
    f.operation,
    {
      ...source,
      methodId: "sum_of_parts",
      inputs: {
        parts: [
          { label: "B", ownership: 1, calculationId: part.calculationId },
        ],
        groupAssets: 0,
        groupLiabilities: 0,
        headOffice: { kind: "none" },
      },
      sensitivities: [],
    },
    "adopted",
  );
  const unused = calculateValuation(f.runs, f.operation, source, "unused");
  const report = agentAnalysisReport();
  report.content.valuation = materializeValuation(
    createValuationReader(f.runs, owner.runId),
    {
      companyProfile: "Synthetic company",
      methods: [
        {
          methodId: "sum_of_parts",
          suitability: "Separate valuation of the business",
          calculationIds: [adopted.calculationId],
          limitations: [],
        },
      ],
      targetPriceBasis: null,
    },
  );
  const target = calculationClaims([
    { calculationId: adopted.calculationId, value: 22.5 },
  ]);
  function artifact() {
    const content = assembleAgentArtifact("analysis", report, {
      taskId: "A",
      specialty: "fundamentals",
      title: "Sum of parts",
      inputRefs: [],
      currency: "USD",
      scope: f.input.definition.scope,
      referencePrice: null,
    });
    content.claims = target.content.claims;
    return content;
  }
  const numbers = new NumberService(f.runs);
  const artifacts = new ArtifactService(f.runs, numbers);
  const first = artifacts.submitArtifact(f.operation, [artifact()], "first")
    .refs[0]!;
  f.runs.redo(owner, "A", "redo-a");
  expect(
    numbers.checkNumbers(owner, { kind: "artifact", ref: first }).passed,
  ).toBe(true);
  expect(() => numbers.checkNumbers(f.operation, target)).toThrow(
    /superseded|unsuccessful/,
  );
  expect(() =>
    f.runs.dispatchForCall(owner, "A", "wrong-continuation", {
      attempt: 1,
      redoRequestId: "another-redo",
    }),
  ).toThrow(/expected continuation attempt/);
  const { claim: continued } = f.runs.dispatchForCall(
    owner,
    "A",
    "continue-a",
    {
      attempt: 1,
      redoRequestId: "redo-a",
    },
  );
  const current = { ...f.operation, attempt: continued.attempt };
  expect(f.runs.readAttempt(current).continuedFrom).toBe(1);
  expect(() =>
    readValuationCalculation(f.runs, owner.runId, unused.calculationId),
  ).toThrow(/superseded|unsuccessful/);
  report.summary = "Revised summary using the original valuation.";
  const revised = artifacts.submitArtifact(current, [artifact()], "revised")
    .refs[0]!;
  expect(revised.revision).toBe(first.revision + 1);
  f.reopen();
  expect(
    readValuationCalculation(f.runs, owner.runId, adopted.calculationId).result
      .perShareValues,
  ).toEqual([22.5]);
  expect(f.runs.redo(owner, "B", "redo-b").affectedTasks).toContain("A");
  const restoredNumbers = new NumberService(f.runs);
  expect(
    restoredNumbers.checkNumbers(owner, { kind: "artifact", ref: revised })
      .passed,
  ).toBe(true);
  expect(valuationCalculationCatalog(f.runs, owner.runId)).toEqual([]);
});

it.each([
  ["calculation", "redo"],
  ["report", "redo"],
  ["calculation", "cancel_task"],
  ["report", "cancel_task"],
] as const)(
  "invalidates independent downstream tasks adopting a %s dependency on %s",
  (adoption, action) => {
    const f = setup([roleTask("A"), roleTask("B")]);
    const source = request();
    source.inputs.multiples = [0.5];
    const a = calculateValuation(f.runs, f.operation, source, "a");
    const claim = f.runs.claim(
      { runId: f.operation.runId, identity: "coordinator" },
      "B",
      "claim-b",
    );
    const bOperation = {
      ...f.operation,
      taskId: "B",
      attempt: claim.attempt,
      identity: "worker-b",
      sessionId: "worker-b",
    };
    let bCalculationId: string;
    if (adoption === "calculation") {
      const combined: ValuationRequest = {
        ...source,
        methodId: "sum_of_parts",
        inputs: {
          parts: [{ label: "A", ownership: 1, calculationId: a.calculationId }],
          groupAssets: 0,
          groupLiabilities: 0,
          headOffice: { kind: "none" },
        },
        sensitivities: [],
      };
      const b = calculateValuation(f.runs, bOperation, combined, "b");
      expect(b.result.perShareValues).toEqual([22.5]);
      bCalculationId = b.calculationId;
    } else {
      bCalculationId = calculateValuation(
        f.runs,
        bOperation,
        source,
        "b-independent",
      ).calculationId;
      const report = agentAnalysisReport();
      report.content.valuation = materializeValuation(
        createValuationReader(f.runs, f.operation.runId),
        {
          companyProfile: "Synthetic company",
          methods: [
            {
              methodId: "comparable_multiples",
              suitability: "Revenue comparison",
              calculationIds: [a.calculationId],
              limitations: [],
            },
          ],
          targetPriceBasis: null,
        },
      );
      const artifact = assembleAgentArtifact("analysis", report, {
        taskId: "B",
        specialty: "fundamentals",
        title: "B adopts A",
        inputRefs: [],
        currency: "USD",
        scope: f.input.definition.scope,
        referencePrice: null,
      });
      new ArtifactService(f.runs, new NumberService(f.runs)).submitArtifact(
        bOperation,
        [artifact],
        "commit-b",
      );
    }
    f.reopen();
    if (adoption === "calculation") {
      const registered = f.runs
        .inputCatalog(f.operation.runId)
        .inputs.find(({ ref }) => ref.id === bCalculationId);
      expect(registered?.calculation).toEqual({
        taskId: "B",
        attempt: 1,
        dependencies: [a.calculationId],
      });
    } else {
      const registered = f.runs
        .referenceContext(f.operation.runId)
        .artifacts.find(({ taskId }) => taskId === "B");
      expect(registered?.dependencies).toEqual({
        inputRefs: [],
        calculationIds: [a.calculationId],
        evidenceRefs: [],
      });
    }
    const owner = { runId: f.operation.runId, identity: "coordinator" };
    if (action === "redo") f.runs.redo(owner, "A", "redo-a");
    else
      f.runs.cancelTask(
        owner,
        { taskId: "A", expectedAttempt: 1, reason: "Withdraw" },
        "cancel-a",
      );
    expect(f.runs.readAttempt(bOperation).status).toBe(
      action === "cancel_task" && adoption === "calculation"
        ? "cancelled"
        : "invalidated",
    );
    expect(
      f.runs.view(owner).tasks.find(({ taskId }) => taskId === "B")?.status,
    ).toBe(action === "redo" ? "pending" : "cancelled");
    expect(() =>
      readValuationCalculation(f.runs, f.operation.runId, bCalculationId),
    ).toThrow(/superseded|unsuccessful/);
    expect(valuationCalculationCatalog(f.runs, f.operation.runId)).toEqual([]);
  },
);

it.each(["different-value", "missing-calculation"] as const)(
  "rejects %s decision payload target claims diverging from their computed report target",
  (mutation) => {
    const f = setup([
      {
        ...roleTask("digest", ["digest"]),
        executor: { kind: "service", service: "digest" },
      },
      roleTask("analysis.fundamentals"),
      {
        ...roleTask("portfolio-price", ["decision_draft"]),
        dependsOn: ["digest", "analysis.fundamentals"],
        inputTasks: ["digest", "analysis.fundamentals"],
        valuation: "decision",
        executor: { kind: "role", role: "manager", specialty: "decision" },
      },
    ]);
    const digest = f.runs.commitArtifact(
      f.operation,
      [
        prepareArtifactCommit(
          {
            kind: "digest",
            title: "Synthetic digest",
            body: "Synthetic digest",
            inputRefs: [],
            claims: [],
            payload: {
              facts: [],
              disagreements: [],
              risks: [],
              gaps: [],
              numbers: [],
              upstreamRefs: [],
            },
          },
          [],
        ),
      ],
      "digest",
    ).refs[0]!;
    const owner = { runId: f.operation.runId, identity: "coordinator" };
    const fundamentalsTask = f.runs.claim(
      owner,
      "analysis.fundamentals",
      "forecast",
    );
    const forecastReport = agentAnalysisReport();
    const forecast = operatingForecast(f.input.definition.scope);
    forecast.forecast.periodStart = `${forecast.forecast.periodEnd.slice(0, 4)}-07-01`;
    forecastReport.content.operatingForecasts = [forecast];
    const fundamentals = f.runs.commitArtifact(
      {
        ...f.operation,
        taskId: fundamentalsTask.taskId,
        attempt: fundamentalsTask.attempt,
      },
      [
        prepareArtifactCommit(
          assembleAgentArtifact("analysis", forecastReport, {
            taskId: fundamentalsTask.taskId,
            specialty: "fundamentals",
            title: "Fixed fundamentals",
            inputRefs: [],
            currency: "USD",
            scope: f.input.definition.scope,
            referencePrice: null,
          }),
          [],
        ),
      ],
      "forecast",
    ).refs[0]!;
    const claimed = f.runs.claim(
      { runId: f.operation.runId, identity: "coordinator" },
      "portfolio-price",
      "manager",
    );
    const operation = {
      ...f.operation,
      taskId: "portfolio-price",
      attempt: claimed.attempt,
      identity: "manager",
      sessionId: "manager",
    };
    const inputs = request();
    inputs.inputs.multiples = [0.5];
    const valuation = calculateValuation(
      f.runs,
      operation,
      inputs,
      "valuation",
    );
    inputs.purpose = "target_price";
    const target = calculateValuation(f.runs, operation, inputs, "target");
    const locator = {
      taskId: fundamentalsTask.taskId,
      table: forecast.baseline.table,
      field: forecast.baseline.field,
      periodStart: forecast.forecast.periodStart,
      periodEnd: forecast.forecast.periodEnd,
    };
    const draftInput = roleReportInput(
      "decision_draft",
      f.runs,
      operation.runId,
      true,
      undefined,
      new Map([[locator.taskId, fundamentals]]),
    );
    const resolved = draftInput.resolve({
      pricingForecasts: [locator],
      targetPriceScenarios: ["Higher demand", "Higher margins"].map(
        (condition) => ({
          condition,
          calculationId: target.calculationId,
          pricingForecasts: [locator],
        }),
      ),
    });
    expect(resolved.pricingForecasts).toEqual([
      { ...locator, artifact: fundamentals },
    ]);
    const report: AgentReport<"decision_draft"> = {
      summary: "Synthetic decision",
      content: {
        thesis: ["Synthetic thesis"],
        pricingForecasts: resolved.pricingForecasts as NonNullable<
          AgentReport<"decision_draft">["content"]["pricingForecasts"]
        >,
        targetPriceScenarios: resolved.targetPriceScenarios as NonNullable<
          AgentReport<"decision_draft">["content"]["targetPriceScenarios"]
        >,
        targetPrice: materializeTargetPrice(
          createValuationReader(f.runs, operation.runId),
          target.calculationId,
        ),
        valuation: materializeValuation(
          createValuationReader(f.runs, operation.runId),
          {
            companyProfile: "Synthetic company",
            methods: [
              {
                methodId: "comparable_multiples",
                suitability: "Revenue comparison",
                calculationIds: [valuation.calculationId],
                limitations: [],
              },
            ],
            targetPriceBasis:
              "Unchanged shares and valuation assumptions at target date.",
          },
        ),
        risks: [],
        riskResponses: [],
        invalidationConditions: [],
        limitations: [],
      },
    };
    const artifact = assembleAgentArtifact("decision_draft", report, {
      taskId: operation.taskId,
      specialty: "decision",
      title: "Computed decision",
      inputRefs: [digest, fundamentals],
      currency: "USD",
      scope: f.input.definition.scope,
      referencePrice: null,
    });
    const service = new ArtifactService(f.runs, new NumberService(f.runs));
    expect(() =>
      service.validateArtifact(operation, [artifact], "correct"),
    ).not.toThrow();
    if (artifact.kind !== "decision_draft")
      throw new Error("Expected decision draft");
    const withInvalidReference = structuredClone(artifact);
    const unexpectedAnswer = structuredClone(artifact);
    (
      unexpectedAnswer.payload.report as AgentReport<"decision_draft">
    ).content.questionAnswers = [
      { question: "Unrequested question", answer: "Answer" },
    ];
    expect(() =>
      service.validateArtifact(
        operation,
        [unexpectedAnswer],
        "unknown-question",
      ),
    ).toThrow(/questionAnswers/);
    (
      withInvalidReference.payload.report as AgentReport<"decision_draft">
    ).content.pricingForecasts![0]!.periodEnd = "2030-09-30";
    expect(() =>
      service.validateArtifact(
        operation,
        [withInvalidReference],
        "wrong-period",
      ),
    ).toThrow(/each citation must match/);
    (
      withInvalidReference.payload.report as AgentReport<"decision_draft">
    ).content.pricingForecasts![0] = {
      ...locator,
      artifact: fundamentals,
      periodStart: `${locator.periodEnd.slice(0, 4)}-01-01`,
    };
    expect(() =>
      service.validateArtifact(
        operation,
        [withInvalidReference],
        "wrong-start",
      ),
    ).toThrow(/each citation must match/);
    const withoutReference = structuredClone(artifact);
    delete (withoutReference.payload.report as AgentReport<"decision_draft">)
      .content.pricingForecasts;
    expect(() =>
      service.validateArtifact(
        operation,
        [withoutReference],
        "missing-forecast",
      ),
    ).toThrow(/cite at least one fixed operating forecast/);
    const conditional = structuredClone(artifact);
    const second = (conditional.payload.report as AgentReport<"decision_draft">)
      .content.targetPriceScenarios![1]!;
    second.pricingForecasts![0]!.artifact = {
      ...fundamentals,
      revision: fundamentals.revision + 1,
    };
    expect(() =>
      service.validateArtifact(operation, [conditional], "wrong-version"),
    ).toThrow(
      /targetPriceScenarios\[1\].pricingForecasts: each citation must match/,
    );
    delete second.pricingForecasts;
    expect(() =>
      service.validateArtifact(
        operation,
        [conditional],
        "missing-scenario-citation",
      ),
    ).toThrow(/targetPriceScenarios\[1\].pricingForecasts: cite at least one/);
    const forged = structuredClone(artifact);
    const targetClaim = forged.claims.find(
      ({ id }) => id === "decision.target",
    )!;
    if (targetClaim.kind !== "estimated")
      throw new Error("Expected estimated target");
    if (mutation === "different-value") {
      targetClaim.value = 99;
      delete targetClaim.calculationId;
    } else delete targetClaim.calculationId;
    expect(() =>
      service.validateArtifact(operation, [forged], mutation),
    ).toThrow();
  },
);
