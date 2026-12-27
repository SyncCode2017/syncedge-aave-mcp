# Make.com recipe

Make (formerly Integromat) has no prebuilt module for these Actors, but the scenario below is
built from the same three building blocks: **Scheduling → At regular intervals**,
**HTTP → Make a request**, and **Tools → Text aggregator**. It calls the Apify REST API
directly:

```
POST https://api.apify.com/v2/acts/<owner>~<actor-name>/run-sync-get-dataset-items?clean=true
```

The response body is a JSON array of the Actor's dataset rows — `run-sync-get-dataset-items`
returns the items themselves, not a run wrapper.

## Keep the token out of the scenario

Create your token at
[Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations),
then pick one of these:

- **Header (recommended).** In the **HTTP → Make a request** module add a header
  `Authorization: Bearer <APIFY_TOKEN>`. Headers live in the module, so nothing shows up in a
  mapped URL.
- **Query parameter.** Add `?token=<APIFY_TOKEN>` to the URL. It works too, but the token then
  appears in Make's execution logs — prefer the header.

Never map the token into a field that is sent back to a caller (a webhook response, a Slack
message, a log line).

## Scenario — Aave V3 liquidation alerts on a schedule

| # | Module | Configuration |
| --- | --- | --- |
| 1 | **Scheduling → At regular intervals** | Every 5 minutes. |
| 2 | **HTTP → Make a request** | URL `https://api.apify.com/v2/acts/syncedge_solutions~aave-v3-multichain-liquidation-risk-radar/run-sync-get-dataset-items?clean=true&maxTotalChargeUsd=0.5`, method `POST`, headers `Authorization: Bearer <APIFY_TOKEN>` and `Content-Type: application/json`, body type **JSON**, body:<br>`{"mode": "alerts", "chain": "base", "maxResults": 20, "alertTypes": ["became_liquidatable", "hf_below_threshold"], "alertsWindowMinutes": 60}`<br>Tick **Parse response**. |
| 3 | **Flow control → Iterator** | Iterate `{{2.data}}` — one bundle per alert row. |
| 4 | **Tools → Text aggregator** | Source: the iterator's bundle. Text:<br>`- {{3.alertType}}: {{3.address}} on {{3.chain}} · HF {{formatNumber(3.healthFactor; 3)}} · debt ${{formatNumber(3.totalDebtUsd; 0)}}`<br>Row separator: newline. |
| 5 | **Slack → Create a message** (or **Email**, **Telegram**, or **Webhooks → Custom webhook**) | Message:<br>`Aave V3 liquidation radar — new alerts` + newline + `{{4.text}}` + newline + `Heuristic telemetry for informational purposes only, not financial advice.` |

Swap the Actor slug for `syncedge_solutions~aave-v3-multichain-liquidation-risk-radar-premium`
if you need 15–30 s old snapshots instead of 60–75 s — it costs 4x the Standard per-event
price (`alert-delivered` $0.20 instead of $0.05 per row). `chain` accepts `base`, `ethereum` or
`arbitrum`, one chain per run, so add a branch per chain. `maxTotalChargeUsd` caps what a
single run can cost.

The Actor stores the last delivered alert, so each scheduled run returns only newer alerts —
no duplicate messages and no cursor to maintain. To ignore low-severity crossings, add a
**Flow control → Filter** after the Iterator: `healthFactor` **Number · less than** `1.15`
(the same `hfBelow` gate the n8n blueprint uses).

Risk bands on the rows are `liquidatable` (< 1.0), `critical` (1.0–1.1), `warning`
(1.1–1.25), `watch` (1.25–1.5) and `healthy` (≥ 1.5). Coverage is the at-risk watchlist only
(health factor 0.10–1.30, debt ≥ $50), so an empty run means "nothing new crossed", not
"every borrower is safe".

## When a run is slower than the HTTP module

`run-sync-get-dataset-items` holds the HTTP request open until the Actor finishes, and Make's
HTTP module gives up on slow responses (the cutoff depends on your plan and the module's
**Timeout** setting). If a call times out, raise the module's timeout first, and otherwise
switch step 2 to the asynchronous pair:

1. `POST /v2/acts/<actor>/runs` → returns `{"data": {"id": "…", "defaultDatasetId": "…", "status": "RUNNING"}}`.
2. `GET /v2/actor-runs/{{id}}?waitForFinish=60` in a small loop until `status` is `SUCCEEDED`
   (a **Sleep** module between tries keeps it gentle).
3. `GET /v2/datasets/{{defaultDatasetId}}/items?clean=true` → the same rows, fetched after
   the fact.

The Actor normally finishes in well under a minute, so the synchronous call is the simpler
default.

## Disclaimer

Not financial advice. All values are heuristic telemetry read from public on-chain Aave V3
data at run time; health factors can be delayed or wrong and "not found" in the watchlist does
not prove a position is safe. Apify usage is billed pay-per-event to your own account at the
prices on each Actor's Store page.
