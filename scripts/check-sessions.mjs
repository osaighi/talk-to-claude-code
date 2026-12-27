#!/usr/bin/env node
// Checks that an MCP session nobody uses is closed, so abandoned ones do not pile
// up, and that one with a request in progress is kept.
//   node scripts/check-sessions.mjs   (after npm run build)
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(os.tmpdir(), 'sessions-check-'))
process.env.CLAUDE_REMOTE_MCP_LOG = 'off'
process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')

const { serveHttp } = await import('../dist/http.js')
const IDLE = 300
const server = await serveHttp({ host: '127.0.0.1', port: 0, path: '/mcp', sessionIdleMs: IDLE })
const url = `http://127.0.0.1:${server.address().port}/mcp`
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const wait = ms => new Promise(r => setTimeout(r, ms))

let failed = 0
const check = (ok, what) => {
  console.log(`${ok ? 'ok   ' : 'FAIL '} ${what}`)
  if (!ok) failed++
}

const open = async () => {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '1' } },
    }),
  })
  await res.text()
  return { ...headers, 'mcp-session-id': res.headers.get('mcp-session-id'), 'mcp-protocol-version': '2025-06-18' }
}
const ping = async session => {
  const res = await fetch(url, { method: 'POST', headers: session, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) })
  await res.text()
  return res.status
}

const abandoned = await open()
const streaming = await open()
const busy = await open()
const stream = new AbortController()
const sse = await fetch(url, { headers: streaming, signal: stream.signal })
check(sse.status === 200, 'a session opens its event stream')
for (let i = 0; i < 6; i++) {
  await wait(IDLE / 2)
  if ((await ping(busy)) !== 200) break
}
check((await ping(busy)) === 200, 'a session in use is kept')
check((await ping(abandoned)) === 404, 'an abandoned session is closed and told to reinitialise')
check((await ping(streaming)) === 200, 'a session with an open stream is kept')
stream.abort()
await wait(IDLE * 3)
check((await ping(streaming)) === 404, 'it is closed once the stream is gone and it sits idle')

server.closeAllConnections()
server.close()
rmSync(dir, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
