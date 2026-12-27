/**
 * ElizaOS plugin: Aave V3 liquidation risk for an agent that monitors borrowers.
 *
 * One action, `SCAN_AAVE_LIQUIDATION_RISK`, calls the SyncEdge Aave V3 Multichain
 * Liquidation Risk Radar over the plain Apify REST API (`run-sync-get-dataset-items`),
 * so the plugin works in any ElizaOS agent without the Apify SDK or an MCP server.
 *
 * Plain CommonJS with JSDoc types on purpose: drop the file into an agent, require it
 * (or `import` it from ESM — Node exposes these names as exports), and wire
 * `aaveRiskRadarPlugin` into the agent's `plugins` list. Nothing here needs a build step.
 *
 * The token is read from the agent's settings (`APIFY_TOKEN`, or `APIFY_API_TOKEN`) with
 * `runtime.getSetting`, so it never sits in the character file.
 *
 * Prices (pay-per-event on your own Apify account, Standard edition):
 * $0.005 per atRisk row, $0.01 per wallet row, $0.25 per heatmap, $0.05 per summary or
 * alert row. Premium (15-30 s snapshot instead of 60-75 s) costs 4x. `maxChargeUsd` is
 * sent as `maxTotalChargeUsd`, a hard ceiling per call.
 */

'use strict'

/** Apify Actor slugs, spelled the way the REST API addresses them (`owner~name`). */
const ACTORS = {
    standard: 'syncedge_solutions~aave-v3-multichain-liquidation-risk-radar',
    premium: 'syncedge_solutions~aave-v3-multichain-liquidation-risk-radar-premium',
}

const CHAINS = ['base', 'ethereum', 'arbitrum']
const MODES = ['atRisk', 'wallets', 'heatmap', 'summary', 'export', 'alerts']
const ALERT_TYPES = ['hf_below_threshold', 'became_liquidatable', 'entered_watchlist']

const DEFAULT_CHAIN = 'base'
const DEFAULT_MODE = 'atRisk'
const DEFAULT_MAX_RESULTS = 20
const DEFAULT_MAX_CHARGE_USD = 0.5
const DEFAULT_HEATMAP_SHOCK_PCT = -10
const REQUEST_TIMEOUT_MS = 300000

/** Risk bands on the Actor's own thresholds (`data-api/src/hf.ts` riskBandFor). */
const BAND_LIMITS = [
    [1.0, 'liquidatable'],
    [1.1, 'critical'],
    [1.25, 'warning'],
    [1.5, 'watch'],
]

/** Bands that mean "someone is about to be liquidated". */
const CRITICAL_BANDS = new Set(['liquidatable', 'critical'])

const DISCLAIMER =
    'Heuristic telemetry from public on-chain Aave V3 data, snapshotted at run time. '
    + 'Not financial advice: report findings, never advise a trade or a liquidation.'

/** Band a health factor the way the Actor does; `null` when it is not a number. */
const riskBand = (healthFactor) => {
    const value = Number(healthFactor)
    if (!Number.isFinite(value)) return null
    for (const [limit, band] of BAND_LIMITS) {
        if (value < limit) return band
    }
    return 'healthy'
}

/**
 * The Actor's `run_input` for one call. Mode-specific arguments are only forwarded for
 * the mode that uses them, so a stray argument can never change the cost of a run.
 *
 * @param {object} request
 * @returns {object} Actor input
 */
