import { expect, it } from "vitest";
import type { OperatingForecast } from "../../src/contracts/agent-reports.js";
import type { CollectionSnapshot } from "../../src/contracts/collection.js";
import {
  compareOperatingForecasts,
  renderOperatingComparisons,
} from "../../src/app/review-preparation/operating.js";
import { MARKET_FIXTURE, US_SECURITY } from "../fixtures/market.js";

const scope = {
  security: US_SECURITY,
  date: "2025-03-28",
  cutoff: "2025-03-28T20:00:00.000Z",
};
const forecast: OperatingForecast = {
  metric: "Revenue",
  unit: "USD",
  baseline: {
    table: "financial.income",
    field: "REVENUE",
    periodEnd: "2023-12-31",
    rowIndex: 0,
    value: 100,
    availableAt: null,
    publishedDate: "2024-02-20",
  },
  forecast: {
    periodEnd: "2024-12-31",
    low: 110,
    high: 115,
    expectedDisclosureDate: "2025-03-01",
  },
  mechanism: "Increasing orders",
  invalidation: "Falling orders",
};
const actuals: CollectionSnapshot = {
  schemaVersion: 1,
  scope,
  failures: [],
  packets: [
    {
      id: "financial.income",
      envelope: {
        ...MARKET_FIXTURE,
        dataset: "fundamentals",
        data: {
          table: "financial.income",
          title: "Income",
          basis: "year_to_date",
          currency: "USD",
          columns: { REVENUE: { label: "Revenue", unit: "USD" } },
          rows: [
            {
              date: "2024-12-31",
              complete: true,
              asOf: "2024-12-31T00:00:00.000Z",
              availableAt: null,
              publishedDate: "2025-02-27",
              values: { REVENUE: 118 },
            },
          ],
        },
      },
    },
  ],
};
const table = actuals.packets[0]!.envelope.data;
const original = [
  {
    ...table,
    rows: [{ ...table.rows[0]!, date: "2023-12-31", values: { REVENUE: 100 } }],
  },
];

it("computes the observed interval miss and carry-forward error from the same field and period basis", () => {
  const result = compareOperatingForecasts(
    [forecast],
    original,
    actuals,
    scope,
  );
  expect(result).toMatchObject([
    { status: "observed", actual: 118, forecastError: 3, baselineError: 18 },
  ]);
  expect(renderOperatingComparisons(result)).toContain("距预测区间 3 USD");
});

it("distinguishes a pending disclosure from an overdue value unavailable as of the cutoff", () => {
  const changed = structuredClone(actuals);
  changed.packets[0]!.envelope.data.rows[0]!.publishedDate = "2025-04-01";
  expect(
    compareOperatingForecasts([forecast], original, changed, scope),
  ).toMatchObject([{ status: "unavailable" }]);
  const earlier = {
    ...scope,
    date: "2025-02-28",
    cutoff: "2025-02-28T20:00:00.000Z",
  };
  expect(
    compareOperatingForecasts([forecast], original, changed, earlier),
  ).toMatchObject([{ status: "pending" }]);
  changed.packets[0]!.envelope.data.rows[0]!.publishedDate = "2025-02-27";
  changed.packets[0]!.envelope.data.basis = "single_quarter";
  expect(
    compareOperatingForecasts([forecast], original, changed, scope),
  ).toMatchObject([{ status: "unavailable" }]);
});
