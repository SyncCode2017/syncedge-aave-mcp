/**
 * Thin `apify-client` wrapper: run one Apify Actor to completion and read back
 * its dataset rows plus the `OUTPUT` key-value record.
 *
 * Kept separate from `server.js` so the MCP tool handlers can be tested against
 * a fake runner without touching the network.
 */

const { ApifyClient } = require('apify-client')
const { DEFAULT_MAX_ROWS } = require('./format.js')

/** Key-value record the Actors write their run summary to. */
const SUMMARY_RECORD = 'OUTPUT'

/** Raised when an Actor run ends in any state other than `SUCCEEDED`. */
class ActorRunError extends Error {
    constructor(message, { runId, status } = {}) {
        super(message)
        this.name = 'ActorRunError'
        this.runId = runId
        this.status = status
    }
}

/**
 * Reads the `OUTPUT` record of a run's default key-value store, if present.
 * Never throws: a missing or malformed record must not fail the tool call.
 *
 * @param {object} apify - ApifyClient
 * @param {string} [storeId] - default key-value store id of the run
 * @returns {Promise<object|string|null>}
 */
const readSummary = async (apify, storeId) => {
    if (!storeId) return null
    try {
        const record = await apify.keyValueStore(storeId).getRecord(SUMMARY_RECORD)
        return record == null ? null : record.value
    } catch (error) {
        return null
    }
}

/**
 * Creates the Actor runner used by the MCP tools.
 *
 * @param {object} options
 * @param {string} [options.token] - Apify API token (required unless `client` is passed)
 * @param {object} [options.client] - pre-built `ApifyClient` (tests)
 * @param {string} [options.baseUrl] - override of the Apify API base URL
 * @returns {{ callActor: (request: { slug: string, input: object, waitSecs?: number, limit?: number }) => Promise<{ runId: string, status: string, items: object[], totalItems: number, summary: object|string|null }> }}
 */
const createRunner = ({ token, client, baseUrl } = {}) => {
    if (!client && !token) throw new Error('createRunner: an APIFY_TOKEN or a pre-built ApifyClient is required')
    const apify = client || new ApifyClient({ token, ...(baseUrl ? { baseUrl } : {}) })

    const callActor = async ({ slug, input, waitSecs = 600, limit = DEFAULT_MAX_ROWS }) => {
        // `log: null` keeps the Apify run log off the process output entirely.
        const run = await apify.actor(slug).call(input, { waitSecs, log: null })
        const runId = run == null ? undefined : run.id
        const status = run == null ? 'UNKNOWN' : run.status
        if (status !== 'SUCCEEDED') {
            throw new ActorRunError(
                `Apify Actor ${slug} finished with status ${status}${runId ? ` (run ${runId})` : ''}.`,
                { runId, status },
            )
        }

        const page = await apify.dataset(run.defaultDatasetId).listItems({ limit })
        const items = page && Array.isArray(page.items) ? page.items : []
        const totalItems = page && Number.isFinite(page.total) ? page.total : items.length
        const summary = await readSummary(apify, run.defaultKeyValueStoreId)

        return { runId, status, items, totalItems, summary }
    }

    return { callActor }
}

module.exports = { ActorRunError, SUMMARY_RECORD, createRunner, readSummary }
