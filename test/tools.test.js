/**
 * End-to-end tests of the MCP tool surface: a real `McpServer` + `Client`
 * pair over `InMemoryTransport`, with a fake Actor runner (no Apify calls).
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js')

const { createServer, toToolErrorMessage, TOOL_DEFINITIONS, rowLimit } = require('../src/server.js')
const { ACTORS, ToolInputError, aaveInput } = require('../src/actors.js')
const { ActorRunError } = require('../src/apify-runner.js')

const TOOL_NAMES = ['scan_aave_liquidations', 'scan_aave_liquidations_premium']

/** Connects a fresh server + client pair over an in-memory transport. */
const connect = async (callActor) => {
    const server = createServer({ callActor, version: '9.9.9' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: 'syncedge-aave-mcp-test', version: '1.0.0' })
    await client.connect(clientTransport)
    return { client, server }
}

/** Fake runner that records every request and replays canned rows. */
const fakeRunner = ({ items = [], totalItems, summary = null } = {}) => {
    const requests = []
    const callActor = async (request) => {
        requests.push(request)
        return { runId: 'run-abc123', status: 'SUCCEEDED', items, totalItems: totalItems ?? items.length, summary }
    }
    return { requests, callActor }
}

test('lists exactly the two Aave tools', async () => {
    const { client } = await connect(fakeRunner().callActor)
    const { tools } = await client.listTools()

    assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES)
    for (const tool of tools) {
        assert.ok(tool.description.length > 100)
        assert.equal(tool.annotations.readOnlyHint, true)
        assert.deepEqual(tool.inputSchema.properties.mode.enum, ['atRisk', 'wallets', 'heatmap', 'summary', 'export', 'alerts'])
        assert.deepEqual(tool.inputSchema.properties.chain.enum, ['base', 'ethereum', 'arbitrum'])
    }
})

test('defaults to atRisk on base with a 20-row cap', async () => {
    const runner = fakeRunner({
        items: [{ address: '0xabc', healthFactor: 1.02, riskBand: 'critical', internalCursor: 'drop-me' }],
        summary: { mode: 'atRisk', chain: 'base', status: 'ok', rowsPushed: 1, api: { calls: 1 } },
    })
    const { client } = await connect(runner.callActor)

    const result = await client.callTool({ name: 'scan_aave_liquidations', arguments: {} })

    assert.equal(runner.requests.length, 1)
    assert.equal(runner.requests[0].slug, ACTORS.scan_aave_liquidations.slug)
    assert.deepEqual(runner.requests[0].input, { mode: 'atRisk', chain: 'base', maxResults: 20 })
    assert.equal(runner.requests[0].limit, 20)
    assert.equal(runner.requests[0].waitSecs, 600)

    const payload = JSON.parse(result.content[0].text)
    assert.equal(payload.tool, 'scan_aave_liquidations')
    assert.equal(payload.actor, ACTORS.scan_aave_liquidations.slug)
    assert.equal(payload.runId, 'run-abc123')
    assert.equal(payload.items.length, 1)
    assert.equal(payload.items[0].internalCursor, undefined)
    assert.equal(payload.summary.api, undefined)
})

test('the premium tool runs the premium Actor', async () => {
    const runner = fakeRunner({ items: [] })
    const { client } = await connect(runner.callActor)

    await client.callTool({ name: 'scan_aave_liquidations_premium', arguments: { chain: 'arbitrum' } })

    assert.equal(runner.requests[0].slug, ACTORS.scan_aave_liquidations_premium.slug)
    assert.equal(runner.requests[0].input.chain, 'arbitrum')
})

test('forwards mode-specific arguments and nothing else', async () => {
    const runner = fakeRunner({ items: [] })
    const { client } = await connect(runner.callActor)

    await client.callTool({
        name: 'scan_aave_liquidations',
        arguments: {
            mode: 'heatmap',
            chain: 'ethereum',
            heatmapAsset: 'WETH',
            heatmapShocksPct: [-5, -10],
            walletAddresses: ['0xabc'],
            alertTypes: ['became_liquidatable'],
            maxResults: 500,
        },
    })

    const { input } = runner.requests[0]
    assert.equal(input.heatmapAsset, 'WETH')
    assert.deepEqual(input.heatmapShocksPct, [-5, -10])
    assert.equal(input.walletAddresses, undefined)
    assert.equal(input.alertTypes, undefined)
    assert.equal(input.maxResults, undefined)
    assert.equal(runner.requests[0].limit, 200)
})

test('wallets mode without addresses fails fast and never runs the Actor', async () => {
    const runner = fakeRunner()
    const { client } = await connect(runner.callActor)

    const result = await client.callTool({ name: 'scan_aave_liquidations', arguments: { mode: 'wallets' } })

    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /walletAddresses/)
    assert.equal(runner.requests.length, 0)
})

