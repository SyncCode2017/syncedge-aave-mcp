/**
 * Guards for the example integrations under `examples/`.
 *
 * The n8n blueprint is imported by copy-paste, so its JSON, node versions, Actor slug and
 * charge cap must stay valid; the Python and ElizaOS examples must keep scoring, pricing and
 * formatting the rows the way the docs promise — offline, with no token spent; and no example
 * may ship a credential.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const { ACTORS } = require('../src/actors.js')

const ROOT = path.join(__dirname, '..')
const EXAMPLES = path.join(ROOT, 'examples')
const read = (...parts) => fs.readFileSync(path.join(EXAMPLES, ...parts), 'utf8')

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    return entry.isDirectory() ? walk(full) : [full]
})

const BLUEPRINTS = ['aave-liquidation-risk-radar.json']
const PYTHON_SCRIPT = 'aave_risk_radar_agent.py'
const ELIZA_PLUGIN = path.join('eliza', 'aave-risk-radar-plugin.js')

/** Node types and versions the blueprint is written against. */
const NODE_VERSIONS = {
    'n8n-nodes-base.httpRequest': 4.2,
    'n8n-nodes-base.scheduleTrigger': 1.2,
    'n8n-nodes-base.filter': 2.2,
    'n8n-nodes-base.code': 2,
    'n8n-nodes-base.set': 3.4,
}

/** Published Actors, spelled the way the Apify REST API addresses them (`owner~name`). */
const API_SLUGS = new Set(Object.values(ACTORS).map((actor) => actor.slug.replace('/', '~')))

const blueprint = (file) => JSON.parse(read('n8n', file))

test('every n8n blueprint is an importable workflow', () => {
    for (const file of BLUEPRINTS) {
        const workflow = blueprint(file)

        assert.ok(workflow.name.length > 0, `${file} needs a workflow name`)
        assert.ok(workflow.nodes.length > 0, `${file} has no nodes`)
        assert.equal(workflow.settings.executionOrder, 'v1', `${file} must pin the v1 execution order`)
        assert.deepEqual(workflow.pinData, {}, `${file} must not ship pinned test data`)

        const ids = workflow.nodes.map((node) => node.id)
        assert.equal(new Set(ids).size, ids.length, `${file} has duplicate node ids`)
        const names = workflow.nodes.map((node) => node.name)
        assert.equal(new Set(names).size, names.length, `${file} has duplicate node names`)

        for (const node of workflow.nodes) {
            assert.ok(node.id && node.name && node.type, `${file}: a node is missing id, name or type`)
            assert.ok(Array.isArray(node.position) && node.position.length === 2, `${file}: ${node.name} has no position`)
            assert.equal(
                node.typeVersion,
                NODE_VERSIONS[node.type],
                `${file}: ${node.name} uses ${node.type} v${node.typeVersion}, expected v${NODE_VERSIONS[node.type]}`,
            )
            assert.ok(node.parameters && typeof node.parameters === 'object', `${file}: ${node.name} has no parameters`)
        }

        for (const [source, spec] of Object.entries(workflow.connections)) {
            assert.ok(names.includes(source), `${file}: connection from unknown node ${source}`)
            for (const branch of spec.main || []) {
                for (const link of branch || []) {
                    assert.ok(names.includes(link.node), `${file}: ${source} links to unknown node ${link.node}`)
                    assert.equal(link.index, 0, `${file}: ${source} links to an unexpected output index`)
                }
            }
        }
    }
})

test('the blueprint only calls published SyncEdge Actors over authenticated HTTP', () => {
    for (const file of BLUEPRINTS) {
        const workflow = blueprint(file)
        const text = read('n8n', file)

        const slugs = new Set([...text.matchAll(/syncedge_solutions~[a-z0-9-]+/g)].map((match) => match[0]))
        assert.ok(slugs.size > 0, `${file} calls no SyncEdge Actor`)
        for (const slug of slugs) assert.ok(API_SLUGS.has(slug), `${file} calls unpublished Actor ${slug}`)

        for (const node of workflow.nodes.filter((entry) => entry.type === 'n8n-nodes-base.httpRequest')) {
            const url = JSON.stringify(node.parameters.url)
            if (!url.includes('api.apify.com')) continue
            assert.equal(node.parameters.authentication, 'genericCredentialType', `${file}: ${node.name} sends no credential`)
            assert.equal(node.parameters.genericAuthType, 'httpHeaderAuth', `${file}: ${node.name} must use Header Auth`)
            assert.equal(
                node.credentials.httpHeaderAuth.name,
                'Apify token',
                `${file}: ${node.name} must use the "Apify token" credential`,
            )
            assert.equal(url.includes('token='), false, `${file}: ${node.name} puts a token in the URL`)
        }
    }
})

