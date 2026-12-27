#!/usr/bin/env python3
"""Aave V3 liquidation-risk tools for AI agents, backed by two Apify Actors.

Lending risk is a distance, not a flag: a borrower is only as safe as the gap
between their health factor and 1.0. This example hands that distance to an
agent through the two SyncEdge Aave V3 Multichain Liquidation Risk Radar Actors:

1. `syncedge_solutions/aave-v3-multichain-liquidation-risk-radar` - one snapshot
   per call, 60-75 s old, standard per-event prices. Billed **$0.005 per atRisk
   position row** (see `EVENT_PRICES` for every mode).
2. `syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium` - the
   same rows and modes with a 15-30 s snapshot age, for 4x the per-event price.

Both editions are exposed as agent tools named after the MCP server's tools -
`scan_aave_liquidations` and `scan_aave_liquidations_premium` - as LangChain
`StructuredTool`s or LlamaIndex `FunctionTool`s, plus a CLI for terminal use.

Requires Python 3.9+, `pip install apify-client` (plus `langchain-core` or
`llama-index-core` for the tool adapters, and `langchain-openai` only for `--llm`).

Quickstart
----------

    export APIFY_TOKEN=...   # https://console.apify.com/settings/integrations
    python aave_risk_radar_agent.py --mode atRisk --max-health-factor 1.1
    python aave_risk_radar_agent.py --chain ethereum --mode summary
    python aave_risk_radar_agent.py --chain arbitrum --mode alerts

No token and no network? The scoring, cost and formatting logic runs on bundled
Actor rows:

    python aave_risk_radar_agent.py --dry-run at-risk
    python aave_risk_radar_agent.py --dry-run alerts --json
    python aave_risk_radar_agent.py --dry-run at-risk --fail-on-critical   # exits 2

Use it from an agent
--------------------

    from langchain_openai import ChatOpenAI
    from aave_risk_radar_agent import build_langchain_tools

    tools = build_langchain_tools()        # names, descriptions and args for the model
    model = ChatOpenAI(model="gpt-4o-mini").bind_tools(tools)

    from aave_risk_radar_agent import build_llamaindex_tools
    tools = build_llamaindex_tools()       # the same two tools, as LlamaIndex FunctionTools

Every result is delayed, sanitized telemetry derived from public on-chain Aave V3
data at run time. It is not financial advice: report findings, never tell the
user to trade or to liquidate a position.
"""

from __future__ import annotations

import argparse
import inspect
import json
import os
import sys
from datetime import timedelta
from math import ceil
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

STANDARD_ACTOR = "syncedge_solutions/aave-v3-multichain-liquidation-risk-radar"
PREMIUM_ACTOR = "syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium"

#: Edition -> Apify Actor slug.
EDITION_ACTOR: Dict[str, str] = {"standard": STANDARD_ACTOR, "premium": PREMIUM_ACTOR}

#: Edition -> the snapshot age that edition serves, for the freshness line.
EDITION_FRESHNESS: Dict[str, Dict[str, Any]] = {
    "standard": {"snapshotDelaySeconds": 60, "typicalAgeSeconds": "60-75"},
    "premium": {"snapshotDelaySeconds": 15, "typicalAgeSeconds": "15-30"},
}

DEFAULT_CHAIN = "base"
CHAINS = ("base", "ethereum", "arbitrum")
MODES = ("atRisk", "wallets", "heatmap", "summary", "export", "alerts")
#: Alert types the `alerts` mode emits.
ALERT_TYPES = ("hf_below_threshold", "became_liquidatable", "entered_watchlist")

DEFAULT_MAX_HEALTH_FACTOR = 1.25
DEFAULT_MIN_DEBT_USD = 1000.0
DEFAULT_MAX_RESULTS = 20
#: Dataset reads stop here, so one tool call cannot pull the whole watchlist.
MAX_READ_ROWS = 200
#: How long to wait for one Actor run before giving up.
RUN_WAIT_SECONDS = 600

#: Row fields kept in a result (the Actor never emits anything else).
ROW_FIELDS = (
    "mode",
    "chain",
    "protocol",
    "address",
    "healthFactor",
    "riskBand",
    "totalCollateralUsd",
    "totalDebtUsd",
    "ltvPct",
    "collateral",
    "debt",
    "asset",
    "shockPct",
    "liquidatableDebtUsd",
    "newlyLiquidatableDebtUsd",
    "liquidatableBorrowers",
    "newlyLiquidatableBorrowers",
    "borrowersWithDebt",
    "bands",
    "alertType",
    "threshold",
    "previousHealthFactor",
    "previousRiskBand",
    "dataAsOf",
    "ageSeconds",
    "coverage",
)

#: Collateral / debt legs kept per row (largest USD first).
MAX_ASSET_LEGS = 6

#: Run-summary fields kept from the `OUTPUT` key-value record.
SUMMARY_FIELDS = (
    "mode",
    "chain",
    "status",
    "rowsPushed",
    "pages",
    "dataAsOf",
    "ageSeconds",
    "coverage",
    "chargedEvents",
    "chargeLimitReached",
    "walletsNotFound",
    "error",
)

#: Risk bands, on the Actor's own thresholds (`data-api/src/hf.ts` riskBandFor).
RISK_BANDS = ("liquidatable", "critical", "warning", "watch", "healthy")
BAND_LIMITS: Tuple[Tuple[float, str], ...] = (
    (1.0, "liquidatable"),
    (1.1, "critical"),
    (1.25, "warning"),
    (1.5, "watch"),
)
#: Bands that mean "someone is about to be liquidated" for `--fail-on-critical`.
CRITICAL_BANDS = frozenset({"liquidatable", "critical"})

