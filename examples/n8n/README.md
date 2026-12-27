# n8n blueprint

One importable n8n workflow that calls the SyncEdge Aave V3 Multichain Liquidation Risk Radar
over the plain Apify REST API — no MCP client required.

| File | Trigger | What it does |
| --- | --- | --- |
| [`aave-liquidation-risk-radar.json`](aave-liquidation-risk-radar.json) | Schedule (every 5 minutes) | Pulls new Aave V3 alerts (`mode=alerts`) from the liquidation-risk Actor, keeps the ones below `hfBelow`, and posts one message per run to a Slack- or Discord-style webhook |

## 1. Import

n8n → **Workflows → ⋯ → Import from File…** (or paste the JSON into the canvas with
`Ctrl/Cmd + V`). The workflow imports **inactive** so nothing runs until you turn it on.

## 2. Create the "Apify token" credential

The blueprint uses the generic **Header Auth** credential type, so the token never sits in
the workflow JSON:

1. n8n → **Credentials → Add credential → Header Auth**.
2. **Name:** `Apify token`.
3. **Header Name:** `Authorization`
4. **Header Value:** `Bearer <your APIFY_TOKEN>` — create one at
   [Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations).
5. Save, then open the workflow and pick that credential on the **Apify Aave alerts** HTTP
   Request node (the imported placeholder says "credential not found" until you do).

## 3. Configure

Open the **Config** node and set:

| Field | Meaning |
| --- | --- |
| `actor` | `syncedge_solutions~aave-v3-multichain-liquidation-risk-radar` (60–75 s old snapshots). Swap in the `premiumActor` value for the 15–30 s edition at 4x the per-event price. |
| `chain` | `base` (default), `ethereum` or `arbitrum` — one chain per run, so add a second workflow per chain. |
| `maxResults` | Rows requested per run; also caps the billed alert events. Default `20`. |
| `maxChargeUsd` | Sent as `maxTotalChargeUsd`, a hard ceiling on the run's charge. Default `0.5`. |
| `hfBelow` | Only alerts whose health factor is **below** this are sent. Default `1.15`, so a `watch`-band dip does not page anyone. |
| `notifyFormat` | `slack` (`{"text": …}`) or `discord` (`{"content": …}`). |
| `notifyWebhookUrl` | Your incoming webhook URL. The placeholder `https://hooks.slack.com/services/REPLACE/REPLACE/REPLACE` must be replaced before activating. |

The Actor remembers the last delivered alert, so a scheduled `mode=alerts` run only returns
alerts newer than the previous one — you get new crossings, not repeats.

Risk bands on the alert rows are `liquidatable` (< 1.0), `critical` (1.0–1.1), `warning`
(1.1–1.25), `watch` (1.25–1.5) and `healthy` (≥ 1.5). Coverage is the at-risk watchlist only
(health factor 0.10–1.30, debt ≥ $50): an empty run means "nothing new crossed", not "every
borrower on the chain is safe".

## 4. Cost and limits

- Every column here is billed pay-per-event to your own Apify account: `alert-delivered` is
  **$0.05** per alert row on Standard (**$0.20** on Premium), capped by `maxChargeUsd`.
  `alerts` mode usually returns a handful of rows, and an empty run is free.
- The blueprint calls `run-sync-get-dataset-items`, which the Apify API answers within 300
  seconds. If you raise `maxResults` a lot, keep an eye on the n8n execution timeout.
- The 5-minute schedule is deliberately slower than the snapshot worker (15 s): the Actor's
  alert cursor, not the polling interval, decides what is new.

## 5. Nodes used

| Node | Type | Version |
| --- | --- | --- |
| Schedule Trigger | `n8n-nodes-base.scheduleTrigger` | 1.2 |
| Set | `n8n-nodes-base.set` | 3.4 |
| HTTP Request | `n8n-nodes-base.httpRequest` | 4.2 |
| Filter | `n8n-nodes-base.filter` | 2.2 |
| Code | `n8n-nodes-base.code` | 2 |

Everything else is plain JavaScript inside Code nodes, so the blueprint stays readable and you
can point it at the other edition by changing the `acts/…` slug.

Not financial advice: the alerts are heuristic telemetry from public on-chain Aave V3 data.