test('the Aave radar is a scheduled alerts workflow with a capped charge and a health-factor gate', () => {
    const workflow = blueprint(BLUEPRINTS[0])
    const text = read('n8n', BLUEPRINTS[0])

    const trigger = workflow.nodes.find((node) => node.type === 'n8n-nodes-base.scheduleTrigger')
    assert.ok(trigger, 'the radar must run on a schedule')
    assert.equal(trigger.parameters.rule.interval[0].field, 'minutes')

    const apify = workflow.nodes.find((node) => node.name === 'Apify Aave alerts')
    assert.match(apify.parameters.jsonBody, /mode: 'alerts'/, 'the radar reads alerts, not a full census')
    const queryNames = apify.parameters.queryParameters.parameters.map((entry) => entry.name)
    assert.ok(queryNames.includes('maxTotalChargeUsd'), 'the radar must cap what one run can cost')
    assert.ok(queryNames.includes('clean'))

    const config = workflow.nodes.find((node) => node.type === 'n8n-nodes-base.set')
    const fields = config.parameters.assignments.assignments.map((entry) => entry.name)
    const wanted = ['actor', 'premiumActor', 'chain', 'maxResults', 'maxChargeUsd', 'hfBelow', 'notifyFormat', 'notifyWebhookUrl']
    for (const field of wanted) assert.ok(fields.includes(field), `the Config node is missing ${field}`)

    const filter = workflow.nodes.find((node) => node.type === 'n8n-nodes-base.filter')
    const conditions = filter.parameters.conditions.conditions
    assert.ok(conditions.some((entry) => entry.id === 'cond-address'), 'alerts without an address must be dropped')
    const gate = conditions.find((entry) => entry.id === 'cond-hf')
    assert.ok(gate, 'the radar must drop alerts above hfBelow')
    assert.equal(gate.operator.type, 'number')
    assert.equal(gate.operator.operation, 'smaller')
    assert.match(gate.rightValue, /hfBelow/)

    const notify = workflow.nodes.find((node) => node.name === 'Notify webhook')
    assert.match(notify.parameters.url, /\$json\.notifyWebhookUrl/)
    assert.match(text, /notifyFormat/, 'the message body adapts to Slack and Discord')
    assert.match(text, /not financial advice/i)
})

test('no example ships a credential, a .env file or internal scratch', () => {
    // Built from fragments so this file does not match itself.
    const secrets = new RegExp([
        'apify' + '_api_[A-Za-z0-9]{10,}',
        'ghp' + '_[A-Za-z0-9]{20,}',
        'github' + '_pat_[A-Za-z0-9_]{10,}',
        '-----BEGIN [A-Z ]*' + 'PRIVATE KEY',
        'sk' + '-[A-Za-z0-9]{20,}',
    ].join('|'))

    for (const file of walk(EXAMPLES)) {
        const relative = path.relative(ROOT, file)
        assert.equal(secrets.test(fs.readFileSync(file, 'utf8')), false, `${relative} looks like it contains a secret`)
        assert.equal(path.basename(relative).startsWith('.env'), false, `${relative} must not be committed`)
        assert.equal(relative.endsWith('.pyc'), false, `${relative} must not be committed`)
    }
    assert.equal(fs.existsSync(path.join(EXAMPLES, '.env')), false)

    // The Make recipe must keep the token as a placeholder header, never inline.
    const make = read('make', 'README.md')
    assert.match(make, /Authorization: Bearer <APIFY_TOKEN>/)
    assert.match(make, /run-sync-get-dataset-items/)
    assert.match(make, /not financial advice/i)
})