test('wallets mode forwards the addresses it was given', async () => {
    const runner = fakeRunner({ items: [] })
    const { client } = await connect(runner.callActor)

    await client.callTool({
        name: 'scan_aave_liquidations',
        arguments: { mode: 'wallets', chain: 'base', walletAddresses: ['0x34fB5E72A593ec2a3a1fE04eb9A52a3Cc48ACc18'] },
    })

    assert.deepEqual(runner.requests[0].input.walletAddresses, ['0x34fB5E72A593ec2a3a1fE04eb9A52a3Cc48ACc18'])
})

test('an out-of-range maxResults is rejected by input validation', async () => {
    const runner = fakeRunner()
    const { client } = await connect(runner.callActor)

    const result = await client.callTool({ name: 'scan_aave_liquidations', arguments: { maxResults: 5001 } })

    assert.equal(result.isError, true)
    assert.equal(runner.requests.length, 0)
})

test('a failed Actor run comes back as an actionable isError result', async () => {
    const callActor = async () => {
        throw new ActorRunError('run timed out', { runId: 'run-1', status: 'TIMED-OUT' })
    }
    const { client } = await connect(callActor)

    const result = await client.callTool({ name: 'scan_aave_liquidations', arguments: {} })

    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /TIMED-OUT/)
    assert.match(result.content[0].text, /console\.apify\.com/)
})

test('a runaway payload is trimmed with a truncation note', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
        address: `0x${i.toString(16).padStart(40, '0')}`,
        healthFactor: 1.01 + i / 1000,
        riskBand: 'critical',
        totalCollateralUsd: 123456.78,
        totalDebtUsd: 120000.11,
        collateral: [{ symbol: 'WETH', usd: 60000 }, { symbol: 'USDC', usd: 63456.78 }],
        debt: [{ symbol: 'USDC', usd: 120000.11 }],
        dataAsOf: '2026-12-24T00:00:00Z',
        ageSeconds: 31,
    }))
    const runner = fakeRunner({ items: rows, totalItems: 5000 })
    const { client } = await connect(runner.callActor)

    const result = await client.callTool({ name: 'scan_aave_liquidations', arguments: { maxResults: 200 } })
    const payload = JSON.parse(result.content[0].text)

    assert.ok(result.content[0].text.length <= 48000)
    assert.equal(payload.truncated, true)
    assert.equal(payload.totalItems, 5000)
    assert.ok(payload.returnedItems > 0 && payload.returnedItems < 200)
})

test('aaveInput only forwards maxResults for the modes that use it', () => {
    assert.deepEqual(aaveInput({ mode: 'export' }), { mode: 'export', chain: 'base', maxResults: 20 })
    assert.deepEqual(aaveInput({ mode: 'summary', chain: 'ethereum' }), { mode: 'summary', chain: 'ethereum' })
    assert.throws(() => aaveInput({ mode: 'wallets' }), ToolInputError)
    assert.deepEqual(
        aaveInput({ mode: 'alerts', alertTypes: ['entered_watchlist'], alertsWindowMinutes: 15, alertsSince: '2026-12-24T00:00:00Z' }),
        { mode: 'alerts', chain: 'base', alertTypes: ['entered_watchlist'], alertsWindowMinutes: 15, alertsSince: '2026-12-24T00:00:00Z' },
    )
})

test('rowLimit caps reads at 200 rows while the Actors still bill per row', () => {
    assert.equal(rowLimit({}), 20)
    assert.equal(rowLimit({ maxResults: 5 }), 5)
    assert.equal(rowLimit({ maxResults: 5000 }), 200)
})

test('tool error messages name the fix for each Apify failure', () => {
    assert.match(toToolErrorMessage(Object.assign(new Error('nope'), { statusCode: 401 })), /APIFY_TOKEN/)
    assert.match(toToolErrorMessage(Object.assign(new Error('nope'), { statusCode: 403, type: 'actor-not-public' })), /403/)
    assert.match(toToolErrorMessage(Object.assign(new Error('nope'), { statusCode: 404 })), /404/)
    assert.match(toToolErrorMessage(Object.assign(new Error('nope'), { statusCode: 429 })), /rate limit/)
    assert.match(toToolErrorMessage(Object.assign(new Error('bad heatmapAsset'), { type: 'invalid-input' })), /heatmapAsset/)
    assert.match(toToolErrorMessage(new Error('socket hang up')), /socket hang up/)
    assert.match(toToolErrorMessage(new ToolInputError('missing wallets')), /Invalid arguments: missing wallets/)
})

test('both tool definitions carry a title and the shared input schema', () => {
    assert.equal(TOOL_DEFINITIONS.length, 2)
    for (const tool of TOOL_DEFINITIONS) {
        assert.ok(tool.title.length > 5 && tool.title.length <= 100)
        assert.equal(typeof tool.inputSchema, 'object')
        assert.ok(ACTORS[tool.name], `no Actor registered for ${tool.name}`)
    }
})