const buildRunInput = (request = {}) => {
    const chain = CHAINS.includes(request.chain) ? request.chain : DEFAULT_CHAIN
    const mode = MODES.includes(request.mode) ? request.mode : DEFAULT_MODE
    const input = { mode, chain }

    if (request.maxHealthFactor !== undefined && Number.isFinite(Number(request.maxHealthFactor))) {
        input.maxHealthFactor = Number(request.maxHealthFactor)
    }
    if (request.minDebtUsd !== undefined && Number.isFinite(Number(request.minDebtUsd))) {
        input.minDebtUsd = Number(request.minDebtUsd)
    }
    if (mode === 'atRisk' || mode === 'export') {
        const rows = Number(request.maxResults)
        input.maxResults = Number.isFinite(rows) && rows > 0 ? Math.min(Math.floor(rows), 200) : DEFAULT_MAX_RESULTS
    }
    if (mode === 'wallets') {
        const wallets = (Array.isArray(request.walletAddresses) ? request.walletAddresses : [])
            .filter((wallet) => typeof wallet === 'string' && wallet.trim().length > 0)
        if (wallets.length === 0) throw new Error('mode "wallets" needs at least one 0x address')
        input.walletAddresses = wallets.map((wallet) => wallet.trim())
    }
    if (mode === 'heatmap') {
        if (typeof request.heatmapAsset === 'string' && request.heatmapAsset.trim()) {
            input.heatmapAsset = request.heatmapAsset.trim().toUpperCase()
        }
        const shocks = (Array.isArray(request.heatmapShocksPct) ? request.heatmapShocksPct : [])
            .map(Number)
            .filter((shock) => Number.isFinite(shock) && shock < 0)
        input.heatmapShocksPct = shocks.length > 0 ? shocks : [DEFAULT_HEATMAP_SHOCK_PCT]
    }
    if (mode === 'alerts') {
        const types = (Array.isArray(request.alertTypes) ? request.alertTypes : [])
            .filter((type) => ALERT_TYPES.includes(type))
        input.alertTypes = types.length > 0 ? types : ['became_liquidatable', 'hf_below_threshold']
        input.alertsWindowMinutes = Number.isFinite(Number(request.alertsWindowMinutes))
            ? Number(request.alertsWindowMinutes)
            : 60
    }
    return input
}

/** The token from the agent's settings, or an empty string. */
const readToken = (runtime) => {
    if (!runtime || typeof runtime.getSetting !== 'function') return ''
    for (const key of ['APIFY_TOKEN', 'APIFY_API_TOKEN']) {
        const value = runtime.getSetting(key)
        if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    }
    return ''
}

/**
 * Run one Actor and return its dataset rows, or throw with the API's message.
 *
 * @param {object} options
 * @param {object} options.runtime - ElizaOS runtime (reads the token from its settings)
 * @param {object} options.request - `{ chain, mode, ... }` for `buildRunInput`
 * @param {boolean} [options.premium] - use the 15-30 s edition (4x per-event price)
 * @param {number} [options.maxChargeUsd] - hard ceiling sent as `maxTotalChargeUsd`
 * @param {Function} [options.fetchImpl] - injected for tests; defaults to global fetch
 * @returns {Promise<object[]>} Actor dataset rows
 */
const scanAave = async ({ runtime, request, premium = false, maxChargeUsd = DEFAULT_MAX_CHARGE_USD, fetchImpl }) => {
    const token = readToken(runtime)
    if (!token) {
        throw new Error(
            'APIFY_TOKEN is not set: add it to the agent settings (Apify Console → Settings → API & Integrations)',
        )
    }
    const doFetch = fetchImpl || globalThis.fetch
    if (typeof doFetch !== 'function') throw new Error('this Node runtime has no fetch; use Node 18 or newer')

    const charge = Number(maxChargeUsd) > 0 ? Number(maxChargeUsd) : DEFAULT_MAX_CHARGE_USD
    const url = 'https://api.apify.com/v2/acts/' + (premium ? ACTORS.premium : ACTORS.standard)
        + '/run-sync-get-dataset-items?clean=true&maxTotalChargeUsd=' + charge

    const response = await doFetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildRunInput(request)),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    const text = await response.text()
    let payload = null
    try {
        payload = text ? JSON.parse(text) : null
    } catch (error) {
        payload = null
    }
    if (!response.ok) {
        const message = payload && payload.error ? payload.error.message : 'HTTP ' + response.status
        throw new Error('Apify run failed: ' + message)
    }
    return Array.isArray(payload) ? payload : []
}

