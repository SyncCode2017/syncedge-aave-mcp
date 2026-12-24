/**
 * MCP server definition: registers the Aave liquidation-risk tools on an
 * `McpServer`.
 *
 * Tool handlers only translate arguments and delegate to an injected
 * `callActor`, so the same server runs against a fake runner in tests.
 */

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js')
const { z } = require('zod')
const { ACTORS, ToolInputError } = require('./actors.js')
const { buildToolResult, DEFAULT_MAX_ROWS } = require('./format.js')
const { ActorRunError } = require('./apify-runner.js')
const { version: PACKAGE_VERSION } = require('../package.json')

const SERVER_NAME = 'syncedge-aave-mcp'

/** Rows read from a dataset per tool call, even when the caller asks for more. */
const FETCH_CAP = 200

/** Tool descriptions double as the model's manual, but clients truncate long ones. */
const TOOL_DESCRIPTION_MAX = 4000

/** Shown to clients in the `initialize` result. */
const INSTRUCTIONS = [
    'SyncEdge Aave tools run the Aave V3 Multichain Liquidation Risk Radar pay-per-event Apify Actors on the caller\'s APIFY_TOKEN account.',
    'Both tools take one chain per call (base, ethereum or arbitrum) and a mode: atRisk lists borrower positions sorted by health factor ascending,',
    'wallets looks up specific addresses, heatmap prices liquidatable debt under asset shocks, summary returns watchlist totals and HF-band counts,',
    'alerts returns threshold-crossing alerts since the last run, and export pages through the full watchlist.',
    'Prefer scan_aave_liquidations (60 s snapshot, standard price); use scan_aave_liquidations_premium (15 s snapshot, 4x price) only when sub-minute freshness is worth it.',
    'Estimate borrow risk - never financial advice. Quote dataAsOf / ageSeconds when reporting freshness.',
].join(' ')

/** Actor input schema shared by both Aave liquidation-risk tools (zod raw shape). */
const scanAaveLiquidationsInput = {
    mode: z.enum(['atRisk', 'wallets', 'heatmap', 'summary', 'export', 'alerts']).optional().describe(
        'atRisk (default): borrower positions sorted by health factor ascending. wallets: health of specific addresses. heatmap: liquidatable debt under price shocks to one asset. summary: watchlist totals and HF-band counts. alerts: threshold-crossing alerts since the last run. export: paginated watchlist export (feature-flagged).',
    ),
    chain: z.enum(['base', 'ethereum', 'arbitrum']).optional().describe('Chain to query (one per call). Default: base.'),
    maxHealthFactor: z.number().min(1).max(3).optional().describe(
        'atRisk mode: upper health-factor bound, inclusive. Default 1.25. The source is an at-risk watchlist (0.10 <= HF < 1.30), so values above 1.30 return the same rows.',
    ),
    minDebtUsd: z.number().min(0).optional().describe('atRisk mode: only positions with total debt >= this many USD. Actor default: 1000.'),
    maxResults: z.number().int().min(1).max(5000).optional().describe(
        'Upper bound on returned rows (atRisk / export). Default: 20. Each pushed position is billed per event, so this also caps the cost.',
    ),
    walletAddresses: z.array(z.string().min(1)).max(500).optional().describe(
        'wallets mode: EVM addresses to look up (max 500). Wallets missing from the watchlist snapshot come back as not found (see summary.walletsNotFound) and are not charged.',
    ),
    heatmapAsset: z.string().optional().describe(
        'heatmap mode: asset symbol to shock, matched case-insensitively against the Aave V3 reserves of the selected chain (e.g. WETH, USDC, cbBTC, cbETH, wstETH, weETH, WBTC, ARB). Other prices stay constant.',
    ),
    heatmapShocksPct: z.array(z.number().min(-50).max(0)).max(20).optional().describe(
        'heatmap mode: price-shock percentages applied to heatmapAsset, each between -50 and 0 (e.g. -10 = a 10% drop), up to 20. Default: [-2, -5, -10, -15, -20].',
    ),
    alertTypes: z.array(z.enum(['hf_below_threshold', 'became_liquidatable', 'entered_watchlist'])).max(3).optional().describe(
        'alerts mode: filter by alert type. Empty = all types.',
    ),
    alertsWindowMinutes: z.number().int().min(1).max(60).optional().describe(
        'alerts mode: how far back the first run looks when no cursor is stored (1-60). Later runs resume from the cursor.',
    ),
    alertsSince: z.string().optional().describe(
        'alerts mode: ISO-8601 timestamp override - return alerts with dataAsOf later than this instead of using the stored cursor or alertsWindowMinutes.',
    ),
}