test('the examples docs carry the disclaimer and resolve every relative link', () => {
    const docs = walk(EXAMPLES).filter((file) => file.endsWith('.md'))
    assert.deepEqual(
        docs.map((file) => path.relative(EXAMPLES, file)).sort(),
        [
            'README.md',
            path.join('eliza', 'README.md'),
            path.join('make', 'README.md'),
            path.join('n8n', 'README.md'),
        ],
        'every example directory needs a README',
    )

    for (const file of docs) {
        const text = fs.readFileSync(file, 'utf8')
        assert.match(text, /not financial advice/i, `${path.relative(ROOT, file)} is missing the disclaimer`)
        assert.equal(text.includes('docs/INTERNALS.md'), false, `${path.relative(ROOT, file)} links an internal doc`)

        for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
            const target = match[1]
            if (/^(https?:|mailto:|#)/.test(target)) continue
            const relative = target.split('#')[0]
            const resolved = path.resolve(path.dirname(file), relative)
            assert.ok(fs.existsSync(resolved), `${path.relative(ROOT, file)} links a missing file: ${target}`)
        }
    }
})

test('the examples README states the Actor real risk bands and both editions prices', () => {
    const readme = read('README.md')

    for (const band of ['liquidatable', 'critical', 'warning', 'watch', 'healthy']) {
        assert.ok(readme.includes('`' + band + '`'), `examples/README.md is missing band ${band}`)
    }
    // The Actor bands at 1.1 / 1.25 / 1.5 (data-api/src/hf.ts riskBandFor), not 1.05 / 1.10 / 1.25.
    assert.match(readme, /`critical` \| 1\.0 – 1\.1/)
    assert.match(readme, /`warning` \| 1\.1 – 1\.25/)
    assert.match(readme, /`watch` \| 1\.25 – 1\.5/)
    assert.equal(readme.includes('1.05'), false, 'examples/README.md quotes a band the Actor does not use')

    for (const price of ['$0.005', '$0.02', '$0.01', '$0.04', '$0.05', '$0.20', '$0.25', '$1.00', '$2.00']) {
        assert.ok(readme.includes(price), `examples/README.md is missing the price ${price}`)
    }
    assert.match(readme, /60–75 s/)
    assert.match(readme, /15–30 s/)
    assert.match(readme, /at-risk watchlist/i)
})

/** First Python interpreter on PATH, or null when the example checks must be skipped. */
const findPython = () => {
    for (const candidate of ['python3', 'python']) {
        if (spawnSync(candidate, ['--version'], { encoding: 'utf8' }).status === 0) return candidate
    }
    return null
}

/**
 * Runs the Python example with the token blanked out and bytecode writing disabled,
 * so a test can never spend money or leave a `__pycache__` behind.
 */
const runPython = (python, args) => spawnSync(python, args, {
    encoding: 'utf8',
    cwd: EXAMPLES,
    env: { ...process.env, APIFY_TOKEN: '', PYTHONDONTWRITEBYTECODE: '1' },
})

test('the Python example compiles and imports with the standard library only', (t) => {
    const python = findPython()
    if (!python) return t.skip('python3 is not installed')

    const script = path.join(EXAMPLES, PYTHON_SCRIPT)
    const compiled = spawnSync(
        python,
        ['-c', 'import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)', script,
            path.join(os.tmpdir(), 'syncedge_aave_risk_radar_agent.pyc')],
        { encoding: 'utf8' },
    )
    assert.equal(compiled.status, 0, `py_compile failed: ${compiled.stderr}`)

    const imported = runPython(python, [
        '-c',
        'import sys; sys.path.insert(0, sys.argv[1]); import aave_risk_radar_agent as radar; '
        + 'print(radar.DEFAULT_CHAIN, radar.STANDARD_ACTOR, radar.PREMIUM_ACTOR)',
        EXAMPLES,
    ])
    assert.equal(imported.status, 0, `importing the example failed: ${imported.stderr}`)
    assert.equal(
        imported.stdout.trim(),
        'base syncedge_solutions/aave-v3-multichain-liquidation-risk-radar '
        + 'syncedge_solutions/aave-v3-multichain-liquidation-risk-radar-premium',
    )
})

test('the Python example bands and prices its bundled rows offline', (t) => {
    const python = findPython()
    if (!python) return t.skip('python3 is not installed')

    const dryRun = (args) => {
        const run = runPython(python, [PYTHON_SCRIPT, ...args])
        return { ...run, result: run.stdout.startsWith('{') ? JSON.parse(run.stdout) : null }
    }

    const atRisk = dryRun(['--dry-run', 'at-risk', '--json'])
    assert.equal(atRisk.status, 0, `--dry-run at-risk failed: ${atRisk.stderr}`)
    assert.equal(atRisk.result.mode, 'atRisk')
    assert.equal(atRisk.result.chain, 'base')
    assert.equal(atRisk.result.edition, 'standard')
    assert.equal(atRisk.result.actor, ACTORS.scan_aave_liquidations.slug)
    assert.equal(atRisk.result.rowCount, 3)
    assert.deepEqual(atRisk.result.riskBands, { liquidatable: 1, critical: 1, warning: 1, watch: 0, healthy: 0 })
    assert.equal(atRisk.result.cost.event, 'at-risk-position')
    assert.equal(atRisk.result.cost.unitUsd, 0.005)
    assert.equal(atRisk.result.cost.totalUsd, 0.015)
    assert.equal(atRisk.result.ageSeconds, 74)
    assert.match(atRisk.result.dataAsOf, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(atRisk.result.freshness.typicalAgeSeconds, '60-75')
    assert.equal(atRisk.result.coverage.universe, 'at-risk-watchlist')
    assert.match(atRisk.result.disclaimer, /not financial advice/i)

    const alerts = dryRun(['--dry-run', 'alerts', '--json'])
    assert.equal(alerts.status, 0, `--dry-run alerts failed: ${alerts.stderr}`)
    assert.equal(alerts.result.mode, 'alerts')
    assert.equal(alerts.result.rowCount, 2)
    assert.equal(alerts.result.cost.event, 'alert-delivered')
    assert.equal(alerts.result.cost.totalUsd, 0.1)
    assert.equal(alerts.result.rows[0].alertType, 'became_liquidatable')

    const heatmap = dryRun(['--dry-run', 'heatmap', '--json'])
    assert.equal(heatmap.status, 0, `--dry-run heatmap failed: ${heatmap.stderr}`)
    assert.equal(heatmap.result.cost.event, 'heatmap-snapshot')
    assert.equal(heatmap.result.cost.unitUsd, 0.25)
    assert.equal(heatmap.result.cost.totalUsd, 0.75)
    assert.equal(heatmap.result.rows[0].shockPct, -5)

    // The text renderer must state the snapshot age, the band and the price.
    const text = dryRun(['--dry-run', 'at-risk'])
    assert.equal(text.status, 0)
    assert.match(text.stdout, /Aave V3 atRisk on base - standard edition/)
    assert.match(text.stdout, /74 s old \(60-75 s typical for this edition\)/)
    assert.match(text.stdout, /HF 0\.9714 liquidatable/)
    assert.match(text.stdout, /cost: \$0\.0150 \(3 x at-risk-position @ \$0\.005/)
    assert.match(text.stdout, /not financial advice/i)
})

test('the Python example gates CI on critical rows and fails loudly without a token', (t) => {
    const python = findPython()
    if (!python) return t.skip('python3 is not installed')

    const critical = runPython(python, [PYTHON_SCRIPT, '--dry-run', 'at-risk', '--fail-on-critical'])
    assert.equal(critical.status, 2, '--fail-on-critical must exit 2 when a row is liquidatable or critical')
    assert.match(critical.stderr, /critical: 2 row\(s\)/)
    assert.match(critical.stderr, /0\.9714/)

    const calm = runPython(python, [PYTHON_SCRIPT, '--dry-run', 'calm', '--fail-on-critical'])
    assert.equal(calm.status, 0, '--fail-on-critical must not trip when nothing is critical')

    const noToken = runPython(python, [PYTHON_SCRIPT, '--mode', 'atRisk'])
    assert.equal(noToken.status, 1, 'a live run without APIFY_TOKEN must fail instead of hanging')
    assert.match(noToken.stderr, /APIFY_TOKEN/)
    assert.match(noToken.stderr, /console\.apify\.com\/settings\/integrations/)

    const badMode = runPython(python, [PYTHON_SCRIPT, '--dry-run', 'at-risk', '--mode', 'nope'])
    assert.equal(badMode.status, 2, 'an unknown mode is an argparse error')
})

test('the Python example drives a client stub and prices both editions', (t) => {
    const python = findPython()
    if (!python) return t.skip('python3 is not installed')

    const script = [
        'import json, sys',
        'sys.path.insert(0, sys.argv[1])',
        'import aave_risk_radar_agent as m',
        'seen = {}',
        'class Actor:',
        '    def __init__(self, slug): self.slug = slug',
        '    def call(self, run_input=None, webhooks=None, wait_secs=0):',
        '        seen["slug"], seen["input"] = self.slug, run_input',
        '        return {"id": "r1", "status": "SUCCEEDED", "defaultDatasetId": "d", "defaultKeyValueStoreId": "k"}',
        'class Dataset:',
        '    def list_items(self, clean=True, limit=0): return {"items": m.FIXTURE_ALERTS_ROWS[:limit]}',
        'class Store:',
        '    def get_record(self, key): return {"value": json.dumps({"dataAsOf": "2026-12-20T04:12:00Z", "ageSeconds": 71})}',
        'class Client:',
        '    def actor(self, slug): return Actor(slug)',
        '    def dataset(self, i): return Dataset()',
        '    def key_value_store(self, i): return Store()',
        'premium = m.scan_aave_liquidations_premium("arbitrum", "alerts", client=Client())',
        'premium_call = dict(seen)',
        'standard = m.scan_aave_liquidations("base", "atRisk", max_results=2, client=Client())',
        'print(json.dumps({',
        '    "premiumSlug": premium_call["slug"],',
        '    "premiumEdition": premium["edition"],',
        '    "premiumChain": premium["chain"],',
        '    "premiumDataAsOf": premium["dataAsOf"],',
        '    "premiumAge": premium["ageSeconds"],',
        '    "premiumInput": premium_call["input"],',
        '    "standardInput": seen["input"],',
        '    "standardSlug": seen["slug"],',
        '    "standardRows": standard["rowCount"],',
        '    "standardCost": standard["cost"]["totalUsd"],',
        '}))',
    ].join('\n')

    const run = runPython(python, ['-c', script, EXAMPLES])
    assert.equal(run.status, 0, `the client stub failed: ${run.stderr}`)
    const out = JSON.parse(run.stdout)

    assert.equal(out.premiumSlug, ACTORS.scan_aave_liquidations_premium.slug)
    assert.equal(out.premiumEdition, 'premium')
    assert.equal(out.premiumChain, 'arbitrum')
    assert.equal(out.premiumDataAsOf, '2026-12-20T04:12:00Z', 'the OUTPUT record wins over the row timestamp')
    assert.equal(out.premiumAge, 71)
    // alerts mode never sends maxResults: it must not be in the input at all.
    assert.deepEqual(out.premiumInput, { mode: 'alerts', chain: 'arbitrum' })
    assert.equal(out.standardSlug, ACTORS.scan_aave_liquidations.slug)
    assert.deepEqual(out.standardInput, { mode: 'atRisk', chain: 'base', maxResults: 2 })
    assert.equal(out.standardRows, 2)
    assert.equal(out.standardCost, 0.01)
})

test('the ElizaOS plugin is loadable offline and prices like the Actor', async () => {
    const plugin = require(path.join(EXAMPLES, ELIZA_PLUGIN))

    assert.equal(plugin.aaveRiskRadarPlugin.name, 'aave-risk-radar')
    assert.deepEqual(plugin.aaveRiskRadarPlugin.actions.map((action) => action.name), ['SCAN_AAVE_LIQUIDATION_RISK'])

    const action = plugin.scanAaveLiquidationRisk
    assert.ok(action.description.includes('not found'), 'the action must tell the model that not found is not safe')
    assert.ok(action.description.length <= 1200, 'the action description is too long for a character prompt')

    // Bands must match the Actor's thresholds.
    assert.deepEqual(
        ['0.9714', '1.0421', '1.1663', '1.2814', '2.5'].map((hf) => plugin.riskBand(hf)),
        ['liquidatable', 'critical', 'warning', 'watch', 'healthy'],
    )
    assert.equal(plugin.riskBand('nope'), null)

    // Mode-specific arguments are only forwarded for the mode that uses them.
    assert.deepEqual(plugin.buildRunInput({ chain: 'base', mode: 'atRisk' }), { mode: 'atRisk', chain: 'base', maxResults: 20 })
    assert.deepEqual(plugin.buildRunInput({ chain: 'solana', mode: 'nope' }), { mode: 'atRisk', chain: 'base', maxResults: 20 })
    assert.equal(plugin.buildRunInput({ mode: 'atRisk', maxResults: 99999 }).maxResults, 200)
    assert.deepEqual(plugin.buildRunInput({ mode: 'alerts' }).alertTypes, ['became_liquidatable', 'hf_below_threshold'])
    assert.deepEqual(plugin.buildRunInput({ mode: 'heatmap' }).heatmapShocksPct, [-10])
    assert.throws(() => plugin.buildRunInput({ mode: 'wallets' }), /0x address/)

    // The request is parsed from what the user said.
    assert.deepEqual(plugin.parseRequest('Any new Aave liquidation alerts on arbitrum?').request, {
        chain: 'arbitrum',
        mode: 'alerts',
    })
    const wallet = plugin.parseRequest('is 0x34fB5E72A593ec2a3a1fE04eb9A52a3Cc48ACc18 at risk?').request
    assert.equal(wallet.mode, 'wallets')
    assert.deepEqual(wallet.walletAddresses, ['0x34fB5E72A593ec2a3a1fE04eb9A52a3Cc48ACc18'])
    assert.equal(plugin.parseRequest('check the premium radar').premium, true)

    // An empty watchlist answer must not read as "safe".
    const empty = plugin.formatRows([], { chain: 'arbitrum', mode: 'alerts' })
    assert.match(empty, /no rows/)
    assert.match(empty, /not the same as "safe"/)

    // A stubbed fetch proves the request without spending a token.
    const calls = []
    const fetchImpl = async (url, init) => {
        calls.push({ url, init })
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify([
                {
                    address: '0xabc',
                    healthFactor: 0.97,
                    riskBand: 'liquidatable',
                    totalDebtUsd: 1234,
                    dataAsOf: 'now',
                    ageSeconds: 70,
                },
            ]),
        }
    }
    const runtime = { getSetting: (key) => (key === 'APIFY_TOKEN' ? 'test-token' : null) }
    await plugin.scanAave({ runtime, request: { chain: 'ethereum', mode: 'atRisk' }, fetchImpl })

    assert.match(calls[0].url, /api\.apify\.com\/v2\/acts\/syncedge_solutions~aave-v3-multichain-liquidation-risk-radar\//)
    assert.match(calls[0].url, /run-sync-get-dataset-items/)
    assert.match(calls[0].url, /clean=true/)
    assert.match(calls[0].url, /maxTotalChargeUsd=0\.5/, 'every call must cap what it can cost')
    assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token')
    assert.equal(calls[0].init.body, JSON.stringify({ mode: 'atRisk', chain: 'ethereum', maxResults: 20 }))
    assert.equal(calls[0].url.includes('test-token'), false, 'the token must never travel in the URL')

    await assert.rejects(
        plugin.scanAave({ runtime: { getSetting: () => '' }, request: { mode: 'atRisk' }, fetchImpl }),
        /APIFY_TOKEN is not set/,
    )
    assert.equal(await action.validate(runtime), true)
    assert.equal(await action.validate({ getSetting: () => '' }), false)

    // A failed run surfaces the API's message instead of an empty list.
    const failure = await plugin.scanAave({
        runtime,
        request: { mode: 'atRisk' },
        fetchImpl: async () => ({
            ok: false,
            status: 402,
            text: async () => JSON.stringify({ error: { message: 'charge limit reached' } }),
        }),
    }).then(() => null, (error) => error)
    assert.match(failure.message, /charge limit reached/)

    // The handler reports a failure as text, without a network call.
    const failed = await action.handler({ getSetting: () => '' }, { content: { text: 'scan base' } }, {}, {}, () => {})
    assert.equal(failed.success, false)
    assert.match(failed.text, /APIFY_TOKEN is not set/)
})

test('README and llms.txt index the examples', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
    const llms = fs.readFileSync(path.join(ROOT, 'llms.txt'), 'utf8')

    assert.match(readme, /^## Examples$/m, 'README.md needs an Examples section')

    const files = [
        'examples/README.md',
        'examples/aave_risk_radar_agent.py',
        'examples/eliza/aave-risk-radar-plugin.js',
        'examples/eliza/README.md',
        'examples/n8n/aave-liquidation-risk-radar.json',
        'examples/n8n/README.md',
        'examples/make/README.md',
    ]
    for (const file of files) {
        assert.ok(readme.includes(file), `README.md must link ${file}`)
        assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} is linked but missing`)
    }
    for (const file of ['examples/README.md', 'examples/aave_risk_radar_agent.py', 'examples/n8n/aave-liquidation-risk-radar.json']) {
        assert.ok(llms.includes(file), `llms.txt must mention ${file}`)
    }
})
