#!/usr/bin/env node
/**
 * syncedge-aave-mcp — stdio entry point.
 *
 * Reads APIFY_TOKEN from the environment, builds the Apify-backed MCP server
 * and connects it to stdio. stdout carries JSON-RPC only; every diagnostic goes
 * to stderr so it can never corrupt the protocol stream.
 */

const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js')
const { createRunner } = require('./apify-runner.js')
const { createServer, SERVER_NAME, SERVER_VERSION } = require('./server.js')

const log = (message) => process.stderr.write(`${SERVER_NAME}: ${message}\n`)

const main = async () => {
    const token = (process.env.APIFY_TOKEN || '').trim()
    if (!token) {
        log('APIFY_TOKEN is not set. Create a token at https://console.apify.com/settings/integrations and add it to the "env" block of your MCP client config.')
        process.exitCode = 1
        return
    }

    const { callActor } = createRunner({
        token,
        baseUrl: process.env.APIFY_BASE_URL || undefined,
    })
    const server = createServer({ callActor, version: SERVER_VERSION })
    await server.connect(new StdioServerTransport())
    log(`v${SERVER_VERSION} ready on stdio`)
}

main().catch((error) => {
    log(`fatal: ${error && error.stack ? error.stack : error}`)
    process.exit(1)
})
