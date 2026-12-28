import { spawn } from 'node:child_process'
import { asSaid, managerKey } from './registry.js'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

/**
 * Access to T3 Code threads, for driving them by voice.
 *
 * Writes (start, send) and per-thread reads go through the T3 CLI, which talks
 * to the running T3 server and is the supported way in. The CLI starts Electron
 * on every call and was measured at 13-32 s per call under load, and it has no
 * "list projects" command, so the reads it cannot do inside a voice call's
 * budget (project and thread names to ids, the list across every project, and
 * recent messages) come from T3's own state database, opened read-only.
 *
 * Ids still work without the database. A T3 upgrade that drops or renames a
 * table or column makes name lookup fail with a clear error. A renamed key
 * inside a JSON payload column does not: `settledAt`,
 * `lineage.relationshipToParent` and the message `text` then read as missing,
 * so list would include settled or child threads and show would say there is
 * no reply yet, with no error. Check those keys after a T3 upgrade.
 *
 * The CLI cannot settle, stop or steer a thread. Those go through T3's own MCP endpoint, the way the
 * CLI itself sends messages: see `openT3Mcp`, `settleThread`, `stopThread` and `steerThread`.
 *
 *   T3_CLI        the CLI to run (default ~/.t3/bin/t3.cmd on Windows)
 *   T3CODE_HOME   T3's data directory (default ~/.t3)
 *   T3_STATE_DB   the state database (default <T3CODE_HOME>/userdata/statev2.sqlite)
 *   T3_ORIGIN     the running T3 server (default: `origin` in <T3CODE_HOME>/userdata/server-runtime.json)
 */

export function t3Cli(): string {
  return process.env.T3_CLI ?? path.join(os.homedir(), '.t3', 'bin', process.platform === 'win32' ? 't3.cmd' : 't3')
}

function t3Home(): string {
  return process.env.T3CODE_HOME ?? path.join(os.homedir(), '.t3')
}

export function t3StateDb(): string {
  if (process.env.T3_STATE_DB) return process.env.T3_STATE_DB
  return path.join(t3Home(), 'userdata', 'statev2.sqlite')
}

/** The running T3 server's address, as the CLI finds it. */
export function t3Origin(): string {
  if (process.env.T3_ORIGIN) return process.env.T3_ORIGIN.replace(/\/+$/, '')
  let origin: unknown
  try {
    origin = (JSON.parse(readFileSync(path.join(t3Home(), 'userdata', 'server-runtime.json'), 'utf8')) as { origin?: unknown }).origin
  } catch {
    origin = undefined
  }
  if (typeof origin !== 'string' || !/^https?:\/\//.test(origin)) {
    throw new Error('T3 Code does not seem to be running (it has not written its server address), so nothing was changed.')
  }
  return origin.replace(/\/+$/, '')
}

/**
 * Characters that can escape a double-quoted token on a cmd.exe command line,
 * or break it. A `.cmd` file cannot be spawned without cmd.exe, so every
 * argument is checked against this before it is placed on one. The message,
 * which is free text, never goes on the command line at all: it is sent on
 * stdin and the CLI is given `-`.
 */
const CMD_UNSAFE = /["%^&|<>!\u0000-\u001f\u007f]/

/**
 * Ids, branch names, provider and model slugs. The first character is a letter
 * or digit, so no value can be read by the CLI as a flag.
 */
const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9:._/@=-]*$/

export function checkId(value: string, what: string): string {
  if (!ID_SHAPE.test(value)) throw new Error(`That ${what} has characters T3 does not use in one: ${JSON.stringify(value)}.`)
  return value
}

/**
 * A thread title, made safe to pass as one quoted argument. A trailing
 * backslash would escape the closing quote, so trailing backslashes go.
 */
export function safeTitle(title: string): string {
  return title
    .replace(new RegExp(CMD_UNSAFE.source, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/[\s\\]+$/, '')
}

/** Chromium's crashpad prints a harmless error line on every CLI start. */
const NOISE = /^\[\d{4}\/\d{6}\.\d+:[A-Z]+:/

function meaningfulLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !NOISE.test(line))
}

export interface CliResult {
  stdout: string
  ms: number
  /** Still running when the wait ran out; its outcome goes to `onLate`. */
  timedOut?: boolean
}

export type LateOutcome = { ok: true; stdout: string; ms: number } | { ok: false; error: string; ms: number }

/** A detached CLI run that never ends is killed after this long. */
const DETACHED_LIMIT_MS = 5 * 60_000

/**
 * Lower cap on how long one CLI call may hold a tool call, for tests. The
 * real limit is what is left of the voice call's ceiling.
 */
