import assert from "node:assert/strict";
import console from "node:console";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL, URL } from "node:url";

const baselinePath = process.argv[2];
if (baselinePath === undefined)
  throw new Error(
    "Usage: benchmark-kline-readers.mjs <baseline-core.mjs> [candidate-core.mjs] [eastmoney|yahoo]",
  );
const paths = [baselinePath, process.argv[3] ?? "dist/core.mjs"];
const modules = await Promise.all(
  paths.map((path) => import(pathToFileURL(resolve(path)).href)),
);
const iterations = 200;
const batches = 9;
const warmup = 50;
const scope = {
  security: {
    id: "CN:002594.SZ",
    market: "CN",
    symbol: "002594.SZ",
    exchange: "SZ",
    currency: "CNY",
    timeZone: "Asia/Shanghai",
  },
  date: "2026-10-27",
  cutoff: "2026-10-27T10:00:00.000Z",
};
const cases = [
  { name: "stock-query", secid: "0.002594", volume: 12300 },
  {
    name: "stock-collection",
    task: "market.daily",
    secid: "0.002594",
    volume: 12300,
  },
  {
    name: "index-collection",
    task: "benchmark.shanghai.daily",
    secid: "1.000001",
    volume: 123,
  },
  {
    name: "gold-collection",
    task: "benchmark.gold.daily",
    secid: "122.XAU",
    volume: undefined,
  },
  { name: "yahoo-stock-query", symbol: "NVDA", volume: 123 },
  {
    name: "yahoo-fx-collection",
    task: "benchmark.usdcny.daily",
    symbol: "CNY=X",
    close: 6.68,
    volume: undefined,
  },
];
const selectedCases = cases.filter(
  (scenario) =>
    process.argv[4] === undefined ||
    (scenario.secid === undefined ? "yahoo" : "eastmoney") === process.argv[4],
);
assert.ok(selectedCases.length > 0, "Select eastmoney or yahoo");

function runner(core, scenario, dates) {
  const http = new core.HttpClient({
    timeoutMs: 10000,
    maxConcurrency: 1,
    minIntervalMs: 0,
  });
  const provider = scenario.secid === undefined ? "yahoo" : "eastmoney";
  const [market, code] = scenario.secid?.split(".") ?? [];
  const equity = scenario.task === undefined;
  const text = JSON.stringify(
    provider === "eastmoney"
      ? {
          rc: 0,
          data: {
            market: Number(market),
            code,
            name: "Fixed benchmark",
            klines: dates.map(
              (date) => `${date},80,82,83,79,123,456,5,2.5,2,0.5`,
            ),
          },
        }
      : {
          chart: {
            error: null,
            result: [
              {
                meta: {
                  symbol: scenario.symbol,
                  currency: equity ? "USD" : "CNY",
                  instrumentType: equity ? "EQUITY" : "CURRENCY",
                  dataGranularity: "1d",
                  exchangeTimezoneName: equity
                    ? "America/New_York"
                    : "Europe/London",
                  longName: "Fixed benchmark",
                },
                timestamp: dates.map(
                  (date) => Date.parse(`${date}T15:00:00Z`) / 1000,
                ),
                indicators: {
                  quote: [
                    {
                      open: dates.map(() => 80),
                      close: dates.map(() => scenario.close ?? 82),
                      high: dates.map(() => 83),
                      low: dates.map(() => 79),
                      volume: dates.map(() => 123),
                    },
                  ],
                },
              },
            ],
          },
        },
  );
  let requests = 0;
  http.forSource = () => http;
  http.getText = async () => {
    requests++;
    return text;
  };
  const adapter =
    provider === "eastmoney"
      ? new core.EastmoneyMarketAdapter(http)
      : new core.YahooMarketAdapter(http);
  const queryScope =
    provider === "yahoo"
      ? {
          ...scope,
          security: {
            id: "US:NVDA",
            market: "US",
            symbol: "NVDA",
            exchange: "NASDAQ",
            currency: "USD",
            timeZone: "America/New_York",
          },
        }
      : scope;
  const tasks = core.createCollectionTaskFactory(
    http,
    () => {
      throw new Error("Unexpected source query");
    },
    { secCiks: {} },
  )(scope, {
    enabledSources: ["eastmoney-market", "benchmarks", "yahoo"],
    freshness: { market: 86400000, fundamentals: 86400000, macro: 86400000 },
  });
  const task =
    scenario.task === undefined
      ? undefined
      : tasks.find(
          (task) => task.id === scenario.task && task.provider === provider,
        );
  if (scenario.task !== undefined) assert.ok(task);
  return {
    run:
      task === undefined
        ? () =>
            adapter.query({
              scope: queryScope,
              startDate: dates[0],
              maxAgeMs: 86400000,
            })
        : () => task.run(),
    calls: () => requests,
    close: () => http.close(),
  };
}

function stableResult(envelope) {
  const result = { ...envelope, source: { ...envelope.source } };
  delete result.retrievedAt;
  // Query ordering is transport-equivalent; all parameters must still match.
  const url = new URL(result.source.url);
  url.searchParams.sort();
  result.source.url = url.href;
  return result;
}
function summary(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    medianMs: sorted[Math.floor(sorted.length / 2)],
    minMs: sorted[0],
    maxMs: sorted.at(-1),
  };
}

console.log(
  JSON.stringify({
    node: process.version,
    platform: process.platform,
    cpu: cpus()[0].model,
    baseline: resolve(paths[0]),
    candidate: resolve(paths[1]),
    iterations,
    batches,
    warmup,
    network: false,
  }),
);
for (const inputRows of [60, 180, 720]) {
  const dates = [];
  for (
    let time = Date.parse("2026-10-26T00:00:00Z");
    dates.length < inputRows;
    time -= 86400000
  ) {
    const date = new Date(time);
    if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6)
      dates.unshift(date.toISOString().slice(0, 10));
  }
  for (const scenario of selectedCases) {
    const runners = modules.map((core) => runner(core, scenario, dates));
    try {
      const results = await Promise.all(runners.map((entry) => entry.run()));
      assert.deepEqual(stableResult(results[0]), stableResult(results[1]));
      for (const result of results) {
        const rows = result.data.bars ?? result.data.rows;
        assert.equal(rows.length, scenario.task === undefined ? inputRows : 60);
        const values = rows.at(-1).values ?? rows.at(-1);
        assert.equal(values.close, scenario.close ?? 82);
        assert.equal(values.volume, scenario.volume);
      }
      for (let index = 0; index < warmup; index++)
        for (const entry of runners) await entry.run();
      const before = runners.map((entry) => entry.calls());
      const samples = [[], []];
      for (let batch = 0; batch < batches; batch++) {
        for (const index of batch % 2 === 0 ? [0, 1] : [1, 0]) {
          const start = performance.now();
          for (let iteration = 0; iteration < iterations; iteration++)
            await runners[index].run();
          samples[index].push((performance.now() - start) / iterations);
        }
      }
      const sourceCallsPerRun = runners.map(
        (entry, index) =>
          (entry.calls() - before[index]) / (iterations * batches),
      );
      assert.deepEqual(sourceCallsPerRun, [1, 1]);
      const [baseline, candidate] = samples.map(summary);
      console.log(
        JSON.stringify({
          scenario: scenario.name,
          inputRows,
          sourceCallsPerRun,
          baseline,
          candidate,
          speedup: baseline.medianMs / candidate.medianMs,
        }),
      );
    } finally {
      await Promise.all(runners.map((entry) => entry.close()));
    }
  }
}
