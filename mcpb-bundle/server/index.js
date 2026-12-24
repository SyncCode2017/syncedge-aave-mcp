#!/usr/bin/env node
// MCPB shim: the real server is the published npm package. Delegating to `npx -y syncedge-aave-mcp`
// keeps the bundle tiny and lets users pick up patch releases without reinstalling the bundle.
const { spawn } = require('node:child_process')

const child = spawn('npx', ['-y', 'syncedge-aave-mcp'], { stdio: 'inherit', env: process.env })
child.on('error', (err) => {
    process.stderr.write(`syncedge-aave-mcp shim: failed to launch npx: ${err.message}\n`)
    process.exit(1)
})
child.on('exit', (code, signal) => process.exit(code === null ? (signal ? 1 : 0) : code))
