/**
 * Shrinks Aave Actor output into compact, model-friendly tool results.
 *
 * Pure: no I/O, no clock access. The Actor pushes one flat dataset row per
 * position, heatmap shock, watchlist summary or alert, and writes a run
 * summary to the `OUTPUT` key-value record; a model only needs the risk
 * fields, so every row is whitelisted and the whole payload is capped so one
 * tool call cannot blow up a context window.
 */

/** Rows returned to the model unless the caller asks for fewer. */
const DEFAULT_MAX_ROWS = 20

/** Hard ceiling for the JSON text returned as `content[0].text`. */
const MAX_TEXT_CHARS = 48000

/** Collateral / debt legs kept per row (highest USD first). */
const MAX_ASSET_LEGS = 6

/** Whitelisted keys of an Aave liquidation-risk row (all modes share one flat shape). */
const AAVE_FIELDS = [
    'mode',
    'chain',
    'protocol',
    'address',
    'healthFactor',
    'riskBand',
    'totalCollateralUsd',
    'totalDebtUsd',
    'ltvPct',
    'collateral',
    'debt',
    'asset',
    'shockPct',
    'liquidatableDebtUsd',
    'newlyLiquidatableDebtUsd',
    'liquidatableBorrowers',
    'newlyLiquidatableBorrowers',
    'borrowersWithDebt',
    'bands',
    'alertType',
    'threshold',
    'previousHealthFactor',
    'previousRiskBand',
    'dataAsOf',
    'ageSeconds',
    'coverage',
]

/** Whitelisted keys of the `OUTPUT` run summary (drops per-call API latency stats). */
const SUMMARY_FIELDS = [
    'mode',
    'chain',
    'status',
    'rowsPushed',
    'pages',
    'dataAsOf',
    'ageSeconds',
    'coverage',
    'chargedEvents',
    'chargeLimitReached',
    'walletsNotFound',
    'error',
]

const pick = (source, fields) => {
    const out = {}
    for (const field of fields) {
        if (source[field] !== undefined) out[field] = source[field]
    }
    return out
}

/**
 * Keeps the `MAX_ASSET_LEGS` largest collateral/debt legs as `{ symbol, usd }`.
 *
 * @param {Array<{symbol: string, usd: number}>} legs
 * @returns {Array<{symbol: string, usd: number}>}
 */
const trimLegs = (legs) => legs
    .slice()
    .sort((a, b) => (b && b.usd ? b.usd : 0) - (a && a.usd ? a.usd : 0))
    .slice(0, MAX_ASSET_LEGS)
    .map((leg) => ({ symbol: leg.symbol, usd: leg.usd }))

/**
 * Row of either Aave liquidation-risk Actor, trimmed to the documented fields.
 *
 * Position and alert rows carry the full `collateral` / `debt` reserve lists;
 * they are reduced to the six largest legs each (plus `collateralLegs` /
 * `debtLegs`, the original count, when legs were dropped).
 *
 * @param {object} row - dataset row emitted by the Actor
 * @returns {object}
 */
const keepAaveRow = (row) => {
    if (row == null || typeof row !== 'object') return row
    const out = pick(row, AAVE_FIELDS)

    if (Array.isArray(row.collateral)) {
        out.collateral = trimLegs(row.collateral)
        if (row.collateral.length > MAX_ASSET_LEGS) out.collateralLegs = row.collateral.length
    }
    if (Array.isArray(row.debt)) {
        out.debt = trimLegs(row.debt)
        if (row.debt.length > MAX_ASSET_LEGS) out.debtLegs = row.debt.length
    }

    return out
}

/**
 * Run summary from the `OUTPUT` record, trimmed for a model.
 *
 * @param {object} summary - the Actor's `OUTPUT` key-value record
 * @returns {object}
 */
const keepRunSummary = (summary) => (summary == null || typeof summary !== 'object' ? summary : pick(summary, SUMMARY_FIELDS))

/**
 * Builds the MCP tool result payload: compact JSON text plus the same data as
 * `structuredContent`, trimmed to `maxChars` by dropping rows/summary.
 *
 * @param {object} args
 * @param {string} args.tool     - MCP tool name
 * @param {string} args.actor    - Apify Actor slug that produced the rows
 * @param {string} args.runId    - Apify run id
 * @param {string} args.status   - Apify run status
 * @param {object[]} [args.items] - dataset rows already fetched (at most `maxRows`)
 * @param {number} [args.totalItems] - total rows in the dataset (detects truncation)
 * @param {object|null} [args.summary] - the run's `OUTPUT` record, if any
 * @param {(row: object) => object} [args.keep] - per-row trimmer
 * @param {number} [args.maxChars]
 * @returns {{ text: string, structuredContent: object }}
 */
const buildToolResult = ({
    tool,
    actor,
    runId,
    status,
    items = [],
    totalItems = items.length,
    summary = null,
    keep = keepAaveRow,
    maxChars = MAX_TEXT_CHARS,
}) => {
    const result = {
        tool,
        actor,
        runId,
        status,
        totalItems,
        returnedItems: 0,
        items: [],
    }
    if (summary != null) result.summary = keepRunSummary(summary)

    result.items = items.map(keep)
    result.returnedItems = result.items.length
    let trimmed = totalItems > result.items.length

    const render = () => {
        if (trimmed) {
            result.truncated = true
            result.note = 'Output trimmed to fit the model context window. Narrow the query or lower maxResults to see everything.'
        }
        return JSON.stringify(result)
    }
    let text = render()

    while (text.length > maxChars && result.items.length > 1) {
        result.items.pop()
        trimmed = true
        result.returnedItems = result.items.length
        text = render()
    }
    if (text.length > maxChars && result.summary !== undefined) {
        delete result.summary
        trimmed = true
        text = render()
    }
    while (text.length > maxChars && result.items.length > 0) {
        result.items.pop()
        trimmed = true
        result.returnedItems = result.items.length
        text = render()
    }

    return { text: render(), structuredContent: result }
}

module.exports = {
    DEFAULT_MAX_ROWS,
    MAX_TEXT_CHARS,
    MAX_ASSET_LEGS,
    AAVE_FIELDS,
    keepAaveRow,
    keepRunSummary,
    buildToolResult,
}
