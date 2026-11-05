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
interface ClosingValue {
  timestamp: number;
  close: number | null;
}
interface OhlcvValue extends ClosingValue {
  open: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
}
interface ChartResponse<Row> {
  rows: Row[];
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
): Promise<ChartResponse<OhlcvValue>>;
export function yahooChart(
  http: HttpClient,
  request: ChartRequest & { fields: "close" },
  signal?: AbortSignal,
): Promise<ChartResponse<ClosingValue>>;
/** Source timestamps and quote values; trading dates and price rules belong to the consumer. */
export async function yahooChart(
  http: HttpClient,
  request: ChartRequest & { fields: "ohlcv" | "close" },
  signal?: AbortSignal,
): Promise<ChartResponse<ClosingValue | OhlcvValue>> {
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
  const timestamps = sourceArray(data.timestamp, "timestamp");
  const quotes = sourceArray(
    sourceObject(data.indicators, "indicators").quote,
    "indicators.quote",
  );
  if (quotes.length !== 1)
    sourceError("indicators.quote", "expected one quote series");
  const quote = sourceObject(quotes[0], "indicators.quote[0]");
  function column(field: string): unknown[] | undefined {
    if (ohlcv && quote[field] === undefined) return undefined;
    const values = sourceArray(quote[field], `quote.${field}`);
    if (values.length !== timestamps.length)
      sourceError(`quote.${field}`, "length differs from timestamps");
    return values;
  }
  const closes = column("close");
  const opens = ohlcv ? column("open") : undefined;
  const highs = ohlcv ? column("high") : undefined;
  const lows = ohlcv ? column("low") : undefined;
  const volumes = ohlcv ? column("volume") : undefined;
  const rows = timestamps.map((timestamp, index) => {
    if (
      typeof timestamp !== "number" ||
      !Number.isSafeInteger(timestamp) ||
      !Number.isFinite(new Date(timestamp * 1000).getTime())
    )
      sourceError("timestamp", "expected valid integer Unix seconds");
    const close = sourceNumber(closes?.[index], "close");
    return ohlcv
      ? {
          timestamp,
          close,
          open: sourceNumber(opens?.[index], "open"),
          high: sourceNumber(highs?.[index], "high"),
          low: sourceNumber(lows?.[index], "low"),
          volume: sourceNumber(volumes?.[index], "volume"),
        }
      : { timestamp, close };
  });
  return { rows, meta, url: url.href, retrievedAt };
}
