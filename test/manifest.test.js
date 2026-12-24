/**
 * Publishing guard: the things that must stay in sync before this repo goes
 * public — tool names, registry metadata, pricing claims and secrets.
 *
 * Reads the repo files from disk; no network, no Apify calls.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { ACTORS } = require('../src/actors.js')
const { TOOL_DEFINITIONS, TOOL_DESCRIPTION_MAX } = require('../src/server.js')
const pkg = require('../package.json')

const ROOT = path.join(__dirname, '..')
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8')
const exists = (file) => fs.existsSync(path.join(ROOT, file))

const README = read('README.md')
const LLMS = read('llms.txt')
const SERVER_JSON = JSON.parse(read('server.json'))
const SMITHERY = read('smithery.yaml')
const GLAMA = JSON.parse(read('glama.json'))

/**
 * The release runbook is a local-only operator file: it is gitignored and never
 * published, so a fresh clone does not have it. Read it when it is present and
 * skip the runbook checks when it is not.
 */
const PUBLISHING_PATH = 'docs/PUBLISHING.md'
const PUBLISHING = exists(PUBLISHING_PATH) ? read(PUBLISHING_PATH) : null

const TOOL_NAMES = TOOL_DEFINITIONS.map((tool) => tool.name)

/** Every file a user or registry can read from this repo. */
const PUBLISHED_TEXT_FILES = [
    'README.md',
    'llms.txt',
    'server.json',
    'smithery.yaml',
    'glama.json',
    'package.json',
    '.env.example',
    'mcpb-bundle/manifest.json',
    'mcpb-bundle/server/index.js',
    'src/index.js',
    'src/server.js',
    'src/actors.js',
    'src/apify-runner.js',
    'src/format.js',
]

test('the tool set is exactly the two Aave liquidation-risk tools, everywhere', () => {
    assert.deepEqual(TOOL_NAMES, ['scan_aave_liquidations', 'scan_aave_liquidations_premium'])
    assert.deepEqual(Object.keys(ACTORS).sort(), [...TOOL_NAMES].sort())

    for (const name of TOOL_NAMES) {
        assert.ok(README.includes(name), `README.md is missing ${name}`)
        assert.ok(LLMS.includes(name), `llms.txt is missing ${name}`)
    }

    assert.equal(SERVER_JSON.packages[0].identifier, pkg.name)
    assert.equal(SERVER_JSON.packages[0].registryType, 'npm')
    assert.equal(SERVER_JSON.packages[0].transport.type, 'stdio')
    assert.equal(SERVER_JSON.name, pkg.mcpName)
})

test('every registered Actor is one of the two Aave radar editions', () => {
    for (const [tool, actor] of Object.entries(ACTORS)) {
        assert.match(actor.slug, /^syncedge_solutions\/aave-v3-multichain-liquidation-risk-radar(-premium)?$/, `${tool} points at ${actor.slug}`)
        assert.ok(actor.storeUrl.startsWith('https://apify.com/syncedge_solutions/'), `${tool} store URL`)
        assert.equal(typeof actor.translate, 'function')
        assert.equal(typeof actor.keep, 'function')
        assert.ok(actor.waitSecs >= 60 && actor.waitSecs <= 900)
    }
    assert.equal(ACTORS.scan_aave_liquidations.actorId, 'NYdzcCRFzHztkPlNZ')
    assert.equal(ACTORS.scan_aave_liquidations_premium.actorId, 'cXMibmxAprKAWiDoI')
})

