import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createUsCollectionTasks } from "../../src/data/collection-us.js";
import { SqliteCache } from "../../src/cache/index.js";
import { createCollectionTaskFactory } from "../../src/data/collection-tasks.js";
import type { ReadSource } from "../../src/contracts/query.js";
import { ResearchError } from "../../src/contracts/errors.js";
import { CollectionService } from "../../src/services/collection/index.js";
import { HttpClient } from "../../src/data/http.js";
import { SecConceptAdapter } from "../../src/data/sec-concept.js";
import { YahooMarketAdapter } from "../../src/data/yahoo-market.js";
import { collectionSummary } from "../../src/services/collection/view.js";
import { US_SECURITY } from "../fixtures/market.js";
import { secConcept, secFact } from "../fixtures/sec-concept.js";

const scope = {
  security: US_SECURITY,
  date: "2026-10-26",
  cutoff: "2026-10-26T22:00:00.000Z",
};
const options = {
  enabledSources: ["sec"],
  freshness: { market: 0, fundamentals: 0, macro: 0 },
  ttl: { market: 0, fundamentals: 0, macro: 0, research: 0 },
};
const secCiks = { [US_SECURITY.id]: "0001045810" };

describe("configured US collection", () => {
  it("collects required Yahoo daily market data on the first trading day of 2027", async () => {
    const firstSession = {
      ...scope,
      date: "2027-01-04",
      cutoff: "2027-01-04T21:00:00.000Z",
    };
    const http = new HttpClient({
      timeoutMs: 1000,
      maxConcurrency: 1,
      minIntervalMs: 0,
    });
    const payload = JSON.parse(
      readFileSync(
        new URL("../fixtures/sources/yahoo-nvda.json", import.meta.url),
        "utf8",
      ),
    );
    const chart = payload.chart.result[0];
    chart.timestamp = [Date.parse("2027-01-04T14:30:00Z") / 1000];
    const quote = chart.indicators.quote[0];
    for (const field of Object.keys(quote)) quote[field] = [quote[field][0]];
    const get = vi
      .spyOn(http, "getText")
      .mockResolvedValue(JSON.stringify(payload));
    const yahoo = new YahooMarketAdapter(http);
    const read: ReadSource = (selectedScope, request, signal) => {
      if (request.provider !== "yahoo") throw new Error("Expected Yahoo");
      return yahoo.query(
        { scope: selectedScope, ...request.parameters },
        signal,
      );
    };
    const cache = new SqliteCache({ path: ":memory:", maxEntries: 1 });
    const collection = new CollectionService(
      createCollectionTaskFactory(http, read, { secCiks }),
      cache,
      { ...options, enabledSources: ["yahoo"] },
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(firstSession.cutoff));
    try {
      const snapshot = await collection.collectNode(firstSession, "required");
      expect(snapshot.failures).toEqual([]);
      expect(snapshot.packets).toMatchObject([
        {
          id: "market.daily",
          envelope: {
            asOf: firstSession.cutoff,
            stale: false,
            data: { rows: [{ date: firstSession.date, complete: true }] },
          },
        },
      ]);
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      try {
        await collection.close();
      } finally {
        cache.close();
        await http.close();
      }
    }
  });

  it("reuses SEC tables for the same issuer and requeries after correcting the CIK", async () => {
    const oldCik = secCiks[US_SECURITY.id]!;
    const newCik = "0000019617";
    const http = new HttpClient({
      timeoutMs: 1000,
      maxConcurrency: 1,
      minIntervalMs: 0,
    });
    const get = vi.spyOn(http, "getText").mockImplementation(async (url) => {
      const [, cik, tag] = /CIK(\d+)\/us-gaap\/([^/]+)\.json$/u.exec(
        String(url),
      )!;
      const val = cik === oldCik ? 100 : 240;
      return JSON.stringify(
        secConcept(
          [
            secFact({
              start: "2025-08-01",
              end: "2025-10-31",
              filed: "2025-12-01",
              val,
            }),
            secFact({
              start: "2025-02-01",
              end: "2026-01-31",
              filed: "2026-03-01",
              form: "10-K",
              val: val * 4,
            }),
          ],
          { cik: Number(cik), tag },
        ),
      );
    });
    const sec = new SecConceptAdapter(http, "Cedar Research test@example.com");
    const read: ReadSource = (selectedScope, request, signal) => {
      if (request.provider !== "sec") throw new Error("Expected SEC");
      return sec.query({ scope: selectedScope, ...request.parameters }, signal);
    };
    const cache = new SqliteCache({ path: ":memory:", maxEntries: 10 });
    const collect = async (cik: string) => {
      const collection = new CollectionService(
        createCollectionTaskFactory(http, read, {
          secCiks: { [US_SECURITY.id]: cik },
        }),
        cache,
        {
          ...options,
          freshness: { ...options.freshness, fundamentals: 400 * 86_400_000 },
          ttl: { ...options.ttl, fundamentals: 60_000 },
        },
      );
      try {
        return await collection.collect(scope);
      } finally {
        await collection.close();
      }
    };
    try {
      const first = await collect(oldCik);
      expect(first.packets.map(({ envelope }) => envelope.source.url)).toEqual(
        expect.arrayContaining([
          expect.stringContaining(`CIK${oldCik}/us-gaap/Revenue`),
          expect.stringContaining(`CIK${oldCik}/us-gaap/NetIncomeLoss`),
        ]),
      );
      await collect(oldCik);
      expect(get).toHaveBeenCalledTimes(2);

      const corrected = await collect(newCik);
      expect(get).toHaveBeenCalledTimes(4);
      for (const field of ["revenue", "netIncome"]) {
        const source = corrected.packets.find(
          ({ id }) => id === `financial.${field}`,
        )!.envelope;
        expect(source.source.url).toContain(`CIK${newCik}/`);
        expect(source.data.rows[0]!.values[field]).toBe(240);
      }
      const metrics = corrected.packets.find(
        ({ id }) => id === "financial.metrics",
      )!;
      expect(collectionSummary(metrics.id, metrics.envelope).range).toEqual({
        from: "2025-10-31",
        to: "2026-01-31",
      });
    } finally {
      cache.close();
      await http.close();
    }
  });

  it("clips the fixed daily lookback at the configured source's historical coverage", async () => {
    const earlyScope = {
      ...scope,
      date: "2024-01-03",
      cutoff: "2024-01-03T22:00:00.000Z",
    };
    const query = vi
      .fn()
      .mockRejectedValue(new Error("fixture stop after observing the request"));
    const tasks = createUsCollectionTasks(
      query,
      earlyScope,
      { ...options, enabledSources: ["yahoo"] },
      secCiks,
    );
    await expect(tasks[0]!.run()).rejects.toThrow("fixture stop");
    expect(query).toHaveBeenCalledWith(
      earlyScope,
      expect.objectContaining({
        parameters: expect.objectContaining({ startDate: "2024-01-01" }),
      }),
      undefined,
    );
  });
  it("retains different reporting periods with a common end date and the selected filing lineage", async () => {
    const query = vi.fn().mockResolvedValue({
      dataset: "fundamentals",
      data: {
        field: "revenue",
        currency: "USD",
        concept: { taxonomy: "us-gaap", tag: "Revenues" },
        observations: [
          {
            periodStart: "2026-01-01",
            periodEnd: "2026-06-30",
            value: 10,
            filed: "2026-08-01",
            accession: "old",
            form: "10-Q",
            filingUrl: "https://example.com/old",
            availableAt: null,
          },
          {
            periodStart: "2026-04-01",
            periodEnd: "2026-06-30",
            value: 6,
            filed: "2026-08-01",
            accession: "quarter",
            form: "10-Q",
            filingUrl: "https://example.com/quarter",
            availableAt: null,
          },
          {
            periodStart: "2026-01-01",
            periodEnd: "2026-06-30",
            value: 11,
            filed: "2026-08-02",
            accession: "revised",
            form: "10-Q/A",
            filingUrl: "https://example.com/revised",
            availableAt: null,
          },
        ],
      },
      source: {
        provider: "sec",
        url: "https://example.com/concept",
        adapterVersion: "1",
        normalizationVersion: "1",
      },
      asOf: "2026-06-30T23:59:59.999Z",
      availableAt: null,
      retrievedAt: scope.cutoff,
      cutoff: scope.cutoff,
      ageMs: 1,
      stale: true,
      historicalKnowledge: "unverified",
      gaps: [
        {
          code: "stale",
          field: "/data/observations",
          detail: "Original freshness warning.",
        },
      ],
    });
    const tasks = createUsCollectionTasks(query, scope, options, secCiks);
    const result = await tasks[0]!.run();
    expect(result.data.rows).toHaveLength(2);
    expect(result.data.rows).toContainEqual(
      expect.objectContaining({
        periodStart: "2026-01-01",
        values: { revenue: 11 },
        publishedDate: "2026-08-02",
        filing: {
          accession: "revised",
          form: "10-Q/A",
          url: "https://example.com/revised",
        },
      }),
    );
    expect(result.data.rows).toContainEqual(
      expect.objectContaining({
        periodStart: "2026-04-01",
        values: { revenue: 6 },
      }),
    );
    expect(result.gaps).toContainEqual(
      expect.objectContaining({
        code: "stale",
        detail: "Original freshness warning.",
      }),
    );
  });

  it("propagates cache or internal contract failures instead of recording a source gap", async () => {
    const error = new ResearchError("STORAGE_FAILED", "Cache is unavailable.");
    const query = vi.fn().mockRejectedValue(error) as ReadSource;
    const http = new HttpClient({
      timeoutMs: 1000,
      maxConcurrency: 1,
      minIntervalMs: 0,
    });
    const cache = {
      get: vi.fn().mockReturnValue(undefined),
      set: vi.fn(),
    };
    const service = new CollectionService(
      createCollectionTaskFactory(http, query, { secCiks }),
      cache,
      options,
    );
    try {
      await expect(service.collect(scope)).rejects.toBe(error);
    } finally {
      await service.close();
      await http.close();
    }
  });
});
