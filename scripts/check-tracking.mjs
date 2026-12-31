#!/usr/bin/env node
// Check for the tracking write tools (write_file, delete_file), run against
// temp folders: a files root with the tracking folder inside it.
//   - writes and deletes work inside the tracking folder, by relative or
//     absolute path, in any case on Windows, creating subfolders as needed;
//   - overwrite is atomic, append adds, create_only never replaces;
//   - per-call and append size caps hold, and NUL content is refused;
//   - only one regular file is ever deleted: never a folder or the root;
//   - nothing outside the tracking folder can be written or deleted: ../
//     escapes, absolute paths elsewhere (also under the files root), a sibling
//     whose name starts with the folder's, another drive, UNC and device
//     paths; and nothing is written or deleted through a link, even one that
//     points inside; a hard link to a file outside is not appended to;
//   - refusals say nothing about the disk outside the tracking folder;
//   - read_file reads what write_file wrote; read-only mode refuses both;
//   - a missing tracking folder is a clear error, and a tracking folder given
//     through a junction works;
//   - nothing outside the temp tracking folder changed.
//
//   npm run build && node scripts/check-tracking.mjs
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const IS_WIN = process.platform === 'win32'
const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'tracking-check-')))
const files = path.join(base, 'files')
const tracking = path.join(files, 'tracking')
const sibling = path.join(files, 'tracking-other')
const elsewhere = path.join(files, 'elsewhere')
const outside = path.join(base, 'outside')
const logFile = path.join(base, 'calls.log')
const TOKEN = 'OUTSIDE-TOKEN-91c2'

const put = (file, body) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, body)
}
put(path.join(outside, 'secret.txt'), `${TOKEN}\n`)
put(path.join(outside, 'hard.txt'), `${TOKEN}\n`)
put(path.join(outside, 'dir', 'keep.txt'), `${TOKEN}\n`)
put(path.join(sibling, 'secret.txt'), `${TOKEN}\n`)
put(path.join(elsewhere, 'secret.txt'), `${TOKEN}\n`)
put(path.join(tracking, 'existing.txt'), 'old\n')
put(path.join(tracking, 'inner', 'in.txt'), 'inner\n')
put(path.join(tracking, 'folder', 'keep.txt'), 'keep\n')

// Junctions need no admin rights on Windows (a plain directory symlink elsewhere).
symlinkSync(outside, path.join(tracking, 'jx'), 'junction')
symlinkSync(path.join(tracking, 'inner'), path.join(tracking, 'ji'), 'junction')
linkSync(path.join(outside, 'hard.txt'), path.join(tracking, 'hl.txt'))
let fileLinks = true
try {
  symlinkSync(path.join(outside, 'secret.txt'), path.join(tracking, 'fl.txt'), 'file')
  symlinkSync(path.join(tracking, 'existing.txt'), path.join(tracking, 'fli.txt'), 'file')
} catch (err) {
  if (err.code !== 'EPERM') throw err
  fileLinks = false
  console.log('note - file symlinks need Developer Mode or admin here (EPERM): the file symlink cases are skipped')
}

/** Every entry under base except the tracking folder and the log, without following links. */
function snapshot() {
  const out = {}
  const visit = dir => {
    for (const name of readdirSync(dir).sort()) {
      const p = path.join(dir, name)
      if (p === tracking || p === logFile) continue
      const st = lstatSync(p)
      if (st.isSymbolicLink()) out[p] = 'link'
      else if (st.isDirectory()) {
        out[p] = 'dir'
        visit(p)
      } else out[p] = `${st.size}:${st.mtimeMs}:${createHash('sha256').update(readFileSync(p)).digest('hex')}`
    }
  }
  visit(base)
  return JSON.stringify(out)
}

process.env.TTCC_FILES_ROOT = files
process.env.TTCC_TRACKING_ROOT = tracking
process.env.CLAUDE_REMOTE_MCP_LOG = logFile
delete process.env.CLAUDE_REMOTE_MCP_READONLY

const { createServer } = await import('../dist/server.js')
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
await createServer().connect(serverSide)
const client = new Client({ name: 'check-tracking', version: '0.0.0' })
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
const read = rel => readFileSync(path.join(tracking, rel), 'utf8')
// A refusal may echo what the caller typed and name the tracking folder, but nothing else about the disk.
const leaks = (text, typed = '') => {
  const rest = (typed ? text.replaceAll(typed, '') : text).replaceAll(tracking, '')
  return rest.includes(TOKEN) || rest.includes(outside) || rest.includes(base)
}