test('server.json stays inside the official MCP registry schema limits', () => {
    assert.match(SERVER_JSON.$schema, /^https:\/\/static\.modelcontextprotocol\.io\/schemas\/\d{4}-\d{2}-\d{2}\/server\.schema\.json$/)
    assert.match(SERVER_JSON.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/)
    assert.ok(SERVER_JSON.description.length > 0, 'description is required')
    assert.ok(SERVER_JSON.description.length <= 100, `description is ${SERVER_JSON.description.length} chars, max 100`)
    assert.ok(SERVER_JSON.title.length <= 100, `title is ${SERVER_JSON.title.length} chars, max 100`)
    for (const field of ['name', 'description', 'version']) {
        assert.ok(SERVER_JSON[field], `server.json is missing ${field}`)
    }

    const [pkgEntry] = SERVER_JSON.packages
    for (const field of ['registryType', 'identifier', 'transport']) {
        assert.ok(pkgEntry[field], `packages[0] is missing ${field}`)
    }

    const token = pkgEntry.environmentVariables.find((env) => env.name === 'APIFY_TOKEN')
    assert.ok(token, 'APIFY_TOKEN must be declared as an environment variable')
    assert.equal(token.isRequired, true)
    assert.equal(token.isSecret, true)

    assert.deepEqual(SERVER_JSON.repository, {
        url: `https://github.com/SyncCode2017/${pkg.name}`,
        source: 'github',
    })
})

test('versions and registry names agree across package.json and server.json', () => {
    assert.equal(SERVER_JSON.version, pkg.version)
    assert.equal(SERVER_JSON.packages[0].version, pkg.version)
    assert.equal(pkg.repository.url, `git+${SERVER_JSON.repository.url}.git`)
    assert.equal(pkg.homepage, `${SERVER_JSON.repository.url}#readme`)
    assert.equal(pkg.mcpName, 'io.github.SyncCode2017/syncedge-aave-mcp')
})

test('no out-of-scope Actors or unrelated brands leak into the published files', () => {
    const forbidden = [
        'honeypot',
        'token-honeypot-detector',
        'liquidity-pool-scanner',
        'liquidity pool',
        'robinhood',
        'syllabus',
        'syncedge-defi-mcp',
    ]
    for (const file of [...PUBLISHED_TEXT_FILES, 'LICENSE']) {
        const text = read(file).toLowerCase()
        for (const needle of forbidden) {
            assert.ok(!text.includes(needle), `${file} mentions "${needle}"`)
        }
    }
})

test('no secret-looking string is committed and no .env file ships', () => {
    const secretPatterns = [
        /apify_api_[A-Za-z0-9]{10,}/,
        /gho_[A-Za-z0-9]{20,}/,
        /ghp_[A-Za-z0-9]{20,}/,
        /sk-[A-Za-z0-9]{20,}/,
    ]
    for (const file of PUBLISHED_TEXT_FILES) {
        const text = read(file)
        for (const pattern of secretPatterns) {
            assert.ok(!pattern.test(text), `${file} looks like it contains a real credential (${pattern})`)
        }
    }

    assert.equal(exists('.env'), false, '.env must never be committed')
    assert.match(read('.gitignore'), /^\.env$/m, '.gitignore must ignore .env')
    assert.ok(exists('.env.example'), '.env.example documents APIFY_TOKEN')
})