export function cliWaitCap(): number {
  const configured = Number(process.env.T3_CLI_TIMEOUT_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : Infinity
}

/**
 * Run the T3 CLI with `args`, feeding `stdin` if given. Rejects on a nonzero
 * exit with the CLI's own message.
 *
 * After `timeoutMs` a read is killed and rejected. A write is left to finish
 * (pass `onLate`): killing it could cut it off halfway with no way to tell
 * whether it landed. The promise then resolves with `timedOut`, and `onLate`
 * gets the real outcome when the CLI exits.
 */
export function runCli(
  args: string[],
  options: { stdin?: string; timeoutMs: number; onLate?: (outcome: LateOutcome) => void },
): Promise<CliResult> {
  const cli = t3Cli()
  for (const arg of [cli, ...args]) {
    if (CMD_UNSAFE.test(arg)) throw new Error(`Refusing to pass ${JSON.stringify(arg)} to the T3 CLI: it holds a shell character.`)
  }
  const startedAt = Date.now()
  const windows = process.platform === 'win32'
  const child = windows
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"${[cli, ...args].map(arg => `"${arg}"`).join(' ')}"`], {
        windowsVerbatimArguments: true,
        windowsHide: true,
      })
    : spawn(cli, args, { windowsHide: true })

  const kill = () => {
    if (windows && child.pid !== undefined) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {})
    } else {
      child.kill('SIGKILL')
    }
  }

  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let finished = false
    let detached = false
    let hardStop: NodeJS.Timeout | undefined
    child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk))

    const timer = setTimeout(() => {
      if (finished) return
      finished = true
      if (options.onLate) {
        detached = true
        hardStop = setTimeout(kill, DETACHED_LIMIT_MS)
        hardStop.unref()
        resolve({ stdout, ms: Date.now() - startedAt, timedOut: true })
        return
      }
      kill()
      reject(new Error(`T3 did not answer within ${Math.round(options.timeoutMs / 1000)} seconds.`))
    }, options.timeoutMs)

    const late = (outcome: LateOutcome) => {
      if (hardStop) clearTimeout(hardStop)
      try {
        options.onLate?.(outcome)
      } catch {
        // Reporting a late outcome must never throw into the event loop.
      }
    }

    child.on('error', err => {
      const message = `Could not run the T3 CLI (${cli}): ${err.message}`
      if (detached) return late({ ok: false, error: message, ms: Date.now() - startedAt })
      if (finished) return
      finished = true
      clearTimeout(timer)
      reject(new Error(message))
    })
    child.on('close', code => {
      const ms = Date.now() - startedAt
      const said = code === 0 ? '' : `T3 said: ${meaningfulLines(`${stdout}\n${stderr}`)[0] ?? `exit code ${code}`}`
      if (detached) {
        detached = false
        return late(code === 0 ? { ok: true, stdout, ms } : { ok: false, error: said, ms })
      }
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, ms })
      else reject(new Error(said))
    })

    child.stdin.on('error', () => {})
    child.stdin.end(options.stdin ?? '')
  })
}

/** The JSON value a `--json` command printed, skipping any noise before it. */
export function parseJson(stdout: string): unknown {
  const lines = meaningfulLines(stdout)
  const body = lines.join('\n')
  try {
    return JSON.parse(body)
  } catch {
    // Fall through: something else was printed around the JSON.
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.startsWith('{') && !line.startsWith('[')) continue
    try {
      return JSON.parse(lines.slice(i).join('\n'))
    } catch {
      try {
        return JSON.parse(line)
      } catch {
        // Keep looking further up.
      }
    }
  }
  throw new Error(`T3 answered with something that is not JSON: ${body.slice(0, 200)}`)
}

// ---------------------------------------------------------------------------
// Read-only lookups in T3's state database.

export interface T3Project {
  id: string
  title: string
  root: string
}

export interface T3Thread {
  id: string
  projectId: string
  projectTitle: string
  title: string
  /** Status of the latest run, or undefined for a thread that never ran. */
  status: string | undefined
  /** Questions or approvals the thread is waiting on the user for. */
  pendingRequests: number
  updatedAt: string
}

type Row = Record<string, unknown>

async function withDb<T>(use: (query: (sql: string, ...params: (string | number)[]) => Row[]) => T): Promise<T> {
  const file = t3StateDb()
  let sqlite: typeof import('node:sqlite')
  try {
    sqlite = await import('node:sqlite')
  } catch {
    throw new Error('This Node has no built-in SQLite (node:sqlite), so T3 names cannot be looked up. Use ids.')
  }
  let db: InstanceType<typeof sqlite.DatabaseSync>
  try {
    db = new sqlite.DatabaseSync(file, { readOnly: true })
  } catch (err) {
    throw new Error(`Could not open T3's state database at ${file}: ${err instanceof Error ? err.message : err}`)
  }
  try {
    return use((sql, ...params) => db.prepare(sql).all(...params) as Row[])
  } catch (err) {
    throw new Error(`Could not read T3's state database at ${file}: ${err instanceof Error ? err.message : err}`)
  } finally {
    db.close()
  }
}

/**
 * The thread ids in an allow-list file: one per line, `#` starts a comment.
 * Throws when it cannot be read.
 */
