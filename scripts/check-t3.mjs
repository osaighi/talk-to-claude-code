#!/usr/bin/env node
// Check for the T3 Code thread tools, run against a fake T3 CLI and a temp
// copy of T3's state database, so it needs no live T3:
//   - names resolve to ids, and the SPEAK line carries names, not ids;
//   - reads (list, show) come from the database and never wait on the CLI;
//   - a write the CLI is slow with returns pending, is not cut off, and its
//     late outcome is logged;
//   - the message only ever travels on stdin, byte for byte, never on a
//     cmd.exe command line; a title with spaces stays one argument;
//   - a worktree start takes a second call with a one-time code;
//   - settle goes through T3's MCP endpoint with a one-time full-access
//     credential that is always revoked, and refuses a busy thread;
//   - stop interrupts only a thread T3 shows running or waiting, through the
//     same one-time credential, and says stopped only once T3 shows no run;
//   - steer puts the message into a running turn and nothing else: it says
//     steered only when T3 does, not sent only when that is certain, and
//     unconfirmed when the reply is slow, lost or ambiguous;
//   - read-only mode refuses start, send, steer, settle and stop; every call is logged.
//
//   npm run build && node scripts/check-t3.mjs
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import http from 'node:http'

const dir = mkdtempSync(path.join(os.tmpdir(), 't3-check-'))
const logFile = path.join(dir, 'calls.log')
const callsFile = path.join(dir, 'cli-calls.jsonl')
const dbFile = path.join(dir, 'statev2.sqlite')

