#!/usr/bin/env node
// Check for the retired tracking files, run against temp folders: a files
// root with AgenticBizGenerator/tracking inside it.
//   - read_file, write_file and delete_file refuse open-items.md, done.md,
//     usage-log.md, t3-state.json and anything at or under briefs/, in every
//     spelling: tracking-relative, files-root-relative, absolute, forward
//     slashes, other case, .. detours, trailing dots and 8.3 short names on
//     Windows, and names that do not exist yet;
//   - the refusal is the owner's exact text and has no em dash;
//   - list_files hides them and refuses briefs/; search_files never returns
//     their contents and refuses them as its path;
//   - status/ and other tracking files read, write and delete as before;
//   - refused calls are logged with retired: true;
//   - the retired files are never changed.
//
//   npm run build && node scripts/check-retired.mjs
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const IS_WIN = process.platform === 'win32'
const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'retired-check-')))
const files = path.join(base, 'files')
const tracking = path.join(files, 'AgenticBizGenerator', 'tracking')
const logFile = path.join(base, 'calls.log')
const TOKEN = 'RETIRED-TOKEN-5d1e'

const MESSAGE =
  'Retired by Clinton on 15 Dec 2026. Do not read or write the old tracking files. Get thread state live with ' +
  't3_thread_list and t3_thread_show. Waiting-on-Clinton items are the files in AgenticBizGenerator/tracking/status ' +
  '(skip README.md); confirm each with t3_thread_show before reporting it. Settle a thread only when t3_thread_show ' +
  'shows it done. Write no files. Report anything needing Clinton in your channel.'

const RETIRED = ['open-items.md', 'done.md', 'usage-log.md', 't3-state.json']
const put = (file, body) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, body)
}
const seeded = {}
for (const name of [...RETIRED, 'briefs/b.md', 'briefs/sub/deep.md']) {
  seeded[name] = `${TOKEN} ${name}\n`
  put(path.join(tracking, name), seeded[name])
}
put(path.join(tracking, 'status', 'README.md'), 'status readme\n')
put(path.join(tracking, 'status', 'x.md'), 'waiting brief\n')
put(path.join(tracking, 'other.md'), 'other\n')
put(path.join(tracking, 'nested', 'open-items.md'), 'nested\n')

process.env.TTCC_FILES_ROOT = files
process.env.TTCC_TRACKING_ROOT = tracking
process.env.CLAUDE_REMOTE_MCP_LOG = logFile
delete process.env.CLAUDE_REMOTE_MCP_READONLY