#: mode -> (billing event, USD per unit, what the unit is), per edition.
EVENT_PRICES: Dict[str, Dict[str, Tuple[str, float, str]]] = {
    "standard": {
        "atRisk": ("at-risk-position", 0.005, "position row"),
        "wallets": ("wallet-lookup", 0.01, "wallet row returned"),
        "heatmap": ("heatmap-snapshot", 0.25, "heatmap"),
        "summary": ("market-summary", 0.05, "summary"),
        "alerts": ("alert-delivered", 0.05, "alert row"),
        "export": ("full-export-page", 2.0, "5,000-row page"),
    },
    "premium": {
        "atRisk": ("at-risk-position", 0.02, "position row"),
        "wallets": ("wallet-lookup", 0.04, "wallet row returned"),
        "heatmap": ("heatmap-snapshot", 1.0, "heatmap"),
        "summary": ("market-summary", 0.2, "summary"),
        "alerts": ("alert-delivered", 0.2, "alert row"),
        "export": ("full-export-page", 2.0, "5,000-row page"),
    },
}

#: Rows in one `export` page - the billing unit of that mode.
EXPORT_PAGE_ROWS = 5000

#: Coverage of the source feed: the at-risk watchlist, not a market census.
WATCHLIST_COVERAGE: Dict[str, Any] = {
    "protocol": "aave-v3",
    "universe": "at-risk-watchlist",
    "minHealthFactor": 0.1,
    "maxHealthFactor": 1.3,
    "minDebtUsd": 50,
}

DISCLAIMER = (
    "Heuristic telemetry from public on-chain Aave V3 data, snapshotted at run time. "
    "Not financial advice: report findings, never tell the user to trade or to liquidate a position."
)


class MissingTokenError(RuntimeError):
    """Raised when a live Actor run needs `APIFY_TOKEN` and it is not set."""


class MissingDependencyError(RuntimeError):
    """Raised when an optional package an adapter needs is not installed."""


class ActorRunError(RuntimeError):
    """Raised when an Actor run fails or does not finish inside the wait budget."""

    def __init__(self, message: str, run_id: Optional[str] = None, status: Optional[str] = None) -> None:
        super().__init__(message)
        self.run_id = run_id
        self.status = status


def _field(record: Any, *names: str) -> Any:
    """Read the first non-`None` of `names` from a dict or an object."""
    for name in names:
        if isinstance(record, dict):
            if record.get(name) is not None:
                return record[name]
        else:
            value = getattr(record, name, None)
            if value is not None:
                return value
    return None


def _number(value: Any) -> Optional[float]:
    """`value` as a float, or `None` when it is missing or not a finite number."""
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number - number == 0.0 and abs(number) != float("inf") else None


def get_client() -> Any:
    """An `ApifyClient` built from `APIFY_TOKEN` (imported lazily, so `--dry-run` needs no install)."""
    token = (os.environ.get("APIFY_TOKEN") or "").strip()
    if not token:
        raise MissingTokenError(
            "set APIFY_TOKEN to run the Actor (create a token at https://console.apify.com/settings/integrations)"
        )
    try:
        from apify_client import ApifyClient
    except ImportError as error:
        raise MissingDependencyError("pip install apify-client to run the Actor") from error
    return ApifyClient(token)


def _call_actor(client: Any, actor_id: str, run_input: Dict[str, Any]) -> Any:
    """Run the Actor to completion and return its run record, raising when it did not succeed.

    `apify-client` changed `ActorClient.call` from `wait_secs` to `timeout_secs`
    in 1.x, so the keyword is picked from the installed signature.
    """
    call = client.actor(actor_id).call
    try:
        parameters = inspect.signature(call).parameters
    except (TypeError, ValueError):
        parameters = {}
    kwargs: Dict[str, Any] = {"run_input": run_input}
    if "webhooks" in parameters:
        kwargs["webhooks"] = None
    if "timeout_secs" in parameters:
        kwargs["timeout_secs"] = timedelta(seconds=RUN_WAIT_SECONDS)
    elif "wait_secs" in parameters:
        kwargs["wait_secs"] = RUN_WAIT_SECONDS
    run = call(**kwargs)
    status = _field(run, "status")
    if status is not None and str(status).rsplit(".", 1)[-1].upper() != "SUCCEEDED":
        raise ActorRunError(
            f"run did not succeed: status {status}",
            run_id=_field(run, "id"),
            status=str(status),
        )
    return run


def _dataset_items(client: Any, run: Any, *, limit: int) -> List[Dict[str, Any]]:
    """The Actor's dataset rows, cleaned and capped at `limit`."""
    dataset_id = _field(run, "defaultDatasetId", "default_dataset_id")
    if not dataset_id:
        return []
    page = client.dataset(dataset_id).list_items(clean=True, limit=limit)
    rows = _field(page, "items") or []
    return [row for row in rows if isinstance(row, dict)]


def _output_record(client: Any, run: Any) -> Dict[str, Any]:
    """Read the run's `OUTPUT` key-value record: `dataAsOf`, `ageSeconds`, `coverage`, `chargedEvents`."""
    store_id = _field(run, "defaultKeyValueStoreId", "default_key_value_store_id")
    if not store_id:
        return {}
    try:
        record = client.key_value_store(store_id).get_record("OUTPUT")
    except Exception:  # the record is a nicety: fall back to row fields when it is missing
        return {}
    value = _field(record, "value")
    if isinstance(value, (bytes, bytearray)):
        value = value.decode("utf-8", "replace")
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return {}
    return value if isinstance(value, dict) else {}


