import { ResearchError } from "../contracts/errors.js";
import type { HttpClient } from "./http.js";
import { DAY_MS, sourceNumber } from "./market.js";
import {
  parseSourceJson,
  sourceArray,
  sourceError,
  sourceObject,
} from "./source.js";

interface ChartRequest {
  symbol: string;
  interval: "1d" | "1wk" | "1mo";
  start: string;
  end: string;
}
interface ClosingQuote {
  close: (number | null)[];
}
interface OhlcvQuote extends ClosingQuote {
  open: (number | null)[];
  high: (number | null)[];
  low: (number | null)[];
  volume: (number | null)[];
}
interface ChartResponse<Quote> {
  timestamps: number[];
  quote: Quote;
  meta: Record<string, unknown>;
  url: string;
  retrievedAt: string;
}

export function yahooChartEndpoint(symbol: string): string {
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`;
}

export function yahooChart(
  http: HttpClient,
  request: ChartRequest & { fields: "ohlcv" },
  signal?: AbortSignal,
): Promise<ChartResponse<OhlcvQuote>>;
export function yahooChart(
  http: HttpClient,
  request: ChartRequest & { fields: "close" },
  signal?: AbortSignal,
): Promise<ChartResponse<ClosingQuote>>;
/** Aligned source columns; consumers assign trading dates and construct their own rows. */
export async function yahooChart(
  http: HttpClient,
  request: ChartRequest & { fields: "ohlcv" | "close" },
  signal?: AbortSignal,
): Promise<ChartResponse<ClosingQuote | OhlcvQuote>> {
  const ohlcv = request.fields === "ohlcv";
  const url = new URL(yahooChartEndpoint(request.symbol));
  url.search = new URLSearchParams({
    period1: String(Date.parse(`${request.start}T00:00:00Z`) / 1000),
    period2: String((Date.parse(`${request.end}T00:00:00Z`) + DAY_MS) / 1000),
    interval: request.interval,
    ...(ohlcv && {
      includeAdjustedClose: "false",
      includePrePost: "false",
    }),
  }).toString();
  const text = await http.getText(url, {
    ...(signal && { signal }),
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  const retrievedAt = new Date().toISOString();
  const chart = sourceObject(parseSourceJson(text).chart, "chart");
  if (chart.error !== null)
    throw new ResearchError(
      "SOURCE_UNAVAILABLE",
      "Yahoo chart reported an error.",
      { cause: chart.error },
    );
  const results = sourceArray(chart.result, "chart.result");
  if (results.length !== 1)
    sourceError("chart.result", "expected one instrument");
  const data = sourceObject(results[0], "chart.result[0]");
  const meta = sourceObject(data.meta, "meta");
  if (meta.dataGranularity !== request.interval)
    sourceError("meta.dataGranularity", "interval does not match the request");
  const timestamps = sourceArray(data.timestamp, "timestamp").map((value) => {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      !Number.isFinite(new Date(value * 1000).getTime())
    )
      sourceError("timestamp", "expected valid integer Unix seconds");
    return value;
  });
  const quotes = sourceArray(
    sourceObject(data.indicators, "indicators").quote,
    "indicators.quote",
  );
  if (quotes.length !== 1)
    sourceError("indicators.quote", "expected one quote series");
  const quote = sourceObject(quotes[0], "indicators.quote[0]");
  function column(field: string): (number | null)[] {
    if (ohlcv && quote[field] === undefined) return timestamps.map(() => null);
    const values = sourceArray(quote[field], `quote.${field}`);
    if (values.length !== timestamps.length)
      sourceError(`quote.${field}`, "length differs from timestamps");
    return values.map((value) => sourceNumber(value, field));
  }
  const close = column("close");
  return {
    timestamps,
    quote: ohlcv
      ? {
          close,
          open: column("open"),
          high: column("high"),
          low: column("low"),
          volume: column("volume"),
        }
      : { close },
    meta,
    url: url.href,
    retrievedAt,
  };
}
