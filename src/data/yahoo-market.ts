import type { DataEnvelope, MarketData } from "../contracts/data.js";
import type { MarketCapability, MarketQuery } from "../contracts/market.js";
import type { HttpClient } from "./http.js";
import { usTradingDate } from "./market-session.js";
import { SOURCE_VERSIONS } from "./versions.js";
import {
  marketCapability,
  marketEnvelope,
  requireMarketCoverage,
} from "./market.js";
import { sourceError } from "./source.js";
import { yahooChart } from "./yahoo-chart.js";

export class YahooMarketAdapter {
  readonly capability: MarketCapability = {
    ...marketCapability("yahoo", "US"),
    ...SOURCE_VERSIONS["market/yahoo"],
  };

  constructor(private readonly http: HttpClient) {}

  async query(
    query: MarketQuery,
    signal?: AbortSignal,
  ): Promise<DataEnvelope<MarketData>> {
    requireMarketCoverage(query, this.capability);
    const symbol = query.scope.security.symbol.replaceAll(".", "-");
    const response = await yahooChart(
      this.http,
      {
        symbol,
        interval: "1d",
        start: query.startDate,
        end: query.scope.date,
        fields: "ohlcv",
      },
      signal,
    );
    const { meta, quote } = response;
    if (
      meta.symbol !== symbol ||
      meta.currency !== "USD" ||
      meta.exchangeTimezoneName !== "America/New_York" ||
      meta.instrumentType !== "EQUITY"
    ) {
      sourceError(
        "meta",
        "security, currency, time zone, interval or instrument does not match the requested stock",
      );
    }
    const values = response.timestamps.map((timestamp, index) => ({
      date: usTradingDate(timestamp * 1000),
      open: quote.open[index]!,
      high: quote.high[index]!,
      low: quote.low[index]!,
      close: quote.close[index]!,
      volume: quote.volume[index]!,
    }));
    return marketEnvelope(
      values,
      query,
      this.capability,
      response.url,
      response.retrievedAt,
    );
  }
}