def risk_band(health_factor: Any) -> Optional[str]:
    """Band a health factor exactly the way the Actor does (`data-api/src/hf.ts`).

    liquidatable < 1.0 <= critical < 1.1 <= warning < 1.25 <= watch < 1.5 <= healthy
    """
    hf = _number(health_factor)
    if hf is None:
        return None
    for limit, band in BAND_LIMITS:
        if hf < limit:
            return band
    return "healthy"


def _trim_legs(legs: Any) -> List[Dict[str, Any]]:
    """The largest `MAX_ASSET_LEGS` collateral or debt legs, USD first."""
    if not isinstance(legs, list):
        return []
    rows = [leg for leg in legs if isinstance(leg, dict)]
    rows.sort(key=lambda leg: _number(leg.get("usd")) or 0.0, reverse=True)
    return [{"symbol": leg.get("symbol"), "usd": leg.get("usd")} for leg in rows[:MAX_ASSET_LEGS]]


def trim_row(row: Any) -> Dict[str, Any]:
    """Keep only the documented fields of one position, heatmap, summary or alert row."""
    if not isinstance(row, dict):
        return {}
    out: Dict[str, Any] = {key: row[key] for key in ROW_FIELDS if key in row}
    for leg_field in ("collateral", "debt"):
        if isinstance(row.get(leg_field), list):
            out[leg_field] = _trim_legs(row[leg_field])
            if len(row[leg_field]) > MAX_ASSET_LEGS:
                out[f"{leg_field}Legs"] = len(row[leg_field])
    return out


def count_bands(rows: Sequence[Dict[str, Any]]) -> Optional[Dict[str, int]]:
    """How many rows sit in each risk band; `None` when no row carries a health factor."""
    counts = {band: 0 for band in RISK_BANDS}
    seen = 0
    for row in rows:
        band = row.get("riskBand")
        if not isinstance(band, str) or band not in counts:
            band = risk_band(row.get("healthFactor"))
        if band is None:
            continue
        counts[band] += 1
        seen += 1
    return counts if seen else None


def cost_for(
    mode: str,
    rows: int,
    edition: str = "standard",
    *,
    pages: Optional[int] = None,
) -> Dict[str, Any]:
    """What a run of `mode` over `rows` rows costs in USD under the Actor's pay-per-event pricing."""
    if mode not in MODES:
        raise ValueError(f"unknown mode {mode!r}; pick one of {', '.join(MODES)}")
    if edition not in EVENT_PRICES:
        raise ValueError(f"unknown edition {edition!r}; pick standard or premium")
    event, unit_usd, basis = EVENT_PRICES[edition][mode]
    rows = max(int(rows or 0), 0)
    if mode == "export":
        billed = pages if isinstance(pages, int) and pages > 0 else (int(ceil(rows / EXPORT_PAGE_ROWS)) if rows else 0)
    else:
        billed = rows
    return {
        "edition": edition,
        "event": event,
        "basis": basis,
        "unitUsd": unit_usd,
        "billed": billed,
        "totalUsd": round(unit_usd * billed, 4),
    }


def _first_common(rows: Sequence[Dict[str, Any]], field: str) -> Any:
    """The first non-`None` `field` across `rows` (every row repeats `dataAsOf` and `ageSeconds`)."""
    for row in rows:
        if row.get(field) is not None:
            return row[field]
    return None