/**
 * Turns any failure into one actionable sentence for the model or the user.
 *
 * @param {unknown} error
 * @returns {string}
 */
const toToolErrorMessage = (error) => {
    if (error instanceof ToolInputError) return `Invalid arguments: ${error.message}`

    if (error instanceof ActorRunError) {
        const runUrl = error.runId ? ` Run details: https://console.apify.com/actors/runs/${error.runId}` : ''
        return `The Apify Actor run did not succeed (${error.status}).${runUrl}`
    }

    const statusCode = error == null ? undefined : error.statusCode
    const type = error == null ? undefined : error.type

    if (statusCode === 401 || type === 'token-not-valid') {
        return 'Apify rejected APIFY_TOKEN (401). Create a token at https://console.apify.com/settings/integrations and set it as APIFY_TOKEN in this MCP server\'s env.'
    }
    if (statusCode === 403) {
        return `Apify denied access (403${type ? ` ${type}` : ''}). The token may lack permission to run this Actor, or the Actor is not public.`
    }
    if (statusCode === 404) {
        return `Apify returned 404${type ? ` (${type})` : ''}: the Actor was not found. Make sure the syncedge_solutions Aave Actor is published and the slug is unchanged.`
    }
    if (statusCode === 429) return 'Apify rate limit hit (429). Wait a moment and retry the tool call.'
    if (type === 'invalid-input') {
        return `Apify rejected the Actor input${error.message ? `: ${error.message}` : '.'} Check the argument values and limits (for heatmapAsset, the symbol must be an Aave V3 reserve on the selected chain).`
    }

    const message = error && error.message ? error.message : String(error)
    return `Apify call failed${statusCode ? ` (HTTP ${statusCode})` : ''}: ${message}`
}

/**
 * Number of dataset rows a tool call may read. `maxResults` caps both the
 * response and the bill; reads are capped at `FETCH_CAP` rows regardless.
 *
 * @param {object} args - validated MCP tool arguments
 * @returns {number}
 */
const rowLimit = (args) => {
    const requested = args.maxResults
    if (requested === undefined) return DEFAULT_MAX_ROWS
    return Math.min(requested, FETCH_CAP)
}

/**
 * Runs one tool call: translate arguments, run the Actor, shape the result.
 * Never throws - failures come back as `isError: true` for the model to read.
 *
 * @param {object} params
 * @param {string} params.tool - MCP tool name
 * @param {object} params.actor - entry of `ACTORS`
 * @param {object} params.args - validated MCP tool arguments
 * @param {Function} params.callActor - runner from `createRunner()`
 * @returns {Promise<{ content: Array<{ type: string, text: string }>, structuredContent?: object, isError?: boolean }>}
 */
const runTool = async ({ tool, actor, args, callActor }) => {
    try {
        const input = actor.translate(args)
        const outcome = await callActor({
            slug: actor.slug,
            input,
            waitSecs: actor.waitSecs,
            limit: rowLimit(args),
        })
        const { text, structuredContent } = buildToolResult({
            tool,
            actor: actor.slug,
            runId: outcome.runId,
            status: outcome.status,
            items: outcome.items,
            totalItems: outcome.totalItems,
            summary: outcome.summary,
            keep: actor.keep,
        })
        return { content: [{ type: 'text', text }], structuredContent }
    } catch (error) {
        return { isError: true, content: [{ type: 'text', text: toToolErrorMessage(error) }] }
    }
}

