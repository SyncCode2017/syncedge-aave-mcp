/**
 * Apify Actor registry and MCP-argument → Actor-input translation for the two
 * Aave V3 Multichain Liquidation Risk Radar editions published by
 * `syncedge_solutions`.
 *
 * Pure: no I/O, no clock access. `server.js` owns the tool descriptions and
 * input shapes; everything that knows which Apify Actor a tool runs — and how
 * its arguments are spelled — lives here.
 */

const { keepAaveRow, DEFAULT_MAX_ROWS } = require('./format.js')

/** Default chain for every tool: Base mainnet. */
const DEFAULT_CHAIN = 'base'

/** Thrown when the tool arguments cannot be turned into a valid Actor input. */
class ToolInputError extends Error {
    constructor(message) {
        super(message)
        this.name = 'ToolInputError'
    }
}

/**
 * Apify Actor behind each MCP tool.
 *
 * Both editions run the same Actor code — the Standard edition refreshes the
 * Aave V3 snapshot every 60 s, the Premium edition every 15 s for 4x the
 * latency-sensitive per-event prices. Both bill pay-per-event on the caller's
 * APIFY_TOKEN account.
 */
const ACTORS = {
    scan_aave_liquidations: {
        slug: 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar',
        actorId: 'NYdzcCRFzHztkPlNZ',
        storeUrl: 'https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar',
        price: 'standard per-event prices (60 s snapshot)',
        waitSecs: 600,
        keep: keepAaveRow,
        translate: aaveInput,
    },
    scan_aave_liquidations_premium: {
        slug: 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium',
        actorId: 'cXMibmxAprKAWiDoI',
        storeUrl: 'https://apify.com/syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium',
        price: 'premium per-event prices, 4x standard (15 s snapshot)',
        waitSecs: 600,
        keep: keepAaveRow,
        translate: aaveInput,
    },
}

/**
 * Input for both Aave liquidation-risk Actors.
 *
 * Mode-specific arguments are only forwarded for the mode that uses them, so a
 * stray argument can never change the cost of a run. `maxResults` (the row and
 * cost cap) is only sent for the two modes that honour it (`atRisk`, `export`).
 *
 * @param {object} args - MCP tool arguments
 * @returns {object} Actor input, ready for `client.actor(slug).call()`
 * @throws {ToolInputError} when the mode needs an argument that is missing
 */
function aaveInput(args) {
    const mode = args.mode || 'atRisk'
    const input = {
        mode,
        chain: args.chain || DEFAULT_CHAIN,
    }

    if (args.maxHealthFactor !== undefined) input.maxHealthFactor = args.maxHealthFactor
    if (args.minDebtUsd !== undefined) input.minDebtUsd = args.minDebtUsd

    if (mode === 'atRisk' || mode === 'export') {
        input.maxResults = args.maxResults === undefined ? DEFAULT_MAX_ROWS : args.maxResults
    }

    if (mode === 'wallets') {
        const wallets = Array.isArray(args.walletAddresses) ? args.walletAddresses.filter(Boolean) : []
        if (wallets.length === 0) {
            throw new ToolInputError('mode "wallets" needs `walletAddresses` — an array of 0x… EVM addresses (at most 500).')
        }
        input.walletAddresses = wallets
    }

    if (mode === 'heatmap') {
        if (args.heatmapAsset) input.heatmapAsset = args.heatmapAsset
        if (args.heatmapShocksPct && args.heatmapShocksPct.length > 0) input.heatmapShocksPct = args.heatmapShocksPct
    }

    if (mode === 'alerts') {
        if (args.alertTypes && args.alertTypes.length > 0) input.alertTypes = args.alertTypes
        if (args.alertsWindowMinutes !== undefined) input.alertsWindowMinutes = args.alertsWindowMinutes
        if (args.alertsSince) input.alertsSince = args.alertsSince
    }

    return input
}

module.exports = {
    ACTORS,
    DEFAULT_CHAIN,
    ToolInputError,
    aaveInput,
}