/** One row as a chat line. */
const formatRow = (row) => {
    const hf = Number(row.healthFactor)
    const band = row.riskBand || riskBand(hf) || 'unbanded'
    const debt = Math.round(Number(row.totalDebtUsd) || 0).toLocaleString('en-US')
    if (row.shockPct !== undefined && row.address === undefined) {
        const debtUsd = Math.round(Number(row.liquidatableDebtUsd) || 0).toLocaleString('en-US')
        return '- ' + (row.asset || 'asset') + ' ' + Number(row.shockPct).toFixed(0) + '%: $' + debtUsd
            + ' liquidatable debt, ' + (row.liquidatableBorrowers || 0) + ' borrowers'
    }
    if (row.address === undefined && row.bands !== undefined) {
        const bands = row.bands || {}
        const parts = Object.keys(bands).map((key) => key + ' ' + ((bands[key] || {}).borrowers || 0))
        return '- watchlist: $' + debt + ' debt, ' + (row.borrowersWithDebt || 0) + ' borrowers with debt'
            + (parts.length > 0 ? ' (' + parts.join(', ') + ')' : '')
    }
    const head = '- ' + (row.address || 'unknown')
        + (Number.isFinite(hf) ? ' HF ' + hf.toFixed(3) : '')
        + ' ' + band
        + (row.alertType ? ' ' + row.alertType : '')
    return head + ' | debt $' + debt
}

/**
 * Rows -> one chat message, capped so a big run cannot flood the channel.
 *
 * @param {object[]} rows - Actor dataset rows
 * @param {object} [context] - `{ chain, mode, maxLines }`
 * @returns {string} message text
 */
const formatRows = (rows, context = {}) => {
    const chain = context.chain || DEFAULT_CHAIN
    const mode = context.mode || DEFAULT_MODE
    const maxLines = Number(context.maxLines) > 0 ? Number(context.maxLines) : 10
    const list = (Array.isArray(rows) ? rows : []).filter((row) => row && typeof row === 'object')

    if (list.length === 0) {
        return 'Aave V3 ' + mode + ' on ' + chain + ': no rows. Coverage is the at-risk watchlist only '
            + '(HF 0.10-1.30, debt >= $50), so "not found" is not the same as "safe".'
    }
    const lines = list.slice(0, maxLines).map(formatRow)
    const more = list.length > maxLines ? ['(and ' + (list.length - maxLines) + ' more rows)'] : []
    const urgent = list.filter((row) => CRITICAL_BANDS.has(row.riskBand || riskBand(row.healthFactor))).length
    const first = list[0]
    const age = first.ageSeconds === undefined || first.ageSeconds === null ? '' : ', ' + first.ageSeconds + ' s old'
    return [
        'Aave V3 ' + mode + ' on ' + chain + ': ' + list.length + ' row(s), ' + urgent + ' liquidatable or critical',
        ...lines,
        ...more,
        'snapshot ' + (first.dataAsOf || 'unknown') + age,
        DISCLAIMER,
    ].join('\n')
}

/**
 * Pull the request out of what the user said, so "check alerts on arbitrum" just works.
 *
 * @param {string} text - the user's message
 * @param {object} [options] - explicit overrides (`chain`, `mode`, `premium`, ...)
 * @returns {{request: object, premium: boolean}}
 */
const parseRequest = (text, options = {}) => {
    const said = String(text || '').toLowerCase()
    const wallets = Array.from(new Set(String(text || '').match(/\b0x[a-fA-F0-9]{40}\b/g) || []))
    const request = { chain: DEFAULT_CHAIN, mode: DEFAULT_MODE }

    for (const chain of CHAINS) {
        if (said.includes(chain)) request.chain = chain
    }
    if (options.chain && CHAINS.includes(options.chain)) request.chain = options.chain
    if (options.mode && MODES.includes(options.mode)) request.mode = options.mode
    else if (/alert|what changed/.test(said)) request.mode = 'alerts'
    else if (/heatmap|cascade|price shock|shock/.test(said)) request.mode = 'heatmap'
    else if (/summary|overview|total debt/.test(said)) request.mode = 'summary'
    if (options.walletAddresses || wallets.length > 0) {
        request.mode = 'wallets'
        request.walletAddresses = options.walletAddresses || wallets
    }
    const shock = /(-?\d{1,2})\s*%/.exec(said)
    if (request.mode === 'heatmap' && shock) request.heatmapShocksPct = [-Math.abs(Number(shock[1]))]
    for (const key of ['maxHealthFactor', 'minDebtUsd', 'maxResults', 'heatmapAsset', 'alertTypes']) {
        if (options[key] !== undefined) request[key] = options[key]
    }
    return { request, premium: Boolean(options.premium) || /premium|freshest|every 15 ?s/.test(said) }
}