const { createServer } = await import('../dist/server.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
await createServer().connect(serverSide)
const client = new Client({ name: 'check-retired', version: '0.0.0' })
await client.connect(clientSide)

let failed = 0
let passed = 0
const check = (ok, label, detail) => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL  ${label}${detail === undefined ? '' : `\n      ${String(detail).slice(0, 600)}`}`)
  }
}
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args })
  return { text: result.content.map(c => c.text).join('\n'), isError: result.isError === true }
}
const refused = r => r.isError && r.text === MESSAGE
const untouched = () => Object.entries(seeded).every(([name, body]) => existsSync(path.join(tracking, name)) && readFileSync(path.join(tracking, name), 'utf8') === body)

/** 8.3 short name of a file in a folder, when the volume makes them. */
function shortName(dir, name) {
  if (!IS_WIN) return undefined
  const out = spawnSync('cmd.exe', ['/c', 'dir', '/x', dir], { encoding: 'utf8' }).stdout ?? ''
  const line = out.split(/\r?\n/).find(l => l.trimEnd().endsWith(` ${name}`))
  const parts = line?.trim().split(/\s+/)
  return parts && parts.length >= 2 && parts.at(-2) !== name && /~/.test(parts.at(-2)) ? parts.at(-2) : undefined
}

let shortNamesTried = 0
try {
  check(!MESSAGE.includes('\u2014'), 'the refusal has no em dash')

  // Every spelling a caller could use for a retired name, relative to the files root or absolute.
  const readSpellings = name => {
    const out = [
      `AgenticBizGenerator/tracking/${name}`,
      path.join(tracking, name),
      path.join(tracking, name).replaceAll('\\', '/'),
      `AgenticBizGenerator/tracking/status/../${name}`,
      `AgenticBizGenerator/other/../tracking/./${name}`,
    ]
    if (IS_WIN) {
      out.push(`agenticbizgenerator\\TRACKING\\${name.toUpperCase()}`, path.join(tracking, name).toUpperCase(), `AgenticBizGenerator/tracking/${name}.`, `AgenticBizGenerator/tracking/${name} `)
      const short = name.includes('/') ? undefined : shortName(tracking, name)
      if (short) {
        shortNamesTried++
        out.push(`AgenticBizGenerator/tracking/${short}`)
      }
    }
    return out
  }
  const writeSpellings = name => {
    const out = [name, `./${name}`, `status/../${name}`, path.join(tracking, name), path.join(tracking, name).replaceAll('\\', '/')]
    if (IS_WIN) {
      out.push(name.toUpperCase(), path.join(tracking, name).toUpperCase(), `${name}.`, `${name} `)
      const short = name.includes('/') ? undefined : shortName(tracking, name)
      if (short) out.push(short)
    }
    return out
  }

  for (const name of [...RETIRED, 'briefs/b.md', 'briefs/sub/deep.md', 'briefs/missing.md', 'briefs']) {
    for (const p of readSpellings(name)) {
      const r = await call('read_file', { path: p })
      check(refused(r), `read_file refuses "${p}"`, r.text)
    }
    for (const p of writeSpellings(name)) {
      for (const mode of ['overwrite', 'append', 'create_only']) {
        const w = await call('write_file', { path: p, content: 'overwritten', mode })
        check(refused(w), `write_file (${mode}) refuses "${p}"`, w.text)
      }
      const d = await call('delete_file', { path: p })
      check(refused(d), `delete_file refuses "${p}"`, d.text)
    }
  }
  if (IS_WIN && shortNamesTried === 0) console.log('note - this volume makes no 8.3 short names: those spellings are skipped')
  // A retired name that does not exist yet is refused too, never created.
  rmSync(path.join(tracking, 'done.md'))
  delete seeded['done.md']
  // Another case names the same folder only on Windows.
  for (const p of ['done.md', 'briefs/new/fresh.md', ...(IS_WIN ? ['BRIEFS/fresh.md'] : [])]) {
    const w = await call('write_file', { path: p, content: 'x', mode: 'create_only' })
    check(refused(w) && !existsSync(path.join(tracking, p)), `write_file refuses missing "${p}" and creates nothing`, w.text)
    const r = await call('read_file', { path: `AgenticBizGenerator/tracking/${p}` })
    check(refused(r), `read_file refuses missing "${p}"`, r.text)
  }
  check(untouched(), 'no retired file was changed or deleted')

  // list_files: retired entries are hidden; briefs/ itself is refused.
  const list = await call('list_files', { path: 'AgenticBizGenerator/tracking', recursive: true })
  check(
    !list.isError && /status\/README\.md/.test(list.text) && /other\.md/.test(list.text) && /nested\/open-items\.md/.test(list.text),
    'list_files still lists status/ and other files',
    list.text,
  )
  check(!/(^|\/)tracking\/(open-items\.md|usage-log\.md|t3-state\.json|briefs)/m.test(list.text), 'list_files hides the retired entries', list.text)
  check(/retired tracking/.test(list.text), 'list_files says retired entries were hidden', list.text)
  const rootList = await call('list_files', { recursive: true })
  check(!rootList.isError && !/tracking\/(open-items|usage-log|t3-state|briefs)/.test(rootList.text), 'a recursive list from the files root hides them too', rootList.text)
  for (const p of ['AgenticBizGenerator/tracking/briefs', path.join(tracking, IS_WIN ? 'BRIEFS' : 'briefs'), 'AgenticBizGenerator/tracking/briefs/sub']) {
    const l = await call('list_files', { path: p })
    check(refused(l), `list_files refuses "${p}"`, l.text)
  }

  // search_files: never returns their contents.
  const search = await call('search_files', { pattern: TOKEN, literal: true })
  check(!search.isError && /^No matches/.test(search.text) && !search.text.includes(TOKEN), 'search_files over the files root finds nothing in them', search.text)
  const inTracking = await call('search_files', { pattern: TOKEN, literal: true, path: 'AgenticBizGenerator/tracking', include_ignored: true })
  check(!inTracking.isError && !inTracking.text.includes(TOKEN) && /retired tracking/.test(inTracking.text), 'search_files in the tracking folder skips them and says so', inTracking.text)
  for (const p of ['AgenticBizGenerator/tracking/open-items.md', 'AgenticBizGenerator/tracking/briefs']) {
    const s = await call('search_files', { pattern: TOKEN, literal: true, path: p })
    check(refused(s), `search_files refuses path "${p}"`, s.text)
  }
  const statusSearch = await call('search_files', { pattern: 'waiting brief', literal: true, path: 'AgenticBizGenerator/tracking/status' })
  check(!statusSearch.isError && /status\/x\.md:1:waiting brief/.test(statusSearch.text), 'search_files still searches status/', statusSearch.text)

  // status/ and other files work as before.
  const readme = await call('read_file', { path: 'AgenticBizGenerator/tracking/status/README.md' })
  check(!readme.isError && /status readme/.test(readme.text), 'read_file reads status/README.md', readme.text)
  const sw = await call('write_file', { path: 'status/new.md', content: 'new brief\n' })
  check(!sw.isError && readFileSync(path.join(tracking, 'status', 'new.md'), 'utf8') === 'new brief\n', 'write_file writes in status/', sw.text)
  const sr = await call('read_file', { path: path.join(tracking, 'status', 'new.md') })
  check(!sr.isError && /new brief/.test(sr.text), 'read_file reads it back', sr.text)
  const sa = await call('write_file', { path: 'status/new.md', content: 'more\n', mode: 'append' })
  check(!sa.isError && readFileSync(path.join(tracking, 'status', 'new.md'), 'utf8') === 'new brief\nmore\n', 'append works in status/', sa.text)
  const sd = await call('delete_file', { path: 'status/new.md' })
  check(!sd.isError && !existsSync(path.join(tracking, 'status', 'new.md')), 'delete_file deletes in status/', sd.text)
  for (const p of ['other.md', 'nested/open-items.md', 'open-items.md.bak', 'briefs-old.md']) {
    const w = await call('write_file', { path: p, content: 'changed\n' })
    const r = await call('read_file', { path: `AgenticBizGenerator/tracking/${p}` })
    const d = await call('delete_file', { path: p })
    check(!w.isError && !r.isError && /changed/.test(r.text) && !d.isError && !existsSync(path.join(tracking, p)), `"${p}" is not retired`, `${w.text} | ${r.text} | ${d.text}`)
  }

  // Refused calls are logged, marked retired.
  await new Promise(resolve => setTimeout(resolve, 200))
  const lines = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  for (const tool of ['read_file', 'write_file', 'delete_file', 'list_files', 'search_files']) {
    check(lines.some(l => l.tool === tool) && lines.some(l => l.tool === `${tool}.error` && l.retired === true && l.errorType === 'RetiredError' && l.error === undefined), `${tool} refusals are logged with retired: true`)
  }
  check(untouched(), 'the retired files are still unchanged at the end')
} finally {
  await client.close()
  rmSync(base, { recursive: true, force: true })
}

console.log(`${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
