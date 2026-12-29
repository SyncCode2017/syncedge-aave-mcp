# syncedge-aave-mcp

An MCP server that gives Claude, Cursor, VS Code and any other Model Context Protocol client two **Aave V3 liquidation-risk tools** — one snapshot per call, for Base, Ethereum or Arbitrum.

Every tool call runs the [Aave V3 Multichain Liquidation Risk Radar](https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar) pay-per-event Apify Actor on **your own** Apify account and returns compact, trimmed JSON rows that fit in a model's context window. The server is read-only: it screens borrowers close to liquidation, checks whether a wallet is at risk, sizes liquidation cascades under a price shock and reports threshold-crossing alerts. It never touches your keys and never signs transactions.

- npm: [`syncedge-aave-mcp`](https://www.npmjs.com/package/syncedge-aave-mcp)
- GitHub: [SyncCode2017/syncedge-aave-mcp](https://github.com/SyncCode2017/syncedge-aave-mcp)
- MCP registry name: `io.github.SyncCode2017/syncedge-aave-mcp`
- Machine-readable summary for agents: [llms.txt](./llms.txt)

[![Syncedge Aave V3 Liquidation Risk MCP server](https://mcprush.com/badge/syncedge-aave-v3-liquidation-risk-mcp/card.svg)](https://mcprush.com/to/syncedge-aave-v3-liquidation-risk-mcp?ref=badge)

[![mcprush](https://img.shields.io/endpoint?url=https%3A%2F%2Fmcprush.com%2Fbadge%2Fsyncedge-aave-v3-liquidation-risk-mcp%2Fshields.json)](https://mcprush.com/to/syncedge-aave-v3-liquidation-risk-mcp?ref=badge)

[![M8ven Score](https://m8ven.ai/badge/mcp/synccode2017-syncedge-aave-mcp-q7f6gw?v=d606e3a5232e79d1118024cd7807b449)](https://m8ven.ai/mcp/synccode2017-syncedge-aave-mcp-q7f6gw?s=readme)

## Tools

| Tool                             | Apify Actor                                                            | Snapshot age | Price                 |
| -------------------------------- | ---------------------------------------------------------------------- | ------------ | --------------------- |
| `scan_aave_liquidations`         | `syncedge_solutions/aave-v3-multichain-liquidation-risk-radar`         | 60–75 s      | Standard per-event    |
| `scan_aave_liquidations_premium` | `syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium` | 15–30 s      | 4× Standard per-event |

Both tools take the same arguments and return the same row shapes. Prefer `scan_aave_liquidations`; reach for `scan_aave_liquidations_premium` only when sub-minute freshness is worth 4× the price (live liquidation alerting, bots reacting to health-factor moves).

- Standard edition: https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar
- Premium edition: https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium

## Quick start

You need an Apify personal API token: [Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations). The Actor runs are billed pay-per-event to that account, and per-event prices are listed in [Pricing](#pricing).

### Claude Code

```bash
claude mcp add syncedge-aave --scope user \
  -e APIFY_TOKEN=apify_api_xxx \
  -- npx -y syncedge-aave-mcp
```

### Claude Desktop, Cursor, VS Code, any stdio client

```json
{
  "mcpServers": {
    "syncedge-aave": {
      "command": "npx",
      "args": ["-y", "syncedge-aave-mcp"],
      "env": {
        "APIFY_TOKEN": "apify_api_xxx"
      }
    }
  }
}
```

- Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows)
- Cursor: `~/.cursor/mcp.json`
- VS Code: `.vscode/mcp.json` (`"servers"` instead of `"mcpServers"`)

Give the server `APIFY_TOKEN` and nothing else. The token is never written to disk by the server, and the Actor run log is suppressed so stdout carries JSON-RPC only.

### Try it

Once the server is connected, ask your agent something like:

> Which Aave V3 borrowers on Base have a health factor below 1.10 and more than $10k of debt? Show the 10 riskiest, with how fresh the data is.

The model calls `scan_aave_liquidations` with `{ "chain": "base", "mode": "atRisk", "maxHealthFactor": 1.1, "minDebtUsd": 10000, "maxResults": 10 }`.

## Arguments

Both tools accept the same arguments; every one is optional **except** `walletAddresses` in `wallets` mode.

| Argument              | Type                                                                       | Notes                                                                                                                                                                                                       |
| --------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                | `atRisk` \| `wallets` \| `heatmap` \| `summary` \| `export` \| `alerts`    | Default `atRisk`. See [Modes](#modes).                                                                                                                                                                      |
| `chain`               | `base` \| `ethereum` \| `arbitrum`                                         | Default `base`. One chain per call.                                                                                                                                                                         |
| `maxHealthFactor`     | number 1–3                                                                 | `atRisk` only, inclusive upper bound. Default 1.25. The source feed is an at-risk watchlist (0.10 ≤ HF < 1.30), so anything above 1.30 returns the same rows.                                               |
| `minDebtUsd`          | number ≥ 0                                                                 | `atRisk` only. Actor default 1000.                                                                                                                                                                          |
| `maxResults`          | integer 1–5000                                                             | Row cap for `atRisk` / `export`. **Wrapper default 20.** Also caps the bill.                                                                                                                                |
| `walletAddresses`     | string[] (≤ 500)                                                           | `wallets` mode, required. Wallets missing from the snapshot are reported as not found and are not charged.                                                                                                  |
| `heatmapAsset`        | string                                                                     | `heatmap` mode: asset to shock, matched case-insensitively against that chain's Aave V3 reserves (e.g. `WETH`, `USDC`, `cbBTC`, `cbETH`, `wstETH`, `weETH`, `WBTC`, `ARB`). Other prices are held constant. |
| `heatmapShocksPct`    | number[] (≤ 20), each -50..0                                               | `heatmap` mode. Default `[-2, -5, -10, -15, -20]`.                                                                                                                                                          |
| `alertTypes`          | `hf_below_threshold` \| `became_liquidatable` \| `entered_watchlist` array | `alerts` mode filter. Empty = all types.                                                                                                                                                                    |
| `alertsWindowMinutes` | integer 1–60                                                               | `alerts` mode: lookback for the first run, when no cursor is stored. Default 5.                                                                                                                             |
| `alertsSince`         | ISO-8601 string                                                            | `alerts` mode: return alerts newer than this timestamp instead of using the cursor.                                                                                                                         |

Mode-specific arguments are only forwarded to the Actor for the mode that uses them, so a stray argument can never change the cost of a run.

## Modes

| Mode      | Returns                                                                                                                                                                | Billed per     |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `atRisk`  | Borrower positions sorted by health factor ascending: `address`, `healthFactor`, `riskBand`, `totalCollateralUsd`, `totalDebtUsd`, `ltvPct`, `collateral[]`, `debt[]`. | row            |
| `wallets` | The same position rows for the addresses you pass.                                                                                                                     | row returned   |
| `heatmap` | `liquidatableDebtUsd`, `newlyLiquidatableDebtUsd`, `liquidatableBorrowers`, `newlyLiquidatableBorrowers` per shock, plus `base` totals.                                | snapshot       |
| `summary` | `borrowersWithDebt`, `totalDebtUsd`, `totalCollateralUsd` and HF-band counts (`liquidatable`, `belowHf1_05`, `belowHf1_10`, `belowHf1_25`, `belowHf1_50`).             | summary        |
| `alerts`  | `alertType` (`hf_below_threshold`, `became_liquidatable`, `entered_watchlist`), `threshold`, `healthFactor`, `previousHealthFactor`, `riskBand`, `previousRiskBand`.   | alert row      |
| `export`  | Paginated full watchlist export (feature-flagged in the Actor).                                                                                                        | 5,000-row page |

Every row carries `dataAsOf` and `ageSeconds`, so the model can state how fresh a number is. Risk bands are `liquidatable` (HF < 1.0), `critical` (< 1.1), `warning` (< 1.25), `watch` (< 1.5) and `healthy` (≥ 1.5). The source feed is the Aave V3 at-risk watchlist on the selected chain (`coverage.universe = "at-risk-watchlist"`).

## Results

A tool call returns one JSON document as text content (and the same object as `structuredContent`):

```json
{
  "tool": "scan_aave_liquidations",
  "actor": "syncedge_solutions/aave-v3-multichain-liquidation-risk-radar",
  "runId": "AbC123",
  "status": "SUCCEEDED",
  "totalItems": 42,
  "returnedItems": 2,
  "items": [
    {
      "mode": "atRisk",
      "chain": "base",
      "protocol": "aave-v3",
      "address": "0x34fB5E72A593ec2a3a1fE04eb9A52a3Cc48ACc18",
      "healthFactor": 1.03,
      "riskBand": "critical",
      "totalCollateralUsd": 51234.5,
      "totalDebtUsd": 43110.2,
      "ltvPct": 84.1,
      "collateral": [{ "symbol": "WETH", "usd": 33000 }],
      "debt": [{ "symbol": "USDC", "usd": 43110.2 }],
      "dataAsOf": "2026-12-24T00:00:00Z",
      "ageSeconds": 41
    }
  ],
  "summary": {
    "mode": "atRisk",
    "chain": "base",
    "status": "ok",
    "rowsPushed": 42,
    "pages": 1,
    "dataAsOf": "2026-12-24T00:00:00Z",
    "ageSeconds": 41,
    "coverage": { "chain": "base", "protocol": "aave-v3", "universe": "at-risk-watchlist", "minHealthFactor": 0.1, "maxHealthFactor": 1.3, "minDebtUsd": 1000 },
    "chargedEvents": { "at-risk-position": 42 },
    "chargeLimitReached": false,
    "walletsNotFound": 0
  },
  "truncated": true,
  "note": "Output trimmed to fit the model context window. Narrow the query or lower maxResults to see everything."
}
```

How the payload is kept small:

- **Row whitelist.** Only the documented risk fields are forwarded; internal fields never reach a model.
- **Leg trimming.** `collateral` / `debt` keep the six largest legs by USD; `collateralLegs` / `debtLegs` record the original count when legs were dropped.
- **Read cap.** `maxResults` defaults to 20 and a dataset read is capped at 200 rows per call.
- **Context cap.** The JSON text is capped at 48,000 characters; the run summary is dropped before rows, then rows are dropped from the end, and `truncated` + `note` say so.

`summary` is the Actor's run summary from the `OUTPUT` key-value record: `status` is `ok`, `stopped_by_charge_limit` (your max charge was reached) or `error` (with an `error` string). `walletsNotFound` counts addresses in `wallets` mode that are absent from the snapshot — they are not billed.

## Pricing

Pay-per-event, charged to the Apify account behind your `APIFY_TOKEN`. There is no subscription and the MCP server itself is free (MIT).

| Event               | Standard (`scan_aave_liquidations`) | Premium (`scan_aave_liquidations_premium`) | Charged when                |
| ------------------- | ----------------------------------- | ------------------------------------------ | --------------------------- |
| `at-risk-position`  | $0.005                              | $0.02                                      | per `atRisk` position row   |
| `wallet-lookup`     | $0.01                               | $0.04                                      | per `wallets` row returned  |
| `market-summary`    | $0.05                               | $0.20                                      | per `summary` row           |
| `heatmap-snapshot`  | $0.25                               | $1.00                                      | per `heatmap` snapshot      |
| `alert-delivered`   | $0.05                               | $0.20                                      | per `alerts` row            |
| `full-export-page`  | $2.00                               | $2.00                                      | per 5,000-row `export` page |
| `apify-actor-start` | platform default                    | platform default                           | once per run                |

Example: 20 `atRisk` rows on Base costs $0.10 on Standard ($0.40 on Premium). Errors, empty results and empty alert scans are never charged, and a run stops cleanly at your max charge (`status: "stopped_by_charge_limit"`).

## Errors

Failures come back as an MCP tool result with `isError: true` and one actionable sentence, never as a crash:

| Situation                        | Message tells you                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------- |
| Missing or bad `APIFY_TOKEN`     | Create a token at the Apify Console and set `APIFY_TOKEN`                                     |
| 403                              | Token lacks permission, or the Actor is not public                                            |
| 404                              | The `syncedge_solutions` Aave Actor was not found — slugs must stay unchanged                 |
| 429                              | Apify rate limit; retry                                                                       |
| `invalid-input`                  | Which argument the Actor rejected (e.g. a `heatmapAsset` that is not a reserve on that chain) |
| `wallets` mode without addresses | `walletAddresses` is required (caught before any Apify call)                                  |
| Run not `SUCCEEDED`              | The run status plus a `console.apify.com` link to the run                                     |

Start the server with no token and it exits with a one-line hint on stderr:

```
syncedge-aave-mcp: APIFY_TOKEN is not set. Create a token at https://console.apify.com/settings/integrations and add it to the "env" block of your MCP client config.
```

## No-install alternatives

If you would rather not run a local MCP server, both Actors are Standby Actors: each exposes a hosted MCP endpoint at `/mcp` of its **Server interface URL** (shown in the Actor console on Apify, and in the `apify push` output). Authenticate with `Authorization: Bearer <APIFY_TOKEN>`. The Standard endpoint answers on:

- `https://syncedge-solutions--aave-v3-multichain-liquidation-risk-radar.apify.actor/mcp` — billed per `tool-call` event ($0.01 Standard / $0.04 Premium) rather than per row

The hosted tools are `get_at_risk_positions`, `get_wallet_health`, `get_liquidation_heatmap`, `get_market_summary` and `get_recent_alerts`, each taking an optional `chain`. You can also call either Actor as an ordinary Apify Actor from the Apify MCP server (`call-actor`), or schedule it. Store pages, with full usage docs:

- [Aave V3 Multichain Liquidation Risk Radar (Standard, 60 s)](https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar)
- [Aave V3 Multichain Liquidation Risk Radar — Premium (15 s)](https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium)


## For AI Agents — System Prompt Snippet

Paste this into the system prompt of an agent that has this server connected (or point the agent at [llms.txt](./llms.txt)):

```text
You can screen Aave V3 liquidation risk on Base, Ethereum and Arbitrum with two tools.

Tools
- scan_aave_liquidations: snapshot 60-75 s old, standard price. Default choice.
- scan_aave_liquidations_premium: same rows, snapshot 15-30 s old, 4x the price. Use it only
  for live alerting or when the user explicitly needs sub-minute freshness.

Arguments (both tools): one chain per call - chain = base | ethereum | arbitrum (default base);
mode = atRisk | wallets | heatmap | summary | export | alerts (default atRisk).

How to answer common questions
- "Who is close to liquidation on <chain>?" -> mode=atRisk, chain, maxHealthFactor (e.g. 1.1),
  minDebtUsd (e.g. 10000), maxResults (default 10-20).
- "Is 0x... at risk?" -> mode=wallets, chain, walletAddresses=[...].
- "What happens if ETH / cbBTC drops 10%?" -> mode=heatmap, chain, heatmapAsset, heatmapShocksPct=[-10].
- "How big is the risk pool?" -> mode=summary, chain.
- "What changed since last check?" -> mode=alerts, chain, alertTypes=["became_liquidatable",
  "hf_below_threshold"].

Rules
- Always report healthFactor, riskBand and the freshness fields dataAsOf and ageSeconds with any
  number you quote. Risk bands: liquidatable (HF < 1.0), critical (< 1.1), warning (< 1.25),
  watch (< 1.5), healthy (>= 1.5).
- Coverage is the at-risk watchlist only (HF 0.10-1.30, debt >= $50), one chain per call. In wallets
  mode, "not found" means "outside the watchlist", NOT "safe".
- The data is delayed, sanitized telemetry from public on-chain data. It is not financial advice:
  report findings, never tell the user to trade or to liquidate someone.
- Every row or snapshot is billed pay-per-event to the user's own Apify account. Keep maxResults
  small (20 or fewer unless the user asks for more) and never loop the tools to hunt for data.
```

## Examples

Runnable integrations that call the same two Actors without an MCP client, all under [`examples/`](./examples/README.md):

- [`examples/aave_risk_radar_agent.py`](./examples/aave_risk_radar_agent.py) — the two tools as LangChain or LlamaIndex agent tools, plus a CLI with an offline `--dry-run` mode and a `--fail-on-critical` CI gate.
- [`examples/eliza/aave-risk-radar-plugin.js`](./examples/eliza/aave-risk-radar-plugin.js) — an ElizaOS plugin with one action, `SCAN_AAVE_LIQUIDATION_RISK`; wiring steps in [`examples/eliza/README.md`](./examples/eliza/README.md).
- [`examples/n8n/aave-liquidation-risk-radar.json`](./examples/n8n/aave-liquidation-risk-radar.json) — a 5-minute n8n schedule that posts new liquidation alerts to Slack or Discord, capped by `maxTotalChargeUsd`; import guide in [`examples/n8n/README.md`](./examples/n8n/README.md).
- [`examples/make/README.md`](./examples/make/README.md) — the same scheduled alerts scenario, built module by module in Make.com.

[`examples/README.md`](./examples/README.md) carries the shared setup, the risk-band table (liquidatable < 1.0, critical < 1.1, warning < 1.25, watch < 1.5, healthy ≥ 1.5), the Standard vs Premium price table and the watchlist coverage caveat.

## Development

Node.js ≥ 20, CommonJS, no build step.

```bash
npm install
npm test              # node --test, no network, no Apify calls
APIFY_TOKEN=apify_api_xxx node src/index.js   # run the server on stdio
npm pack --dry-run    # inspect the published tarball
```

```
src/
  index.js         stdio entry point (reads APIFY_TOKEN, logs to stderr)
  server.js        McpServer + the two tool definitions, error mapping
  actors.js        Actor registry + MCP arguments → Actor input
  apify-runner.js  apify-client wrapper, reads the OUTPUT summary record
  format.js        row whitelist, leg trimming, 48k-character payload cap
test/
  tools.test.js    McpServer + Client over InMemoryTransport, fake runner
  runner.test.js   fake ApifyClient (dataset page, OUTPUT record, failures)
  format.test.js   trimming and payload cap
  manifest.test.js publishing guard: tools vs README/llms.txt/server.json, secrets
  examples.test.js guards for examples/: offline dry runs, blueprint JSON, ElizaOS plugin
examples/
  README.md                    shared setup, risk bands, prices, coverage
  aave_risk_radar_agent.py     LangChain / LlamaIndex tools + CLI (offline --dry-run)
  eliza/                       ElizaOS plugin + how to wire it in
  n8n/                         scheduled alerts blueprint + import guide
  make/                        the same scenario, module by module
```

The server version is read from `package.json`. `npm test` includes a publish guard that fails if tool names drift between code, README, `llms.txt` and `server.json`, if `server.json` breaks the MCP registry schema limits, or if a secret-looking string appears in any published file.

## Publishing

Registry metadata lives in this repo: `server.json` (official MCP registry), `smithery.yaml` (Smithery), `glama.json` (Glama), `mcpb-bundle/` (an MCP Bundle that shells out to the npm package) and `llms.txt`. Release steps, including the commands that need your own logins (`npm publish`, `mcp-publisher`), are kept in a local-only operator runbook that is not part of this repository.

## Disclaimer

Data is telemetry derived from public on-chain Aave V3 data, refreshed on a schedule. It can be delayed, incomplete or wrong, and it is **not financial advice**. Verify anything you act on.

## License

MIT © SyncEdge Solutions
