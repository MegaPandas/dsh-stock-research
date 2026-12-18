# DSH Stock Research

[简体中文](docs/README.zh-CN.md) · **English**

**Research individual Chinese A-shares and US stocks in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).**

Ask a question, run a quick or in-depth study, or revisit a past report. The main agent coordinates specialist agents working from fixed data snapshots. The plugin saves the evidence behind each report and never executes trades.

[Features](#features) · [Installation](#installation) · [Start a study](#start-a-study) · [Commands](#commands) · [Research workflow](#research-workflow) · [Settings](#settings) · [Data sources](#data-sources) · [Troubleshooting](#troubleshooting) · [Local development](#local-development)

## Features

- Ask specific questions about a stock using a snapshot of the available data.
- Run a quick or deep study with specialist analysis, a bull and bear debate, and risk review.
- Review an earlier study or replay it as a new run with the original inputs.
- Inspect saved snapshots, evidence, reports, and collection diagnostics.

| Mode | Coverage | Review process |
| --- | --- | --- |
| Quick | Market data, fundamentals, macroeconomics, and public information | One round of debate, a pricing proposal, and a combined risk assessment |
| Deep | Everything in Quick, plus industry competition and financial reporting quality | One round of debate, a research manager’s assessment of disagreements, a pricing proposal, and separate reviews of financial, valuation, and event risks |

Use Quick for an initial assessment. Deep tests the conclusions in more detail and usually takes more time and model calls.

These DSH Web screenshots show a completed BYD study from December 13, 2026. The figures and conclusions reflect that session only.

![Original request and completed quick study task card for BYD](assets/readme/byd-completed-task.png)

## Getting started

### Installation

**For DSH `0.3.x`, choose the latest compatible `0.3.x` plugin.** Starting with plugin `0.3.0`, the first two numbers match DSH and the patch number advances independently. The plugin omits the RC suffix, so DSH `0.3.0-rc.4` pairs with plugin `0.3.0`. Plugin `0.2.0-rc.5` predates this convention and also supports DSH `0.3`.

This [plugin](https://www.npmjs.com/package/@megapandas/dsh-stock-research) version requires DSH `>=0.3.0-rc.1 <0.4.0`, Node.js `^24.22.3 || >=26.13.1`, and pnpm.

Configure a model and credentials in DSH. If the latest release supports your DSH version, install it into the target profile (here, `web`).

```bash
dsh plugin --profile web add @megapandas/dsh-stock-research@latest
```

If `@latest` targets a newer DSH series, replace it with an exact [published version](https://www.npmjs.com/package/@megapandas/dsh-stock-research?activeTab=versions) or the tag for your series (e.g. `@dsh-0.3`, when available).

Start the profile. If an existing instance does not load the plugin automatically, restart it. Custom profiles must provide agent, tool, model, command, session lookup, and local subagent services.

### Start a study

Enter a request in DSH chat.

```text
Run a quick study of BYD (002594.SZ).
Run a deep study of NASDAQ:NVDA as of 2026-10-23.
```

Research runs in the background. The main agent reviews each stage, requests revisions when needed, and delivers the finished report in the same conversation. Follow collection progress on the task card. Once a run exists, use `/stock-status <runId>` to check its status.

Include the exchange in the ticker. Use `002594.SZ` or `CN:002594.SZ` for A-shares and `NASDAQ:NVDA` or `NYSE:IBM` for US stocks. Dates use `YYYY-MM-DD` and cannot be later than today in the stock’s local market.

### Commands

Enter commands in chat, for example `/stock-quick 002594.SZ 2026-10-23`. Replace angle brackets and their contents with actual values. Square brackets mark optional arguments.

`/stock-quick` and `/stock-deep` instruct the main agent to deliver the final response in Chinese.

| Command | Purpose |
| --- | --- |
| `/stock-ask <ticker> <date> <question>` | Answer a question from the collected snapshot |
| `/stock-quick <ticker> <date>` | Start a quick study |
| `/stock-deep <ticker> <date>` | Start a deep study |
| `/stock-status <runId>` | Show tasks, status, and reasons for any blocks |
| `/stock-resume <runId> <JSON>` | Clear specified blocks and continue |
| `/stock-redo <runId> <taskId> [reason]` | Repeat a task and invalidate dependent results |
| `/stock-cancel <runId>` | Cancel a study |
| `/stock-recover <runId> <JSON>` | Record which interrupted task attempts have stopped |
| `/stock-review <runId> <reviewDate> <question>` | Save a separate review of a past study |
| `/stock-replay <runId>` | Create a new run with fixed inputs |

See [Interrupted research](#interrupted-research) for recovery JSON examples.

**Data deletion** — `/stock-gc all` clears the cache, runs, drafts, and reviews. It preserves standalone snapshots and diagnostics in `collections/`. Cleanup is unavailable while tasks are running. Deleted runs can no longer be reviewed or replayed.

## Research workflow

### Data collection and reporting

1. The plugin collects the required daily prices first, then the remaining datasets. It saves snapshots and diagnostics for both questions and studies.
2. Specialist agents analyze fixed inputs, draft reports section by section, and confirm their handoff notes before submission.
3. After the debate, the pricing manager submits a proposal. The risk reviewers and decision manager use the same approved version. Changing prices or scenarios triggers a fresh review of affected risks and decisions.
4. The main agent reviews each stage. Once the decision draft is approved, the plugin saves the decision and report. The main agent delivers the result in chat.

Snapshots and diagnostics are stored in `collections/<UUID>.json` under the data directory. Each study also saves its own fixed inputs. Public information searches require approval after the approval-free allowance is exhausted. Repeated denials pause searches until the user or main agent decides to resume them.

For each table, the plugin checks the cache and enabled providers. It tries a fallback when a source fails or key data is incomplete. Each table has a time budget, with up to two rounds of requests for retryable network errors. The plugin selects a whole table from one provider and records the source and any gaps. Missing values remain missing if no suitable fallback is available.

During collection, expand the task card to inspect progress and execution history. The chat below shows the main agent reviewing the analysis, debate, valuation, and risks.

![Stage reviews from the BYD study in DSH Web](assets/readme/stage-review.png)

The main agent posts the finished report in chat.

![Opening section of the BYD report delivered in chat](assets/readme/byd-report.png)

### Financial analysis and valuation

Financial snapshots include trailing twelve months (TTM), individual quarters, year-over-year changes, margins, historical valuation multiples, and the calculation basis for each. Research agents select models suited to the business and available data and explain their forecasts. The valuation engine saves inputs, steps, algorithm versions, and results. Reports reference those results by calculation ID.

The analysis distinguishes intrinsic value on the research date from expected market pricing on the target date. It explains how expectations and catalysts affect the forecast. Discounted cash flow models use actual day counts and exclude cash flows before the valuation date. Negative residual equity values are retained for solvency analysis.

## Settings

Open **Settings → Stock Research** (设置 → 股票研究) in DSH Web.

| Setting | Behavior and defaults |
| --- | --- |
| Research model and reasoning effort | Subagents inherit the main agent’s session settings unless configured separately. The main agent always uses the current session model. |
| Searches without approval | The public information analyst gets 8 searches by default. Follow-ups retain the count. Redoing the task resets it. Further searches require individual approval. Set the allowance to 0 to require approval every time. |
| Data sources | Select providers for prices, financials, macro data, benchmarks, and public information. Xueqiu requires cookies. SEC access requires a request identity, valid contact information, and a verified mapping from stock IDs to ten-digit CIKs. |
| Data directory | Local storage for caches, snapshots, runs, and reviews. The default follows the DSH data directory, typically `~/.dsh/stock-research`. Changing it leaves existing data in place. |
| Network and cache | Set request timeouts, concurrency, minimum request intervals, cache capacity, and expiration by dataset. Cache expiration leaves saved runs intact. |
| Data freshness | Set thresholds for flagging stale market, financial, and macroeconomic data. |

Save your changes. Model and search settings apply to new tasks. Active studies keep their original settings. Save changes to the data directory, providers, network, and cache while research is idle. They take effect before the next research operation.

## Data sources

All listed providers except Xueqiu and the SEC are enabled by default. Public information searches also require a search backend in DSH. Coverage depends on the market, provider settings, and data availability.

![Default data sources with Xueqiu and SEC disabled](assets/readme/default-providers.png)

| Data | Providers and coverage |
| --- | --- |
| Prices and valuation | Eastmoney provides A-share prices and valuations. Yahoo Finance provides US prices and selected benchmarks. Tencent and Sina Finance support selected queries and fallback data. Xueqiu offers backup A-share prices and native bars for four currency pairs. |
| Financial statements | Eastmoney and Sina Finance cover A-shares. Xueqiu is a fallback for financial data collection. The US Securities and Exchange Commission (SEC) provides selected standardized fields for US issuers when configured. |
| Macroeconomics and benchmarks | Eastmoney supplies Chinese macro data and selected indices, exchange rates, gold prices, and sovereign yields. China’s Ministry of Commerce data center provides aggregate financing data. FRED supplies US macro series. Yahoo Finance covers selected benchmarks. |
| Public information | DSH routes searches to the configured backend. |

For US stocks, fixed collection covers daily prices, US macro series, and selected financial fields when SEC access is enabled. Full financial ratios, valuations, and weekly and monthly bars require separate sources.

### Xueqiu fallback

Enable Xueqiu (雪球) under **Settings → Stock Research → Data Sources**. Copy the values of `xq_a_token`, `u`, and `xq_is_login` from a signed-in Xueqiu session into their separate fields. The plugin does not retrieve cookies automatically. Update expired values manually. DSH stores them in its configuration. Keep them out of chat and source control.

Xueqiu covers daily, weekly, and monthly A-share bars, latest quotes, financial indicators, and detailed financial statements. It also supplies native daily, weekly, and monthly bars for USD/CNY, USD/CNH, EUR/USD, and USD/JPY. For equity bars, the plugin tries Xueqiu after Eastmoney, Tencent, and Sina. For foreign exchange, it tries Xueqiu immediately after the primary source. It does not collect Xueqiu discussions, articles, or sentiment data.

Eastmoney F10 and Xueqiu provide balance sheets, income statements, and cash flow statements covering debt, working capital, earnings components, and cash flows. F10 supplies supplementary depreciation and amortization figures, lease liabilities, and right-of-use assets. Fields absent from Xueqiu remain empty. Disclosure times and historical revisions are marked as unverified.

## Troubleshooting

### Data directory in use

If you see `Cannot acquire data-root writer lock`, check whether another DSH instance is using the same data directory. SQLite releases the single-writer lock when the process exits, even after a forced shutdown. Leave the `.writer.lock` file in place.

### Interrupted research

After a DSH restart, ask the main agent to help restore the study or recover it manually.

1. Run `/stock-status <runId>` to check task IDs, attempt numbers, and reasons for any blocks.
2. Confirm that the interrupted attempts have stopped. Record them with `/stock-recover <runId> [{"taskId":"<taskId>","attempt":1}]`. Substitute the actual task ID and attempt number.
3. After resolving the blockers, run `/stock-resume <runId> {"resolvedReasonIds":["<reasonId>"],"instructions":[]}`. List only resolved IDs. Use an empty array if there are none to clear. Use `/stock-redo` to retry failed tasks.

### Run version unavailable

Keep the original data directory during upgrades. For completed studies with `stateVersion=4` or `5`, use the original run ID to check status, read the report, or conduct a review. Resuming, redoing, and replaying require compatible execution records. A mismatch returns `VERSION_UNAVAILABLE`. To read an unsupported record, use the plugin version that created it with the original data directory.

## Local development

The technical documentation lives in a separate repository. If you have it checked out under `technical-docs/`, start with `technical-docs/README.md` for architecture, interfaces, and development scripts.

Development uses DSH SDK **0.3.0-rc.4**. Run these commands from the project root.

```bash
npm ci
npm run build
npm run typecheck
npm test
npm run lint
npm run format:check
npm run test:package
```

`test:package` checks build output and package entry points. After building, use `npm run test:runtime-package` and `npm run test:application-package` to check integration with the host. Run `npm run bench:roles` to measure role preparation without calling models or data providers.

`npm run test:install` packs the build, installs the pinned DSH version in a temporary directory, and starts an isolated host. It checks plugin loading, tools, settings, and dispatch, resumption, and cancellation of the public information subagent.

To install from source, create a package archive and add it to the target profile.

```bash
npm pack
dsh plugin --profile web add "/absolute/path/megapandas-dsh-stock-research-<version>.tgz"
```

Replace the example path with the archive path printed by `npm pack`. The `prepack` hook builds the project automatically.

### Release versions

Use `package.json` as the version source. Start each DSH series at patch `0` and increment the patch for each subsequent plugin release. Keep `engines.dsh` and the DSH peer ranges in sync. Run `npm test` to check the version and SDK compatibility. When publishing, point `dsh-<major>.<minor>` at the recommended release for that series and reserve `latest` for the overall recommendation.

### Standalone data collection

After building, use the following script for A-shares listed in Shanghai or Shenzhen. Specify the exchange explicitly. The script uses its own provider configuration, ignores DSH Web settings, and makes no model calls.

```bash
npm run collect:data -- SH.600519 2026-10-27 /tmp/stock-collection
```

The output directory must not already exist. It will contain the snapshot, summary, individual tables, request logs, and raw responses. Provider failures and coverage gaps are recorded separately.

## Acknowledgments

Built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). The research workflow draws on [TradingAgents](https://github.com/TauricResearch/TradingAgents).

## License

[MIT](LICENSE)