// The fake CLI: records argv and stdin, prints canned JSON after the crashpad
// noise line the real one prints.
const fakeJs = path.join(dir, 'fake-t3.mjs')
writeFileSync(
  fakeJs,
  `import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
let stdin = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) stdin += chunk
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args, stdin }) + '\\n')
console.log('[1210/205634.823:ERROR:third_party\\\\crashpad\\\\registration_protocol_win.cc:108] CreateFile: noise')
const delay = Number(process.env.T3_FAKE_DELAY_MS || 0)
if (delay) await new Promise(resolve => setTimeout(resolve, delay))
const [group, verb] = args
const last = args.at(-1)
if (group === 'thread' && verb === 'list') {
  console.log(JSON.stringify([
    { threadId: 'thr-a1', title: 'Fix login bug', status: 'running', settled: false, parentThreadId: null },
    { threadId: 'thr-a2', title: 'Write release notes', status: 'completed', settled: false, parentThreadId: null },
    { threadId: 'thr-child', title: 'A delegate', status: 'running', settled: false, parentThreadId: 'thr-a1' },
  ]))
} else if (group === 'thread' && verb === 'start') {
  if (process.env.T3_FAKE_START_PLAIN) console.log('Started a thread.')
  else console.log(JSON.stringify({ threadId: 'thr-new' }))
} else if (group === 'auth' && verb === 'session') {
  console.log(process.env.T3_FAKE_NO_SESSION ? '{}' : JSON.stringify({ sessionId: 'sess-1', token: 'approver-token', role: 'owner' }))
} else if (group === 'thread' && verb === 'send') {
  if (args.includes('missing:thread')) { console.log('Thread missing:thread was not found.'); process.exit(1) }
  console.log(JSON.stringify({ ok: true }))
} else if (group === 'thread' && verb === 'show') {
  console.log(JSON.stringify({
    thread: { threadId: last, title: 'Fix login bug', status: 'completed', pendingRequestCount: 0 },
    messages: [
      { role: 'user', text: 'fix the login bug' },
      { role: 'assistant', text: '**Fixed** the login bug \u2014 tests pass.\\nDetails follow.' },
      { role: 'user', text: 'thanks' },
      { role: 'user', text: 'one more thing' },
    ],
    error: null,
  }))
} else {
  console.log('unknown command'); process.exit(1)
}
`,
)
let fakeCli
if (process.platform === 'win32') {
  fakeCli = path.join(dir, 'fake-t3.cmd')
  writeFileSync(fakeCli, `@"${process.execPath}" "${fakeJs}" %*\r\n`)
} else {
  fakeCli = path.join(dir, 'fake-t3')
  writeFileSync(fakeCli, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`, { mode: 0o755 })
}

// A state database with the tables and columns the relay reads.
{
  const db = new DatabaseSync(dbFile)
  db.exec(`
    create table projection_projects (project_id text, title text, workspace_root text, deleted_at text, archived_at text);
    create table orchestration_v2_projection_threads (thread_id text, project_id text, title text, updated_at text,
      archived_at text, deleted_at text, payload_json text);
    create table orchestration_v2_projection_runs (run_id text, thread_id text, ordinal integer, status text, requested_at text);
    create table orchestration_v2_projection_runtime_requests (runtime_request_id text, thread_id text, status text);
    create table orchestration_v2_projection_messages (message_id text, thread_id text, role text, created_at text,
      payload_json text);
  `)
  const project = db.prepare('insert into projection_projects values (?, ?, ?, null, null)')
  project.run('11111111-1111-4111-8111-111111111111', 'Alpha App', path.join(dir, 'git', 'alpha-app'))
  project.run('22222222-2222-4222-8222-222222222222', 'Beta Site', path.join(dir, 'git', 'beta'))
  const thread = db.prepare('insert into orchestration_v2_projection_threads values (?, ?, ?, ?, null, null, ?)')
  const top = JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: null })
  thread.run('thr-a1', '11111111-1111-4111-8111-111111111111', 'Fix login bug', '2026-12-10T10:00:03Z', top)
  thread.run('thr-a2', '11111111-1111-4111-8111-111111111111', 'Write release notes', '2026-12-10T10:00:02Z', top)
  thread.run('thr-b1', '22222222-2222-4222-8222-222222222222', 'Redesign homepage', '2026-12-10T10:00:01Z', top)
  thread.run('thr-settled', '22222222-2222-4222-8222-222222222222', 'Old work', '2026-12-10T09:00:00Z',
    JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: '2026-12-09T00:00:00Z' }))
  thread.run('thr-sub', '22222222-2222-4222-8222-222222222222', 'A subagent', '2026-12-10T10:00:04Z',
    JSON.stringify({ lineage: { relationshipToParent: 'delegate' }, settledAt: null }))
  db.prepare("insert into orchestration_v2_projection_threads values ('thr-gone', '11111111-1111-4111-8111-111111111111', 'Old settled work', '2026-12-10T10:00:05Z', '2026-12-10T10:00:06Z', null, ?)").run(top)
  const run = db.prepare('insert into orchestration_v2_projection_runs (run_id, thread_id, ordinal, status) values (?, ?, ?, ?)')
  run.run('r1', 'thr-a1', 1, 'completed')
  run.run('r2', 'thr-a1', 2, 'running')
  run.run('r3', 'thr-a2', 1, 'completed')
  run.run('r4', 'thr-b1', 1, 'running')
  db.prepare("insert into orchestration_v2_projection_runtime_requests values ('q1', 'thr-b1', 'pending')").run()
  db.prepare("insert into orchestration_v2_projection_runtime_requests values ('q2', 'thr-a2', 'resolved')").run()
  const msg = db.prepare('insert into orchestration_v2_projection_messages values (?, ?, ?, ?, ?)')
  const add = (n, role, text, kind = 'text') =>
    msg.run(`m${n}`, 'thr-a2', role, `2026-12-10T10:00:0${n}Z`, JSON.stringify({ id: `message:provider:x%3A${kind}%3A0`, role, text }))
  add(1, 'user', 'write the release notes')
  add(2, 'assistant', '**Done** \u2014 notes are in RELEASE.md.\nMore detail below.')
  add(3, 'assistant', 'Thinking about whether to add more.', 'thinking')
  add(4, 'user', 'thanks')
  add(5, 'user', 'one more thing')
  db.close()
}

// A fake T3 server: the OAuth endpoints for MCP clients, and /mcp with the
// orchestrator tools settling, stopping and steering use, backed by `live`.
const live = new Map([
  ['thr-a2', { title: 'Write release notes', status: 'completed', activeRunId: null, pendingRequestCount: 0, archived: false }],
  ['thr-c1', { title: 'Review: PR 4', status: 'running', activeRunId: 'run-x', pendingRequestCount: 0, archived: false }],
  ['thr-c2', { title: 'bug:triage', status: 'completed', activeRunId: null, pendingRequestCount: 1, archived: false }],
  ['thr-c3', { title: '設計レビュー', status: 'completed', activeRunId: null, pendingRequestCount: 0, archived: false }],
  ['thr-d1', { title: 'Tidy docs', status: 'completed', activeRunId: null, pendingRequestCount: 0, archived: false }],
  ['mcp:old', { title: 'Old settled one', status: 'completed', activeRunId: null, pendingRequestCount: 0, archived: false, settled: true }],
  ['mcp:gone', { title: 'Archived one', status: 'completed', activeRunId: null, pendingRequestCount: 0, archived: true }],
])
const t3 = { issued: [], revoked: [], organize: [], interrupt: [], send: [], held: [], challenges: new Map(), codes: new Map() }
const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js')
const { z } = await import('zod')
const fakeMcp = () => {
  const mcp = new McpServer({ name: 'fake-t3', version: '0.0.1' })
  mcp.registerTool('t3_thread_read', { inputSchema: { threadId: z.string(), limit: z.number().optional() } }, async ({ threadId }) => {
    const thread = live.get(threadId)
    if (process.env.T3_FAKE_NO_THREAD) return { content: [{ type: 'text', text: 'thread' }], structuredContent: {} }
    if (!thread) return { isError: true, content: [{ type: 'text', text: JSON.stringify({ _tag: 'OrchestratorMcpFailure', code: 'not_found', message: `Thread ${threadId} was not found.` }) }] }
    return { content: [{ type: 'text', text: 'thread' }], structuredContent: { thread: { threadId, ...thread } } }
  })
  mcp.registerTool('t3_thread_organize', { inputSchema: { threadId: z.string(), action: z.string() } }, async ({ threadId, action }) => {
    t3.organize.push({ threadId, action })
    const delay = Number(process.env.T3_FAKE_SETTLE_DELAY_MS || 0)
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    const thread = live.get(threadId)
    const refusal = process.env.T3_FAKE_SETTLE_REFUSAL
    if (refusal) return { isError: true, content: [{ type: 'text', text: JSON.stringify({ _tag: 'OrchestratorMcpFailure', code: 'orchestration_error', message: `Thread ${threadId} ${refusal}` }) }] }
    if (action === 'settle') {
      thread.settled = true
      const db = new DatabaseSync(dbFile)
      db.prepare("update orchestration_v2_projection_threads set payload_json = json_set(payload_json, '$.settledAt', ?) where thread_id = ?").run(new Date().toISOString(), threadId)
      db.close()
    }
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: { sequence: t3.organize.length } }
  })
  mcp.registerTool('t3_thread_interrupt', { inputSchema: { threadId: z.string(), reason: z.string().optional(), runId: z.string().optional(), stop: z.boolean().optional() } }, async args => {
    t3.interrupt.push(args)
    const thread = live.get(args.threadId)
    if (!process.env.T3_FAKE_INTERRUPT_STUCK) Object.assign(thread, { status: 'interrupted', activeRunId: null, pendingRequestCount: 0 })
    if (process.env.T3_FAKE_READ_FAIL_AFTER_INTERRUPT) process.env.T3_FAKE_NO_THREAD = '1'
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: { interrupted: true } }
  })
  mcp.registerTool('t3_thread_send', { inputSchema: { threadId: z.string(), message: z.string(), mode: z.string().optional(), clientRequestId: z.string().optional() } }, async args => {
    t3.send.push(args)
    const delivery = process.env.T3_FAKE_SEND_DELIVERY ?? 'steered'
    const code = process.env.T3_FAKE_SEND_ERROR
    const delay = Number(process.env.T3_FAKE_SEND_DELAY_MS || 0)
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    if (code) return { isError: true, content: [{ type: 'text', text: JSON.stringify({ _tag: 'OrchestratorMcpFailure', code, message: code === 'thread_not_sendable' ? `Thread ${args.threadId} has no running turn that can be steered.` : 'It went wrong.' }) }] }
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: { threadId: args.threadId, messageId: 'msg-1', runId: 'run-1', status: 'running', ...(delivery ? { delivery } : {}), read: false } }
  })
  return mcp
}
const readBody = req => new Promise(resolve => { let b = ''; req.setEncoding('utf8'); req.on('data', c => (b += c)); req.on('end', () => resolve(b)) })
const sendJson = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
const fakeT3 = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '')
  if (url.pathname === '/mcp') {
    if (!t3.issued.includes(bearer) || t3.revoked.includes(bearer)) return sendJson(res, 401, { error: 'invalid_token' })
    const body = JSON.parse((await readBody(req)) || 'null')
    if (process.env.T3_FAKE_SEND_DROP && body?.method === 'tools/call' && body.params.name === 't3_thread_send') {
      t3.send.push(body.params.arguments)
      return req.socket.destroy()
    }
    if (process.env.T3_FAKE_HOLD_INITIALIZED && body?.method === 'notifications/initialized') return void t3.held.push(res)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await fakeMcp().connect(transport)
    return transport.handleRequest(req, res, body)
  }
  const raw = await readBody(req)
  if (url.pathname === '/oauth/mcp/register') return sendJson(res, 201, { client_id: 'client-1' })
  if (url.pathname === '/oauth/mcp/approval') {
    if (bearer !== 'approver-token') return sendJson(res, 401, { message: 'Not signed in.' })
    const a = JSON.parse(raw)
    t3.challenges.set(a.state, a.code_challenge)
    return sendJson(res, 200, { csrfToken: 'csrf-1', oneClickAccess: ['read-only', 'full-access'] })
  }
  if (url.pathname === '/oauth/mcp/decision') {
    const { authorization, decision } = JSON.parse(raw)
    if (bearer !== 'approver-token' || decision.access !== 'full-access' || decision.csrfToken !== 'csrf-1') return sendJson(res, 400, { message: 'bad decision' })
    const code = `code-${t3.codes.size + 1}`
    t3.codes.set(code, t3.challenges.get(authorization.state))
    return sendJson(res, 200, { redirectTo: `${authorization.redirect_uri}?code=${code}&state=${authorization.state}` })
  }
  if (url.pathname === '/oauth/mcp/token') {
    const form = new URLSearchParams(raw)
    const challenge = t3.codes.get(form.get('code'))
    t3.codes.delete(form.get('code'))
    if (!challenge || createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== challenge) return sendJson(res, 400, { error: 'invalid_grant' })
    const token = `mcp-token-${t3.issued.length + 1}`
    t3.issued.push(token)
    return sendJson(res, 200, { access_token: token, token_type: 'Bearer', expires_in: 2592000 })
  }
  if (url.pathname === '/oauth/mcp/revoke') {
    if (process.env.T3_FAKE_REVOKE_FAIL) return sendJson(res, 500, { message: 'revoke broke' })
    t3.revoked.push(new URLSearchParams(raw).get('token'))
    return sendJson(res, 200, {})
  }
  sendJson(res, 404, {})
})
await new Promise(resolve => fakeT3.listen(0, '127.0.0.1', resolve))
process.env.T3_ORIGIN = `http://127.0.0.1:${fakeT3.address().port}`

process.env.T3_CLI = fakeCli
process.env.T3_STATE_DB = dbFile
process.env.CLAUDE_REMOTE_MCP_LOG = logFile
delete process.env.CLAUDE_REMOTE_MCP_READONLY

const { createServer } = await import('../dist/server.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
await createServer().connect(serverSide)
const client = new Client({ name: 't3-check', version: '0.0.1' })
await client.connect(clientSide)

let failed = 0
const check = (ok, what, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}${ok || !detail ? '' : `\n      ${String(detail).split('\n').join('\n      ')}`}`)
}
const call = async (name, args) => {
  const res = await client.callTool({ name, arguments: args })
  return { text: res.content[0].text, isError: res.isError === true }
}
const cliCalls = () =>
  existsSync(callsFile)
    ? readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    : []
const lastCli = () => cliCalls().at(-1)
const speakOf = text => /^SPEAK: (.*)$/m.exec(text)?.[1] ?? ''

try {
  // Thread state comes from T3, never from tracking files.
  const instructions = client.getInstructions() ?? ''
  const stateRule =
    'What a thread is doing, and whether it is waiting, always comes from t3_thread_list and t3_thread_show, never from files. ' +
    'The tracking/status folder holds only briefs for threads waiting on Clinton: list it to find them, read one for the ' +
    'question, options and recommendation, and confirm with t3_thread_show that the thread really is waiting. A brief for a ' +
    "thread that is not waiting is stale: ignore it and tell that thread's manager to delete it."
  const at = instructions.indexOf(stateRule)
  check(
    at > instructions.indexOf('T3 Code threads:') && instructions.indexOf('T3 Code threads:') >= 0 && at < instructions.indexOf('Project files:'),
    'the instructions say thread state comes from the T3 tools, right after the T3 paragraph',
  )

  // List across every project: from the database, no CLI call.
  const all = await call('t3_thread_list', {})
  const allSpeak = speakOf(all.text)
  check(
    /3 open threads/.test(allSpeak) && /Fix login bug \(working, Alpha App\)/.test(allSpeak) && /Redesign homepage \(needs an answer, Beta Site\)/.test(allSpeak),
    'list across projects names the open top-level threads with status and project',
    all.text,
  )
  check(!/thr-|1111|2222/.test(allSpeak), 'the spoken line carries no ids', allSpeak)
  check(!/Old work|A subagent/.test(all.text), 'settled threads and child threads are left out', all.text)
  check(!/Old settled work/.test(all.text), 'threads with archived_at set are left out', all.text)
  check(/needs an answer/.test(allSpeak) && !/Write release notes \(needs/.test(allSpeak), 'only a pending request reads as needing an answer', allSpeak)

  // List one project, by its folder name.
  const one = await call('t3_thread_list', { project: 'alpha-app' })
  check(/2 open threads in Alpha App: Fix login bug \(working\); Write release notes \(done\)/.test(speakOf(one.text)), 'per-project list speaks its threads by name', one.text)
  check(cliCalls().length === 0, 'listing makes no CLI call')

  const nope = await call('t3_thread_list', { project: 'gamma' })
  check(nope.isError && /No T3 project is called "gamma"/.test(nope.text) && /Alpha App/.test(nope.text), 'an unknown project is an error naming the real ones', nope.text)

  // Start without a worktree: message on stdin, `-` as the argument, title one argument.
  const message = 'Fix "quotes" & pipes | 100% ^caret <tags> !bang\nsecond line'
  const started = await call('t3_thread_start', { project: 'Alpha App', message, title: 'Budget review' })
  const startCall = lastCli()
  check(started.text.includes('state=started thread=thr-new') && /Started "Budget review" in Alpha App/.test(started.text), 'start returns the new thread and a spoken line', started.text)
  check(startCall?.stdin === message, 'the message reaches the CLI byte-identical on stdin', JSON.stringify(startCall))
  check(
    startCall?.args.at(-1) === '-' && startCall?.args.includes('Budget review') && !startCall?.args.some(a => a.includes('quotes')),
    'the CLI gets "-" for the message, and the title as one argument',
    JSON.stringify(startCall?.args),
  )

  // A title ending in a backslash cannot escape its closing quote.
  await call('t3_thread_start', { project: 'Alpha App', message: 'x', title: 'Notes\\' })
  const slashCall = lastCli()
  check(
    slashCall?.args.includes('Notes') && slashCall?.args.at(-1) === '-' && slashCall?.args.at(-2) === '11111111-1111-4111-8111-111111111111',
    'a title ending in a backslash loses it and stays one argument',
    JSON.stringify(slashCall?.args),
  )

  // Start output with no id: no guessed id is reported.
  process.env.T3_FAKE_START_PLAIN = '1'
  const plain = await call('t3_thread_start', { project: 'Alpha App', message: 'x', title: 'Plain start' })
  delete process.env.T3_FAKE_START_PLAIN
  check(
    /\[t3 state=started\]/.test(plain.text) && !/Started a thread/.test(plain.text) && /t3_thread_list/.test(plain.text),
    'start output with no id reports started without an id and points to the list',
    plain.text,
  )

  // A value starting with "-" could be read as a flag.
  const dash = await call('t3_thread_start', { project: 'Alpha App', message: 'x', worktree: '-rf' })
  check(dash.isError && /worktree base/.test(dash.text), 'a value starting with "-" is refused', dash.text)

  // Worktree: the first call starts nothing.
  const before = cliCalls().length
  const ask = await call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main' })
  const code = /code=([0-9a-f]+)/.exec(ask.text)?.[1]
  check(/state=confirm_worktree/.test(ask.text) && code && /Say yes to confirm/.test(ask.text), 'a worktree start asks first and returns a code', ask.text)
  check(cliCalls().length === before, 'the asking call does not run the CLI')

  const wrong = await call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main', confirm: 'deadbeef' })
  check(wrong.isError && cliCalls().length === before, 'a wrong code is refused and starts nothing', wrong.text)

  const changed = await call('t3_thread_start', { project: 'Alpha App', message: 'something else', worktree: 'main', confirm: code })
  check(changed.isError && /different start/.test(changed.text) && cliCalls().length === before, 'a code given with different arguments is refused', changed.text)

  const ask2 = await call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main' })
  const code2 = /code=([0-9a-f]+)/.exec(ask2.text)?.[1]
  const [yes, twice] = await Promise.all([
    call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main', confirm: code2 }),
    call('t3_thread_start', { project: 'Alpha App', message: 'try it on a branch', worktree: 'main', confirm: code2 }),
  ])
  const worktreeCalls = cliCalls().filter(c => c.args.includes('--worktree'))
  check(
    [yes, twice].filter(r => /state=started/.test(r.text)).length === 1 && worktreeCalls.length === 1,
    'the right code starts the thread once; the same code used twice at once is refused the second time',
    `${yes.text}\n---\n${twice.text}`,
  )
  check(worktreeCalls[0]?.args.join(' ').includes('--worktree main'), 'the confirmed start passes --worktree <base>', JSON.stringify(worktreeCalls[0]?.args))

  // Send by title, and by an id the database does not know.
  const sent = await call('t3_thread_send', { thread: 'login bug', message })
  check(
    /Sent to Fix login bug\. It's busy/.test(sent.text) &&
      JSON.stringify(lastCli()?.args) === JSON.stringify(['thread', 'send', '--json', 'thr-a1', '-']) &&
      lastCli()?.stdin === message,
    'send resolves a title, says the thread is busy, and passes the message on stdin',
    `${sent.text}\n${JSON.stringify(lastCli())}`,
  )
  const byId = await call('t3_thread_send', { thread: 'mcp:not-in-db', message: 'hi' })
  check(/state=sent thread=mcp:not-in-db/.test(byId.text) && lastCli()?.args.includes('mcp:not-in-db'), 'an id goes straight to the CLI without a database match', byId.text)
  const missing = await call('t3_thread_send', { thread: 'missing:thread', message: 'hi' })
  check(missing.isError && /was not found/.test(missing.text), "a CLI failure comes back as an error with the CLI's message", missing.text)
  // Titles with colons, and a non-Latin title, are matched by name.
  {
    const db = new DatabaseSync(dbFile)
    const top = JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: null })
    const thread = db.prepare('insert into orchestration_v2_projection_threads values (?, ?, ?, ?, null, null, ?)')
    db.prepare('insert into projection_projects values (?, ?, ?, null, null)').run('33333333-3333-4333-8333-333333333333', 'Map My Lot', path.join(dir, 'git', 'mapmylot'))
    thread.run('thr-mgr', '33333333-3333-4333-8333-333333333333', 'Manager - MML', '2026-12-01T00:00:00Z', top)
    thread.run('thr-c1', '22222222-2222-4222-8222-222222222222', 'Review: PR 4', '2026-12-10T08:00:03Z', top)
    thread.run('thr-c2', '22222222-2222-4222-8222-222222222222', 'bug:triage', '2026-12-10T08:00:02Z', top)
    thread.run('thr-c3', '22222222-2222-4222-8222-222222222222', '設計レビュー', '2026-12-10T08:00:01Z', top)
    db.close()
  }
  const spaced = await call('t3_thread_send', { thread: 'Review: PR 4', message: 'hi' })
  check(!spaced.isError && /Sent to Review: PR 4/.test(spaced.text) && lastCli()?.args.includes('thr-c1'), 'a colon title with a space is found by name', spaced.text)
  const tight = await call('t3_thread_send', { thread: 'bug:triage', message: 'hi' })
  check(!tight.isError && lastCli()?.args.includes('thr-c2'), 'a colon title with no space is found by name, not sent as an id', `${tight.text}
${JSON.stringify(lastCli())}`)
  const tightShow = await call('t3_thread_show', { thread: 'bug:triage' })
  check(!tightShow.isError && /SPEAK: bug:triage/.test(tightShow.text), 'show finds a colon title by name', tightShow.text)
  const kanji = await call('t3_thread_send', { thread: '設計レビュー', message: 'hi' })
  check(!kanji.isError && lastCli()?.args.includes('thr-c3'), 'a non-Latin title is found by name', kanji.text)

  const ambiguous = await call('t3_thread_send', { thread: 'e', message: 'hi' })
  check(ambiguous.isError && /several threads/.test(ambiguous.text), 'an ambiguous title is an error naming the candidates', ambiguous.text)

  {
    const db = new DatabaseSync(dbFile)
    db.exec('create table orchestration_v2_projection_turn_items (thread_id text, payload_json text)')
    db.prepare("insert into orchestration_v2_projection_runs (run_id, thread_id, ordinal, status) values ('rf', 'thr-c1', 9, 'failed')").run()
    db.prepare('insert into orchestration_v2_projection_turn_items values (?, ?)').run('thr-c1',
      JSON.stringify({ type: 'error', runId: 'rf', failure: { message: 'No conversation to resume. Send the message again.' } }))
    db.close()
  }
  // The fake CLI writes no message into T3, so drop the sends it would leave waiting.
  const wait = await import('../dist/t3wait.js')
  for (const sent of wait.owedTo('thr-c1')) wait.forget('thr-c1', sent.cursor)
  const failedShow = await call('t3_thread_show', { thread: 'Review: PR 4' })
  check(/SPEAK: Review: PR 4 failed[^\n]*No conversation to resume\. Send the message again\./.test(failedShow.text), 'a failed thread says why and to send again', failedShow.text)
  const byProject = await call('t3_thread_show', { thread: 'map my lot manager' })
  check(!byProject.isError && /SPEAK: Manager - MML/.test(byProject.text), "a manager is found by its project's name", byProject.text)
  const listFile = path.join(dir, 'managers.txt')
  writeFileSync(listFile, 'thr-b1 # Beta Site manager\n')
  process.env.CLAUDE_REMOTE_MCP_ALLOW_THREADS_FILE = listFile
  const listed = await call('t3_thread_show', { thread: 'beta site manager' })
  check(!listed.isError && /SPEAK: Redesign homepage/.test(listed.text), 'a listed manager is found by its project whatever its title', listed.text)
  delete process.env.CLAUDE_REMOTE_MCP_ALLOW_THREADS_FILE

  // Show, from the database: the last reply behind newer user messages, never its thinking.
  const showCalls = cliCalls().length
  const shown = await call('t3_thread_show', { thread: 'release notes', messages: 2 })
  check(
    /SPEAK: Write release notes is done\. No reply to the latest message yet\. The one before was: Done - notes are in RELEASE\.md\. More detail below\.$/m.test(shown.text),
    'show speaks the status and the last reply, plain and on one line',
    shown.text,
  )
  check(!/Thinking about/.test(shown.text), 'show leaves the thinking out', shown.text)
  check(/\[user\] thanks/.test(shown.text) && /\[user\] one more thing/.test(shown.text) && !/\[assistant\]/.test(shown.text), 'show lists only the requested number of recent messages', shown.text)
  check(cliCalls().length === showCalls, 'show of a thread the database knows makes no CLI call')

  // A turn that completed with no words in it leaves the older reply out of date.
  {
    const db = new DatabaseSync(process.env.T3_STATE_DB)
    const id = db.prepare('select thread_id from orchestration_v2_projection_threads where thread_id = ?').get(shown.text.match(/thread=(\S+)\]/)[1]).thread_id
    db.prepare("insert into orchestration_v2_projection_messages (message_id, thread_id, role, created_at, payload_json) values ('old', ?, 'assistant', '2027-01-01T00:00:00.000Z', ?)")
      .run(id, JSON.stringify({ id: 'old', text: 'You have hit your weekly limit.' }))
    db.prepare("insert into orchestration_v2_projection_messages (message_id, thread_id, role, created_at, payload_json) values ('dot', ?, 'assistant', '2027-01-02T00:00:01.000Z', ?)")
      .run(id, JSON.stringify({ id: 'dot', text: '.' }))
    const dot = await call('t3_thread_show', { thread: 'release notes' })
    check(/SPEAK:[^\n]*Last reply: You have hit your weekly limit\.$/m.test(dot.text), 'a lone full stop is not spoken as a reply', dot.text)
    db.prepare("insert into orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at) values ('silent', ?, 99, 'completed', '2027-01-02T00:00:00.000Z')").run(id)
    db.close()
    const stale = await call('t3_thread_show', { thread: 'release notes' })
    check(/SPEAK: Write release notes is done\. It finished without a written reply\.$/m.test(stale.text), 'a reply from before a silent turn is not read out', stale.text)
  }
  // A long reply comes back whole, and the spoken line stops at the end of a sentence.
  {
    const db = new DatabaseSync(process.env.T3_STATE_DB)
    const id = shown.text.match(/thread=(\S+)\]/)[1]
    const insert = db.prepare("insert into orchestration_v2_projection_messages (message_id, thread_id, role, created_at, payload_json) values (?, ?, ?, ?, ?)")
    const add = (key, role, at, body) => insert.run(key, id, role, at, JSON.stringify({ id: key, text: body }))
    const sentence = n => `Point ${n} is that the relay hands over every word of this reply, e.g. number ${n}.`
    const long = Array.from({ length: 90 }, (_, n) => sentence(n)).join('\n')
    const older = `An older note. ${'o'.repeat(2000)} END-OF-OLDER`
    add('older', 'assistant', '2027-02-01T00:00:00.000Z', older)
    add('long', 'assistant', '2027-02-02T00:00:00.000Z', long)
    const big = await call('t3_thread_show', { thread: 'release notes' })
    check(long.length > 5000 && big.text.includes(long) && big.text.includes(older) && !/…|INCOMPLETE/.test(big.text), 'a reply of several thousand characters comes back whole, and so do older messages', big.text.slice(0, 600))
    const spoken = /SPEAK: (.*)/.exec(big.text)[1]
    check(/number 1\. There is more, and I have all of it\.$/.test(spoken) && spoken.length < 320, 'the spoken line ends on a whole sentence and says there is more', spoken)

    const huge = Array.from({ length: 1500 }, (_, n) => sentence(n)).join('\n')
    add('huge', 'assistant', '2027-02-03T00:00:00.000Z', huge)
    let part = (await call('t3_thread_show', { thread: 'release notes', messages: 1 })).text
    check(/^\[t3 state=shown[^\n]*\nSPEAK: [^\n]*\nINCOMPLETE: this is part 1 of 3, 2 remain\./.test(part), 'a result too large for one response says how many parts remain', part.slice(0, 500))
    const bodies = []
    for (let n = 2; ; n++) {
      // Each part is framed by the same note above and below it.
      const note = /(?:INCOMPLETE: this is part|This is part) \d+ of \d+[^\n]*/.exec(part)[0]
      bodies.push(part.slice(part.indexOf(note) + note.length + 2, part.lastIndexOf(note) - 2))
      const next = /read_more result="([^"]+)" part=(\d+)/.exec(note)
      if (!next) break
      part = (await call('read_more', { result: next[1], part: Number(next[2]) })).text
    }
    check(bodies.length === 3 && bodies.join('').includes(huge), 'the parts join up to the whole reply', `${bodies.length}`)
    await new Promise(resolve => setTimeout(resolve, 100))
    const logged = readFileSync(logFile, 'utf8').split('\n').filter(l => l.includes('"t3_thread_show.result"')).at(-1)
    check(JSON.parse(logged).chars < huge.length, 'the log counts the characters this call handed over, not the whole result', logged)
    const gone = await call('read_more', { result: 'r0-0', part: 2 })
    check(gone.isError && /no longer held/.test(gone.text), 'a part no longer held is an error, not an empty answer', gone.text)
    db.prepare("delete from orchestration_v2_projection_messages where message_id in ('older', 'long', 'huge')").run()
    db.close()
  }
  // Waiting for an answer: a send returns a cursor, and a check with it waits for the whole answer.
  {
    const db = new DatabaseSync(process.env.T3_STATE_DB)
    db.prepare('insert into orchestration_v2_projection_threads values (?, ?, ?, ?, null, null, ?)')
      .run('thr-w', '22222222-2222-4222-8222-222222222222', 'Waiting room', '2026-12-10T07:00:00Z', JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: null }))
    const run = (id, ordinal, status) =>
      db.prepare('insert into orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at) values (?, ?, ?, ?, ?)')
        .run(id, 'thr-w', ordinal, status, new Date().toISOString())
    let key = 0
    const write = (role, runId, body) => {
      const id = `w${++key}`
      db.prepare('insert into orchestration_v2_projection_messages (message_id, thread_id, role, created_at, payload_json) values (?, ?, ?, ?, ?)')
        .run(id, 'thr-w', role, new Date().toISOString(), JSON.stringify({ id, text: body, runId }))
    }
    const finish = id => db.prepare("update orchestration_v2_projection_runs set status = 'completed' where run_id = ?").run(id)
    const tick = () => new Promise(resolve => setTimeout(resolve, 20))
    const cursorOf = r => /cursor="([^"]+)"/.exec(r.text)[1]
    write('assistant', 'w-old', 'OLD answer to an old question.')

    run('w-a', 1, 'running')
    const first = await call('t3_thread_send', { thread: 'Waiting room', message: 'what is pending' })
    check(/state=sent thread=thr-w cursor="/.test(first.text) && /do NOT have the answer yet/.test(first.text) && /t3_thread_show thread="thr-w" since="/.test(first.text), 'a send gives a cursor and the next step', first.text)
    write('user', 'w-a', 'what is pending')
    write('assistant', 'w-a', 'Part one of the answer.')
    const early = await call('t3_thread_show', { thread: 'Waiting room', since: cursorOf(first) })
    check(/state=working/.test(early.text) && /still working/.test(early.text) && !/OLD answer|Part one/.test(early.text) && cursorOf(early) === cursorOf(first), 'an unfinished answer reads as still working, with no older reply in its place', early.text)

    const started = Date.now()
    setTimeout(() => { write('assistant', 'w-a', 'Part two, the rest.'); finish('w-a') }, 1500)
    const full = await call('t3_thread_show', { thread: 'Waiting room', since: cursorOf(first) })
    check(/state=finished/.test(full.text) && full.text.includes('Part one of the answer.\n\nPart two, the rest.') && !/OLD answer/.test(full.text) && Date.now() - started < 10_000, 'a check waits for the finish and returns every message of the answer, in order', full.text)

    await tick()
    run('w-b', 2, 'running')
    const second = await call('t3_thread_send', { thread: 'Waiting room', message: 'first question' })
    write('user', 'w-b', 'first question')
    write('assistant', 'w-b', 'Never collected answer.')
    finish('w-b')
    await tick()
    const third = await call('t3_thread_send', { thread: 'Waiting room', message: 'second question' })
    check(/EARLIER ANSWER NOT YET COLLECTED/.test(third.text) && third.text.includes('Never collected answer.') && !second.isError, 'the next call includes an answer nobody collected', third.text)
    run('w-c', 3, 'running')
    write('user', 'w-c', 'second question')
    write('assistant', 'w-c', 'Answer to the second.')
    finish('w-c')
    const last = await call('t3_thread_show', { thread: 'Waiting room' })
    check(/state=finished/.test(last.text) && last.text.includes('Answer to the second.') && !/Never collected|Part one/.test(last.text), 'a collected answer is not given again as new', last.text)

    // An old cursor gives its own answer only, not the one to a later question.
    const again = await call('t3_thread_show', { thread: 'Waiting room', since: cursorOf(first) })
    check(again.text.includes('Part two, the rest.') && !/Never collected|Answer to the second/.test(again.text), "an old cursor does not collect a later question's answer", again.text)

    // Nor when the next thing sent was steered into that same turn.
    await tick()
    run('w-f', 6, 'completed')
    const asked = await call('t3_thread_send', { thread: 'Waiting room', message: 'question to steer' })
    write('user', 'w-f', 'question to steer')
    await tick()
    wait.remember('thr-w', new Date().toISOString(), 'and add this')
    write('user', 'w-f', 'and add this')
    write('assistant', 'w-f', 'Answer to both.')
    await tick()
    run('w-g', 7, 'completed')
    await call('t3_thread_send', { thread: 'Waiting room', message: 'something unrelated' })
    write('user', 'w-g', 'something unrelated')
    write('assistant', 'w-g', 'Unrelated answer.')
    const steered = await call('t3_thread_show', { thread: 'Waiting room', since: cursorOf(asked) })
    check(steered.text.includes('Answer to both.'), 'a steered question gets the shared answer', steered.text)
    const reread = await call('t3_thread_show', { thread: 'Waiting room', since: cursorOf(asked) })
    check(reread.text.includes('Answer to both.') && !reread.text.includes('Unrelated answer.'), 'a steer does not remove the boundary at the next turn', reread.text)

    // A send that fails leaves the earlier answer to be collected.
    await tick()
    run('w-d', 4, 'completed')
    await call('t3_thread_send', { thread: 'Waiting room', message: 'third question' })
    write('user', 'w-d', 'third question')
    write('assistant', 'w-d', 'Answer to the third.')
    process.env.T3_CLI = path.join(dir, 'no-such-cli')
    const broke = await call('t3_thread_send', { thread: 'Waiting room', message: 'this one fails' })
    process.env.T3_CLI = fakeCli
    const kept = await call('t3_thread_show', { thread: 'Waiting room' })
    check(broke.isError && kept.text.includes('Answer to the third.'), 'a failed send does not use up an uncollected answer', `${broke.text}\n${kept.text}`)

    // One turn of many messages comes back whole.
    run('w-e', 5, 'completed')
    write('user', 'w-e', 'count them')
    for (let n = 1; n <= 72; n++) write('assistant', 'w-e', `Step ${n}.`)
    const many = await call('t3_thread_show', { thread: 'Waiting room' })
    check(/Step 1\.\n/.test(many.text) && many.text.includes('Step 72.'), 'a turn of more than fifty messages is returned whole', many.text.slice(0, 600))
    db.close()
  }
  const quiet = await call('t3_thread_show', { thread: 'Redesign homepage' })
  check(/SPEAK: Redesign homepage needs an answer\. No reply yet\./.test(quiet.text), 'show reports a pending question and no reply yet', quiet.text)

  // Show for an id the database does not know asks the CLI.
  const viaCli = await call('t3_thread_show', { thread: 'mcp:elsewhere' })
  check(
    JSON.stringify(lastCli()?.args) === JSON.stringify(['thread', 'show', '--messages', '50', '--json', 'mcp:elsewhere']) &&
      /No reply to the latest message yet\. The one before was: Fixed the login bug - tests pass\./.test(viaCli.text),
    'show for an unknown id reads a 50-message window from the CLI',
    `${viaCli.text}\n${JSON.stringify(lastCli())}`,
  )

  // A slow CLI: the write returns pending inside the cap and still lands.
  process.env.T3_CLI_TIMEOUT_MS = '1500'
  process.env.T3_FAKE_DELAY_MS = '3000'
  const t0 = Date.now()
  const slow = await call('t3_thread_send', { thread: 'Fix login bug', message: 'slow one' })
  const slowMs = Date.now() - t0
  delete process.env.T3_CLI_TIMEOUT_MS
  delete process.env.T3_FAKE_DELAY_MS
  check(!slow.isError && /state=pending/.test(slow.text) && /still on its way/.test(slow.text) && slowMs < 2500, `a slow send returns pending at the cap (${slowMs}ms)`, slow.text)
  // The fake CLI sleeps 3 s after node starts; a loaded machine adds more, so wait for the entry.
  let lateLog
  for (let waited = 0; !lateLog && waited < 20_000; waited += 250) {
    await new Promise(resolve => setTimeout(resolve, 250))
    lateLog = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(e => e.tool === 't3_thread_send.late')
  }
  check(lastCli()?.stdin === 'slow one' && lateLog?.ok === true, 'the slow send was not cut off, and its outcome is logged late', JSON.stringify(lateLog))

  // Stop: a finished thread is left alone from the database, with no CLI or T3 call.
  check(/t3_thread_stop stops a thread's running turn: use it only when the user asks to stop a thread\./.test(instructions),
    'the instructions name t3_thread_stop and when to use it')
  {
    const before = cliCalls().length
    const idle = await call('t3_thread_stop', { thread: 'release notes' })
    check(!idle.isError && /state=idle thread=thr-a2/.test(idle.text) && /SPEAK: Write release notes is not working right now, so there is nothing to stop\.$/m.test(idle.text) &&
      cliCalls().length === before && t3.issued.length === 0 && t3.interrupt.length === 0,
      'stop of a finished thread reports nothing to stop, with no CLI or T3 call', idle.text)
  }
  // Stop a running thread: interrupt once, confirmed from T3's state, credential revoked.
  live.set('mcp:stop1', { title: 'Runaway task', status: 'running', activeRunId: 'run-s1', pendingRequestCount: 0, archived: false })
  const stopRun = await call('t3_thread_stop', { thread: 'mcp:stop1' })
  check(!stopRun.isError && /state=stopped thread=mcp:stop1/.test(stopRun.text) && /SPEAK: Stopped Runaway task\.$/m.test(stopRun.text),
    'stop interrupts a running thread and confirms it stopped', stopRun.text)
  check(t3.interrupt.length === 1 && t3.interrupt[0].threadId === 'mcp:stop1' && t3.interrupt[0].runId === undefined && t3.interrupt[0].stop === undefined,
    'stop calls T3 interrupt once with the thread id only', JSON.stringify(t3.interrupt))
  check(live.get('mcp:stop1').status === 'interrupted' && t3.issued.length > 0 && t3.issued.every(tok => t3.revoked.includes(tok)),
    'the stopped thread is interrupted in T3 and the stop credential is revoked', JSON.stringify(t3))
  check(!/mcp:|thr-/.test(speakOf(stopRun.text)), 'the stop SPEAK line carries no ids', stopRun.text)
  // Waiting on an answer: stopped too, and the spoken line says it was waiting.
  live.set('mcp:stop2', { title: 'Asking thread', status: 'running', activeRunId: 'run-s2', pendingRequestCount: 1, archived: false })
  const stopWaiting = await call('t3_thread_stop', { thread: 'mcp:stop2' })
  check(/state=stopped/.test(stopWaiting.text) && /SPEAK: Stopped Asking thread; it was waiting on an answer from you\.$/m.test(stopWaiting.text),
    'stop of a thread waiting on an answer stops it and says so', stopWaiting.text)
  // T3 says it is idle (or settled): nothing is interrupted.
  t3.interrupt.length = 0
  const stopLiveIdle = await call('t3_thread_stop', { thread: 'mcp:old' })
  check(/state=idle/.test(stopLiveIdle.text) && /nothing to stop/.test(speakOf(stopLiveIdle.text)) && t3.interrupt.length === 0,
    'stop of a thread T3 shows idle interrupts nothing', stopLiveIdle.text)
  // An interrupt T3 accepts but the run has not ended inside the window: stopping.
  live.set('mcp:stop3', { title: 'Slow stopper', status: 'running', activeRunId: 'run-s3', pendingRequestCount: 0, archived: false })
  process.env.T3_FAKE_INTERRUPT_STUCK = '1'
  const s0 = Date.now()
  const stuck = await call('t3_thread_stop', { thread: 'mcp:stop3' })
  delete process.env.T3_FAKE_INTERRUPT_STUCK
  check(!stuck.isError && /state=stopping/.test(stuck.text) && /still winding down/.test(speakOf(stuck.text)) && Date.now() - s0 < 12_000,
    'a run still going after the interrupt is reported as stopping, not stopped', stuck.text)
  // The confirming read fails after the interrupt was sent: stopping, not an error.
  live.set('mcp:stop4', { title: 'Lost read', status: 'running', activeRunId: 'run-s4', pendingRequestCount: 0, archived: false })
  process.env.T3_FAKE_READ_FAIL_AFTER_INTERRUPT = '1'
  const lost = await call('t3_thread_stop', { thread: 'mcp:stop4' })
  delete process.env.T3_FAKE_READ_FAIL_AFTER_INTERRUPT
  delete process.env.T3_FAKE_NO_THREAD
  check(!lost.isError && /state=stopping/.test(lost.text), 'a failed confirming read after the interrupt reports stopping, not an error', lost.text)
  // No thread record before the interrupt: nothing is stopped.
  live.set('mcp:stop5', { title: 'No record', status: 'running', activeRunId: 'run-s5', pendingRequestCount: 0, archived: false })
  t3.interrupt.length = 0
  process.env.T3_FAKE_NO_THREAD = '1'
  const noRec = await call('t3_thread_stop', { thread: 'mcp:stop5' })
  delete process.env.T3_FAKE_NO_THREAD
  check(noRec.isError && /nothing was stopped/.test(noRec.text) && t3.interrupt.length === 0, 'a missing thread record stops nothing', noRec.text)
  check(t3.issued.every(tok => t3.revoked.includes(tok)), 'every stop credential is revoked', JSON.stringify(t3))
  // Steer: the instructions say when to steer, send and stop.
  check(/t3_thread_steer puts the user's message into the turn a thread is running now/.test(instructions) && /t3_thread_send when it can wait/.test(instructions),
    'the instructions say when to steer and when to send')
  const steerCall = (thread, text = 'use the blue one') => call('t3_thread_steer', { thread, message: text })
  const steerLog = tool => readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.tool === tool)
  // The log is appended in the background: wait for the line, up to `ms`.
  const steerLogged = async (tool, match = () => true, ms = 3_000) => {
    const until = Date.now() + ms
    while (!steerLog(tool).some(match) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50))
    return steerLog(tool).filter(match)
  }
  const NOT_SENT = /not sent/i
  // Finished, or waiting on an answer, in the database: no CLI or T3 call.
  {
    const before = cliCalls().length
    const issued = t3.issued.length
    const done = await steerCall('release notes')
    check(!done.isError && /state=idle thread=thr-a2/.test(done.text) && /SPEAK: Write release notes is not working right now, so your message was not sent\.$/m.test(done.text) && /t3_thread_send/.test(done.text),
      'steer of a finished thread sends nothing and points to t3_thread_send', done.text)
    const asking = await steerCall('Redesign homepage')
    check(!asking.isError && /state=waiting thread=thr-b1/.test(asking.text) && /waiting on an answer from you, so your message was not sent/.test(speakOf(asking.text)),
      'steer of a thread the database shows waiting on an answer sends nothing', asking.text)
    check(cliCalls().length === before && t3.issued.length === issued && t3.send.length === 0, 'neither of those makes a CLI or T3 call')
  }
  // A running thread: one send in steer mode, the message byte for byte.
  const liveThread = (id, title, more = {}) => live.set(id, { title, status: 'running', activeRunId: `run-${id}`, pendingRequestCount: 0, archived: false, ...more })
  liveThread('mcp:steer1', 'Paint the shed')
  const steered = await steerCall('mcp:steer1', message)
  check(!steered.isError && /state=steered thread=mcp:steer1/.test(steered.text) && /^Steered Paint the shed/.test(speakOf(steered.text)) && !/mcp:|thr-/.test(speakOf(steered.text)),
    'steer of a running thread reports steered, with no ids spoken', steered.text)
  check(JSON.stringify(t3.send) === JSON.stringify([{ threadId: 'mcp:steer1', message, mode: 'steer' }]),
    'steer calls T3 send once, in steer mode, with the message byte-identical', JSON.stringify(t3.send))
  check(t3.issued.every(tok => t3.revoked.includes(tok)), 'the steer credential is revoked')
  // T3 took it some other way: named as what it is, never as steered.
  for (const [delivery, said] of [['queued', /queued/], ['started', /started a new turn/], ['restarted', /restarted/], ['', /did not say/]]) {
    process.env.T3_FAKE_SEND_DELIVERY = delivery
    const other = await steerCall('mcp:steer1')
    delete process.env.T3_FAKE_SEND_DELIVERY
    check(!other.isError && /state=sent /.test(other.text) && other.text.includes(`delivery=${delivery || 'unknown'}`) && said.test(speakOf(other.text)) && !/^Steered/.test(speakOf(other.text)) && /Do not send it again/.test(other.text),
      `a "${delivery || 'missing'}" delivery is not called steered`, other.text)
  }
  // T3's live state shows no turn to steer: nothing is sent.
  t3.send.length = 0
  liveThread('mcp:steer-idle', 'Quiet one', { status: 'completed', activeRunId: null })
  for (const id of ['mcp:old', 'mcp:steer-idle']) {
    const quietOne = await steerCall(id)
    check(/state=idle/.test(quietOne.text) && NOT_SENT.test(speakOf(quietOne.text)), `steer of ${id === 'mcp:old' ? 'a settled' : 'an idle'} thread in T3 sends nothing`, quietOne.text)
  }
  liveThread('mcp:steer-ask', 'Asking again', { pendingRequestCount: 1 })
  const asked = await steerCall('mcp:steer-ask')
  check(/state=waiting/.test(asked.text) && /waiting on an answer from you/.test(speakOf(asked.text)), 'steer of a running thread with a pending question sends nothing', asked.text)
  for (const [status, activeRunId] of [['queued', null], ['starting', 'run-n'], ['preparing', 'run-n'], ['waiting', 'run-n'], ['waiting', null]]) {
    liveThread('mcp:steer-none', 'Not yet', { status, activeRunId })
    const none = await steerCall('mcp:steer-none')
    check(/state=no_turn/.test(none.text) && none.text.includes(`status=${status}`) && NOT_SENT.test(speakOf(none.text)), `steer of a ${status} thread (${activeRunId ? 'with' : 'without'} a run id) sends nothing`, none.text)
  }
  check(t3.send.length === 0, 'none of those reached T3 send', JSON.stringify(t3.send))
  // The turn ends between the read and the send: T3 refuses, so it was not sent.
  process.env.T3_FAKE_SEND_ERROR = 'thread_not_sendable'
  const ended = await steerCall('mcp:steer1')
  check(!ended.isError && /state=no_turn/.test(ended.text) && NOT_SENT.test(speakOf(ended.text)), 'a turn that ended just before the steer is reported as not sent', ended.text)
  process.env.T3_FAKE_SEND_ERROR = 'invalid_request'
  const invalid = await steerCall('mcp:steer1')
  check(invalid.isError && /T3 said: /.test(invalid.text) && NOT_SENT.test(invalid.text), 'another refusal before sending is an error that says it was not sent', invalid.text)
  // An error T3 can raise after it took the message, and a lost reply: unconfirmed.
  const unconfirmed = r => !r.isError && /state=unconfirmed/.test(r.text) && !NOT_SENT.test(r.text) && !/went out/.test(r.text) && /Do not send it again/.test(r.text) && /t3_thread_show/.test(r.text) && !/^Steered/.test(speakOf(r.text))
  process.env.T3_FAKE_SEND_ERROR = 'orchestration_error'
  const ambiguousError = await steerCall('mcp:steer1')
  delete process.env.T3_FAKE_SEND_ERROR
  check(unconfirmed(ambiguousError), 'an error T3 may raise after taking the message is unconfirmed', ambiguousError.text)
  t3.send.length = 0
  process.env.T3_FAKE_SEND_DROP = '1'
  const dropped = await steerCall('mcp:steer1')
  delete process.env.T3_FAKE_SEND_DROP
  check(unconfirmed(dropped) && t3.send.length === 1, 'a connection lost after the send is unconfirmed, and nothing is resent', dropped.text)
  check(t3.issued.every(tok => t3.revoked.includes(tok)), 'every steer credential is revoked, refusals and lost replies included', JSON.stringify(t3))
  // A reply slower than the budget: unconfirmed at the cap, the outcome logged late.
  t3.send.length = 0
  process.env.T3_CLI_TIMEOUT_MS = '6000'
  process.env.T3_FAKE_SEND_DELAY_MS = '10000'
  const st0 = Date.now()
  const slowSteer = await steerCall('mcp:steer1')
  const slowSteerMs = Date.now() - st0
  delete process.env.T3_CLI_TIMEOUT_MS
  delete process.env.T3_FAKE_SEND_DELAY_MS
  check(unconfirmed(slowSteer) && slowSteerMs < 7500, `a slow steer is unconfirmed at the cap (${slowSteerMs}ms)`, slowSteer.text)
  const [steerLate] = await steerLogged('t3_thread_steer.late', undefined, 20_000)
  check(steerLate?.ok === true && steerLate.delivery === 'steered' && t3.send.length === 1 && t3.issued.every(tok => t3.revoked.includes(tok)),
    'the slow steer was not cut off, its delivery is logged late, and its credential is revoked', JSON.stringify(steerLate))
  // Failures before the send say so.
  t3.send.length = 0
  process.env.T3_FAKE_NO_THREAD = '1'
  const noState = await steerCall('mcp:steer1')
  delete process.env.T3_FAKE_NO_THREAD
  const unknown = await steerCall('mcp:nowhere')
  process.env.T3_FAKE_NO_SESSION = '1'
  const noSession = await steerCall('mcp:steer1')
  delete process.env.T3_FAKE_NO_SESSION
  check([noState, unknown, noSession].every(r => r.isError && NOT_SENT.test(r.text)) && /nothing was steered/.test(noSession.text) && t3.send.length === 0,
    'a failure before the send is an error that says the message was not sent', `${noState.text}\n${unknown.text}\n${noSession.text}`)
  // T3 answers `initialize` and then stalls: the call still ends in time, with the credential revoked.
  {
    const rejections = []
    const onRejection = err => rejections.push(String(err))
    process.on('unhandledRejection', onRejection)
    process.env.T3_CLI_TIMEOUT_MS = '4000'
    process.env.T3_FAKE_HOLD_INITIALIZED = '1'
    const started = Date.now()
    const pending = steerCall('mcp:steer1')
    const stalled = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve(undefined), 8_000))])
    const ms = Date.now() - started
    const revoked = t3.issued.every(tok => t3.revoked.includes(tok))
    delete process.env.T3_FAKE_HOLD_INITIALIZED
    delete process.env.T3_CLI_TIMEOUT_MS
    check(t3.held.length === 1 && stalled?.isError && NOT_SENT.test(stalled.text) && ms < 5_500 && t3.send.length === 0,
      `a T3 that stalls while connecting ends the steer at the cap, not sent (${ms}ms)`, stalled?.text ?? 'still pending')
    check(revoked, 'the credential of a stalled connect is revoked by the time the call returns')
    for (const res of t3.held.splice(0)) res.destroy()
    await pending
    await new Promise(resolve => setTimeout(resolve, 100))
    process.off('unhandledRejection', onRejection)
    check(rejections.length === 0, 'the abandoned connect leaves no unhandled rejection', rejections.join('\n'))
    t3.send.length = 0
  }
  // A cancelled newest run can sit over a running one (T3 does this when a
  // queued message is steered in), so the database is not proof of idle.
  {
    const db = new DatabaseSync(dbFile)
    db.prepare('insert into orchestration_v2_projection_threads values (?, ?, ?, ?, null, null, ?)').run('thr-over', '11111111-1111-4111-8111-111111111111',
      'Paint the fence', '2026-12-10T10:00:00Z', JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: null }))
    const run = db.prepare('insert into orchestration_v2_projection_runs (run_id, thread_id, ordinal, status) values (?, ?, ?, ?)')
    run.run('o1', 'thr-over', 1, 'running')
    run.run('o2', 'thr-over', 2, 'cancelled')
    liveThread('thr-over', 'Paint the fence', { activeRunId: 'o1' })
    const overSteer = await steerCall('Paint the fence')
    check(/state=steered thread=thr-over/.test(overSteer.text) && t3.send.length === 1, 'steer reads a thread with a cancelled newest run live, and steers it', overSteer.text)
    const overStop = await call('t3_thread_stop', { thread: 'Paint the fence' })
    check(/state=stopped thread=thr-over/.test(overStop.text) && t3.interrupt.at(-1)?.threadId === 'thr-over', 'stop reads a thread with a cancelled newest run live, and stops it', overStop.text)
    db.exec("delete from orchestration_v2_projection_threads where thread_id = 'thr-over'; delete from orchestration_v2_projection_runs where thread_id = 'thr-over'")
    db.close()
    live.delete('thr-over')
  }
  // A revoke that fails twice is named and logged; the steer still stands.
  process.env.T3_FAKE_REVOKE_FAIL = '1'
  const steerRevoke = await steerCall('mcp:steer1')
  delete process.env.T3_FAKE_REVOKE_FAIL
  check(/state=steered/.test(steerRevoke.text) && /could not be revoked/.test(steerRevoke.text) && (await steerLogged('t3_thread_steer.revoke_failed')).length === 1,
    'a failed steer revoke is named in the result and logged', steerRevoke.text)
  await steerCall('mcp:steer1', 'y'.repeat(5000))
  const [longSteer] = await steerLogged('t3_thread_steer', e => e.messageChars === 5000)
  check(longSteer !== undefined && longSteer.message === undefined && !JSON.stringify(longSteer).includes('yyy'),
    'the log keeps the message length, never its words', JSON.stringify(longSteer))
  // Reset the credential tally the settle checks count from.
  t3.issued.length = 0
  t3.revoked.length = 0

  // Settle: refused from the database for a busy thread, without the CLI.
  {
    const before = cliCalls().length
    const busy = await call('t3_thread_settle', { thread: 'Fix login bug' })
    check(/state=busy/.test(busy.text) && /SPEAK: Fix login bug is still working/.test(busy.text) && cliCalls().length === before && t3.issued.length === 0,
      'settle refuses a thread the database shows working, before any CLI call', busy.text)
    const waiting = await call('t3_thread_settle', { thread: 'Redesign homepage' })
    check(/state=waiting/.test(waiting.text) && /waiting on an answer/.test(waiting.text) && cliCalls().length === before,
      'settle refuses a thread waiting on an answer', waiting.text)
  }
  // Settle by name: T3's organize tool with the right id, credential revoked.
  const settled = await call('t3_thread_settle', { thread: 'release notes' })
  check(!settled.isError && /state=settled thread=thr-a2/.test(settled.text) && /SPEAK: Settled Write release notes\.$/m.test(settled.text),
    'settle by name settles and confirms', settled.text)
  check(JSON.stringify(t3.organize) === JSON.stringify([{ threadId: 'thr-a2', action: 'settle' }]), 'settle calls organize once with the id and "settle"', JSON.stringify(t3.organize))
  check(JSON.stringify(lastCli()?.args.slice(0, 3)) === JSON.stringify(['auth', 'session', 'issue']) && lastCli()?.args.includes('2m'),
    'the approving session comes from the CLI with a 2 minute life', JSON.stringify(lastCli()?.args))
  check(t3.issued.length === 1 && t3.revoked.includes(t3.issued[0]), 'the settle credential is revoked after the call', JSON.stringify(t3))
  const afterList = await call('t3_thread_list', { project: 'Alpha App' })
  check(!/Write release notes/.test(afterList.text), 'a settled thread leaves the list', afterList.text)

  // Live state wins over the database: busy, waiting, already settled.
  const liveBusy = await call('t3_thread_settle', { thread: 'Review: PR 4' })
  check(/state=busy/.test(liveBusy.text) && !t3.organize.some(o => o.threadId === 'thr-c1') && !live.get('thr-c1').settled,
    'settle refuses a thread T3 says has a run going, and does not settle it', liveBusy.text)
  const liveWaiting = await call('t3_thread_settle', { thread: 'bug:triage' })
  check(/state=waiting/.test(liveWaiting.text) && !t3.organize.some(o => o.threadId === 'thr-c2'), 'settle refuses a thread T3 says has a pending question', liveWaiting.text)
  const already = await call('t3_thread_settle', { thread: 'mcp:old' })
  check(/state=already_settled/.test(already.text) && /already settled/.test(speakOf(already.text)) && !t3.organize.some(o => o.threadId === 'mcp:old'),
    'an already settled thread is reported, not settled again', already.text)
  const gone = await call('t3_thread_settle', { thread: 'mcp:gone' })
  check(/state=archived/.test(gone.text) && /is archived/.test(speakOf(gone.text)) && !t3.organize.some(o => o.threadId === 'mcp:gone'),
    'an archived thread is reported and left as it is', gone.text)
  // T3's own refusal is said plainly, without the thread id.
  live.set('mcp:held', { title: 'Held thread', status: 'completed', activeRunId: null, pendingRequestCount: 0, archived: false })
  const organized = t3.organize.length
  for (const [reason, state, said] of [
    ['is waiting on an approval or question. Answer it before settling.', 'waiting', 'is waiting on an answer from you'],
    ['is still running. Stop it before settling.', 'busy', 'is still working'],
    ['has a queued message. Send it or remove it from the queue before settling.', 'busy', 'has a queued message'],
    ['is still running background agents or commands, and settling would end them.', 'busy', 'is still running background work'],
  ]) {
    process.env.T3_FAKE_SETTLE_REFUSAL = reason
    const refused = await call('t3_thread_settle', { thread: 'mcp:held' })
    check(!refused.isError && refused.text.includes(`state=${state}`) && speakOf(refused.text).includes(`${said}, so I left it`) && !/mcp:held/.test(speakOf(refused.text)) && t3.revoked.includes(t3.issued.at(-1)),
      `T3 refusing to settle (${said}) is said plainly`, refused.text)
  }
  delete process.env.T3_FAKE_SETTLE_REFUSAL
  t3.organize.splice(organized)
  check(t3.issued.every(tok => t3.revoked.includes(tok)), 'every credential is revoked, refused calls included', JSON.stringify(t3))

  // A revoke that fails is reported and logged, and the settle still stands.
  {
    const db = new DatabaseSync(dbFile)
    db.prepare("insert into orchestration_v2_projection_threads values ('thr-d1', '22222222-2222-4222-8222-222222222222', 'Tidy docs', '2026-12-10T07:00:00Z', null, null, ?)")
      .run(JSON.stringify({ lineage: { relationshipToParent: null }, settledAt: null }))
    db.close()
  }
  process.env.T3_FAKE_REVOKE_FAIL = '1'
  const revokeFail = await call('t3_thread_settle', { thread: 'Tidy docs', project: 'Beta Site' }).catch(e => ({ text: String(e), isError: true }))
  delete process.env.T3_FAKE_REVOKE_FAIL
  check(!revokeFail.isError && /state=settled/.test(revokeFail.text) && /could not be revoked/.test(revokeFail.text), 'a failed revoke is named in the result', revokeFail.text)
  process.env.T3_FAKE_REVOKE_FAIL = '1'
  const busyRevokeFail = await call('t3_thread_settle', { thread: 'Review: PR 4' }).catch(e => ({ text: String(e), isError: true }))
  delete process.env.T3_FAKE_REVOKE_FAIL
  check(!busyRevokeFail.isError && /state=busy/.test(busyRevokeFail.text) && /could not be revoked/.test(busyRevokeFail.text),
    'a failed revoke is named when T3 says the thread is busy', busyRevokeFail.text)

  // A read that reports no thread record settles nothing.
  process.env.T3_FAKE_NO_THREAD = '1'
  const noRecord = await call('t3_thread_settle', { thread: 'Review: PR 4' }).catch(e => ({ text: String(e), isError: true }))
  delete process.env.T3_FAKE_NO_THREAD
  check(noRecord.isError && /did not report the thread's state/.test(noRecord.text) && !t3.organize.some(o => o.threadId === 'thr-c1') && !live.get('thr-c1').settled,
    'a missing thread record settles nothing', noRecord.text)

  // A slow settle returns pending at the cap and still lands.
  process.env.T3_CLI_TIMEOUT_MS = '6000'
  process.env.T3_FAKE_SETTLE_DELAY_MS = '10000'
  const a0 = Date.now()
  const slowSettle = await call('t3_thread_settle', { thread: '設計レビュー' })
  const slowSettleMs = Date.now() - a0
  delete process.env.T3_CLI_TIMEOUT_MS
  delete process.env.T3_FAKE_SETTLE_DELAY_MS
  check(!slowSettle.isError && /state=pending/.test(slowSettle.text) && slowSettleMs < 7500, `a slow settle returns pending at the cap (${slowSettleMs}ms)`, slowSettle.text)
  let settleLate
  for (let waited = 0; !settleLate && waited < 20_000; waited += 250) {
    await new Promise(resolve => setTimeout(resolve, 250))
    settleLate = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(e => e.tool === 't3_thread_settle.late')
  }
  await new Promise(resolve => setTimeout(resolve, 300))
  check(settleLate?.ok === true && live.get('thr-c3').settled && t3.revoked.includes(t3.issued.at(-1)),
    'the slow settle was not cut off, its outcome is logged late, and its credential is revoked after', JSON.stringify(settleLate))
  check(!readFileSync(logFile, 'utf8').includes('mcp-token-') && !readFileSync(logFile, 'utf8').includes('approver-token'), 'no token is ever logged')

  // Read-only refuses writes but still reads.
  process.env.CLAUDE_REMOTE_MCP_READONLY = '1'
  const callsBefore = cliCalls().length
  const roStart = await call('t3_thread_start', { project: 'Alpha App', message: 'x' })
  const roSend = await call('t3_thread_send', { thread: 'Fix login bug', message: 'x' })
  const roSettle = await call('t3_thread_settle', { thread: 'Redesign homepage' })
  const roStop = await call('t3_thread_stop', { thread: 'Fix login bug' })
  const roSteer = await call('t3_thread_steer', { thread: 'Fix login bug', message: 'x' })
  const roList = await call('t3_thread_list', {})
  check(roStart.isError && roSend.isError && roSettle.isError && roStop.isError && roSteer.isError && /read-only/.test(roSteer.text) && /steered/.test(roSteer.text) && cliCalls().length === callsBefore,
    'read-only refuses start, send, steer, settle and stop without running the CLI', roSteer.text)
  check(!roList.isError, 'read-only still lists')
  delete process.env.CLAUDE_REMOTE_MCP_READONLY

  await new Promise(resolve => setTimeout(resolve, 300))
  const log = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const tools = new Set(log.map(e => e.tool))
  check(
    ['t3_thread_list', 't3_thread_list.result', 't3_thread_start.result', 't3_thread_send.result', 't3_thread_send.error', 't3_thread_show.result', 't3_thread_settle.result', 't3_thread_settle.error', 't3_thread_settle.revoke_failed', 't3_thread_steer', 't3_thread_steer.result', 't3_thread_steer.error', 't3_thread_stop', 't3_thread_stop.result', 't3_thread_stop.error'].every(t => tools.has(t)),
    'calls, results and errors are logged',
    [...tools].join(', '),
  )
} finally {
  await client.close()
  fakeT3.closeAllConnections?.()
  fakeT3.close()
  rmSync(dir, { recursive: true, force: true })
}

console.log(failed === 0 ? 'ok - T3 thread tools' : `${failed} failing`)
process.exit(failed === 0 ? 0 : 1)