test('the published npm tarball contains the server and its docs', () => {
    for (const entry of ['src', 'README.md', 'LICENSE', 'llms.txt', 'server.json']) {
        assert.ok(pkg.files.includes(entry), `package.json files[] is missing ${entry}`)
        assert.ok(exists(entry), `${entry} does not exist`)
    }
    assert.equal(pkg.bin['syncedge-aave-mcp'], 'src/index.js')
    assert.match(read('src/index.js'), /^#!\/usr\/bin\/env node\n/, 'the bin entry needs a shebang')
    assert.equal(pkg.main, 'src/server.js')
    assert.ok(pkg.engines.node, 'package.json must pin a Node engine range')
    assert.match(pkg.scripts.test, /node --test/)
    assert.equal(pkg.publishConfig.access, 'public')
    assert.equal(pkg.license, 'MIT')
})

test('the README carries the install command, the token requirement and the Actor links', () => {
    assert.ok(README.includes('npx -y syncedge-aave-mcp'))
    assert.ok(README.includes('APIFY_TOKEN'))
    assert.ok(README.includes('https://github.com/SyncCode2017/syncedge-aave-mcp'))
    assert.ok(README.includes('https://www.npmjs.com/package/syncedge-aave-mcp'))
    for (const actor of Object.values(ACTORS)) {
        assert.ok(README.includes(actor.storeUrl), `README.md does not link ${actor.storeUrl}`)
    }
    assert.ok(README.toLowerCase().includes('not financial advice'))
    assert.ok(LLMS.toLowerCase().includes('never financial advice'))
    for (const mode of ['atRisk', 'wallets', 'heatmap', 'summary', 'export', 'alerts']) {
        assert.ok(README.includes(mode), `README.md does not document mode ${mode}`)
        assert.ok(LLMS.includes(mode), `llms.txt does not document mode ${mode}`)
    }
    for (const chain of ['base', 'ethereum', 'arbitrum']) {
        assert.ok(README.includes(chain), `README.md does not document chain ${chain}`)
    }
})

test('tool descriptions read like a manual and stay inside client limits', () => {
    for (const tool of TOOL_DEFINITIONS) {
        assert.ok(tool.description.length <= TOOL_DESCRIPTION_MAX, `${tool.name} description is too long`)
        assert.ok(tool.description.includes('financial advice'), `${tool.name} must carry the disclaimer`)
        assert.ok(tool.description.includes('$'), `${tool.name} must state the price`)
        assert.ok(tool.title.length <= 100, `${tool.name} title is over the registry limit`)
    }
    assert.ok(TOOL_DEFINITIONS[1].description.includes('4x'), 'the premium tool must state its 4x price')
})

test('the README carries a copy-pasteable agent system prompt', () => {
    assert.ok(README.includes('## For AI Agents — System Prompt Snippet'), 'README.md needs the agent system-prompt section')
    const snippet = README.split('## For AI Agents — System Prompt Snippet')[1] || ''
    assert.ok(snippet.includes('```text'), 'the snippet should be a fenced text block')
    for (const name of TOOL_NAMES) {
        assert.ok(snippet.includes(name), `the system prompt does not mention ${name}`)
    }
    assert.ok(snippet.includes('not financial advice'))
    assert.ok(snippet.includes('dataAsOf'))
})

test('the MCPB bundle manifest tracks package.json and the registry metadata', () => {
    const bundle = JSON.parse(read('mcpb-bundle/manifest.json'))

    assert.equal(bundle.manifest_version, '0.3')
    assert.equal(bundle.name, pkg.name)
    assert.equal(bundle.version, pkg.version)
    assert.equal(bundle.description, SERVER_JSON.description)
    assert.equal(bundle.license, pkg.license)
    assert.equal(bundle.server.type, 'node')
    assert.ok(exists(path.join('mcpb-bundle', bundle.server.entry_point)), 'the bundle entry_point file is missing')
    assert.deepEqual(bundle.server.mcp_config.args, ['-y', pkg.name])
    assert.equal(bundle.server.mcp_config.env.APIFY_TOKEN, '${user_config.apify_token}')
    assert.equal(bundle.user_config.apify_token.required, true)
    assert.equal(bundle.user_config.apify_token.sensitive, true)

    for (const name of TOOL_NAMES) {
        assert.ok(bundle.long_description.includes(name), `the bundle description does not mention ${name}`)
    }
})

test('the registry manifests are present and the operator runbook stays local-only', () => {
    assert.match(SMITHERY, /startCommand:/)
    assert.match(SMITHERY, /type: stdio/)
    assert.match(SMITHERY, /apifyToken/)
    assert.match(SMITHERY, /syncedge-aave-mcp/)
    assert.match(SMITHERY, /APIFY_TOKEN/)
    assert.ok(Array.isArray(GLAMA.maintainers) && GLAMA.maintainers.includes('SyncCode2017'))

    // docs/ is gitignored and never published: nothing in the repo may point at it.
    assert.match(read('.gitignore'), /^docs\/$/m, '.gitignore must ignore docs/')
    for (const file of PUBLISHED_TEXT_FILES) {
        assert.ok(!read(file).includes('docs/PUBLISHING.md'), `${file} links the local-only runbook`)
    }

    if (PUBLISHING) {
        for (const step of ['npm publish --access public', 'mcp-publisher validate', 'mcp-publisher login github', 'mcp-publisher publish']) {
            assert.ok(PUBLISHING.includes(step), `docs/PUBLISHING.md is missing "${step}"`)
        }
    }
})