/** The ElizaOS action: one Aave V3 liquidation-risk snapshot per call. */
const scanAaveLiquidationRisk = {
    name: 'SCAN_AAVE_LIQUIDATION_RISK',
    similes: ['AAVE_LIQUIDATION_RADAR', 'CHECK_AAVE_HEALTH', 'AAVE_LIQUIDATION_RISK', 'AAVE_RISK_SCAN'],
    description:
        'Read Aave V3 borrower liquidation risk for ONE chain (base, ethereum or arbitrum) from the SyncEdge '
        + 'Aave V3 Multichain Liquidation Risk Radar: the positions nearest liquidation (risk bands '
        + 'liquidatable < 1.0, critical < 1.1, warning < 1.25, watch < 1.5), one wallet\'s health, the '
        + 'liquidation cascade a price shock would cause, watchlist totals, or new alerts. Coverage is the '
        + 'at-risk watchlist (HF 0.10-1.30, debt >= $50) only: not found is not the same as safe. Each call '
        + 'costs the operator real money per row ($0.005 per atRisk row, Standard edition), so scan one '
        + 'chain at a time and ask the user before scanning again.',
    examples: [
        [
            { user: '{{user1}}', content: { text: 'Which Aave borrowers are closest to liquidation on base?' } },
            {
                user: '{{agent}}',
                content: { text: 'Checking the Base watchlist now.', action: 'SCAN_AAVE_LIQUIDATION_RISK' },
            },
        ],
        [
            { user: '{{user1}}', content: { text: 'Any new Aave liquidation alerts on arbitrum?' } },
            {
                user: '{{agent}}',
                content: { text: 'Pulling the newest Arbitrum alerts.', action: 'SCAN_AAVE_LIQUIDATION_RISK' },
            },
        ],
    ],

    /** Only fire when the token is configured, so the agent never promises a scan it cannot run. */
    validate: async (runtime) => readToken(runtime).length > 0,

    /**
     * @param {object} runtime - ElizaOS runtime
     * @param {object} message - incoming message (`message.content.text`)
     * @param {object} [state] - ElizaOS state
     * @param {object} [options] - `{ chain, mode, premium, maxHealthFactor, minDebtUsd, maxResults, walletAddresses, heatmapAsset }`
     * @param {Function} [callback] - ElizaOS callback, called with `{ text, actions, data }`
     * @returns {Promise<object>} `{ text, success, data }` (returned for ElizaOS 1.x, and the callback for 0.x)
     */
    handler: async (runtime, message, state, options, callback) => {
        const text = message && message.content ? message.content.text : ''
        const { request, premium } = parseRequest(text, options || {})
        const reply = typeof callback === 'function' ? callback : () => {}

        try {
            const rows = await scanAave({ runtime, request, premium })
            const body = formatRows(rows, { chain: request.chain, mode: request.mode })
            const data = { request, premium, rowCount: rows.length }
            reply({ text: body, actions: ['SCAN_AAVE_LIQUIDATION_RISK'], data })
            return { text: body, success: true, data }
        } catch (error) {
            const body = 'Aave V3 scan failed: ' + error.message
            reply({ text: body, actions: ['SCAN_AAVE_LIQUIDATION_RISK'] })
            return { text: body, success: false, error: error.message }
        }
    },
}

/** The plugin object an ElizaOS agent registers in its `plugins` list. */
const aaveRiskRadarPlugin = {
    name: 'aave-risk-radar',
    description:
        'Aave V3 multichain liquidation risk (base, ethereum, arbitrum) via the SyncEdge Aave V3 Multichain '
        + 'Liquidation Risk Radar Actors. Telemetry only: never advise a trade or a liquidation.',
    actions: [scanAaveLiquidationRisk],
    providers: [],
    evaluators: [],
    services: [],
}

module.exports = {
    aaveRiskRadarPlugin,
    scanAaveLiquidationRisk,
    scanAave,
    buildRunInput,
    formatRows,
    parseRequest,
    riskBand,
    readToken,
    ACTORS,
    CHAINS,
    MODES,
    DISCLAIMER,
}