export function listedThreadIds(file: string): Set<string> {
  return new Set(
    readFileSync(file, 'utf8')
      .split('\n')
      .map(line => line.replace(/(^|\s)#.*/, '').trim())
      .filter(Boolean),
  )
}

/** The T3 thread a Claude Code session belongs to, by the session's own id. */
export function threadIdsForSession(sessionId: string): Promise<string[]> {
  return withDb(query =>
    query(
      'select thread_id as id from orchestration_v2_projection_provider_threads ' +
        "where json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?",
      sessionId,
    ).map(row => String(row.id)),
  )
}

export function listProjects(): Promise<T3Project[]> {
  return withDb(query =>
    query(
      'select project_id as id, title, workspace_root as root from projection_projects ' +
        'where deleted_at is null and archived_at is null order by title',
    ).map(row => ({ id: String(row.id), title: String(row.title ?? ''), root: String(row.root ?? '') })),
  )
}

const THREAD_COLUMNS =
  'select t.thread_id as id, t.project_id as projectId, p.title as projectTitle, t.title as title, ' +
  't.updated_at as updatedAt, ' +
  '(select r.status from orchestration_v2_projection_runs r where r.thread_id = t.thread_id ' +
  'order by r.ordinal desc limit 1) as status, ' +
  "(select count(*) from orchestration_v2_projection_runtime_requests q where q.thread_id = t.thread_id and q.status = 'pending') as pending " +
  'from orchestration_v2_projection_threads t ' +
  'left join projection_projects p on p.project_id = t.project_id '

function toThread(row: Row): T3Thread {
  return {
    id: String(row.id),
    projectId: String(row.projectId),
    projectTitle: String(row.projectTitle ?? ''),
    title: String(row.title ?? ''),
    status: row.status === null || row.status === undefined ? undefined : String(row.status),
    pendingRequests: Number(row.pending ?? 0),
    updatedAt: String(row.updatedAt ?? ''),
  }
}

/**
 * Open top-level threads, newest first: not archived, deleted or settled, and
 * not a subagent or delegate child of another thread.
 */
export function listThreads(projectId?: string): Promise<T3Thread[]> {
  return withDb(query =>
    query(
      THREAD_COLUMNS +
        'where t.deleted_at is null and t.archived_at is null ' +
        "and json_extract(t.payload_json, '$.settledAt') is null " +
        "and json_extract(t.payload_json, '$.lineage.relationshipToParent') is null " +
        (projectId ? 'and t.project_id = ? ' : '') +
        'order by t.updated_at desc',
      ...(projectId ? [projectId] : []),
    ).map(toThread),
  )
}

/** One thread by id, whatever its state. Undefined when the database does not know it or cannot be read. */
export async function threadById(id: string): Promise<T3Thread | undefined> {
  try {
    const rows = await withDb(query => query(`${THREAD_COLUMNS}where t.thread_id = ?`, id))
    return rows[0] ? toThread(rows[0]) : undefined
  } catch {
    return undefined
  }
}

export interface T3Message {
  role: string
  text: string
  at?: string
  runId?: string
}

/**
 * Whether a run has completed since the thread last wrote anything readable.
 * Its last written reply is then old news, such as a long-past limit notice.
 */
export async function workedSinceReply(threadId: string, replies: T3Message[]): Promise<boolean> {
  const last = [...replies].reverse().find(isWrittenReply)
  if (!last?.at) return false
  return withDb(
    query =>
      query(
        'select 1 from orchestration_v2_projection_runs ' +
          "where thread_id = ? and status = 'completed' and requested_at > ? limit 1",
        threadId,
        last.at as string,
      ).length > 0,
  ).catch(() => false)
}

/** An agent message with words in it: a turn that ends in a lone full stop has not replied. */
export const isWrittenReply = (message: { role?: string; text?: string }) =>
  message.role === 'assistant' && /[\p{L}\p{N}]/u.test(message.text ?? '')

/** Why the thread's latest run failed, when T3 recorded it. */
export async function readRunError(threadId: string): Promise<string | undefined> {
  return withDb(query => {
    const rows = query(
      "select json_extract(payload_json, '$.failure.message') as message from orchestration_v2_projection_turn_items " +
        "where thread_id = ? and json_extract(payload_json, '$.type') = 'error' and json_extract(payload_json, '$.runId') = " +
        '(select run_id from orchestration_v2_projection_runs where thread_id = ? order by ordinal desc limit 1) ' +
        'order by rowid desc limit 1',
      threadId,
      threadId,
    )
    return typeof rows[0]?.message === 'string' ? rows[0].message : undefined
  }).catch(() => undefined)
}

/**
 * The last `limit` messages of a thread, oldest first, as the thread shows
 * them: the user's messages and the agent's replies, without its thinking.
 */
export function readMessages(threadId: string, limit: number): Promise<T3Message[]> {
  return withDb(query =>
    query(
      'select role, created_at as at, payload_json as payload from orchestration_v2_projection_messages ' +
        "where thread_id = ? and instr(coalesce(json_extract(payload_json, '$.id'), ''), '%3Athinking%3A') = 0 " +
        'order by created_at desc limit ?',
      threadId,
      limit,
    )
      .map(row => {
        let text = ''
        let runId: string | undefined
        try {
          const payload = JSON.parse(String(row.payload ?? '{}')) as { text?: unknown; runId?: unknown }
          text = typeof payload.text === 'string' ? payload.text : ''
          if (typeof payload.runId === 'string') runId = payload.runId
        } catch {
          // A payload this relay cannot read is skipped, not guessed at.
        }
        return { role: String(row.role ?? ''), text, at: String(row.at ?? ''), ...(runId ? { runId } : {}) }
      })
      .filter(message => message.text.trim().length > 0)
      .reverse(),
  )
}

/** Every written reply of one turn, however many there are. */
export function readRunReplies(threadId: string, runId: string): Promise<T3Message[]> {
  return withDb(query =>
    query(
      "select json_extract(payload_json, '$.text') as text from orchestration_v2_projection_messages " +
        "where thread_id = ? and role = 'assistant' and json_extract(payload_json, '$.runId') = ? " +
        "and instr(coalesce(json_extract(payload_json, '$.id'), ''), '%3Athinking%3A') = 0 order by created_at",
      threadId,
      runId,
    )
      .map(row => ({ role: 'assistant', text: String(row.text ?? ''), runId }))
      .filter(isWrittenReply),
  )
}

/** When the thread was last sent a message. */
export function lastAskedAt(threadId: string): Promise<string | undefined> {
  return withDb(query => {
    const rows = query(
      "select created_at as at from orchestration_v2_projection_messages where thread_id = ? and role = 'user' " +
        'order by created_at desc limit 1',
      threadId,
    )
    return typeof rows[0]?.at === 'string' ? rows[0].at : undefined
  })
}

export interface ThreadSince {
  messages: { role: string; text: string; at: string; runId?: string }[]
  runs: { id: string; status: string; requestedAt: string }[]
  /** Questions or approvals the thread is waiting on the user for. */
  pending: number
}

/** Everything a thread has written and been sent since `from`, with where its runs stand. */
export function readThreadSince(threadId: string, from: string): Promise<ThreadSince> {
  return withDb(query => ({
    messages: query(
      'select role, created_at as at, payload_json as payload from orchestration_v2_projection_messages ' +
        "where thread_id = ? and created_at >= ? and instr(coalesce(json_extract(payload_json, '$.id'), ''), '%3Athinking%3A') = 0 " +
        'order by created_at',
      threadId,
      from,
    ).map(row => {
      let payload: { text?: unknown; runId?: unknown } = {}
      try {
        payload = JSON.parse(String(row.payload ?? '{}')) as typeof payload
      } catch {
        // A payload this relay cannot read is skipped, not guessed at.
      }
      return {
        role: String(row.role ?? ''),
        text: typeof payload.text === 'string' ? payload.text : '',
        at: String(row.at ?? ''),
        ...(typeof payload.runId === 'string' ? { runId: payload.runId } : {}),
      }
    }),
    runs: query(
      'select run_id as id, status, requested_at as at from orchestration_v2_projection_runs where thread_id = ? order by ordinal',
      threadId,
    ).map(row => ({ id: String(row.id), status: String(row.status ?? ''), requestedAt: String(row.at ?? '') })),
    pending: query(
      "select 1 from orchestration_v2_projection_runtime_requests where thread_id = ? and status = 'pending'",
      threadId,
    ).length,
  }))
}

// ---------------------------------------------------------------------------
// Names to ids. A voice user says names, never ids.

const normalise = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

const words = (value: string) => (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).sort().join(' ')

/** Exact match, then the same words in any order, then a unique prefix, then a unique substring. */
export function pick<T>(items: T[], ref: string, keys: (item: T) => string[]): { match?: T; candidates: T[] } {
  const wanted = normalise(ref)
  if (!wanted) return { candidates: [] }
  const spoken = managerKey(ref)
  const tests = [
    (_: string, raw: string) => raw.toLowerCase() === ref.trim().toLowerCase(),
    // Two threads that sound alike are both named back, never silently chosen.
    (_: string, raw: string) => spoken !== undefined && managerKey(raw) === spoken,
    (key: string) => key === wanted,
    (key: string) => asSaid(key) === asSaid(wanted),
    (_: string, raw: string) => words(raw) === words(ref),
    // As written first, so "Ollie V2" still starts "Ollie V2 Review"; then as heard.
    (key: string) => key.startsWith(wanted),
    (key: string) => asSaid(key).startsWith(asSaid(wanted)),
    (key: string) => key.includes(wanted),
    (key: string) => asSaid(key).includes(asSaid(wanted)),
  ]
  for (const test of tests) {
    const hits = items.filter(item => keys(item).some(key => test(normalise(key), key)))
    if (hits.length === 1) return { match: hits[0], candidates: hits }
    if (hits.length > 1) return { candidates: hits }
  }
  // "master thread" and "the master orchestrator" are said with filler words.
  const bare = ref.replace(/^\s*the\s+|\s+thread\s*$/gi, '')
  return bare !== ref && bare.trim() ? pick(items, bare, keys) : { candidates: [] }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function names(values: string[], cap = 10): string {
  const shown = values.slice(0, cap).map(v => `"${v}"`).join(', ')
  return values.length > cap ? `${shown} and ${values.length - cap} more` : shown
}

export async function resolveProject(ref: string): Promise<T3Project> {
  const projects = await listProjects()
  if (UUID.test(ref)) {
    const byId = projects.find(p => p.id.toLowerCase() === ref.toLowerCase())
    if (byId) return byId
  }
  const { match, candidates } = pick(projects, ref, p => [p.title, path.basename(p.root)])
  if (match) return match
  if (candidates.length > 1) {
    throw new Error(`"${ref}" matches several projects: ${names(candidates.map(p => p.title))}. Say which one.`)
  }
  throw new Error(`No T3 project is called "${ref}". Projects: ${names(projects.map(p => p.title))}.`)
}

export interface ResolvedThread {
  id: string
  /** The best name available for speaking; "the thread" when none is known. */
  title: string
  status: string | undefined
  /** The database's record of it; undefined when the database does not know the id. */
  known?: T3Thread
}

/** A T3 thread id: a UUID, or `prefix:token` with no whitespace. */
const isIdShaped = (ref: string) => UUID.test(ref) || (/^[^:\s]+:\S+$/.test(ref) && ID_SHAPE.test(ref))

/**
 * A thread by title or id. Titles come first: a reference is taken as an id
 * only when it is shaped like one and no open thread has it as its title, so
 * "Fix: login bug" and "bug:login" are found by name. An id goes to the CLI as
 * is, without a database match, so ids keep working whatever happens to the
 * database.
 */
/**
 * Refuse a spoken manager name that two open threads answer to. Asked before a
 * send to a session, where only the awake one would otherwise be found.
 */
export async function assertOneManager(ref: string): Promise<void> {
  const key = managerKey(ref)
  if (!key) return
  const threads = await listThreads().catch(() => [])
  if (threads.some(t => t.title.toLowerCase() === ref.trim().toLowerCase())) return
  const hits = threads.filter(t => managerKey(t.title) === key)
  if (hits.length > 1) {
    throw new Error(`Nothing was sent: "${ref}" matches several threads: ${names(hits.map(t => t.title))}. Say which one.`)
  }
}

export async function resolveThread(ref: string, projectId?: string): Promise<ResolvedThread> {
  const trimmed = ref.trim()
  const idShaped = isIdShaped(trimmed)
  let threads: T3Thread[]
  try {
    threads = await listThreads(projectId)
  } catch (err) {
    if (!idShaped) throw err
    threads = []
  }
  if (idShaped && !threads.some(t => normalise(t.title) === normalise(trimmed))) {
    const id = checkId(trimmed, 'thread id')
    const known = await threadById(id)
    return { id, title: known?.title || 'the thread', status: known?.status, known }
  }
  const { match, candidates } = pick(threads, trimmed, t => [t.title])
  if (match) return { id: checkId(match.id, 'thread id'), title: match.title, status: match.status, known: match }
  if (candidates.length > 1) {
    throw new Error(
      `"${ref}" matches several threads: ${names(candidates.map(t => `${t.title}" in "${t.projectTitle}`))}. Say which one.`,
    )
  }
  const managers = projectId ? [] : await managersOfProject(trimmed, threads)
  if (managers.length === 1) {
    const only = managers[0]!
    return { id: checkId(only.id, 'thread id'), title: only.title, status: only.status, known: only }
  }
  if (managers.length > 1) {
    throw new Error(`"${ref}" matches several threads: ${names(managers.map(t => t.title))}. Say which one.`)
  }
  throw new Error(`No open T3 thread is called "${ref}"${projectId ? ' in that project' : ''}.`)
}

/**
 * "Map my lot manager" when its title is "Manager - MML": the manager threads
 * of the project whose name or folder is the rest of what was said. The listed
 * managers count whatever they are titled; without one, a title saying so does.
 */
async function managersOfProject(ref: string, threads: T3Thread[]): Promise<T3Thread[]> {
  const key = managerKey(ref)
  if (!key) return []
  const projects = (await listProjects()).filter(p => [p.title, path.basename(p.root)].some(n => asSaid(normalise(n)) === key))
  const inProject = threads.filter(t => projects.some(p => p.id === t.projectId))
  const file = process.env.CLAUDE_REMOTE_MCP_ALLOW_THREADS_FILE
  let ids = new Set<string>()
  try {
    if (file) ids = listedThreadIds(file)
  } catch {
    // No list to go by: titles decide.
  }
  const listed = inProject.filter(t => ids.has(t.id))
  return listed.length > 0 ? listed : inProject.filter(t => /\bmanager\b/i.test(t.title))
}

// ---------------------------------------------------------------------------
// Settling, stopping and steering, through T3's MCP endpoint.
//
// The CLI (v0.1.15) has no command to settle or stop, and its `thread send`
// has no steer option. T3's own MCP tools do them: `t3_thread_organize`
// (action "settle") settles, `t3_thread_interrupt` stops a running turn and
// `t3_thread_send` (mode "steer") puts a message into one, on the running
// server's `/mcp`, which the CLI itself uses for `thread send`. That endpoint takes only
// MCP client credentials. One minted with `auth session issue --subject
// mcp-client` is capped at approval-required, and T3 refuses it on a
// full-access thread (runtime_mode_escalation_denied). So each call gets a
// full-access credential through T3's OAuth flow for MCP clients, approved by
// a two-minute owner session from the CLI, and revokes it afterwards. T3 gives
// that credential 30 days, so the revoke is what keeps it from outliving the
// call. These payload shapes are T3 internals: check them after a T3 upgrade.

const REDIRECT_URI = 'http://127.0.0.1/talk-to-claude-code/callback'

/** The OAuth client registered with each T3 server, by origin. A public client id, not a credential. */
const clientIds = new Map<string, string>()

export type SettleOutcome = 'settled' | 'pending' | 'busy' | 'waiting' | 'already' | 'archived'

export interface SettleResult {
  outcome: SettleOutcome
  /** The title T3 gave, when it was read. */
  title?: string
  status?: string
  /** What keeps a busy thread from being settled, when T3 refused and said. */
  why?: string
  /** Set when the credential could not be revoked. */
  revokeError?: string
}

interface LiveThread {
  title?: string
  status?: string
  activeRunId?: string | null
  pendingRequestCount?: number
  archived?: boolean
  settled?: boolean
}

function t3Message(body: string): string {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    const said = parsed.message ?? parsed.error_description ?? parsed.error
    if (typeof said === 'string' && said) return said
  } catch {
    // Not JSON: use the text.
  }
  return body.trim().slice(0, 200) || 'no reason given'
}

async function post(
  url: string,
  body: { json?: unknown; form?: Record<string, string> },
  bearer: string | undefined,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    'content-type': body.form ? 'application/x-www-form-urlencoded' : 'application/json',
  }
  if (bearer) headers.authorization = `Bearer ${bearer}`
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: body.form ? new URLSearchParams(body.form).toString() : JSON.stringify(body.json),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw new Error(`Could not reach T3 Code at ${new URL(url).origin}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const text = await res.text()
  if (!res.ok) throw new Error(`T3 refused ${new URL(url).pathname} (${res.status}): ${t3Message(text)}`)
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return {}
  }
}

/** A full-access MCP client credential for `origin`, approved by the `approver` session. */
async function mcpCredential(origin: string, approver: string, left: () => number): Promise<string> {
  let clientId = clientIds.get(origin)
  if (!clientId) {
    const registered = await post(
      `${origin}/oauth/mcp/register`,
      { json: { client_name: 'talk-to-claude-code', redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' } },
      undefined,
      left(),
    )
    if (typeof registered.client_id !== 'string') throw new Error('T3 did not register this relay as an MCP client.')
    clientId = registered.client_id
  }
  const verifier = randomBytes(32).toString('base64url')
  const authorization = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: randomBytes(8).toString('hex'),
    resource: `${origin}/mcp`,
  }
  let approval: Record<string, unknown>
  try {
    approval = await post(`${origin}/oauth/mcp/approval`, { json: authorization }, approver, left())
  } catch (err) {
    clientIds.delete(origin) // A restarted T3 may not know the client any more; register afresh next time.
    throw err
  }
  clientIds.set(origin, clientId)
  const decision = await post(
    `${origin}/oauth/mcp/decision`,
    { json: { authorization, decision: { _tag: 'browser-session', access: 'full-access', csrfToken: approval.csrfToken } } },
    approver,
    left(),
  )
  const code = typeof decision.redirectTo === 'string' ? new URL(decision.redirectTo).searchParams.get('code') : null
  if (!code) throw new Error('T3 did not approve the one-time sign-in.')
  const token = await post(
    `${origin}/oauth/mcp/token`,
    {
      form: {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${origin}/mcp`,
      },
    },
    undefined,
    left(),
  )
  if (typeof token.access_token !== 'string' || !token.access_token) throw new Error('T3 issued no one-time credential.')
  return token.access_token
}

