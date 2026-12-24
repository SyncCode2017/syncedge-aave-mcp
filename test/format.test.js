/**
 * Unit tests for the Aave row trimmer and the tool-result payload builder.
 * Pure functions only - no network, no clock.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const {
    AAVE_FIELDS,
    DEFAULT_MAX_ROWS,
    MAX_ASSET_LEGS,
    MAX_TEXT_CHARS,
    buildToolResult,
    keepAaveRow,
    keepRunSummary,
} = require('../src/format.js')

const legs = (count) => Array.from({ length: count }, (_, i) => ({ symbol: `T${i}`, usd: count - i }))

const position = {
    mode: 'atRisk',
    chain: 'base',
    protocol: 'aave-v3',
    address: '0xabc',
    healthFactor: 1.04,
    riskBand: 'critical',
    totalCollateralUsd: 50000,
    totalDebtUsd: 42000,
    ltvPct: 84,
    collateral: legs(9),
    debt: legs(2),
    dataAsOf: '2026-12-24T00:00:00Z',
    ageSeconds: 42,
    // Not part of the documented row shape - must never reach a model.
    internalCursor: 'secret-cursor',
    apiLatencyMs: 123,
}

test('keepAaveRow keeps the documented fields and drops everything else', () => {
    const row = keepAaveRow(position)

    assert.equal(row.address, '0xabc')
    assert.equal(row.healthFactor, 1.04)
    assert.equal(row.riskBand, 'critical')
    assert.equal(row.dataAsOf, '2026-12-24T00:00:00Z')
    assert.equal(row.ageSeconds, 42)
    assert.equal(row.internalCursor, undefined)
    assert.equal(row.apiLatencyMs, undefined)
    for (const key of Object.keys(row)) {
        assert.ok(AAVE_FIELDS.includes(key) || ['collateralLegs', 'debtLegs'].includes(key), `unexpected key ${key}`)
    }
})

test('keepAaveRow trims collateral and debt legs to the largest few and reports the original count', () => {
    const row = keepAaveRow(position)

    assert.equal(row.collateral.length, MAX_ASSET_LEGS)
    assert.deepEqual(row.collateral.map((leg) => leg.symbol), ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'])
    assert.equal(row.collateralLegs, 9)
    assert.equal(row.debt.length, 2)
    assert.equal(row.debtLegs, undefined)
})

test('keepAaveRow passes non-objects through untouched', () => {
    assert.equal(keepAaveRow(null), null)
    assert.equal(keepAaveRow('2026-12-24'), '2026-12-24')
})

test('keepAaveRow keeps heatmap and summary rows', () => {
    const heatmap = keepAaveRow({
        mode: 'heatmap',
        chain: 'ethereum',
        asset: 'WETH',
        shockPct: -10,
        liquidatableDebtUsd: 1200000,
        newlyLiquidatableDebtUsd: 300000,
        liquidatableBorrowers: 12,
        newlyLiquidatableBorrowers: 3,
        dataAsOf: '2026-12-24T00:00:00Z',
        ageSeconds: 30,
    })
    assert.equal(heatmap.asset, 'WETH')
    assert.equal(heatmap.shockPct, -10)

    const summary = keepAaveRow({
        mode: 'summary',
        chain: 'arbitrum',
        borrowersWithDebt: 410,
        totalDebtUsd: 90000000,
        bands: { liquidatable: { borrowers: 2, debtUsd: 150000 } },
        junk: true,
    })
    assert.equal(summary.borrowersWithDebt, 410)
    assert.equal(summary.bands.liquidatable.borrowers, 2)
    assert.equal(summary.junk, undefined)
})

test('keepRunSummary drops the API latency block', () => {
    const summary = keepRunSummary({
        mode: 'atRisk',
        chain: 'base',
        status: 'ok',
        rowsPushed: 7,
        pages: 1,
        dataAsOf: '2026-12-24T00:00:00Z',
        ageSeconds: 33,
        coverage: { chain: 'base', protocol: 'aave-v3', universe: 'at-risk-watchlist' },
        api: { calls: 3, totalLatencyMs: 900, maxLatencyMs: 500, avgLatencyMs: 300 },
        chargedEvents: { 'at-risk-position': 7 },
        chargeLimitReached: false,
        walletsNotFound: 0,
    })

    assert.equal(summary.rowsPushed, 7)
    assert.equal(summary.api, undefined)
    assert.equal(summary.chargeLimitReached, false)
    assert.equal(keepRunSummary(null), null)
})

const RADAR = 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar'

test('buildToolResult marks the payload truncated when the dataset holds more rows than were returned', () => {
    const result = buildToolResult({
        tool: 'scan_aave_liquidations',
        actor: RADAR,
        runId: 'run-1',
        status: 'SUCCEEDED',
        items: [position, position],
        totalItems: 40,
        summary: { rowsPushed: 40 },
    })
    const payload = JSON.parse(result.text)

    assert.equal(payload.returnedItems, 2)
    assert.equal(payload.totalItems, 40)
    assert.equal(payload.truncated, true)
    assert.match(payload.note, /trimmed/i)
    assert.deepEqual(result.structuredContent, payload)
})

test('buildToolResult stays quiet when every row is returned', () => {
    const result = buildToolResult({
        tool: 'scan_aave_liquidations',
        actor: RADAR,
        runId: 'run-1',
        status: 'SUCCEEDED',
        items: [position],
        totalItems: 1,
        summary: { rowsPushed: 1 },
    })
    const payload = JSON.parse(result.text)

    assert.equal(payload.truncated, undefined)
    assert.equal(payload.note, undefined)
    assert.equal(payload.summary.rowsPushed, 1)
})

test('buildToolResult drops rows until the payload fits the character cap', () => {
    const items = Array.from({ length: 50 }, () => position)

    const result = buildToolResult({
        tool: 'scan_aave_liquidations',
        actor: RADAR,
        runId: 'run-1',
        status: 'SUCCEEDED',
        items,
        totalItems: 50,
        summary: { rowsPushed: 50 },
        maxChars: 2000,
    })
    const payload = JSON.parse(result.text)

    assert.ok(result.text.length <= 2000, `text is ${result.text.length} chars`)
    assert.ok(payload.returnedItems < 50)
    assert.equal(payload.returnedItems, payload.items.length)
    assert.equal(payload.truncated, true)
})

test('buildToolResult drops the run summary before it starts dropping rows', () => {
    const base = {
        tool: 'scan_aave_liquidations',
        actor: RADAR,
        runId: 'run-1',
        status: 'SUCCEEDED',
        items: [{ address: '0xabc', healthFactor: 1.02 }],
    }
    const summary = {
        mode: 'atRisk',
        chain: 'base',
        status: 'ok',
        rowsPushed: 1,
        pages: 1,
        chargedEvents: { 'at-risk-position': 1 },
        chargeLimitReached: false,
        walletsNotFound: 0,
        coverage: { chain: 'base', protocol: 'aave-v3', universe: 'at-risk-watchlist', minHealthFactor: 0.1, maxHealthFactor: 1.3, minDebtUsd: 1000 },
    }

    const full = buildToolResult({ ...base, totalItems: 1, summary }).text
    // What the payload looks like once the summary is gone and the note is added.
    const trimmedWithoutSummary = buildToolResult({ ...base, totalItems: 2, summary: null }).text
    const maxChars = trimmedWithoutSummary.length + 10
    assert.ok(full.length > maxChars, 'the untrimmed payload must exceed the cap for this test to mean anything')

    const result = buildToolResult({ ...base, totalItems: 1, summary, maxChars })
    const payload = JSON.parse(result.text)

    assert.ok(result.text.length <= maxChars)
    assert.equal(payload.summary, undefined)
    assert.equal(payload.returnedItems, 1)
    assert.equal(payload.truncated, true)
})

test('buildToolResult tolerates an empty dataset', () => {
    const result = buildToolResult({
        tool: 'scan_aave_liquidations',
        actor: RADAR,
        runId: 'run-1',
        status: 'SUCCEEDED',
        items: [],
        totalItems: 0,
        summary: null,
    })
    const payload = JSON.parse(result.text)

    assert.equal(payload.returnedItems, 0)
    assert.deepEqual(payload.items, [])
    assert.equal(payload.summary, undefined)
})

test('defaults stay small enough for a model context window', () => {
    assert.equal(DEFAULT_MAX_ROWS, 20)
    assert.ok(MAX_TEXT_CHARS <= 50000)
})
