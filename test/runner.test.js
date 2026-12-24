/**
 * Unit tests for the Apify runner wrapper, driven by a fake ApifyClient.
 * Asserts the `OUTPUT` key-value record is what the runner reads back, and
 * that non-SUCCEEDED runs surface as `ActorRunError`.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const { ActorRunError, SUMMARY_RECORD, createRunner, readSummary } = require('../src/apify-runner.js')

const SLUG = 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar'

/** Minimal ApifyClient stand-in that records every call. */
const fakeClient = ({
    run = { id: 'run-abc123', status: 'SUCCEEDED', defaultDatasetId: 'ds1', defaultKeyValueStoreId: 'kvs1' },
    items = [],
    total = items.length,
    record = { value: { mode: 'atRisk', status: 'ok', rowsPushed: items.length } },
    recordError = null,
    callError = null,
} = {}) => {
    const calls = { actorCall: [], listItems: [], getRecord: [] }

    const client = {
        actor(slug) {
            calls.actorSlug = slug
            return {
                async call(input, options) {
                    calls.actorCall.push({ input, options })
                    if (callError) throw callError
                    return run
                },
            }
        },
        dataset(id) {
            calls.datasetId = id
            return {
                async listItems(options) {
                    calls.listItems.push(options)
                    return { items, total, count: items.length, offset: 0, limit: options.limit }
                },
            }
        },
        keyValueStore(id) {
            calls.kvStoreId = id
            return {
                async getRecord(key) {
                    calls.getRecord.push(key)
                    if (recordError) throw recordError
                    return record
                },
            }
        },
    }

    return { client, calls }
}

test('the run summary is read from the OUTPUT record, not SUMMARY', () => {
    assert.equal(SUMMARY_RECORD, 'OUTPUT')
})

test('callActor runs the Actor, reads the dataset page and the OUTPUT record', async () => {
    const items = [{ address: '0xabc', healthFactor: 1.02 }]
    const { client, calls } = fakeClient({ items, total: 9 })
    const { callActor } = createRunner({ client })

    const outcome = await callActor({ slug: SLUG, input: { mode: 'atRisk', chain: 'base' }, waitSecs: 600, limit: 20 })

    assert.equal(calls.actorSlug, SLUG)
    assert.deepEqual(calls.actorCall[0].input, { mode: 'atRisk', chain: 'base' })
    assert.equal(calls.actorCall[0].options.waitSecs, 600)
    assert.equal(calls.actorCall[0].options.log, null)
    assert.equal(calls.datasetId, 'ds1')
    assert.deepEqual(calls.listItems[0], { limit: 20 })
    assert.equal(calls.kvStoreId, 'kvs1')
    assert.deepEqual(calls.getRecord, ['OUTPUT'])
    assert.deepEqual(outcome, {
        runId: 'run-abc123',
        status: 'SUCCEEDED',
        items,
        totalItems: 9,
        summary: { mode: 'atRisk', status: 'ok', rowsPushed: 1 },
    })
})

test('callActor throws ActorRunError for a run that did not succeed', async () => {
    const { client, calls } = fakeClient({
        run: { id: 'run-bad', status: 'FAILED', defaultDatasetId: 'ds1', defaultKeyValueStoreId: 'kvs1' },
    })
    const { callActor } = createRunner({ client })

    await assert.rejects(
        () => callActor({ slug: SLUG, input: {} }),
        (error) => {
            assert.ok(error instanceof ActorRunError)
            assert.equal(error.status, 'FAILED')
            assert.equal(error.runId, 'run-bad')
            assert.match(error.message, /FAILED/)
            return true
        },
    )
    assert.equal(calls.listItems.length, 0)
})

test('callActor treats a still-running run as a non-success', async () => {
    const { client } = fakeClient({
        run: { id: 'run-slow', status: 'RUNNING', defaultDatasetId: 'ds1', defaultKeyValueStoreId: 'kvs1' },
    })
    const { callActor } = createRunner({ client })

    await assert.rejects(() => callActor({ slug: SLUG, input: {} }), /RUNNING/)
})

test('callActor reports no summary when the OUTPUT record is missing or unreadable', async () => {
    const { client } = fakeClient({ record: null })
    const { callActor } = createRunner({ client })
    const missing = await callActor({ slug: SLUG, input: {} })
    assert.equal(missing.summary, null)

    const broken = fakeClient({ recordError: new Error('kvs exploded') })
    const { callActor: callBroken } = createRunner({ client: broken.client })
    const outcome = await callBroken({ slug: SLUG, input: {} })
    assert.equal(outcome.summary, null)
})

test('readSummary tolerates a missing store id', async () => {
    assert.equal(await readSummary({}, undefined), null)
})

test('createRunner requires a token or a pre-built client', () => {
    assert.throws(() => createRunner({}), /APIFY_TOKEN/)
})