/** A failure one of T3's MCP tools reported, with T3's own code for it when it gave one. */
class T3Refusal extends Error {
  readonly code: string | undefined
  constructor(body: string) {
    super(`T3 said: ${t3Message(body)}`)
    let code: unknown
    try {
      code = (JSON.parse(body) as { code?: unknown } | null)?.code
    } catch {
      // Not JSON: no code.
    }
    this.code = typeof code === 'string' ? code : undefined
  }
}

/** Call one of T3's MCP tools; a `T3Refusal` with T3's own message when it fails. */
async function callT3(client: Client, name: string, args: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs })
  const content = Array.isArray(res.content) ? (res.content as { type?: string; text?: string }[]) : []
  const text = content.find(c => c.type === 'text')?.text ?? ''
  if (res.isError) throw new T3Refusal(text)
  if (res.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent as Record<string, unknown>
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return {}
  }
}

interface T3Mcp {
  client: Client
  /** What is left of the call's budget, never less than 1 s. */
  left: () => number
  /** Close the connection and revoke the credential; the revoke error when it failed twice. */
  release: () => Promise<string | undefined>
}

/** What a T3 write did, for "so nothing was ...". */
const PAST = { settle: 'settled', stop: 'stopped', steer: 'steered' }

/**
 * A connection to T3's MCP endpoint with a one-time full-access credential:
 * a two-minute owner session from the CLI approves it. The caller must call
 * `release` once done, which revokes the credential; a revoke that fails
 * twice goes to `onRevokeError`.
 */