const before = snapshot()
try {
  // Registered, marked as writes that can destroy, never open-world.
  const { tools } = await client.listTools()
  for (const name of ['write_file', 'delete_file']) {
    const tool = tools.find(t => t.name === name)
    check(tool?.annotations?.readOnlyHint === false && tool?.annotations?.destructiveHint === true && tool?.annotations?.openWorldHint === false, `${name} is marked destructive`, JSON.stringify(tool?.annotations))
    check(tool && !/\u2014/.test(tool.description), `${name} description has no em dash`)
  }

  // Inside: relative, absolute, any case on Windows, either separator.
  const w1 = await call('write_file', { path: 'notes.md', content: 'hello\n' })
  check(!w1.isError && read('notes.md') === 'hello\n' && /created/.test(w1.text), 'write a new file by relative path', w1.text)
  const w2 = await call('write_file', { path: path.join(tracking, 'abs.md'), content: 'abs' })
  check(!w2.isError && read('abs.md') === 'abs', 'write by absolute path', w2.text)
  if (IS_WIN) {
    const w3 = await call('write_file', { path: path.join(tracking, 'CASE.md').toUpperCase(), content: 'case' })
    check(!w3.isError && read('CASE.md') === 'case', 'write by an upper-cased absolute path', w3.text)
    const w4 = await call('write_file', { path: tracking.replaceAll('\\', '/') + '/fwd.md', content: 'fwd' })
    check(!w4.isError && read('fwd.md') === 'fwd', 'write with forward slashes', w4.text)
  }
  const w5 = await call('write_file', { path: 'a/b/c/deep.md', content: 'deep' })
  check(!w5.isError && read('a/b/c/deep.md') === 'deep', 'write creates subfolders', w5.text)
  const w6 = await call('write_file', { path: 'existing.txt', content: 'new' })
  check(!w6.isError && read('existing.txt') === 'new' && /replaced/.test(w6.text), 'overwrite replaces the content', w6.text)
  check(!readdirSync(tracking).some(n => n.endsWith('.tmp')), 'overwrite leaves no temp file', readdirSync(tracking).join(','))
  const w7 = await call('write_file', { path: 'existing.txt', content: '+more', mode: 'append' })
  check(!w7.isError && read('existing.txt') === 'new+more' && /appended/.test(w7.text), 'append adds to the end', w7.text)
  const w8 = await call('write_file', { path: 'log/new.log', content: 'first', mode: 'append' })
  check(!w8.isError && read('log/new.log') === 'first', 'append creates a missing file', w8.text)
  const w9 = await call('write_file', { path: 'existing.txt', content: 'x', mode: 'create_only' })
  check(w9.isError && /already exists/.test(w9.text) && read('existing.txt') === 'new+more', 'create_only never replaces', w9.text)
  const w10 = await call('write_file', { path: 'fresh.md', content: 'fresh', mode: 'create_only' })
  check(!w10.isError && read('fresh.md') === 'fresh', 'create_only creates', w10.text)
  const empty = await call('write_file', { path: 'empty.md', content: '' })
  check(!empty.isError && read('empty.md') === '', 'an empty file can be written', empty.text)

  // read_file (files root above tracking) reads what write_file wrote.
  const back = await call('read_file', { path: 'tracking/notes.md' })
  check(!back.isError && /^\s*1\thello$/m.test(back.text), 'read_file reads a file write_file wrote', back.text)

  // Limits: 1 MB per call, 10 MB for an append's result, no NUL.
  const mb = 1024 * 1024
  const tooBig = await call('write_file', { path: 'big.md', content: 'x'.repeat(mb + 1) })
  check(tooBig.isError && /1 MB/.test(tooBig.text) && !existsSync(path.join(tracking, 'big.md')), 'more than 1 MB in one call is refused', tooBig.text)
  const wide = await call('write_file', { path: 'wide.md', content: 'é'.repeat(mb / 2 + 1) })
  check(wide.isError && /1 MB/.test(wide.text), 'the cap counts UTF-8 bytes, not characters', wide.text)
  const atCap = await call('write_file', { path: 'cap.md', content: 'x'.repeat(mb) })
  check(!atCap.isError, 'exactly 1 MB is accepted', atCap.text)
  put(path.join(tracking, 'grow.log'), 'y'.repeat(10 * mb - 10))
  const over = await call('write_file', { path: 'grow.log', content: 'z'.repeat(11), mode: 'append' })
  check(over.isError && /10 MB/.test(over.text) && statSync(path.join(tracking, 'grow.log')).size === 10 * mb - 10, 'an append past 10 MB is refused', over.text)
  const fits = await call('write_file', { path: 'grow.log', content: 'z'.repeat(10), mode: 'append' })
  check(!fits.isError && statSync(path.join(tracking, 'grow.log')).size === 10 * mb, 'an append up to 10 MB is accepted', fits.text)
  put(path.join(tracking, 'race.log'), 'y'.repeat(10 * mb - 100))
  const racers = await Promise.all([1, 2].map(() => call('write_file', { path: 'race.log', content: 'r'.repeat(60), mode: 'append' })))
  check(racers.filter(r => !r.isError).length === 1 && statSync(path.join(tracking, 'race.log')).size === 10 * mb - 40, 'two concurrent appends cannot both pass the cap', racers.map(r => r.text).join(' | '))
  const nul = await call('write_file', { path: 'nul.md', content: 'a\0b' })
  check(nul.isError && /text/i.test(nul.text) && !existsSync(path.join(tracking, 'nul.md')), 'NUL content is refused', nul.text)

  // Writing onto a folder or the root is refused.
  const ontoDir = await call('write_file', { path: 'folder', content: 'x' })
  check(ontoDir.isError && statSync(path.join(tracking, 'folder')).isDirectory(), 'writing onto a folder is refused', ontoDir.text)
  const ontoRoot = await call('write_file', { path: '.', content: 'x' })
  check(ontoRoot.isError, 'writing onto the tracking folder is refused', ontoRoot.text)
  const underFile = await call('write_file', { path: 'existing.txt/x.md', content: 'x' })
  check(underFile.isError && !leaks(underFile.text, 'existing.txt/x.md'), 'writing under a file is refused', underFile.text)

  // delete_file: one regular file only.
  const d1 = await call('delete_file', { path: 'notes.md' })
  check(!d1.isError && !existsSync(path.join(tracking, 'notes.md')), 'delete a file', d1.text)
  const d2 = await call('delete_file', { path: path.join(tracking, 'a', 'b', 'c', 'deep.md') })
  check(!d2.isError && !existsSync(path.join(tracking, 'a', 'b', 'c', 'deep.md')) && existsSync(path.join(tracking, 'a', 'b', 'c')), 'delete by absolute path keeps the folder', d2.text)
  const dDir = await call('delete_file', { path: 'folder' })
  check(dDir.isError && /folder/.test(dDir.text) && existsSync(path.join(tracking, 'folder', 'keep.txt')), 'deleting a folder is refused', dDir.text)
  for (const p of ['.', '', tracking, 'a/..']) {
    const r = await call('delete_file', { path: p })
    check(r.isError && existsSync(tracking), `deleting the tracking folder is refused: "${p}"`, r.text)
  }
  const dMissing = await call('delete_file', { path: 'nope.md' })
  check(dMissing.isError && /not available/.test(dMissing.text), 'deleting a missing file is a plain error', dMissing.text)

  // Outside the tracking folder, and through links: refused by both tools, saying nothing.
  const rootDrive = IS_WIN ? tracking[0].toUpperCase() : ''
  const otherDrive = IS_WIN ? (rootDrive === 'Q' ? 'R' : 'Q') : ''
  const escapes = [
    '../elsewhere/secret.txt',
    'a/../../elsewhere/secret.txt',
    '../../outside/secret.txt',
    '../tracking-other/secret.txt',
    path.join(outside, 'secret.txt'),
    path.join(elsewhere, 'secret.txt'),
    path.join(sibling, 'secret.txt'),
    path.join(files, 'new.txt'),
    `${tracking}-other\\secret.txt`,
    '\\\\server\\share\\x.txt',
    '//server/share/x.txt',
    '\\/server/share/x.txt',
    `\\\\?\\${path.join(tracking, 'existing.txt')}`,
    `\\\\.\\${path.join(tracking, 'existing.txt')}`,
    `\\\\?\\${path.join(outside, 'secret.txt')}`,
    'jx/secret.txt',
    'jx/missing.txt',
    'jx/newdir/x.txt',
    'jx/dir/keep.txt',
    'jx',
    'ji/in.txt',
    'ji/new.txt',
    'ji',
    'hl.txt',
  ]
  // A backslash separates folders only on Windows; elsewhere it is part of a file name.
  if (IS_WIN) escapes.push('..\\elsewhere\\secret.txt', `${otherDrive}:\\x.txt`, `${otherDrive}:x.txt`, 'existing.txt:stream', `${tracking}-OTHER\\secret.txt`.toUpperCase())
  else escapes.push('/etc/x.txt', '/tmp/x.txt')
  if (fileLinks) escapes.push('fl.txt', 'fli.txt')
  const appendOnly = new Set(['hl.txt'])
  for (const p of escapes) {
    const w = await call('write_file', { path: p, content: TOKEN, mode: appendOnly.has(p) ? 'append' : 'overwrite' })
    check(w.isError && !leaks(w.text, p), `write refuses ${p}`, w.text)
    if (appendOnly.has(p)) continue
    const c = await call('write_file', { path: p, content: TOKEN, mode: 'create_only' })
    check(c.isError && !leaks(c.text, p), `create_only refuses ${p}`, c.text)
    const d = await call('delete_file', { path: p })
    check(d.isError && !leaks(d.text, p), `delete refuses ${p}`, d.text)
  }
  check(read('inner/in.txt') === 'inner\n' && !existsSync(path.join(tracking, 'inner', 'new.txt')), 'nothing was written through the inside junction')

  // A link cannot tell what exists outside: an existing and a missing target behind it answer alike.
  for (const [tool, args] of [['write_file', p => ({ path: p, content: 'x' })], ['delete_file', p => ({ path: p })]]) {
    const there = await call(tool, args('jx/secret.txt'))
    const gone = await call(tool, args('jx/missing.txt'))
    check(there.text.replace('jx/secret.txt', '#') === gone.text.replace('jx/missing.txt', '#'), `${tool} answers the same behind a link whether the target exists`, `${there.text} | ${gone.text}`)
  }

  // Read-only mode refuses both.
  process.env.CLAUDE_REMOTE_MCP_READONLY = '1'
  const roW = await call('write_file', { path: 'ro.md', content: 'x' })
  const roD = await call('delete_file', { path: 'fresh.md' })
  check(roW.isError && /read-only/.test(roW.text) && !existsSync(path.join(tracking, 'ro.md')), 'read-only mode refuses write_file', roW.text)
  check(roD.isError && /read-only/.test(roD.text) && existsSync(path.join(tracking, 'fresh.md')), 'read-only mode refuses delete_file', roD.text)
  delete process.env.CLAUDE_REMOTE_MCP_READONLY

  await new Promise(resolve => setTimeout(resolve, 300))
  const log = readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  const logged = new Set(log.map(e => e.tool))
  check(['write_file', 'write_file.result', 'write_file.error', 'delete_file', 'delete_file.result', 'delete_file.error'].every(t => logged.has(t)), 'calls, results and errors are logged', [...logged].join(', '))
  check(!readFileSync(logFile, 'utf8').includes(TOKEN), 'content is never logged')

  // Child processes: a missing tracking folder, and one given through a junction.
  const runChild = (env, script, ...args) => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, ...args], { env: { ...process.env, ...env }, encoding: 'utf8' })
    return child.status === 0 ? JSON.parse(child.stdout.trim().split('\n').pop()) : { error: child.stderr }
  }
  const trackingJs = JSON.stringify(new URL('../dist/tracking.js', import.meta.url).href)
  const serverJs = JSON.stringify(new URL('../dist/server.js', import.meta.url).href)
  const missingRoot = runChild(
    { TTCC_TRACKING_ROOT: path.join(base, 'no-such-folder') },
    `const s = await import(${serverJs}); s.createServer();
     const t = await import(${trackingJs});
     let out = 'no'; try { await t.writeFile({ path: 'x.md', content: 'x' }) } catch (e) { out = e.message }
     console.log(JSON.stringify({ out }))`,
  )
  check(/tracking folder .* is not available on this machine/.test(missingRoot.out ?? '') && !existsSync(path.join(base, 'no-such-folder')), 'a missing tracking folder is a clear error and the server still builds', JSON.stringify(missingRoot))
  const trackLink = path.join(base, 'track-link')
  symlinkSync(tracking, trackLink, 'junction')
  const viaLink = runChild(
    { TTCC_TRACKING_ROOT: trackLink },
    `const t = await import(${trackingJs});
     const a = await t.writeFile({ path: process.argv[1], content: 'via link' });
     let out = 'no'; try { await t.writeFile({ path: process.argv[2], content: 'x' }) } catch (e) { out = e.message }
     console.log(JSON.stringify({ a: a.text, out }))`,
    path.join(trackLink, 'via.md'),
    path.join(elsewhere, 'x.md'),
  )
  check(/via\.md/.test(viaLink.a ?? '') && read('via.md') === 'via link' && /outside the tracking folder/.test(viaLink.out ?? ''), 'a tracking folder given through a junction works', JSON.stringify(viaLink))
  rmSync(trackLink)

  check(snapshot() === before, 'nothing outside the tracking folder changed')
} finally {
  await client.close()
  rmSync(base, { recursive: true, force: true })
}

console.log(failed === 0 ? `ok - tracking tools (${passed} checks)` : `${failed} failing`)
process.exit(failed === 0 ? 0 : 1)