def summarize(
    mode: str,
    chain: str,
    edition: str,
    rows: Sequence[Any],
    *,
    run_summary: Optional[Dict[str, Any]] = None,
    run_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Turn Actor rows plus the run summary into the compact result an agent reads.

    Pure: no I/O and no clock access, so `--dry-run` and the tests go through here too.
    """
    raw_summary = run_summary if isinstance(run_summary, dict) else {}
    summary = {key: raw_summary[key] for key in SUMMARY_FIELDS if key in raw_summary}
    trimmed = [trim_row(row) for row in rows if isinstance(row, dict)]
    bands = count_bands(trimmed)
    age_seconds = summary.get("ageSeconds")
    if age_seconds is None:
        age_seconds = _first_common(trimmed, "ageSeconds")
    result: Dict[str, Any] = {
        "mode": mode,
        "chain": summary.get("chain") or chain,
        "edition": edition,
        "actor": EDITION_ACTOR[edition],
        "runId": run_id,
        "dataAsOf": summary.get("dataAsOf") or _first_common(trimmed, "dataAsOf"),
        "ageSeconds": age_seconds,
        "freshness": EDITION_FRESHNESS[edition],
        "coverage": summary.get("coverage") or _first_common(trimmed, "coverage") or WATCHLIST_COVERAGE,
        "rowCount": len(trimmed),
        "rows": trimmed,
        "cost": cost_for(mode, len(trimmed), edition, pages=summary.get("pages")),
        "disclaimer": DISCLAIMER,
    }
    if bands is not None:
        result["riskBands"] = bands
    if summary.get("walletsNotFound"):
        result["walletsNotFound"] = summary["walletsNotFound"]
    if summary.get("chargeLimitReached"):
        result["chargeLimitReached"] = True
    if summary.get("status") not in (None, "ok", "SUCCEEDED"):
        result["runStatus"] = summary["status"]
    return result


def critical_rows(result: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Rows in the `liquidatable` or `critical` band, most urgent (lowest health factor) first."""
    rows = []
    for row in result.get("rows") or []:
        band = row.get("riskBand")
        if not isinstance(band, str) or band not in RISK_BANDS:
            band = risk_band(row.get("healthFactor"))
        if band in CRITICAL_BANDS:
            rows.append(row)
    rows.sort(key=lambda row: _number(row.get("healthFactor")) or 0.0)
    return rows


def build_input(
    chain: str = DEFAULT_CHAIN,
    mode: str = "atRisk",
    *,
    max_health_factor: Optional[float] = None,
    min_debt_usd: Optional[float] = None,
    max_results: Optional[int] = None,
    wallet_addresses: Optional[Sequence[str]] = None,
    heatmap_asset: Optional[str] = None,
    heatmap_shocks_pct: Optional[Sequence[float]] = None,
    alert_types: Optional[Sequence[str]] = None,
    alerts_window_minutes: Optional[int] = None,
    alerts_since: Optional[str] = None,
) -> Dict[str, Any]:
    """The Actor's `run_input` for one mode and chain (the same mapping the MCP server sends)."""
    if mode not in MODES:
        raise ValueError(f"unknown mode {mode!r}; pick one of {', '.join(MODES)}")
    if chain not in CHAINS:
        raise ValueError(f"unsupported chain {chain!r}; pick one of {', '.join(CHAINS)}")
    run_input: Dict[str, Any] = {"mode": mode, "chain": chain}
    if max_health_factor is not None:
        run_input["maxHealthFactor"] = float(max_health_factor)
    if min_debt_usd is not None:
        run_input["minDebtUsd"] = float(min_debt_usd)
    if mode in ("atRisk", "export"):
        run_input["maxResults"] = int(max_results if max_results is not None else DEFAULT_MAX_RESULTS)
    if mode == "wallets":
        wallets = [str(wallet).strip() for wallet in (wallet_addresses or []) if str(wallet).strip()]
        if not wallets:
            raise ValueError('mode "wallets" needs wallet_addresses: one or more 0x addresses')
        run_input["walletAddresses"] = wallets
    if mode == "heatmap":
        if heatmap_asset:
            run_input["heatmapAsset"] = heatmap_asset
        if heatmap_shocks_pct:
            run_input["heatmapShocksPct"] = [float(shock) for shock in heatmap_shocks_pct]
    if mode == "alerts":
        if alert_types:
            run_input["alertTypes"] = list(alert_types)
        if alerts_window_minutes is not None:
            run_input["alertsWindowMinutes"] = int(alerts_window_minutes)
        if alerts_since:
            run_input["alertsSince"] = alerts_since
    return run_input


def scan_aave_liquidations(
    chain: str = DEFAULT_CHAIN,
    mode: str = "atRisk",
    *,
    edition: str = "standard",
    max_health_factor: Optional[float] = None,
    min_debt_usd: Optional[float] = None,
    max_results: Optional[int] = None,
    wallet_addresses: Optional[Sequence[str]] = None,
    heatmap_asset: Optional[str] = None,
    heatmap_shocks_pct: Optional[Sequence[float]] = None,
    alert_types: Optional[Sequence[str]] = None,
    alerts_window_minutes: Optional[int] = None,
    alerts_since: Optional[str] = None,
    client: Any = None,
) -> Dict[str, Any]:
    """Run one Aave radar mode on one chain and return the compact result.

    Costs the caller's `APIFY_TOKEN` account one pay-per-event charge per row (see
    `EVENT_PRICES`), so keep `max_results` small: the default is 20 rows.
    """
    if edition not in EDITION_ACTOR:
        raise ValueError(f"unknown edition {edition!r}; pick standard or premium")
    run_input = build_input(
        chain,
        mode,
        max_health_factor=max_health_factor,
        min_debt_usd=min_debt_usd,
        max_results=max_results,
        wallet_addresses=wallet_addresses,
        heatmap_asset=heatmap_asset,
        heatmap_shocks_pct=heatmap_shocks_pct,
        alert_types=alert_types,
        alerts_window_minutes=alerts_window_minutes,
        alerts_since=alerts_since,
    )
    client = client or get_client()
    run = _call_actor(client, EDITION_ACTOR[edition], run_input)
    limit = min(int(run_input.get("maxResults") or DEFAULT_MAX_RESULTS), MAX_READ_ROWS)
    rows = _dataset_items(client, run, limit=limit)
    return summarize(
        mode,
        chain,
        edition,
        rows,
        run_summary=_output_record(client, run),
        run_id=_field(run, "id"),
    )


def scan_aave_liquidations_premium(chain: str = DEFAULT_CHAIN, mode: str = "atRisk", **kwargs: Any) -> Dict[str, Any]:
    """Same rows as `scan_aave_liquidations`, but the snapshot is 15-30 s old (4x the price)."""
    return scan_aave_liquidations(chain, mode, edition="premium", **kwargs)


#: Shape of the coverage block the Actor stamps on every row.
_BASE_COVERAGE: Dict[str, Any] = {
    "chain": "base",
    "protocol": "aave-v3",
    "universe": "at-risk-watchlist",
    "minHealthFactor": 0.1,
    "maxHealthFactor": 1.3,
    "minDebtUsd": 50,
}

#: Bundled rows for `--dry-run at-risk`: three borrowers, one per critical band.
FIXTURE_AT_RISK_ROWS: List[Dict[str, Any]] = [
    {
        "mode": "atRisk",
        "chain": "base",
        "protocol": "aave-v3",
        "address": "0x34fB5E72A593ec2a3a1fE04eb9A52a3Cc48ACc18",
        "healthFactor": 0.9714,
        "riskBand": "liquidatable",
        "totalCollateralUsd": 22140.2,
        "totalDebtUsd": 20180.5,
        "ltvPct": 91.15,
        "collateral": [{"symbol": "WETH", "usd": 22140.2}],
        "debt": [{"symbol": "USDC", "usd": 20180.5}],
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
    {
        "mode": "atRisk",
        "chain": "base",
        "protocol": "aave-v3",
        "address": "0xe883426B4fc84A7f5cc86415CAbBef43E73a4CC8",
        "healthFactor": 1.0421,
        "riskBand": "critical",
        "totalCollateralUsd": 16521.8,
        "totalDebtUsd": 15378.6,
        "ltvPct": 93.08,
        "collateral": [{"symbol": "wstETH", "usd": 16521.8}],
        "debt": [{"symbol": "WETH", "usd": 15378.6}],
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
    {
        "mode": "atRisk",
        "chain": "base",
        "protocol": "aave-v3",
        "address": "0x7A31c0B5d6E7f8091A2b3C4d5E6f708192A3b4C5",
        "healthFactor": 1.1663,
        "riskBand": "warning",
        "totalCollateralUsd": 9480.0,
        "totalDebtUsd": 7412.35,
        "ltvPct": 78.19,
        "collateral": [{"symbol": "cbBTC", "usd": 7030.0}, {"symbol": "WETH", "usd": 2450.0}],
        "debt": [{"symbol": "USDC", "usd": 7412.35}],
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
]

#: Bundled rows for `--dry-run alerts`: one liquidation event and one threshold crossing.
FIXTURE_ALERTS_ROWS: List[Dict[str, Any]] = [
    {
        "mode": "alerts",
        "chain": "base",
        "protocol": "aave-v3",
        "address": "0x34fB5E72A593ec2a3a1fE04eb9A52a3Cc48ACc18",
        "healthFactor": 0.9714,
        "riskBand": "liquidatable",
        "alertType": "became_liquidatable",
        "threshold": 1.0,
        "previousHealthFactor": 1.0102,
        "previousRiskBand": "critical",
        "totalCollateralUsd": 22140.2,
        "totalDebtUsd": 20180.5,
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
    {
        "mode": "alerts",
        "chain": "base",
        "protocol": "aave-v3",
        "address": "0xe883426B4fc84A7f5cc86415CAbBef43E73a4CC8",
        "healthFactor": 1.0421,
        "riskBand": "critical",
        "alertType": "hf_below_threshold",
        "threshold": 1.05,
        "previousHealthFactor": 1.0812,
        "previousRiskBand": "warning",
        "totalCollateralUsd": 16521.8,
        "totalDebtUsd": 15378.6,
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
]

#: Bundled rows for `--dry-run heatmap`: the WETH cascade at three shock sizes.
FIXTURE_HEATMAP_ROWS: List[Dict[str, Any]] = [
    {
        "mode": "heatmap",
        "chain": "base",
        "protocol": "aave-v3",
        "asset": "WETH",
        "shockPct": -5,
        "liquidatableDebtUsd": 184200.0,
        "newlyLiquidatableDebtUsd": 61200.0,
        "liquidatableBorrowers": 14,
        "newlyLiquidatableBorrowers": 5,
        "borrowersWithDebt": 812,
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
    {
        "mode": "heatmap",
        "chain": "base",
        "protocol": "aave-v3",
        "asset": "WETH",
        "shockPct": -10,
        "liquidatableDebtUsd": 512400.0,
        "newlyLiquidatableDebtUsd": 328200.0,
        "liquidatableBorrowers": 39,
        "newlyLiquidatableBorrowers": 25,
        "borrowersWithDebt": 812,
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
    {
        "mode": "heatmap",
        "chain": "base",
        "protocol": "aave-v3",
        "asset": "WETH",
        "shockPct": -20,
        "liquidatableDebtUsd": 1204800.0,
        "newlyLiquidatableDebtUsd": 692400.0,
        "liquidatableBorrowers": 97,
        "newlyLiquidatableBorrowers": 58,
        "borrowersWithDebt": 812,
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
]

#: Bundled rows for `--dry-run calm`: no critical band, so `--fail-on-critical` stays green.
FIXTURE_CALM_ROWS: List[Dict[str, Any]] = [
    {
        "mode": "atRisk",
        "chain": "base",
        "protocol": "aave-v3",
        "address": "0x2D94e5A1b7C8036fFe1C2a4B6d8E0f2A4b6C8d0E",
        "healthFactor": 1.2265,
        "riskBand": "warning",
        "totalCollateralUsd": 7420.5,
        "totalDebtUsd": 5128.4,
        "ltvPct": 69.11,
        "collateral": [{"symbol": "WETH", "usd": 7420.5}],
        "debt": [{"symbol": "USDC", "usd": 5128.4}],
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
    {
        "mode": "atRisk",
        "chain": "base",
        "protocol": "aave-v3",
        "address": "0x5bE1a93C7d0F2e4A6c8B0d2F4a6C8e0B2d4F6a8C",
        "healthFactor": 1.2814,
        "riskBand": "watch",
        "totalCollateralUsd": 3125.0,
        "totalDebtUsd": 1802.75,
        "ltvPct": 57.69,
        "collateral": [{"symbol": "cbBTC", "usd": 3125.0}],
        "debt": [{"symbol": "USDC", "usd": 1802.75}],
        "dataAsOf": "2026-12-20T04:11:13Z",
        "ageSeconds": 74,
        "coverage": _BASE_COVERAGE,
    },
]

#: `--dry-run` scenario -> (mode, bundled Actor rows).
DRY_RUN_SCENARIOS: Dict[str, Tuple[str, List[Dict[str, Any]]]] = {
    "at-risk": ("atRisk", FIXTURE_AT_RISK_ROWS),
    "alerts": ("alerts", FIXTURE_ALERTS_ROWS),
    "calm": ("atRisk", FIXTURE_CALM_ROWS),
    "heatmap": ("heatmap", FIXTURE_HEATMAP_ROWS),
}


def dry_run(scenario: str = "at-risk") -> Dict[str, Any]:
    """Score and price bundled Actor rows: no token, no network, no `apify-client`."""
    if scenario not in DRY_RUN_SCENARIOS:
        raise ValueError(f"unknown dry run {scenario!r}; pick one of {', '.join(DRY_RUN_SCENARIOS)}")
    mode, rows = DRY_RUN_SCENARIOS[scenario]
    return summarize(mode, rows[0]["chain"], "standard", rows, run_id="dry-run")


#: `bands` keys of a `summary` row, in health-factor order.
SUMMARY_BAND_KEYS = ("liquidatable", "belowHf1_05", "belowHf1_10", "belowHf1_25", "belowHf1_50")


def _money(value: Any) -> str:
    """`value` as a whole-dollar amount, or `n/a`."""
    number = _number(value)
    return f"${number:,.0f}" if number is not None else "n/a"


def _short_address(address: Any) -> str:
    """`0x34fB...Cc18` for a full EVM address, otherwise the value as given."""
    text = str(address or "unknown")
    return f"{text[:6]}...{text[-4:]}" if len(text) > 12 else text


def _format_row(mode: str, row: Dict[str, Any]) -> str:
    """One Actor row as a single bullet line."""
    if mode == "heatmap":
        shock = _number(row.get("shockPct"))
        shock_text = f"{shock:+.0f}%" if shock is not None else "shock n/a"
        return (
            f"- {row.get('asset') or 'asset'} {shock_text}: "
            f"{_money(row.get('liquidatableDebtUsd'))} liquidatable debt "
            f"({_money(row.get('newlyLiquidatableDebtUsd'))} newly; "
            f"{row.get('liquidatableBorrowers') or 0} borrowers, "
            f"{row.get('newlyLiquidatableBorrowers') or 0} newly, "
            f"of {row.get('borrowersWithDebt') or 0} with debt)"
        )
    head = f"- {_short_address(row.get('address'))}"
    hf = _number(row.get("healthFactor"))
    if hf is not None:
        head += f" HF {hf:.4f}"
    band = row.get("riskBand") or risk_band(row.get("healthFactor"))
    if band:
        head += f" {band}"
    if mode == "summary":
        bands = row.get("bands")
        parts = []
        if isinstance(bands, dict):
            for key in SUMMARY_BAND_KEYS:
                entry = bands.get(key)
                if isinstance(entry, dict):
                    parts.append(f"{key} {entry.get('borrowers') or 0} ({_money(entry.get('debtUsd'))})")
        detail = f"; {', '.join(parts)}" if parts else ""
        return (
            f"- watchlist: {_money(row.get('totalDebtUsd'))} debt against "
            f"{_money(row.get('totalCollateralUsd'))} collateral, "
            f"{row.get('borrowersWithDebt') or 0} borrowers with debt{detail}"
        )
    if mode == "alerts":
        head += f" {row.get('alertType') or 'alert'}"
        threshold = _number(row.get("threshold"))
        if threshold is not None:
            head += f" (threshold {threshold:.2f})"
        previous = _number(row.get("previousHealthFactor"))
        if previous is not None:
            head += f", was HF {previous:.4f}"
    return head + f": {_money(row.get('totalDebtUsd'))} debt, {_money(row.get('totalCollateralUsd'))} collateral"


def format_result(result: Dict[str, Any]) -> str:
    """Render a result as the short report an agent or a terminal reads."""
    mode = result.get("mode") or "atRisk"
    chain = result.get("chain") or DEFAULT_CHAIN
    edition = result.get("edition") or "standard"
    freshness = EDITION_FRESHNESS.get(edition, EDITION_FRESHNESS["standard"])
    lines = [f"Aave V3 {mode} on {chain} - {edition} edition"]
    stamp = result.get("dataAsOf") or "unknown"
    age = _number(result.get("ageSeconds"))
    if age is None:
        lines.append(f"snapshot {stamp}")
    else:
        lines.append(
            f"snapshot {stamp}, {age:.0f} s old ({freshness['typicalAgeSeconds']} s typical for this edition)"
        )
    bands = result.get("riskBands")
    if isinstance(bands, dict):
        parts = [f"{band} {bands[band]}" for band in RISK_BANDS if bands.get(band)]
        if parts:
            lines.append(f"{result.get('rowCount', 0)} row(s): " + " - ".join(parts))
    rows = result.get("rows") or []
    if not rows:
        lines.append(
            "no rows matched. Coverage is the at-risk watchlist (HF 0.10-1.30, debt >= $50) only, "
            "so 'not found' means 'outside the watchlist', not 'safe'."
        )
    for row in rows:
        lines.append(_format_row(mode, row))
    if result.get("walletsNotFound"):
        lines.append(f"not in the watchlist: {result['walletsNotFound']}")
    if result.get("chargeLimitReached"):
        lines.append("the run hit its charge limit: rows may be truncated")
    if result.get("runStatus"):
        lines.append(f"run status: {result['runStatus']}")
    cost = result.get("cost") or {}
    if cost:
        lines.append(
            f"cost: ${cost.get('totalUsd', 0.0):.4f} "
            f"({cost.get('billed', 0)} x {cost.get('event')} @ ${cost.get('unitUsd')} - Apify pay-per-event)"
        )
    return "\n".join(lines) + "\n" + DISCLAIMER


#: Tool description for the Standard edition - the text a model reads before calling.
SCAN_TOOL_DESCRIPTION = (
    "Aave V3 liquidation-risk snapshot for ONE chain: base, ethereum or arbitrum (default base). "
    "Modes: atRisk (borrowers nearest liquidation, the default), wallets (health of given 0x "
    "addresses), heatmap (liquidation cascade size under a price shock to one asset), summary "
    "(watchlist totals), alerts (threshold crossings since the last run), export (paginated "
    "watchlist). Every row carries healthFactor, riskBand, dataAsOf and ageSeconds; this edition "
    "serves snapshots 60-75 s old (the premium tool serves 15-30 s). Coverage is the Aave V3 "
    "at-risk watchlist only (HF 0.10-1.30, debt >= $50), so 'not found' means 'outside the "
    "watchlist', not 'safe'. Costs the user's Apify account $0.005 per atRisk row ($0.01 per "
    "wallet row, $0.25 per heatmap, $0.05 per summary or alert row) - keep max_results <= 20 "
    "unless the user asks for more. Delayed heuristic telemetry from public on-chain data; not "
    "financial advice."
)

#: Tool description for the Premium edition: the same rows, 15-30 s old, 4x the price.
PREMIUM_TOOL_DESCRIPTION = (
    "Same Aave V3 liquidation-risk data as scan_aave_liquidations, but the snapshot is only "
    "15-30 s old instead of 60-75 s - pick this tool only when the user needs the freshest "
    "health factor (an imminent liquidation, an alert follow-up), because it costs 4x as much: "
    "$0.02 per atRisk row ($0.04 per wallet row, $1.00 per heatmap, $0.20 per summary or alert "
    "row). Modes, coverage (at-risk watchlist: HF 0.10-1.30, debt >= $50) and the "
    "not-found-is-not-safe caveat are identical. Delayed heuristic telemetry from public on-chain "
    "data; not financial advice."
)


def scan_functions() -> Tuple[Callable[..., str], Callable[..., str]]:
    """The two tool functions as plain callables: (standard edition, premium edition).

    Framework-free on purpose: LangChain and LlamaIndex wrap these, the tests call them
    directly, and each returns the compact result as a JSON string for the model.
    """

    def standard(
        chain: str = DEFAULT_CHAIN,
        mode: str = "atRisk",
        max_health_factor: Optional[float] = None,
        min_debt_usd: Optional[float] = None,
        max_results: int = DEFAULT_MAX_RESULTS,
        wallet_addresses: Optional[List[str]] = None,
        heatmap_asset: Optional[str] = None,
        heatmap_shocks_pct: Optional[List[float]] = None,
        alert_types: Optional[List[str]] = None,
        alerts_window_minutes: Optional[int] = None,
    ) -> str:
        """Aave V3 liquidation risk on one chain, standard edition (60-75 s snapshot)."""
        return json.dumps(
            scan_aave_liquidations(
                chain,
                mode,
                edition="standard",
                max_health_factor=max_health_factor,
                min_debt_usd=min_debt_usd,
                max_results=max_results,
                wallet_addresses=wallet_addresses,
                heatmap_asset=heatmap_asset,
                heatmap_shocks_pct=heatmap_shocks_pct,
                alert_types=alert_types,
                alerts_window_minutes=alerts_window_minutes,
            ),
            ensure_ascii=False,
        )

    def premium(
        chain: str = DEFAULT_CHAIN,
        mode: str = "atRisk",
        max_health_factor: Optional[float] = None,
        min_debt_usd: Optional[float] = None,
        max_results: int = DEFAULT_MAX_RESULTS,
        wallet_addresses: Optional[List[str]] = None,
        heatmap_asset: Optional[str] = None,
        heatmap_shocks_pct: Optional[List[float]] = None,
        alert_types: Optional[List[str]] = None,
        alerts_window_minutes: Optional[int] = None,
    ) -> str:
        """Aave V3 liquidation risk on one chain, premium edition (15-30 s snapshot, 4x price)."""
        return json.dumps(
            scan_aave_liquidations(
                chain,
                mode,
                edition="premium",
                max_health_factor=max_health_factor,
                min_debt_usd=min_debt_usd,
                max_results=max_results,
                wallet_addresses=wallet_addresses,
                heatmap_asset=heatmap_asset,
                heatmap_shocks_pct=heatmap_shocks_pct,
                alert_types=alert_types,
                alerts_window_minutes=alerts_window_minutes,
            ),
            ensure_ascii=False,
        )

    return standard, premium


def build_langchain_tools() -> List[Any]:
    """The two Aave radar tools as LangChain `StructuredTool`s, ready for `bind_tools`."""
    try:
        from langchain_core.tools import StructuredTool
    except ImportError as error:
        raise MissingDependencyError("pip install langchain-core to build the LangChain tools") from error
    standard, premium = scan_functions()
    return [
        StructuredTool.from_function(
            func=standard,
            name="scan_aave_liquidations",
            description=SCAN_TOOL_DESCRIPTION,
        ),
        StructuredTool.from_function(
            func=premium,
            name="scan_aave_liquidations_premium",
            description=PREMIUM_TOOL_DESCRIPTION,
        ),
    ]


def build_llamaindex_tools() -> List[Any]:
    """The same two tools as LlamaIndex `FunctionTool`s, ready for an `AgentRunner`."""
    try:
        from llama_index.core.tools import FunctionTool
    except ImportError as error:
        raise MissingDependencyError("pip install llama-index-core to build the LlamaIndex tools") from error
    standard, premium = scan_functions()
    return [
        FunctionTool.from_defaults(
            fn=standard,
            name="scan_aave_liquidations",
            description=SCAN_TOOL_DESCRIPTION,
        ),
        FunctionTool.from_defaults(
            fn=premium,
            name="scan_aave_liquidations_premium",
            description=PREMIUM_TOOL_DESCRIPTION,
        ),
    ]


def narrate(result: Dict[str, Any], model: str = "gpt-4o-mini") -> str:
    """Turn a result into prose with an LLM (`--llm`). Needs `langchain-openai` and `OPENAI_API_KEY`."""
    try:
        from langchain_openai import ChatOpenAI
    except ImportError as error:
        raise MissingDependencyError("pip install langchain-openai to use --llm") from error
    fresh = (result.get("freshness") or {}).get("typicalAgeSeconds", "60-75")
    prompt = (
        "You are a DeFi risk analyst reporting on Aave V3 borrower health.\n"
        "Use only the JSON below. Keep every number exact, name the chain, the snapshot time and "
        f"its age, say the data is {fresh} s old, and say that borrowers outside the at-risk "
        "watchlist are not covered (not found is not the same as safe).\n"
        "Never advise a trade or a liquidation. End with the disclaimer field verbatim.\n\n"
        + json.dumps(result, ensure_ascii=False)
    )
    reply = ChatOpenAI(model=model, temperature=0).invoke(prompt)
    content = getattr(reply, "content", reply)
    return content if isinstance(content, str) else str(content)


def build_parser() -> argparse.ArgumentParser:
    """The CLI arguments: one Actor run, or one bundled dry run."""
    parser = argparse.ArgumentParser(
        prog="aave_risk_radar_agent.py",
        description="Aave V3 liquidation risk for agents: one Actor run per call, billed per event.",
    )
    parser.add_argument("--mode", choices=MODES, default="atRisk", help="Actor mode (default: atRisk)")
    parser.add_argument("--chain", choices=CHAINS, default=DEFAULT_CHAIN, help="Chain (default: base)")
    parser.add_argument("--max-health-factor", type=float, default=None, help="Keep rows whose health factor is below this")
    parser.add_argument("--min-debt-usd", type=float, default=None, help="Keep rows whose debt is above this")
    parser.add_argument(
        "--max-results",
        type=int,
        default=None,
        help=f"Row cap for atRisk/export (default {DEFAULT_MAX_RESULTS}, read cap {MAX_READ_ROWS})",
    )
    parser.add_argument(
        "--wallet",
        action="append",
        dest="wallets",
        metavar="0x...",
        help="Wallet for --mode wallets (repeatable)",
    )
    parser.add_argument("--heatmap-asset", default=None, help="Asset symbol for --mode heatmap, e.g. WETH")
    parser.add_argument(
        "--heatmap-shock",
        action="append",
        type=float,
        dest="shocks",
        metavar="PCT",
        help="Negative price shock for --mode heatmap, e.g. -10 (repeatable)",
    )
    parser.add_argument(
        "--alert-type",
        action="append",
        dest="alert_types",
        choices=ALERT_TYPES,
        help="Alert type for --mode alerts (repeatable)",
    )
    parser.add_argument("--alerts-window-minutes", type=int, default=None, help="Look-back window for --mode alerts")
    parser.add_argument("--alerts-since", default=None, help="ISO-8601 cursor for --mode alerts")
    parser.add_argument("--premium", action="store_true", help="Use the 15-30 s Premium edition (4x per-event price)")
    parser.add_argument(
        "--dry-run",
        choices=sorted(DRY_RUN_SCENARIOS),
        default=None,
        help="Score bundled Actor rows: no token, no network",
    )
    parser.add_argument("--json", action="store_true", help="Print the result as JSON instead of text")
    parser.add_argument("--llm", action="store_true", help="Also narrate the result with langchain-openai")
    parser.add_argument(
        "--fail-on-critical",
        action="store_true",
        help="Exit 2 when a row is liquidatable or critical (CI gate)",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    """The CLI: one Actor run or a dry run, printed as text or JSON. `--fail-on-critical` gates CI."""
    args = build_parser().parse_args(argv)
    try:
        if args.dry_run:
            result = dry_run(args.dry_run)
        else:
            result = scan_aave_liquidations(
                args.chain,
                args.mode,
                edition="premium" if args.premium else "standard",
                max_health_factor=args.max_health_factor,
                min_debt_usd=args.min_debt_usd,
                max_results=args.max_results,
                wallet_addresses=args.wallets,
                heatmap_asset=args.heatmap_asset,
                heatmap_shocks_pct=args.shocks,
                alert_types=args.alert_types,
                alerts_window_minutes=args.alerts_window_minutes,
                alerts_since=args.alerts_since,
            )
        print(json.dumps(result, ensure_ascii=False, indent=2) if args.json else format_result(result))
        if args.llm:
            print()
            print(narrate(result))
    except (MissingTokenError, MissingDependencyError, ActorRunError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    if args.fail_on_critical:
        urgent = critical_rows(result)
        if urgent:
            print(
                f"critical: {len(urgent)} row(s) liquidatable or critical, lowest health factor "
                f"{_number(urgent[0].get('healthFactor'))}",
                file=sys.stderr,
            )
            return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