/**
 * Tool catalogue: name → title, description and input shape. The description
 * is the model's only manual, so it states what the tool returns, when to call
 * it, the price and the "not financial advice" limit.
 */
const TOOL_DEFINITIONS = [
    {
        name: 'scan_aave_liquidations',
        title: 'Aave V3 liquidation-risk snapshot (Base, Ethereum, Arbitrum; 60 s delay)',
        inputSchema: scanAaveLiquidationsInput,
        description: [
            'Delayed, sanitized Aave V3 liquidation-risk snapshot for one chain per call (base, ethereum or arbitrum), refreshed every 60 s on the Standard edition.',
            'Returns compact rows: mode=atRisk lists borrower positions sorted by health factor ascending (address, healthFactor, riskBand, collateral and debt USD); wallets looks up specific addresses;',
            'heatmap gives liquidatable debt under price shocks to one asset; summary gives watchlist totals and HF-band counts; alerts gives threshold-crossing alerts since the last run; export pages through the watchlist.',
            'Every row carries dataAsOf and ageSeconds, so state how fresh the snapshot is.',
            'Call it to screen Aave V3 borrowers close to liquidation, check whether a wallet is at risk, size liquidation cascades under a price shock, or watch positions over time.',
            'Use the scan_aave_liquidations_premium tool only when 15 s freshness is worth about 4x the price.',
            'Telemetry from public on-chain data - never financial advice.',
            'Apify cost, pay-per-event on the caller\'s APIFY_TOKEN account: $0.005 per atRisk position, $0.01 per wallet lookup, $0.05 per summary, $0.25 per heatmap snapshot, $0.05 per alert; errors and empty results are free.',
        ].join(' '),
    },
    {
        name: 'scan_aave_liquidations_premium',
        title: 'Aave V3 liquidation-risk snapshot - premium edition (15 s delay)',
        inputSchema: scanAaveLiquidationsInput,
        description: [
            'Same modes and rows as scan_aave_liquidations, but the Aave V3 snapshot is refreshed every 15 s instead of 60 s.',
            'Choose it ONLY when latency matters: live liquidation alerting, bots reacting to health-factor moves, or time-sensitive risk decisions.',
            'Apify bills 4x the Standard per-event prices to the caller\'s APIFY_TOKEN account ($0.02 per atRisk position, $0.04 per wallet lookup, $0.20 per summary, $1.00 per heatmap snapshot, $0.20 per alert).',
            'For dashboards, research, backfills and periodic checks use scan_aave_liquidations instead.',
            'Telemetry from public on-chain data - never financial advice.',
        ].join(' '),
    },
]

/**
 * Creates the MCP server with both Aave liquidation-risk tools registered.
 *
 * @param {object} options
 * @param {Function} options.callActor - runner from `createRunner()`
 * @param {string} [options.version] - server version reported to clients
 * @returns {McpServer}
 */
const createServer = ({ callActor, version = PACKAGE_VERSION } = {}) => {
    if (typeof callActor !== 'function') throw new Error('createServer: a callActor runner is required')

    const server = new McpServer(
        { name: SERVER_NAME, version },
        { instructions: INSTRUCTIONS },
    )

    for (const tool of TOOL_DEFINITIONS) {
        const actor = ACTORS[tool.name]
        if (!actor) throw new Error(`createServer: no Actor registered for tool ${tool.name}`)

        server.registerTool(tool.name, {
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: {
                title: tool.title,
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: true,
            },
        }, async (args) => runTool({ tool: tool.name, actor, args: args || {}, callActor }))
    }

    return server
}

module.exports = {
    SERVER_NAME,
    SERVER_VERSION: PACKAGE_VERSION,
    FETCH_CAP,
    TOOL_DESCRIPTION_MAX,
    INSTRUCTIONS,
    TOOL_DEFINITIONS,
    toToolErrorMessage,
    rowLimit,
    runTool,
    createServer,
}
