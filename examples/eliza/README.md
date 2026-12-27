# ElizaOS plugin

[`aave-risk-radar-plugin.js`](aave-risk-radar-plugin.js) gives an ElizaOS agent one action,
`SCAN_AAVE_LIQUIDATION_RISK`, that asks the SyncEdge Aave V3 Multichain Liquidation Risk Radar
for borrower health on Base, Ethereum or Arbitrum. It calls the Apify REST API
(`run-sync-get-dataset-items`) with the built-in `fetch`, so there is no Apify SDK, no MCP
server and no build step: the file is plain CommonJS with JSDoc types.

## Wire it in

1. Copy `aave-risk-radar-plugin.js` into your agent's plugins directory.
2. Put your token where the agent keeps secrets — the plugin reads it with
   `runtime.getSetting('APIFY_TOKEN')` (or `APIFY_API_TOKEN`), so it never lands in the
   character file:

   ```env
   APIFY_TOKEN=apify_api_xxx
   ```

   Create one at [Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations).
3. Register the plugin:

   ```js
   // ESM agent (the ElizaOS default)
   import { aaveRiskRadarPlugin } from './plugins/aave-risk-radar-plugin.js'

   const character = {
       name: 'risk-desk',
       plugins: [aaveRiskRadarPlugin],
       // ...
   }
   ```

   ```js
   // CommonJS
   const { aaveRiskRadarPlugin } = require('./plugins/aave-risk-radar-plugin.js')
   ```

`validate` returns `false` when no token is set, so the agent will not promise a scan it cannot
run.

## What the action does

The action parses the request from the user's message and can be overridden from
`options`:

| Ask | Mode used | Actor call |
| --- | --- | --- |
| "Who is close to liquidation on base?" | `atRisk` (default) | `atRisk` rows, `maxResults` 20 |
| "Is 0x… at risk?" | `wallets` (any `0x` address in the message) | `wallets` rows for those addresses |
| "What happens to WETH if it drops 10%?" | `heatmap` | `heatmap` snapshot, `heatmapShocksPct: [-10]` |
| "How big is the risk pool on ethereum?" | `summary` | `summary` row |
| "Any new Aave alerts on arbitrum?" | `alerts` | `alerts` rows, 60-minute window |
| anything + "premium" / "freshest" | same mode, Premium Actor | 15–30 s old snapshots |

Explicit overrides: `options = { chain, mode, premium, maxHealthFactor, minDebtUsd, maxResults,
walletAddresses, heatmapAsset }`.

The reply is one chat message: the chain, the row count, how many rows are `liquidatable` or
`critical`, one line per row (address, health factor, band, debt), the snapshot timestamp and
age, and the disclaimer. Long runs are capped at 10 lines plus an "(and N more rows)" note.

## Cost and limits

- Pay-per-event on your own Apify account. Standard: **$0.005** per `atRisk` row, **$0.01**
  per wallet row, **$0.25** per heatmap, **$0.05** per summary or alert row. Premium is 4x.
- Every call sends `maxTotalChargeUsd=0.5` (pass `options.maxChargeUsd` to change it), so a
  runaway scan cannot cost more than that per call.
- `maxResults` is clamped to 200 in the plugin, and the action description tells the model to
  scan one chain at a time and ask before scanning again.
- Risk bands: `liquidatable` (< 1.0), `critical` (1.0–1.1), `warning` (1.1–1.25), `watch`
  (1.25–1.5), `healthy` (≥ 1.5). Coverage is the at-risk watchlist only (health factor
  0.10–1.30, debt ≥ $50): "not found" means "outside the watchlist", not "safe".

## Test it without an agent

`npm test` in this repo requires the file and checks the pure parts — band mapping, input
building and message formatting — plus a stubbed `fetch` for the request itself. To try it by
hand:

```js
const { buildRunInput, formatRows, parseRequest } = require('./aave-risk-radar-plugin.js')
console.log(parseRequest('Any new Aave liquidation alerts on arbitrum?'))
console.log(formatRows([], { chain: 'arbitrum', mode: 'alerts' }))
```

Not financial advice: the plugin reports delayed heuristic telemetry from public on-chain
Aave V3 data, and its action description forbids the agent from advising a trade or a
liquidation.