async function openT3Mcp(
  purpose: keyof typeof PAST,
  options: { timeoutMs: number; onRevokeError: (error: string) => void },
): Promise<T3Mcp> {
  const deadline = Date.now() + options.timeoutMs
  const left = () => Math.max(1_000, deadline - Date.now())
  const origin = t3Origin()
  const { stdout } = await runCli(
    ['auth', 'session', 'issue', '--ttl', '2m', '--label', `talk-to-claude-code ${purpose}`, '--json'],
    { timeoutMs: options.timeoutMs },
  )
  const approver = (parseJson(stdout) as { token?: unknown }).token
  if (typeof approver !== 'string' || !approver) throw new Error(`T3 issued no session, so nothing was ${PAST[purpose]}.`)
  const credential = await mcpCredential(origin, approver, left)

  const client = new Client({ name: 'talk-to-claude-code', version: '1.0.0' })
  const release = async (): Promise<string | undefined> => {
    await client.close().catch(() => {})
    let error: string | undefined
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await post(`${origin}/oauth/mcp/revoke`, { form: { token: credential } }, undefined, 5_000)
        return undefined
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
    }
    try {
      options.onRevokeError(error!)
    } catch {
      // Reporting must never throw over the call's own outcome.
    }
    return error
  }
  // The SDK's own timeout covers only `initialize`, not the notification it
  // sends next, so the whole connect is timed here. `release` closes the
  // client, which ends an abandoned connect.
  let timer: NodeJS.Timeout | undefined
  try {
    const timeoutMs = left()
    await Promise.race([
      client.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${credential}` } },
        }),
        { timeout: timeoutMs },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('T3 did not finish connecting in time.')), timeoutMs)
      }),
    ])
  } catch (err) {
    await release()
    throw err
  } finally {
    clearTimeout(timer)
  }
  return { client, left, release }
}

/**
 * Wait for a T3 write already sent, for what is left of the call's budget.
 * One still running then is left to finish, like a CLI write: the result is
 * `late`, the connection is released once the write ends, and `onLate` gets
 * the real outcome, with T3's reply if it worked. The caller must not release
 * a late connection itself.
 */
async function withinBudget<T>(
  write: Promise<T>,
  t3: T3Mcp,
  onLate: (outcome: LateOutcome, value?: T) => void,
): Promise<{ late: true } | { late: false; value: T }> {
  const startedAt = Date.now()
  let timer: NodeJS.Timeout | undefined
  const budget = new Promise<{ late: true }>(resolve => (timer = setTimeout(() => resolve({ late: true }), t3.left())))
  const first = await Promise.race([write.then(value => ({ late: false as const, value })), budget]).finally(() => clearTimeout(timer))
  if (first.late) {
    const finish = async (outcome: LateOutcome, value?: T) => {
      await t3.release()
      try {
        onLate(outcome, value)
      } catch {
        // Reporting a late outcome must never throw into the event loop.
      }
    }
    void write.then(
      value => finish({ ok: true, stdout: '', ms: Date.now() - startedAt }, value),
      (err: unknown) => finish({ ok: false, error: err instanceof Error ? err.message : String(err), ms: Date.now() - startedAt }),
    )
  }
  return first
}

/** A thread's live state from T3, or undefined when T3 reports no thread record. */
async function readLive(t3: T3Mcp, threadId: string): Promise<LiveThread | undefined> {
  const read = await callT3(t3.client, 't3_thread_read', { threadId, limit: 1 }, t3.left())
  return read.thread && typeof read.thread === 'object' ? (read.thread as LiveThread) : undefined
}

const titleOf = (thread: LiveThread) => (typeof thread.title === 'string' && thread.title ? thread.title : undefined)

/** T3 shows a run going: an active run, or a busy or starting status. */
const hasRun = (thread: LiveThread) => Boolean(thread.activeRunId) || isBusy(thread.status) || thread.status === 'starting'

/**
 * T3's own refusals to settle, which it words as "Thread <id> <reason>": the
 * reason is matched so the id is never read out.
 */
function settleRefusal(err: unknown): Pick<SettleResult, 'outcome' | 'why'> | undefined {
  if (!(err instanceof T3Refusal)) return undefined
  if (/is waiting on an approval or question/.test(err.message)) return { outcome: 'waiting' }
  if (/is still running\. Stop it/.test(err.message)) return { outcome: 'busy' }
  if (/has a queued message/.test(err.message)) return { outcome: 'busy', why: 'has a queued message' }
  if (/is still running background/.test(err.message)) return { outcome: 'busy', why: 'is still running background work' }
  return undefined
}

/**
 * Settle one thread in T3, unless T3 says it is working or waiting on the
 * user. Its live state is read on the same connection just before settling:
 * T3 has no conditional form of the organize call, so that gap is the only window.
 *
 * After `timeoutMs` a settle already sent is left to finish, like a CLI
 * write: the result is `pending` and `onLate` gets the real outcome. The
 * credential is revoked once the settle finishes; a revoke that fails twice
 * goes to `onRevokeError` and into the result.
 */
export async function settleThread(
  threadId: string,
  options: { timeoutMs: number; onLate: (outcome: LateOutcome) => void; onRevokeError: (error: string) => void },
): Promise<SettleResult> {
  const t3 = await openT3Mcp('settle', options)
  let detached = false
  let result: SettleResult | undefined
  try {
    const thread = await readLive(t3, threadId)
    if (!thread) throw new Error("T3 did not report the thread's state, so nothing was settled.")
    const title = titleOf(thread)
    if (thread.archived) {
      result = { outcome: 'archived', title }
    } else if ((thread.pendingRequestCount ?? 0) > 0) {
      result = { outcome: 'waiting', title }
    } else if (hasRun(thread)) {
      result = { outcome: 'busy', title, status: thread.status }
    } else if (thread.settled) {
      result = { outcome: 'already', title }
    } else {
      const settling = callT3(t3.client, 't3_thread_organize', { threadId, action: 'settle' }, DETACHED_LIMIT_MS)
      try {
        detached = (await withinBudget(settling, t3, outcome => options.onLate(outcome))).late
        result = { outcome: detached ? 'pending' : 'settled', title }
      } catch (err) {
        const refusal = settleRefusal(err)
        if (!refusal) throw err
        result = { ...refusal, title }
      }
    }
  } finally {
    if (!detached) {
      const revokeError = await t3.release()
      if (revokeError && result) result = { ...result, revokeError }
    }
  }
  return result!
}

export type StopOutcome = 'idle' | 'stopped' | 'stopping'

export interface StopResult {
  outcome: StopOutcome
  /** The title T3 gave, when it was read. */
  title?: string
  /** It was waiting on an answer from the user when it was stopped. */
  wasWaiting?: boolean
  /** Set when the credential could not be revoked. */
  revokeError?: string
}

/** How long a stop waits for T3 to show the run has ended. */
const STOP_CONFIRM_MS = 5_000

/**
 * Interrupt a thread's running turn in T3, through T3's own
 * `t3_thread_interrupt`. A thread T3 shows idle or settled is left alone
 * (`idle`). After the interrupt its state is read again until no run is
 * going (`stopped`) or the confirm window ends (`stopping`); a confirming
 * read that fails after the interrupt was accepted also gives `stopping`,
 * since the interrupt was sent. The credential is always revoked.
 */
export async function stopThread(
  threadId: string,
  options: { timeoutMs: number; onRevokeError: (error: string) => void },
): Promise<StopResult> {
  const t3 = await openT3Mcp('stop', options)
  let result: StopResult | undefined
  try {
    const thread = await readLive(t3, threadId)
    if (!thread) throw new Error("T3 did not report the thread's state, so nothing was stopped.")
    const title = titleOf(thread)
    const wasWaiting = (thread.pendingRequestCount ?? 0) > 0
    if (thread.archived || (!hasRun(thread) && !wasWaiting)) {
      result = { outcome: 'idle', title }
    } else {
      await callT3(t3.client, 't3_thread_interrupt', { threadId, reason: 'Stopped by voice through talk-to-claude-code.' }, t3.left())
      const until = Date.now() + Math.min(STOP_CONFIRM_MS, t3.left())
      let stopped = false
      while (!stopped) {
        let after: LiveThread | undefined
        try {
          after = await readLive(t3, threadId)
        } catch {
          after = undefined
        }
        if (!after) break
        stopped = !hasRun(after) && (after.pendingRequestCount ?? 0) === 0
        if (stopped || Date.now() + 500 > until) break
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      result = { outcome: stopped ? 'stopped' : 'stopping', title, wasWaiting }
    }
  } finally {
    const revokeError = await t3.release()
    if (revokeError && result) result = { ...result, revokeError }
  }
  return result!
}

export type SteerOutcome = 'idle' | 'waiting' | 'no_turn' | 'sent' | 'unconfirmed'

export interface SteerResult {
  outcome: SteerOutcome
  /** The title T3 gave, when it was read. */
  title?: string
  /** The thread's live status, when there was no turn to steer. */
  status?: string
  /** For `sent`: how T3 said it took the message, or undefined when it did not say. */
  delivery?: string
  /** T3's reason for refusing (`no_turn`), or why the send is `unconfirmed`. */
  reason?: string
  /** Set when the credential could not be revoked. */
  revokeError?: string
}

/**
 * The refusals T3 makes before it takes a message. `orchestration_error` is
 * left out on purpose: T3 can raise it after taking the message, while reading
 * the result back. For a code not listed here, it is not known whether T3 took
 * the message, so it counts as unconfirmed too.
 */
const REFUSED_UNSENT = new Set([
  'capability_denied',
  'interaction_mode_escalation_denied',
  'invalid_request',
  'parent_not_active',
  'provider_unavailable',
  'runtime_mode_escalation_denied',
  'target_required',
  'thread_credential_required',
  'thread_not_found',
  'thread_not_sendable',
])

const NOT_SENT = 'The message was not sent.'

/**
 * Put a message into a thread's running turn, through T3's `t3_thread_send`
 * with mode "steer". It is sent only when T3's live state shows a running
 * turn and no question waiting, so a steer is never taken as an answer. T3
 * takes no expected run id: the message reaches whichever turn is running when
 * it arrives. If none is, T3 refuses and sends nothing (`no_turn`).
 *
 * Once the send is on its way, only T3's own refusal proves it was not sent.
 * A lost reply, an ambiguous error, or no reply after `timeoutMs` is
 * `unconfirmed`. A slow send is left to finish, and `onLate` gets the real
 * outcome. Every error thrown here means the message was not sent, and says so.
 */
export async function steerThread(
  threadId: string,
  message: string,
  options: {
    timeoutMs: number
    onLate: (outcome: LateOutcome, delivery?: string) => void
    onRevokeError: (error: string) => void
  },
): Promise<SteerResult> {
  let t3: T3Mcp | undefined
  let detached = false
  let result: SteerResult | undefined
  try {
    t3 = await openT3Mcp('steer', options)
    const thread = await readLive(t3, threadId)
    if (!thread) throw new Error("T3 did not report the thread's state.")
    const title = titleOf(thread)
    const { status } = thread
    if (thread.archived) {
      result = { outcome: 'idle', title }
    } else if ((thread.pendingRequestCount ?? 0) > 0) {
      result = { outcome: 'waiting', title }
    } else if (status !== 'running') {
      // `waiting` here is background work, not a question.
      result = hasRun(thread) || status === 'waiting' ? { outcome: 'no_turn', title, status } : { outcome: 'idle', title }
    } else {
      const deliveryOf = (reply: Record<string, unknown>) => (typeof reply.delivery === 'string' ? reply.delivery : undefined)
      try {
        const sent = await withinBudget(
          callT3(t3.client, 't3_thread_send', { threadId, message, mode: 'steer' }, DETACHED_LIMIT_MS),
          t3,
          (outcome, reply) => options.onLate(outcome, reply && deliveryOf(reply)),
        )
        detached = sent.late
        result = sent.late
          ? { outcome: 'unconfirmed', title, reason: 'T3 did not answer in time' }
          : { outcome: 'sent', title, delivery: deliveryOf(sent.value) }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        const code = err instanceof T3Refusal ? err.code : undefined
        if (code === 'thread_not_sendable') result = { outcome: 'no_turn', title, reason }
        else if (code && REFUSED_UNSENT.has(code)) throw err
        else result = { outcome: 'unconfirmed', title, reason }
      }
    }
  } catch (err) {
    const why = (err instanceof Error ? err.message : String(err)).trim()
    throw new Error(`${why}${/[.!?]$/.test(why) ? '' : '.'} ${NOT_SENT}`)
  } finally {
    if (t3 && !detached) {
      const revokeError = await t3.release()
      if (revokeError && result) result = { ...result, revokeError }
    }
  }
  return result!
}

// ---------------------------------------------------------------------------
// Speaking.

/** How a run status sounds out loud. */
export function statusWord(status: string | undefined, pendingRequests = 0): string {
  if (pendingRequests > 0) return 'needs an answer'
  switch (status) {
    case 'running':
    case 'preparing':
      return 'working'
    case 'completed':
      return 'done'
    case 'failed':
      return 'failed'
    case 'queued':
      return 'queued'
    case 'interrupted':
    case 'cancelled':
      return 'stopped'
    case undefined:
    case null:
    case '':
      return 'idle'
    default:
      return status
  }
}

export function isBusy(status: string | undefined): boolean {
  return status === 'running' || status === 'preparing' || status === 'queued'
}

/** Markup and ids taken out of one line, so it can be read aloud. */
function plain(line: string): string {
  return (
    line
      // A link is spoken as its text, and a bare address not at all: nobody wants the id read out.
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+?(?=[.,;:!?)]*(?:\s|$))/gi, 'a link')
      // The same for an id on its own: a UUID or a long hex run, with or without its prefix.
      .replace(/\b(?:mcp:(?:launch:)?)?(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})\b/gi, 'an id')
      .replace(/^\s*[-+>]\s+/, '')
      .replace(/[*`#]/g, '')
      .replace(/\s*—\s*/g, ' - ')
      .replace(/\s+/g, ' ')
      .trim()
  )
}

/** How much is comfortable to hear. Only whole sentences are spoken. */
const SPOKEN_CHARS = 200
/** A first sentence longer than this is not spoken at all, rather than cut. */
const LONGEST_SENTENCE = 400
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' })

/** The opening of a reply, to be spoken: whole sentences, saying so when there is more. */
export function say(value: string): string {
  const all = value
    .replace(/```[\s\S]*?```/g, '\n')
    .split('\n')
    .map(plain)
    // A lone rule or full stop is not a sentence.
    .filter(line => /[\p{L}\p{N}]/u.test(line))
    // A heading or list item ends where its line does.
    .map(line => (/[.!?:;…。！？]["')\]]?$/.test(line) ? line : `${line}.`))
    .flatMap(line => [...sentences.segment(line)].map(s => s.segment.trim()))
  const first = all[0]
  if (first === undefined) return ''
  if (first.length > LONGEST_SENTENCE) return 'It is a long reply, and I have all of it.'
  let spoken = first
  let used = 1
  while (used < all.length && spoken.length + 1 + all[used]!.length <= SPOKEN_CHARS) spoken += ` ${all[used++]}`
  return used < all.length ? `${spoken} There is more, and I have all of it.` : spoken
}

/** A thread title from the message that starts it, when none is given. */
export function titleFrom(message: string): string {
  const line = plain(message.split('\n').find(l => l.trim().length > 0) ?? '')
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line
}
