# Examples

Drop-in examples that put the same two Aave V3 liquidation-risk tools in front of a real
workflow — an LLM agent, a no-code automation, or a webhook API. Every example calls the
public Apify Actors the MCP server uses, so the rows, risk bands and prices match the tools
described in the [main README](../README.md).

| Example | What it shows | Needs |
| --- | --- | --- |
| [`aave_risk_radar_agent.py`](aave_risk_radar_agent.py) | A liquidation-risk copilot as two agent tools (`scan_aave_liquidations`, `scan_aave_liquidations_premium`) for LangChain or LlamaIndex, plus a CLI with an offline `--dry-run` mode and a `--fail-on-critical` CI gate | Python 3.9+, `apify-client`, `langchain-core` or `llama-index-core`, `APIFY_TOKEN` |
| [`eliza/aave-risk-radar-plugin.js`](eliza/aave-risk-radar-plugin.js) | An ElizaOS plugin with one action, `SCAN_AAVE_LIQUIDATION_RISK`, that lets a trading agent ask about borrower health | Node 18+, an ElizaOS agent, `APIFY_TOKEN` in the agent settings |
| [`n8n/aave-liquidation-risk-radar.json`](n8n/aave-liquidation-risk-radar.json) | A 5-minute schedule that pushes new Aave V3 liquidation alerts to Slack or Discord | n8n, an "Apify token" Header Auth credential, a chat webhook URL |
| [`n8n/README.md`](n8n/README.md) | Import steps, credential setup, tuning and expected cost for the blueprint | — |
| [`make/README.md`](make/README.md) | The same scheduled alert scenario, built module by module in Make.com | Make account, `APIFY_TOKEN` |
| [`eliza/README.md`](eliza/README.md) | Wiring the plugin into an ElizaOS character, what it costs per call | — |

## Common setup

1. **Token.** Create one at
   [Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations).
   Never commit it: the n8n blueprint expects it in a credential, the Python script and the
   ElizaOS plugin read it from the environment / agent settings, and the Make recipe takes it
   as a header.
2. **Actors.** `syncedge_solutions/aave-v3-multichain-liquidation-risk-radar` (Actor id
   `NYdzcCRFzHztkPlNZ`) for the Standard edition and
   `syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium` (Actor id
   `cXMibmxAprKAWiDoI`) for the Premium one. Both run the same code; only the snapshot age
   and the price differ.
3. **Cost** is pay-per-event on your own Apify account, so cap it: the Python script passes
   `maxResults`, the n8n and Make examples pass `maxTotalChargeUsd`.

## Risk bands

A health factor is a distance to liquidation, and every example bands it the same way the
Actor does (`riskBand` on each row):

| Band | Health factor | Means |
| --- | --- | --- |
| `liquidatable` | < 1.0 | The position can be liquidated now |
| `critical` | 1.0 – 1.1 | A small adverse move makes it liquidatable |
| `warning` | 1.1 – 1.25 | Worth watching closely |
| `watch` | 1.25 – 1.5 | Inside the radar's early-warning range |
| `healthy` | ≥ 1.5 | Outside the at-risk range |

## Prices (USD, pay-per-event)

| Event | Standard | Premium | Charged per |
| --- | --- | --- | --- |
| `at-risk-position` | $0.005 | $0.02 | `atRisk` position row |
| `wallet-lookup` | $0.01 | $0.04 | `wallets` row returned |
| `market-summary` | $0.05 | $0.20 | `summary` row |
| `heatmap-snapshot` | $0.25 | $1.00 | `heatmap` snapshot |
| `alert-delivered` | $0.05 | $0.20 | `alerts` row |
| `full-export-page` | $2.00 | $2.00 | 5,000-row `export` page |

A 20-row `atRisk` scan therefore costs $0.10 on Standard and $0.40 on Premium. Errors, empty
results and empty alert scans are not charged.

## Freshness and coverage

- The snapshot worker refreshes every 15 s. The Standard edition serves snapshots **60–75 s**
  old, the Premium edition **15–30 s** old; every row carries `dataAsOf` and `ageSeconds`, so
  quote them instead of assuming "live".
- Coverage is the **at-risk watchlist** of the selected chain: health factor between 0.10 and
  1.30 and at least $50 of debt. A wallet that is missing from the watchlist is *not*
  automatically healthy — it is simply outside the watchlist.
- Only Base, Ethereum and Arbitrum are covered, one chain per call. Positions outside the
  watchlist are invisible to every mode.

## Offline check

The Python example keeps its scoring, pricing and formatting logic free of third-party
imports, so you can run it without a token, a network or `pip install`:

```bash
python3 aave_risk_radar_agent.py --dry-run at-risk
python3 aave_risk_radar_agent.py --dry-run alerts --json
python3 aave_risk_radar_agent.py --dry-run calm --fail-on-critical   # exits 0: nothing critical
python3 aave_risk_radar_agent.py --dry-run at-risk --fail-on-critical # exits 2: critical rows
```

`npm test` runs the same dry runs, imports the ElizaOS plugin and validates the n8n
blueprint, so a price, band or slug change fails here before it reaches an agent.

## Disclaimer

Not financial advice. Every example returns delayed, heuristic telemetry derived from public
on-chain Aave V3 data at run time; health factors can be stale or wrong, and "not found" in
the watchlist does not prove a position is safe. Report findings — never tell a user to trade
or to liquidate.
