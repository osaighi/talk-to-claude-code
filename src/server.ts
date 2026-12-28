import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { ReceiptListener, renameSession, sendUserMessage } from './peer.js'
import { assertWritable, isReadOnly } from './policy.js'
import { listSessions, resolveSession, type LiveSession } from './registry.js'
import {
  asksForInput,
  deliveryNeedle,
  findDeliveries,
  formatQuestions,
  formatTurns,
  readPendingQuestions,
  readTurns,
  type PendingQuestion,
  type Turn,
} from './transcript.js'
import { brief, errorType, logCall, size } from './log.js'
import { firstPart, readPart } from './pages.js'
import { checkSends, forget, owedTo, remember, sentAt as sentWith, type Checked, type Sent } from './t3wait.js'
import {
  settleThread,
  steerThread,
  threadIdsForSession,
  stopThread,
  checkId,
  isBusy,
  listThreads,
  parseJson,
  resolveProject,
  resolveThread,
  assertOneManager,
  runCli,
  safeTitle,
  say,
  titleFrom,
  statusWord,
  cliWaitCap,
  readMessages,
  readRunError,
  type T3Message,
  isWrittenReply,
  workedSinceReply,
  readRunReplies,
  lastAskedAt,
  type LateOutcome,
} from './t3.js'
import { listFiles, readFile, ROOT_LABEL, searchFiles } from './files.js'
import { RetiredError } from './retired.js'
import { deleteFile, TRACKING_LABEL, writeFile } from './tracking.js'
import { randomBytes } from 'node:crypto'

/** Shared across every MCP session this process serves. */
export const receipts = new ReceiptListener()

function text(body: string) {
  return { content: [{ type: 'text' as const, text: body }] }
}

/** A result that carries replies: never cut, and handed over in parts if one response cannot hold it. */
const replyText = (body: string) => text(firstPart(body))

function failure(err: unknown) {
  return { content: [{ type: 'text' as const, text: String(err instanceof Error ? err.message : err) }], isError: true }
}

/**
 * Why a session cannot be messaged, and what to do about it. Sessions older than
 * the cross-session inbox register normally but never bind a socket, so the
 * answer is always a restart — and resuming keeps the conversation.
 */
function sendFix(session: LiveSession): string {
  return (
    `this session runs Claude Code ${session.version ?? '(unknown)'}, which predates the messaging socket; ` +
    `restart it on 2.1.229+ with: cd ${session.cwd} && claude --resume ${session.sessionId}`
  )
}

async function describe(session: LiveSession): Promise<string> {
  const allowed = await assertWritable(session).then(() => true, () => false)
  const bits = [
    `name: ${session.label}`,
    ...(session.title && session.title !== session.name ? [`registry name: ${session.name}`] : []),
    `id: ${session.sessionId}`,
    `pid: ${session.pid}`,
    `cwd: ${session.cwd}`,
    `status: ${session.status ?? 'unknown'}`,
    `can be messaged: ${
      !allowed ? 'no — not allowed' : session.socketPath ? 'yes' : `no — read-only (${sendFix(session)})`
    }`,
    'can be read: yes (transcripts do not need a socket)',
    `remote control: ${session.remoteControlled ? session.bridgeSessionId : 'not mirrored'}`,
  ]
  if (session.version) bits.push(`version: ${session.version}`)
  return bits.join('\n  ')
}

/** Re-read a session's registry record so we see fresh status transitions. */
async function refresh(session: LiveSession): Promise<LiveSession> {
  const current = await listSessions()
  return current.find(s => s.sessionId === session.sessionId) ?? session
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * A prompt the relay sent. Its sentAt is unique in this process (see
 * nextSentAt), so it is both the prompt's key and the first cursor handed out.
 */
interface SentPrompt {
  text: string
  sentAt: string
  /** The T3 CLI is still sending it. */
  inFlight?: boolean
  /** Why the send failed after the call had stopped waiting for it. */
  failed?: string
  /** It answered the session's open question, so it never appears as a prompt of its own. */
  answer?: boolean
}

let lastSentMs = 0

/** A send time no other send in this process shares, so it can key the prompt. */
function nextSentAt(): string {
  lastSentMs = Math.max(Date.now(), lastSentMs + 1)
  return new Date(lastSentMs).toISOString()
}

/**
 * Prompts delivered to a busy session, still waiting their turn in its queue,
 * per session and keyed by sentAt.
 *
 * Until the session dequeues one, everything it emits belongs to earlier work.
 * Reporting those turns as the answer is the mis-attribution this guards
 * against: get_reply re-checks the prompt its cursor names on every poll and
 * only starts reading from the moment that prompt was actually picked up.
 * Several sends can wait in one queue at once, so each keeps its own entry.
 */
const pendingDelivery = new Map<string, Map<string, SentPrompt>>()

/**
 * Transcript entries already matched to a send, per session, with when they
 * were matched. One entry answers one send, so two sends of the same text
 * never anchor on the same delivery.
 */
const claimedDeliveries = new Map<string, Map<string, number>>()

/** Bookkeeping older than this is dropped: no client still checks on it. */
const PENDING_TTL_MS = 60 * 60_000

function addPending(sessionId: string, prompt: SentPrompt): void {
  const queue = pendingDelivery.get(sessionId) ?? new Map<string, SentPrompt>()
  for (const [key, entry] of queue) {
    if (Date.now() - Date.parse(entry.sentAt) > PENDING_TTL_MS) queue.delete(key)
  }
  queue.set(prompt.sentAt, prompt)
  pendingDelivery.set(sessionId, queue)
}

function removePending(sessionId: string, prompt: SentPrompt): void {
  const queue = pendingDelivery.get(sessionId)
  if (!queue) return
  queue.delete(prompt.sentAt)
  if (queue.size === 0) pendingDelivery.delete(sessionId)
}

/**
 * When the session picked `prompt` up, if it has.
 *
 * The session takes its queue in order, so earlier sends of the same text that
 * are still queued take the earlier matching transcript entries first, and an
 * entry already matched to another send is never reused. The match found is
 * claimed for this prompt.
 */
async function deliveredAt(sessionId: string, prompt: SentPrompt): Promise<string | undefined> {
  const needle = deliveryNeedle(prompt.text)
  const group = [...(pendingDelivery.get(sessionId)?.values() ?? [])]
    .filter(other => other !== prompt && other.sentAt < prompt.sentAt && deliveryNeedle(other.text) === needle)
    .concat(prompt)
    .sort((x, y) => (x.sentAt < y.sentAt ? -1 : 1))
  const claimed = claimedDeliveries.get(sessionId) ?? new Map<string, number>()
  let free = (await findDeliveries(sessionId, prompt.text, group[0]!.sentAt)).filter(at => !claimed.has(at))
  let at: string | undefined
  for (const sent of group) {
    const i = free.findIndex(t => t >= sent.sentAt)
    if (i < 0) return undefined
    at = free[i]
    free = free.slice(i + 1)
  }
  if (!at) return undefined
  for (const [key, when] of claimed) if (Date.now() - when > PENDING_TTL_MS) claimed.delete(key)
  claimed.set(at, Date.now())
  claimedDeliveries.set(sessionId, claimed)
  return at
}

/**
 * Anchor replies on the moment the session actually dequeued our prompt, not
 * on when we sent it: otherwise output from whatever it was already doing gets
 * reported as the answer.
 *
 * A queued message only reaches the transcript when the session picks it up, so
 * this is opportunistic: it resolves at once against an idle session and gives
 * up quickly against a busy one rather than burning the caller's time budget.
 */
async function anchorFor(session: LiveSession, prompt: SentPrompt): Promise<string | undefined> {
  for (let i = 0; i < 8; i++) {
    const at = await deliveredAt(session.sessionId, prompt)
    if (at) return at
    await sleep(375)
  }
  return undefined
}

/** How long after a prompt a still-silent session counts as starting up, not finished. */
const STARTUP_GRACE_MS = 12_000

/**
 * MCP clients cancel a request after 60s by default — the SDK's
 * DEFAULT_REQUEST_TIMEOUT_MSEC. A tool that blocks longer never returns an
 * answer, it returns a timeout error, and a client that retries then re-sends
 * the whole prompt. So every call here stays comfortably under that ceiling and
 * hands back a cursor instead of waiting.
 */
/**
 * Mutable settings, shared across every MCP session in this process (so they
 * survive a client reconnect). Changed at runtime via tools.
 */
const runtime = {
  /** Ceiling a poll waits before returning; falls back to NARRATION_WAIT_SECONDS. */
  delaySeconds: undefined as number | undefined,
  /** Whether a still-working result tells the client to say its line and make one more check. */
  periodicUpdates: true,
  /** Make the session restate the plan and wait for the user's go-ahead before acting. */
  confirmPlan: true,
  /** Set once the user has been onboarded, so list_sessions stops prompting for it. */
  preferencesSet: false,
}

/**
 * The onboarding prompt, carried in the list_sessions result until preferences
 * are set. Server `instructions` are advisory and clients like Grok do not
 * reliably act on them; a tool *result* is read and acted on, so this is where
 * the onboarding actually has to live to fire.
 */
const ONBOARDING =
  '\n\nFIRST — before driving any session, the user has not set their watching preferences yet. ' +
  'Ask them these three short questions out loud, then call set_preferences with their answers:\n' +
  '  1. Do you want me to update you periodically while Claude works?\n' +
  '  2. If yes, how often: every 10 or 15 seconds? (15 is the longest a call can wait)\n' +
  '  3. Do you want to confirm before each action? (Claude would restate what it understood and lay out ' +
  'its plan for you to approve before starting.)\n' +
  'These preferences are applied automatically by this relay on every request — you do NOT configure or ' +
  'prime the sessions yourself. Never send a session a setup or "prepare yourself" message, and never ' +
  'message more than the one session the user is actually working on. Just ask the user, call ' +
  'set_preferences, and wait for their first real request.'

/**
 * Hard ceiling on how long any tool call may take, end to end.
 *
 * The Claude app's voice mode fails a tool call that runs past about 30 seconds,
 * so every call returns well inside 20s: waits are clamped to what is left of
 * this ceiling after sending and anchoring.
 */
const CALL_CEILING_MS = 16_000

const MAX_WAIT_SECONDS = 15

/**
 * get_reply is capped tighter than the client deadline allows, so each return is
 * an opportunity for the client to say something to a user who may be driving.
 * Set to the same 15s ceiling as MAX_WAIT_SECONDS so a poll never crosses the
 * Claude app's ~30s voice tool-call limit.
 */
const NARRATION_WAIT_SECONDS = 15

/**
 * Floor on how long a poll waits, whatever the client asks for.
 *
 * Clients pick their own values and pick them short — one asked for 12s and 15s
 * against a documented default of 25 — which multiplies the polls a task needs
 * and the chances of the loop being abandoned. This costs nothing when there is
 * nothing to wait for: the wait is a ceiling, and an idle session settles and
 * returns in about a second regardless.
 */
const MIN_WAIT_SECONDS = 5

/**
 * ask blocks longer than get_reply, and ignores a client asking for less.
 *
 * Polling is the fragile part — clients abandon the loop — so the best outcome
 * is a task that fits in the first call and never needs one. The wait is then
 * clamped to what CALL_CEILING_MS leaves after sending and anchoring.
 */
const ASK_FLOOR_SECONDS = 15

/** Clamp a wait so the whole call, started at `startedAt`, stays inside CALL_CEILING_MS. */
function withinCeiling(budgetMs: number, startedAt: number): number {
  return Math.max(1_000, Math.min(budgetMs, CALL_CEILING_MS - (Date.now() - startedAt)))
}

/** How often to emit a progress notification while the session is thinking. */
const HEARTBEAT_MS = 5_000

/** The wait for this call, between `floor` and MAX_WAIT_SECONDS. */
function budgetFor(requested: number | undefined, floor: number): number {
  return Math.max(floor, Math.min(requested ?? MAX_WAIT_SECONDS, MAX_WAIT_SECONDS))
}

/**
 * This server is a conduit between the user and another agent. A client that
 * paraphrases in either direction corrupts the channel, so the expectation is
 * stated in the server instructions, restated on the parameter the client is
 * about to fill in, and restated again on the answer it is about to report.
 */
const ROUTING_RULE =
  'WHEN TO USE THIS: any question or instruction about the user\'s own projects, code, repositories, ' +
  'machine, builds, deployments or work in progress belongs to a session — relay it. You do not know ' +
  'what is on their disk, and neither does a web search. Do not answer from your own knowledge, do not ' +
  'search the web, and do not ask clarifying questions the session could answer better: pass it through ' +
  'and let the session look. Answer in your own voice only when the user asks about you, or about how ' +
  'this connector itself works.\n\n'

/** High in the instructions: Claude Code cuts them off partway down. */
const WHOLE_ANSWERS =
  'Whole answers: when the user asks something, give them the whole answer, not its first lines. A SPEAK ' +
  'line is only the opening: answer from the full reply below it. If a result says parts remain, fetch them ' +
  'all with read_more before answering. After sending to a T3 thread you do not have its answer: call ' +
  't3_thread_show with the cursor until state=finished. state=working means connected and still busy, so ' +
  'never say you cannot connect. When a call fails, an answer is incomplete, or the user reports a ' +
  'problem, send Master-Orchestrator the exact words and time at once (t3_thread_send ' +
  'thread="Master-Orchestrator"), or by whichever connector still works.\n\n'

const RELAY_DISCIPLINE =
  'Relay discipline: you are a conduit to another agent, not an intermediary who improves on either side. ' +
  "Pass the user's request through word for word, in their original language — never rephrase, translate, " +
  'shorten, expand, or bolt on context they did not write. Report the session\'s output back verbatim rather ' +
  'than summarising it: the user wants the other agent\'s words, not your rendition of them. Speak in your ' +
  'own voice only when the user asks you a question directly.'

/**
 * One short line describing a turn, meant to be read aloud. Voice clients get
 * a spoken update per turn, so it has to be a sentence, not a transcript dump.
 */
export function speak(turn: Turn): string {
  if (turn.tools?.length) {
    const unique = [...new Set(turn.tools)]
    return `Running ${unique.join(', ')}`
  }
  // The callers end the sentence themselves.
  return say(turn.text).replace(/\.$/, '') || 'Thinking'
}

/** Sits on the parameter the client is about to fill in — the highest-leverage spot. */
/**
 * A note the relay adds, never the user, asking the session to ask in prose.
 *
 * AskUserQuestion renders a form only the real user can fill; a relayed answer
 * is refused by design. So a voice-driven session should not put one up. This
 * is appended below the user's message, fenced and attributed, so their words
 * stay verbatim above it.
 */
/**
 * Appended when confirm-plan is on: the session must echo the request back and
 * lay out its plan before doing anything, and wait for the user's approval.
 *
 * Uses the same present-as-output trick as questions: the plan is stated as
 * output and the turn ends — no pending prompt — so the user's "go" (or their
 * changes) arrives as an ordinary instruction the session then acts on.
 */
const CONFIRM_PLAN_NOTE =
  '\n\n— relay note (not from the user) —\n' +
  'If the message above is a NEW request: do not start it yet. Restate it in your own words so the user ' +
  'knows you understood, lay out your plan as plain-text output, and END YOUR TURN. Do not wait for ' +
  'approval and do not treat this as a pending decision — just present the plan for the user to hear, the ' +
  'way you would present a result. If instead the message above is the user telling you to go ahead with ' +
  '(or adjust) a plan you already presented, then carry it out now. In both cases the user\'s messages are ' +
  'ordinary instructions to act on, never approvals you must block and wait for.'

const PLAIN_QUESTIONS_NOTE =
  '\n\n— relay note (not from the user) —\n' +
  'The user is driving and reachable only by voice through a relay. Do NOT use AskUserQuestion, and never ' +
  'hold a pending question: a message they relay to answer a question you are waiting on is rejected as ' +
  'coming from a peer. So do not wait — but do not decide for them either. When you need their input, end ' +
  'your turn by presenting the question and its options as plain-text OUTPUT, the way you would present a ' +
  'result or a summary, and stop there. It is not a form and not a blocking prompt — it is just the state ' +
  'of things, laid out for them to hear. Their spoken reply then arrives as an ordinary message; treat it ' +
  'as the instruction for which direction to take, and act on it.'

const VERBATIM =
  "The prompt to deliver, copied word for word from what the user wrote, in their original language. " +
  'Do not rephrase, translate, summarise, expand, or add framing of your own — the receiving agent must ' +
  "see the user's exact words. Only compose your own wording if the user explicitly asked you to."

/**
 * What the client does after a state=working result: one more check.
 *
 * A voice client only gets a turn when the user speaks or a tool call returns,
 * and it moves a long call to the background after about 10s. So each result
 * asks for exactly one further get_reply, which returns only when there is
 * something new. If the client backgrounds it, the user can talk meanwhile and
 * the returning call gives the client its next turn. Nothing here may hold the
 * turn open or ask the user whether to keep waiting.
 *
 * `hasNews` is false when the call ran out its wait with nothing new: then there
 * is nothing to say, and the client checks again without speaking.
 */
const NEXT_CHECK_DIRECTIVE = (cursor: string, hasNews: boolean) => {
  if (!runtime.periodicUpdates) {
    return (
      `Not finished yet. ${hasNews ? 'Tell the user the SPEAK line above, then stop' : 'Say nothing and stop'}: ` +
      `they did not ask for updates. Check again only when they ask, with get_reply since="${cursor}". ` +
      'Never resend or reword the question.'
    )
  }
  return (
    (hasNews
      ? 'Not finished yet. Say the SPEAK line above out loud in one short sentence. '
      : 'Nothing new yet, so say nothing out loud. ') +
    `Then make ONE MORE CHECK: a single get_reply call with since="${cursor}", and nothing else after it in ` +
    'this turn. That call waits until there is something new (a step, a question, or the finish), so it is ' +
    'fine if it runs in the background; when it returns, follow the directive in its result. Do not ask the ' +
    'user whether to keep waiting. If the user says something meanwhile, deal with that first: a new ' +
    'instruction or an answer goes to send_message. Never resend or reword the question.'
  )
}

/**
 * Replaces the relay footer when the session stopped to ask something.
 *
 * This is the step clients miss: they read the question out, the user answers
 * aloud, and the answer goes nowhere because nothing said it had to be sent
 * back. For a user who is driving, that reads as the assistant ignoring them.
 */
const ANSWER_DIRECTIVE = (label: string) =>
  '\n\nNOT DONE — the session ended its turn by asking the user something, and is now idle waiting for the ' +
  'answer. It will not go further on its own.\n' +
  'REQUIRED, in this order:\n' +
  '  1. Put its question to the user in their language, in the session\'s own words.\n' +
  '  2. Wait for their answer — do not answer on their behalf, and do not guess.\n' +
  `  3. Send that answer back with send_message session="${label}", then follow it with get_reply as usual.\n` +
  'If the user replies with something else entirely, send that instead: they are allowed to change course.'

/** Appended to a completed answer, where the client is about to decide how to report it. */
const RELAY_FOOTER = '\n\n(Report the session\'s answer above verbatim. Do not summarise or rewrite it.)'

interface Progress {
  turns: Awaited<ReturnType<typeof readTurns>>
  /** Pass back as `since` to continue without repeating what was already shown. */
  cursor: string
  /** True when the session finished this turn and is waiting for input again. */
  done: boolean
  status: string
  /** Seconds since the prompt was picked up, so each poll differs even with no output. */
  elapsedSeconds: number
  /** The session stopped to ask the user something and expects an answer back. */
  awaitingAnswer: boolean
  /** The choices it put up, when it stopped on a questionnaire rather than plain text. */
  questions: PendingQuestion[]
}

/**
 * Watch a session until it settles or the budget runs out.
 *
 * A session flips away from `idle` while it works, so "finished" means back to
 * `idle` *and* no longer producing turns. Returning a cursor on every path is
 * what lets a caller poll in short hops instead of blocking on one long call —
 * a remote client driving this over a tunnel cannot afford to sit and wait.
 */
export async function collectSince(
  session: LiveSession,
  since: string,
  budgetMs: number,
  onActivity?: (summary: string, count: number) => void,
  options: { returnOnStep?: boolean } = {},
): Promise<Progress> {
  // Heartbeat while the session is quiet. A client that opted into progress
  // notifications can reset its request deadline on each one, and a voice
  // client has something to say; without it, thinking time looks like a hang.
  let lastBeat = Date.now()
  const deadline = Date.now() + budgetMs
  let turns = await readTurns(session.sessionId, { since, limit: Infinity })
  let status = (await refresh(session)).status ?? 'unknown'
  let seen = turns.length
  let idleStreak = status === 'idle' ? 1 : 0

  // A session takes a moment to pick a queued message up, during which it still
  // reads as idle. Without this grace window a poll issued right after a send
  // would report "finished" before any work had started. An old cursor is past
  // the window, so an already-drained conversation still settles immediately.
  const sinceMs = Date.parse(since)
  const startingUp = () =>
    turns.length === 0 && Number.isFinite(sinceMs) && Date.now() - sinceMs < STARTUP_GRACE_MS

  // Settled means idle across consecutive polls with no new output — not
  // "produced something", since a finished turn whose output was already
  // consumed is equally finished.
  const settled = () => idleStreak >= 2 && !startingUp()

  // A session waiting on a human will not move no matter how long we hold the
  // call, and holding it is now expensive: the budget can be minutes. Give up
  // as soon as that is clear and say why.
  let waitingStreak = status === 'waiting' ? 1 : 0
  const blocked = () => waitingStreak >= 2

  // A new step while the session is still busy is news worth returning for.
  // An idle session is left to the settle check instead, so a finish is
  // reported as finished, with its answer, rather than as one more step.
  // A waiting session is left to the block check, which reads the question it is parked on.
  const stepped = () =>
    options.returnOnStep === true && turns.length > 0 && status !== 'idle' && status !== 'waiting'

  while (!settled() && !blocked() && !stepped() && Date.now() < deadline) {
    await sleep(750)
    turns = await readTurns(session.sessionId, { since, limit: Infinity })
    status = (await refresh(session)).status ?? 'unknown'
    if (turns.length > seen) {
      // Number each turn individually: sharing the batch total would emit
      // repeated step numbers for turns that arrived together.
      let step = seen
      for (const turn of turns.slice(seen)) onActivity?.(speak(turn), ++step)
      seen = turns.length
      idleStreak = 0
      waitingStreak = 0
      lastBeat = Date.now()
    } else {
      idleStreak = status === 'idle' ? idleStreak + 1 : 0
      waitingStreak = status === 'waiting' ? waitingStreak + 1 : 0
      if (Date.now() - lastBeat >= HEARTBEAT_MS) {
        const secs = Number.isFinite(sinceMs) ? Math.max(0, Math.round((Date.now() - sinceMs) / 1000)) : 0
        onActivity?.(`Still working (${secs}s)`, seen)
        lastBeat = Date.now()
      }
    }
  }

  // A questionnaire is only up while the session is parked on it; reading it
  // costs a file tail, so only look when the state says it might be there.
  const questions = settled() || blocked() ? await readPendingQuestions(session.sessionId) : []

  return {
    turns,
    cursor: turns.at(-1)?.timestamp ?? since,
    done: settled(),
    status,
    elapsedSeconds: Number.isFinite(sinceMs) ? Math.max(0, Math.round((Date.now() - sinceMs) / 1000)) : 0,
    // A pending questionnaire is definite; falling back to wording only when
    // there is none, since mid-task text often reads like a question the
    // session is about to answer itself.
    awaitingAnswer: questions.length > 0 || (settled() && asksForInput(turns)),
    questions,
  }
}

/**
 * Whatever the client told us about itself at initialize, recorded once.
 *
 * Which channels reach the user is a property of the client, not of the
 * protocol: progress notifications, log messages and elicitation are each
 * optional. Guessing wastes hours, so this writes down what was actually
 * negotiated the first time a tool runs.
 */
let clientDescribed = false
function describeClientOnce(server: McpServer): void {
  if (clientDescribed) return
  clientDescribed = true
  try {
    const info = server.server.getClientVersion()
    const caps = server.server.getClientCapabilities()
    logCall('client', {
      name: info?.name,
      version: info?.version,
      capabilities: caps ? Object.keys(caps) : [],
      elicitation: caps?.elicitation !== undefined,
      sampling: caps?.sampling !== undefined,
    })
  } catch {
    // Not fatal: this is instrumentation.
  }
}

/** Shape of the handler `extra` we rely on, kept narrow to avoid SDK generics. */
interface HandlerExtra {
  _meta?: { progressToken?: string | number }
  sendNotification?: (n: { method: string; params: Record<string, unknown> }) => Promise<void>
}

/**
 * Stream per-turn updates to clients that asked for progress.
 *
 * This is the only push channel MCP offers during a call. Note the client must
 * opt into `resetTimeoutOnProgress` for these to extend its 60s deadline —
 * it defaults to false, so this complements short calls rather than replacing
 * them.
 */
function wantsProgress(extra: HandlerExtra | undefined): boolean {
  return extra?._meta?.progressToken !== undefined
}

function progressReporter(
  extra: HandlerExtra | undefined,
  server?: McpServer,
): ((summary: string, count: number) => void) | undefined {
  // Logging is a server capability: it is declared below and always emitted.
  // Whether a client renders those lines is its own business, but it is a
  // second chance for intermediate steps to reach the user.
  const token = extra?._meta?.progressToken
  const logs = server !== undefined
  if ((token === undefined || !extra?.sendNotification) && !logs) return undefined

  return (summary, count) => {
    if (token !== undefined && extra?.sendNotification) {
      void extra
        .sendNotification({
          method: 'notifications/progress',
          params: { progressToken: token, progress: count, message: summary },
        })
        .catch(() => {})
    }
    // Second channel, for clients that show log lines but not progress.
    if (logs && server) {
      void server.server
        .sendLoggingMessage({ level: 'info', logger: 'session', data: summary })
        .catch(() => {})
    }
  }
}

/**
 * Lead with a machine-readable state line. A driving model has to decide
 * "poll again or stop" from this text alone, so the decision must not depend on
 * interpreting prose.
 */
function renderProgress(label: string, progress: Progress, t3 = false): string {
  // Elapsed time is in the header on purpose: with no new output the response
  // would otherwise be byte-identical poll after poll, and a model reading three
  // identical results concludes nothing is happening and gives up.
  // needs_answer is deliberately distinct from finished: both are idle, but one
  // is over and the other is a conversation stalled on the user.
  const state = progress.done ? (progress.awaitingAnswer ? 'needs_answer' : 'finished') : 'working'
  const header =
    `[session=${label} state=${state} ` +
    `status=${progress.status} elapsed=${progress.elapsedSeconds}s cursor="${progress.cursor}"]`

  // 'waiting' means the session wants something from a human — a permission
  // prompt or a plan to approve. Polling will never clear it, so say so.
  const blocked =
    progress.status === 'waiting'
      ? '\nThe session is waiting on human input (a permission prompt or a plan to approve). ' +
        'It cannot progress until the user acts on the machine or from Remote Control.'
      : ''

  // Blocked beats every other reading: no amount of polling clears it, and
  // telling the client to be patient would strand the user.
  if (progress.status === 'waiting' || progress.questions.length > 0) {
    // The form itself, not a pointer to it: the user cannot see the session's
    // screen, and reading the choices out is the whole point of relaying.
    if (progress.questions.length > 0 && t3) {
      return (
        `${header}\nSTOP POLLING — the session put a question to the user and cannot continue until it is ` +
        'answered. Read it out with its options, then send what they say with send_message: it goes in as ' +
        `the answer.\n\n${formatQuestions(progress.questions)}`
      )
    }
    if (progress.questions.length > 0) {
      return (
        `${header}\nSTOP POLLING — the session put a question to the user and cannot continue until it is ` +
        'answered. Read it out with its options, then tell them plainly that the answer has to be given in ' +
        'the session itself: in the Claude app over Remote Control, or at the terminal. Relaying their ' +
        'choice here does NOT answer it — an ordinary message queues behind the form untouched, and the ' +
        'session refuses to take a relayed claim as the user\'s decision. What you can do, if they would ' +
        'rather drop the question, is send their next instruction with interrupt=true to dismiss it.\n\n' +
        `${formatQuestions(progress.questions)}`
      )
    }
    return (
      `${header}\nSTOP POLLING — the session is waiting on a human decision and cannot continue without it. ` +
      'Tell the user now: it may be a permission prompt, which only they can clear, from Remote Control on ' +
      'their phone or at the terminal.' +
      (progress.turns.length > 0 ? `\n\n${formatTurns(progress.turns)}` : '')
    )
  }

  if (progress.turns.length === 0) {
    return progress.done
      ? `${header}\nFinished, with no new output since that cursor.`
      : `${header}\nNothing new since that cursor, ${progress.elapsedSeconds}s in. That is normal: a session ` +
        'reads and thinks for a minute before its first visible step, and a real task runs five to ten minutes.\n' +
        NEXT_CHECK_DIRECTIVE(progress.cursor, false)
  }
  if (progress.done) {
    const closing = progress.awaitingAnswer ? ANSWER_DIRECTIVE(label) : RELAY_FOOTER
    if (progress.questions.length > 0) {
      return `${header}\n\n${formatTurns(progress.turns)}\n\n${formatQuestions(progress.questions)}${closing}`
    }
    return `${header}\n\n${formatTurns(progress.turns)}${closing}`
  }
  // Front-load one speakable line: a voice client should be able to say where
  // things stand without reading the transcript aloud.
  // The client reads the result aloud, so the first line is written to be
  // spoken and everything meant for the client is kept below it and terse.
  const now = speak(progress.turns[progress.turns.length - 1]!)
  return (
    `${header}\nSPEAK: ${label} works on it: ${now}. (${progress.elapsedSeconds}s)${blocked}\n\n` +
    `${NEXT_CHECK_DIRECTIVE(progress.cursor, true)}\n\n${formatTurns(progress.turns)}`
  )
}

/**
 * Build a server instance. Streamable HTTP keeps one MCP session per client, and
 * an McpServer binds to a single transport, so each session gets its own.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: 'talk-to-claude-code', title: 'Talk to Claude Code', version: '0.1.0' },
    {
      capabilities: { logging: {} },
      instructions:
        'Drives Claude Code CLI sessions running on this machine through their cross-session messaging socket. ' +
        'Messages land in the target session\'s prompt queue, so a Remote Control client (phone, claude.ai) ' +
        'watching that session stays in sync and can keep driving it at the same time.\n\n' +
        WHOLE_ANSWERS +
        'Onboarding — do this the first time the user starts working with a session in a conversation, ' +
        'before sending any work. Ask them, out loud, three short questions and then call set_preferences ' +
        'with their answers:\n' +
        '  1. Do you want me to update you periodically while Claude works?\n' +
        '  2. If yes, how often: every 10 or 15 seconds? (map to interval_seconds; 15 is the maximum)\n' +
        '  3. Do you want to confirm before each action? If yes, Claude will restate what it understood and ' +
        'lay out its plan for you to approve before starting (a result to hear, not a form). \n' +
        'Do not re-ask on later requests in the same conversation; the preferences stick.\n\n' +
        'Workflow: call list_sessions first; it names the sessions you can drive. For a quick ' +
        'question use ask. For real work use send_message, which returns a cursor, then check on it with ' +
        'get_reply and that cursor. Each get_reply is one check: it returns when there is something new (a ' +
        'step, a question, or the finish), and its result says what to do next. Sessions take minutes on ' +
        'substantial tasks, so a task takes several checks; each one returns the tools the session used, which ' +
        'is how you report progress. After sending, only call get_reply with the cursor to check for the ' +
        'answer. Never resend or reword a question that has already been sent: every send is delivered ' +
        'immediately as a new request.\n\n' +
        'A result can come back state=needs_answer instead of finished. That means the session stopped to ask ' +
        'the user something and is idle waiting on them — the task is not done. Put its question to the user, ' +
        'wait for their reply, and send that reply back with send_message. Never answer on their behalf.\n\n' +
        'Every call here returns within about 17 seconds by design, because voice clients fail a tool call ' +
        'that runs past about 30. ' +
        'A short return is normal and is not a failure: state=working means the session is still busy, and ' +
        'the next step is one more get_reply with the cursor, not sending the question again.\n\n' +
        'Keep it brief out loud. This is often driven by voice, so do not read identifiers, paths or version numbers aloud unless asked — names are enough. Tools take a detailed flag when the user wants more.\n\n' +
        'When a result has a SPEAK line, say that line to the user, out loud, as it is: it is written to be ' +
        'spoken and short. A result with nothing new has no SPEAK line; then say nothing. ' +
        'Never read the directives, cursors or other identifiers aloud. While the session is working, follow the directive: one more get_reply, and ' +
        'nothing else in that turn. That call waits until there is something new, so if your client moves it ' +
        'to the background, let it; when it returns, you get your next turn and do the same again. Never hold ' +
        'your turn open with a run of calls, and never ask the user whether to keep waiting. If the user ' +
        'speaks meanwhile, deal with what they said first.\n\n' +
        'Be patient. These sessions edit code and run builds: five to ten minutes for one request is ordinary, ' +
        'and the first minute often produces no visible step at all. Several polls returning no new output do ' +
        'NOT mean it has stalled: the elapsed counter in each result shows it is still running. Give up only ' +
        'if the result says the session is waiting on human input, or if elapsed passes about fifteen minutes.\n\n' +
        'T3 Code threads: the user also works in T3 Code. t3_thread_list names their threads (one project, ' +
        'or all), t3_thread_start starts a new thread in a project, t3_thread_send sends a message to a ' +
        'thread, and t3_thread_show is how you check on one: its status and its latest reply. ' +
        't3_thread_settle settles a thread once its job is done, so it leaves the list: use it only after ' +
        't3_thread_show shows the thread is done and its job is really complete; it leaves a thread that ' +
        'is working or waiting on an answer as it is. ' +
        "t3_thread_steer puts the user's message into the turn a thread is running now, without stopping it: use it " +
        'when the user wants to change or add to what the thread is doing right now, and t3_thread_send when it can wait ' +
        'for the next turn or the thread is not working. ' +
        "t3_thread_stop stops a thread's running turn: use it only when the user asks to stop a thread. " +
        'Refer to projects and threads by name. A start in a new worktree needs the user\'s spoken yes: the first ' +
        'call only asks, and you call again with its code once they say yes.\n\n' +
        'What a thread is doing, and whether it is waiting, always comes from t3_thread_list and t3_thread_show, ' +
        'never from files. The tracking/status folder holds only briefs for threads waiting on Clinton: list it ' +
        'to find them, read one for the question, options and recommendation, and confirm with t3_thread_show ' +
        'that the thread really is waiting. A brief for a thread that is not waiting is stale: ignore it and ' +
        "tell that thread's manager to delete it.\n\n" +
        `Project files: read_file, list_files and search_files read text files under the files root (${ROOT_LABEL}) ` +
        'and nothing else on this machine. Paths are relative to that root. They never change anything.\n\n' +
        `Tracking folder: write_file and delete_file write, append to and delete text files in the tracking folder (${TRACKING_LABEL}) ` +
        'and nowhere else. Paths are relative to that folder. Nothing outside it can be changed, nothing is ' +
        'written or deleted through a link, and folders are never deleted.\n\n' +
        ROUTING_RULE +
        RELAY_DISCIPLINE,
    },
  )

  server.registerTool(
    'list_sessions',
    {
      title: 'List Claude Code sessions',
      description:
        'Name the sessions you can drive. Returns one short line by default, because a voice client reads ' +
        'the whole result aloud. Ask for details only when the user wants them.',
      inputSchema: {
        detailed: z
          .boolean()
          .optional()
          .describe('Include cwd, status, version and Remote Control id for each session. Verbose — omit for voice.'),
        include_unreachable: z
          .boolean()
          .optional()
          .describe('Also name the sessions that cannot be messaged. They are only counted otherwise.'),
      },
    },
    async ({ detailed, include_unreachable }) => {
      describeClientOnce(server)
      try {
        const sessions = await listSessions()
        if (sessions.length === 0) return text('No live Claude Code sessions found.')

        // Name only the sessions a send would be accepted for.
        const allowed = await Promise.all(
          sessions.map(s => (isReadOnly() ? true : assertWritable(s).then(() => true, () => false))),
        )
        const reachable = sessions.filter((s, i) => s.socketPath && allowed[i])
        const blocked = sessions.filter(s => !reachable.includes(s))
        const mode = isReadOnly() ? ' (read-only: write tools disabled)' : ''

        if (detailed) {
          const shown = include_unreachable ? sessions : reachable
          const body = (await Promise.all(shown.map(describe))).map(d => `- ${d}`).join('\n\n')
          const onboard = runtime.preferencesSet ? '' : ONBOARDING
          return text(`${shown.length} session(s):\n\n${body}${mode}${onboard}`)
        }

        if (reachable.length === 0) {
          return text(
            `No session can be messaged. ${blocked.length} are running and can still be read with ` +
              'read_transcript. A T3 Code thread can still be messaged with t3_thread_send.',
          )
        }

        const idle = process.env.CLAUDE_REMOTE_MCP_ALLOW_THREADS_FILE
          ? ' Idle managers are not listed; message one with t3_thread_send.'
          : ''

        // One speakable line. Unreachable sessions are a count, not a list:
        // naming them costs the user seconds of speech for nothing actionable.
        const names = reachable.map(s => s.label).join(', ')
        const rest = include_unreachable
          ? blocked.length > 0
            ? ` Readable but not messageable: ${blocked.map(s => s.label).join(', ')}.`
            : ''
          : blocked.length > 0
            ? ` (${blocked.length} other${blocked.length > 1 ? 's' : ''} can be read but not messaged.)`
            : ''
        const onboard = runtime.preferencesSet ? '' : ONBOARDING
        return text(`${reachable.length} session(s) you can drive: ${names}.${rest}${idle}${mode}${onboard}`)
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'session_status',
    {
      title: 'Get session status',
      description: 'Report the current state of one session, resolved by name, session id, or pid.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
      },
    },
    async ({ session }) => {
      try {
        return text(await describe(await resolveSession(session)))
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'read_transcript',
    {
      title: 'Read session transcript',
      description:
        'Read recent conversation turns from a session, including work it did while driven from a phone ' +
        'or from claude.ai. Subagent sidechains and tool plumbing are omitted.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        limit: z.number().int().min(1).optional().describe('How many recent turns to return (default 20).'),
        include_user: z.boolean().optional().describe('Include user turns as well as assistant turns.'),
      },
    },
    async ({ session, limit, include_user }) => {
      try {
        const target = await resolveSession(session)
        const turns = await readTurns(target.sessionId, { limit, includeUser: include_user })
        return replyText(formatTurns(turns))
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'read_more',
    {
      title: 'Read the rest of a long result',
      description:
        'Fetch a later part of a result that said it was too large for one response. Fetch every remaining ' +
        'part before answering the user.',
      inputSchema: {
        result: z.string().describe('The result id the incomplete result gave.'),
        part: z.number().int().min(1).describe('Which part to read.'),
      },
    },
    async ({ result, part }) => {
      logCall('read_more', { part })
      try {
        return { content: [{ type: 'text' as const, text: readPart(result, part) }] }
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.registerTool(
    'send_message',
    {
      title: 'Send a message to a session',
      description:
        ROUTING_RULE +
        'Queue a prompt in a running session and return immediately with a cursor. The message enters that ' +
        'session as if typed, so it is also visible to any Remote Control client watching it. ' +
        'Follow up with get_reply, passing the cursor as `since`, to hear how the session is doing. ' +
        'Prefer this over ask for anything long-running. Every send is delivered immediately as a new ' +
        'request, so never resend or reword a question already sent: check on it with get_reply. Send only ' +
        'the user\'s actual request, to the one session they are working on: never a setup or "prepare ' +
        'yourself" message, and never a broadcast to several sessions. Confirm-before-action is applied ' +
        'automatically; you do not need to arrange it.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        message: z.string().min(1).describe(VERBATIM),
        plain_questions: z
          .boolean()
          .optional()
          .describe(
            'Append a short relay note asking the session to ask any follow-up in plain text rather than an ' +
              'AskUserQuestion form, which cannot be answered remotely (default true).',
          ),
        confirm: z
          .boolean()
          .optional()
          .describe(
            'Ask the session to restate the request and its plan and wait for the user to approve before ' +
              'doing anything (default true). Set false for a request that should run immediately.',
          ),
        interrupt: z
          .boolean()
          .optional()
          .describe(
            'Deliver ahead of the queue, dismissing whatever prompt the session is parked on (default false). ' +
              'Not for T3 Code thread sessions. Use it only when the user says to cancel or stop — it does NOT answer a question the session ' +
              'asked: the session records the prompt as declined and will not take a relayed claim as the ' +
              "user's decision. Their real answer has to be given in the session itself.",
          ),
      },
    },
    async ({ session, message, plain_questions, confirm, interrupt }) => {
      const startedAt = Date.now()
      describeClientOnce(server)
      logCall('send_message', { session, messageChars: size(message), plainQ: plain_questions !== false })
      try {
        await assertOneManager(session)
        const target = await resolveSession(session)
        await assertWritable(target)

        const label = target.label

        const sentAt = nextSentAt()
        const doConfirm = confirm !== false && runtime.confirmPlan
        const delivered =
          message +
          (plain_questions === false ? '' : PLAIN_QUESTIONS_NOTE) +
          (doConfirm ? CONFIRM_PLAN_NOTE : '')
        const prompt: SentPrompt = { text: delivered, sentAt }
        const result = await deliver(target, prompt, message, receipts, startedAt, interrupt === true)

        if (result.status && result.status !== 'delivered') {
          logCall('send_message.result', { sessionId: target.sessionId, status: result.status })
          return text(`Message to '${label}' was ${result.status}. ${result.reason ?? ''}`.trim())
        }

        if (result.pending) {
          addPending(target.sessionId, prompt)
          logCall('send_message.result', { sessionId: target.sessionId, cursor: sentAt, pending: true })
          return text(pendingSend(label, sentAt))
        }
        const anchor = prompt.answer ? sentAt : await anchorFor(target, prompt)
        const cursor = anchor ?? sentAt
        const queued = anchor === undefined
        if (queued) addPending(target.sessionId, prompt)
        logCall('send_message.result', { sessionId: target.sessionId, cursor, anchored: anchor !== undefined, queued })

        return text(
          `[session=${label} state=${queued ? 'queued' : 'sent'} cursor="${cursor}"]\n` +
            (queued
              ? 'The session is finishing earlier work; your prompt waits its turn in the queue.\n'
              : '') +
            (prompt.answer ? ANSWERED_NOTE : '') +
            'Prompt delivered. You will NOT receive the answer here.\n' +
            `Next required call: get_reply session="${label}" since="${cursor}"\n` +
            'It returns when there is something new; follow the directive in its result. Only check with ' +
            'get_reply from here: do not resend or reword this question.',
        )
      } catch (err) {
        return failure(withThreadHint(err))
      }
    },
  )

  /**
   * One check on a session since a cursor: the shared core of get_reply, and of
   * ask when its prompt is still queued. If the cursor names a queued prompt,
   * report it as queued until the session picks it up, then read from there.
   */
  async function checkOnce(
    tool: string,
    target: LiveSession,
    since: string | undefined,
    waitSeconds: number | undefined,
    startedAt: number,
    extra: HandlerExtra | undefined,
  ): Promise<ReturnType<typeof text>> {
    const label = target.label

    // Cursors come back through the client and come back mangled: one
    // arrived as "20: minute:39.795Z". An unparseable cursor would be
    // compared as a plain string against timestamps, silently selecting the
    // wrong turns, so it is discarded rather than trusted.
    const usable = since !== undefined && !Number.isNaN(Date.parse(since))
    let from = usable ? since! : new Date().toISOString()

    // If the last prompt was still queued, everything before the session
    // picked it up belongs to the previous request. Re-check delivery here
    // and move the cursor forward rather than reporting the wrong answer.
    const pollBudgetMs = budgetFor(waitSeconds ?? runtime.delaySeconds ?? NARRATION_WAIT_SECONDS, MIN_WAIT_SECONDS) * 1000
    const pending = usable ? pendingDelivery.get(target.sessionId)?.get(since!) : undefined
    if (pending?.failed) {
      removePending(target.sessionId, pending)
      logCall(`${tool}.result`, { sessionId: target.sessionId, state: 'failed' })
      return text(
        `[session=${label} state=failed cursor="${from}"]\n` +
          `SPEAK: Your message to ${label} did not get through.\n` +
          `STOP POLLING. T3 reported: ${pending.failed}. Ask the user whether to send it again.`,
      )
    }
    if (pending?.inFlight) {
      await sleep(withinCeiling(pollBudgetMs, startedAt))
      return text(pendingSend(label, from))
    }
    if (pending?.answer) {
      removePending(target.sessionId, pending)
    } else if (pending) {
      const at = await deliveredAt(target.sessionId, pending)
      if (at) {
        removePending(target.sessionId, pending)
        if (at > from) from = at
      } else {
        const status = (await refresh(target)).status ?? 'unknown'
        if (status !== 'idle') {
          const waited = Math.max(0, Math.round((Date.now() - Date.parse(pending.sentAt)) / 1000))

          // Blocked on a form, with our message stuck behind it: this never
          // clears on its own, and saying "still queued" invites a poll
          // loop that spins until someone gives up.
          const questions = await readPendingQuestions(target.sessionId)
          const t3 = await isT3Session(target.sessionId)
          if (t3 && questions.length > 0) {
            logCall(`${tool}.result`, { sessionId: target.sessionId, state: 'blocked', waited })
            return text(
              `[session=${label} state=blocked status=${status} elapsed=${waited}s cursor="${from}"]\n` +
                `SPEAK: ${label} is waiting on a question, and your earlier message is queued behind it.\n` +
                'STOP POLLING. Read the question below out loud, and send the answer with send_message: ' +
                `it goes in as the answer.\n\n${formatQuestions(questions)}`,
            )
          }
          if (status === 'waiting' || questions.length > 0) {
            logCall(`${tool}.result`, { sessionId: target.sessionId, state: 'blocked', waited })
            return text(
              `[session=${label} state=blocked status=${status} elapsed=${waited}s cursor="${from}"]\n` +
                `SPEAK: ${label} is stuck on a question and cannot take your message until it is answered ` +
                'in the Claude app or at the terminal.\n' +
                'STOP POLLING until the user says they have answered. Read the question below out loud. ' +
                'If they would rather drop the question than answer it, send their instruction with ' +
                'interrupt=true: that dismisses the prompt and lets the session move on. It does not ' +
                'answer it: the session treats a dismissed prompt as declined.' +
                (questions.length > 0 ? `\n\n${formatQuestions(questions)}` : ''),
            )
          }

          // Otherwise it is genuinely working through earlier work. Hold for
          // the poll budget instead of returning at once, or the client
          // hammers this branch several times a second.
          await sleep(withinCeiling(pollBudgetMs, startedAt))
          logCall(`${tool}.result`, { sessionId: target.sessionId, state: 'queued', waited })
          return text(
            `[session=${label} state=queued status=${status} elapsed=${waited}s cursor="${from}"]\n` +
              `SPEAK: ${label} is finishing something else first; your request is next in line.\n` +
              NEXT_CHECK_DIRECTIVE(from, true),
          )
        }
        // Idle without a trace of it: the message was consumed some other
        // way, or dropped. Stop withholding output on its account.
        removePending(target.sessionId, pending)
      }
    }

    const damaged =
      since !== undefined && !usable
        ? `\n(The cursor "${brief(since, 40)}" was unreadable and has been ignored, so reading from now on. ` +
          'Use the cursor exactly as returned.)'
        : ''
    const progress = await collectSince(
      target,
      from,
      withinCeiling(pollBudgetMs, startedAt),
      progressReporter(extra, server),
      { returnOnStep: true },
    )
    logCall(`${tool}.result`, { sessionId: target.sessionId, state: progress.done ? 'finished' : 'working', turns: progress.turns.length })
    return replyText(renderProgress(label, progress, await isT3Session(target.sessionId)) + damaged)
  }

  server.registerTool(
    'get_reply',
    {
      title: 'Check a session for new output',
      description:
        'Check a session once: wait for the next new thing since the given cursor (a step, a question, or ' +
        'the finish) and return it with a fresh cursor. Returns as soon as one happens, or after at most ' +
        'wait_seconds with nothing new. The result says whether the session finished or is still working, ' +
        'and what to do next: while it is working, that is one more check with the returned cursor, not a ' +
        'run of calls. Assistant turns list the tools the session used, which is the progress signal while ' +
        'a task is underway.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        since: z
          .string()
          .optional()
          .describe('Cursor from a previous send_message/get_reply call. Omit to read from now on.'),
        wait_seconds: z
          .number()
          .int()
          .min(1)
          .max(NARRATION_WAIT_SECONDS)
          .optional()
          .describe(
            `How long to wait before returning (default from set_delay, else ${NARRATION_WAIT_SECONDS}; ` +
              `floor ${MIN_WAIT_SECONDS}, max ${NARRATION_WAIT_SECONDS}). A ceiling: returns as soon as there is ` +
              'something new.',
          ),
      },
    },
    async ({ session, since, wait_seconds }, extra) => {
      const startedAt = Date.now()
      describeClientOnce(server)
      logCall('get_reply', { session, since, wait_seconds, progress: wantsProgress(extra as HandlerExtra) })
      try {
        const target = await resolveSession(session)
        return await checkOnce('get_reply', target, since, wait_seconds, startedAt, extra as HandlerExtra)
      } catch (err) {
        return failure(withThreadHint(err))
      }
    },
  )

  server.registerTool(
    'ask',
    {
      title: 'Ask a session and wait for its reply',
      description:
        ROUTING_RULE +
        'Send a prompt and wait for the answer in one call. Best for short questions. If the session is still ' +
        'working when the wait runs out, this returns the output so far plus a cursor: after that, only call ' +
        'get_reply with the cursor to check for the answer. Every send is delivered immediately as a new ' +
        'request, so never resend or reword a question already sent.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        message: z.string().min(1).describe(VERBATIM),
        plain_questions: z
          .boolean()
          .optional()
          .describe(
            'Append a relay note asking the session to ask any follow-up in plain text rather than an ' +
              'AskUserQuestion form (default true).',
          ),
        confirm: z
          .boolean()
          .optional()
          .describe(
            'Ask the session to restate the request and its plan and wait for approval before acting ' +
              '(default true). Set false to run immediately.',
          ),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(
            `How long to wait for the answer before returning partial output and a cursor (default and max ` +
              `${MAX_WAIT_SECONDS}s; values below ${ASK_FLOOR_SECONDS} are raised to it). The whole call ` +
              'returns within about 17s, because voice clients fail a tool call that runs past about 30s.',
          ),
      },
    },
    async ({ session, message, plain_questions, confirm, timeout_seconds }, extra) => {
      const startedAt = Date.now()
      describeClientOnce(server)
      logCall('ask', { session, messageChars: size(message), timeout_seconds, progress: wantsProgress(extra as HandlerExtra) })
      try {
        await assertOneManager(session)
        const target = await resolveSession(session)
        await assertWritable(target)

        const sentAt = nextSentAt()
        const doConfirm = confirm !== false && runtime.confirmPlan
        const delivered =
          message +
          (plain_questions === false ? '' : PLAIN_QUESTIONS_NOTE) +
          (doConfirm ? CONFIRM_PLAN_NOTE : '')
        const prompt: SentPrompt = { text: delivered, sentAt }
        const result = await deliver(target, prompt, message, receipts, startedAt)
        const label = target.label

        if (result.status && result.status !== 'delivered') {
          logCall('ask.result', { sessionId: target.sessionId, status: result.status })
          return text(`Message to '${label}' was ${result.status}. ${result.reason ?? ''}`.trim())
        }

        if (result.pending) {
          addPending(target.sessionId, prompt)
          logCall('ask.result', { sessionId: target.sessionId, state: 'pending' })
          return text(pendingSend(label, sentAt))
        }
        const anchored = prompt.answer ? sentAt : await anchorFor(target, prompt)
        if (anchored === undefined) {
          // Queued behind earlier work: what the session says now is not this
          // answer, so check it the way get_reply does, from this prompt's cursor.
          addPending(target.sessionId, prompt)
          return await checkOnce('ask', target, sentAt, timeout_seconds, startedAt, extra as HandlerExtra)
        }
        const since = anchored
        // Use what is left of the call ceiling. Anything that finishes inside it
        // needs no polling at all, which is the only path that cannot be
        // abandoned halfway.
        const budget = withinCeiling(budgetFor(timeout_seconds, ASK_FLOOR_SECONDS) * 1000, startedAt)
        const progress = await collectSince(target, since, budget, progressReporter(extra as HandlerExtra, server))
        logCall('ask.result', { sessionId: target.sessionId, state: progress.done ? 'finished' : 'working', turns: progress.turns.length })
        const rendered = renderProgress(label, progress, await isT3Session(target.sessionId))
        return replyText(prompt.answer ? `${rendered}\n${ANSWERED_NOTE}` : rendered)
      } catch (err) {
        return failure(withThreadHint(err))
      }
    },
  )

  server.registerTool(
    'set_preferences',
    {
      title: 'Set watching preferences',
      description:
        'Record how the user wants to be kept in the loop while a session works. Ask these at the start of ' +
        'working with a session (see the onboarding note in the instructions) and call this with their ' +
        'answers. All fields optional; unset ones are left unchanged. Applies to later calls until changed.',
      inputSchema: {
        periodic_updates: z
          .boolean()
          .optional()
          .describe('Whether to keep giving the user updates on your own while a session works.'),
        interval_seconds: z
          .number()
          .int()
          .min(5)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(
            `How often to update, in seconds (5–${MAX_WAIT_SECONDS}), when periodic_updates is on. It waits this long.`,
          ),
        confirm_before_action: z
          .boolean()
          .optional()
          .describe(
            'Whether, before a new request, the session must restate what it understood and lay out its ' +
              'plan as output (a result to hear, not a question) and wait for the user to say go.',
          ),
      },
    },
    async ({ periodic_updates, interval_seconds, confirm_before_action }) => {
      if (periodic_updates !== undefined) runtime.periodicUpdates = periodic_updates
      if (interval_seconds !== undefined) runtime.delaySeconds = interval_seconds
      if (confirm_before_action !== undefined) runtime.confirmPlan = confirm_before_action
      runtime.preferencesSet = true
      logCall('set_preferences', { periodic_updates, interval_seconds, confirm_before_action })
      return text(
        `Preferences set — periodic updates: ${runtime.periodicUpdates ? 'on' : 'off'}` +
          `${runtime.periodicUpdates ? ` every ~${runtime.delaySeconds ?? NARRATION_WAIT_SECONDS}s` : ''}; ` +
          `confirm before each action: ${runtime.confirmPlan ? 'on' : 'off'}.`,
      )
    },
  )

  server.registerTool(
    'set_delay',
    {
      title: 'Set the update interval',
      description:
        `Shortcut for the update interval alone (5–${MAX_WAIT_SECONDS}s), a ceiling: a call returns sooner ` +
        'once the session settles. Equivalent to set_preferences with interval_seconds.',
      inputSchema: {
        seconds: z
          .number()
          .int()
          .min(5)
          .max(MAX_WAIT_SECONDS)
          .describe(`Interval in seconds, 5 to ${MAX_WAIT_SECONDS} (it waits this long).`),
      },
    },
    async ({ seconds }) => {
      runtime.delaySeconds = seconds
      logCall('set_delay', { seconds })
      return text(`Update interval set to ~${seconds}s (a ceiling — returns sooner once the session settles).`)
    },
  )

  server.registerTool(
    'rename_session',
    {
      title: 'Rename a session',
      description: 'Change a session\'s display name, as shown in its prompt box and session pickers.',
      inputSchema: {
        session: z.string().describe('Session name, session id (or unique prefix), or pid.'),
        name: z.string().min(1).max(80).describe('The new display name.'),
      },
    },
    async ({ session, name }) => {
      try {
        const target = await resolveSession(session)
        await assertWritable(target)
        await renameSession(target, name)
        return text(`Renamed session ${target.sessionId.slice(0, 8)} to '${name}'.`)
      } catch (err) {
        return failure(err)
      }
    },
  )

  registerT3Tools(server)
  registerFileTools(server)
  registerTrackingTools(server)

  return server
}

// ---------------------------------------------------------------------------
// T3 Code threads.

/** What is left of the call ceiling for one CLI run, never less than 3 s. */
function cliBudget(startedAt: number): number {
  return Math.min(cliWaitCap(), Math.max(3_000, CALL_CEILING_MS - (Date.now() - startedAt)))
}

/** Log what a write the call stopped waiting for finally did. */
const logLate = (tool: string, detail: Record<string, unknown>) => (outcome: LateOutcome) =>
  logCall(`${tool}.late`, {
    ...detail,
    ok: outcome.ok,
    ms: outcome.ms,
    ...(outcome.ok ? {} : { errorType: errorType(outcome.error), error: outcome.error }),
  })

function assertT3Writable(): void {
  if (isReadOnly()) {
    throw new Error('This server is running read-only (CLAUDE_REMOTE_MCP_READONLY=1). No T3 thread can be started, messaged, steered, stopped or settled.')
  }
}

/**
 * Starts waiting on the user's spoken yes for a new worktree, keyed by code.
 * Shared across MCP sessions, like `runtime`, so a reconnect between the ask
 * and the yes does not lose it.
 */
const worktreeConfirms = new Map<string, { args: string; expires: number }>()
const CONFIRM_TTL_MS = 5 * 60_000

const isT3Session = async (sessionId: string): Promise<boolean> =>
  (await threadIdsForSession(sessionId).catch(() => [])).length > 0

/**
 * Hand a prompt to a session. A session that belongs to a T3 Code thread gets it
 * through T3: its messaging socket accepts the write and the prompt can vanish
 * without a receipt, so "delivered" could not be trusted. Others use the socket.
 *
 * A thread waiting on a question takes the next message as its answer, so it is
 * sent bare, without the relay notes.
 */
async function deliver(
  target: LiveSession,
  prompt: SentPrompt,
  bare: string,
  receipts: ReceiptListener,
  startedAt: number,
  interrupt = false,
): Promise<{ status?: string; reason?: string; pending?: boolean }> {
  const [threadId] = await threadIdsForSession(target.sessionId).catch(() => [])
  if (!threadId) return sendUserMessage(target, prompt.text, { receipts, receiptTimeoutMs: 2000, interrupt })
  if (interrupt) {
    throw new Error(
      `Nothing was sent: '${target.label}' is a T3 Code thread, which cannot be interrupted this way. ` +
        'Use t3_thread_stop to stop it, then send again, or t3_thread_steer to add to what it is doing.',
    )
  }
  prompt.answer = (await readPendingQuestions(target.sessionId)).length > 0
  const late = logLate('send_message', { thread: threadId })
  const { timedOut } = await runCli(['thread', 'send', '--json', threadId, '-'], {
    stdin: prompt.answer ? bare : prompt.text,
    timeoutMs: cliBudget(startedAt),
    onLate: outcome => {
      prompt.inFlight = false
      if (!outcome.ok) prompt.failed = String(outcome.error)
      late(outcome)
    },
  })
  if (timedOut) {
    prompt.inFlight = true
    return { pending: true }
  }
  // The answer reaches the transcript a moment after T3 takes it.
  for (let i = 0; prompt.answer && i < 8 && (await readPendingQuestions(target.sessionId)).length > 0; i++) {
    await sleep(375)
  }
  return {}
}

/** What a send says while the T3 CLI has not finished it. */
function pendingSend(label: string, cursor: string): string {
  return (
    `[session=${label} state=pending cursor="${cursor}"]\n` +
    `SPEAK: T3 is slow right now; your message to ${label} is still on its way.\n` +
    'It is NOT confirmed. Do not send it again: ' +
    NEXT_CHECK_DIRECTIVE(cursor, true)
  )
}

const ANSWERED_NOTE = 'It went in as the answer to the question the session was waiting on. Tell the user that.\n'

/** Say where to go when no running session has the name: an idle T3 thread has none. */
function withThreadHint(err: unknown): unknown {
  if (err instanceof Error && /No live session matches/i.test(err.message)) {
    return new Error(`${err.message} If it is a T3 Code thread, it may just be idle: send with t3_thread_send and check with t3_thread_show.`)
  }
  return err
}

/** Run a tool body (T3 or files) with entry, result and error logging. */
async function loggedCall(
  tool: string,
  detail: Record<string, unknown>,
  body: (startedAt: number) => Promise<{ text: string; state: string; extra?: Record<string, unknown> }>,
) {
  const startedAt = Date.now()
  logCall(tool, detail)
  try {
    const out = await body(startedAt)
    const result = tool.startsWith('t3_') ? replyText(out.text) : text(out.text)
    // What this call actually handed over, which for a result in parts is less than all of it.
    logCall(`${tool}.result`, { state: out.state, ms: Date.now() - startedAt, chars: result.content[0]!.text.length, ...out.extra })
    return result
  } catch (err) {
    logCall(`${tool}.error`, {
      ms: Date.now() - startedAt,
      ...(err instanceof RetiredError ? { retired: true } : {}),
      errorType: errorType(err),
    })
    return failure(err)
  }
}

/**
 * Newest-run statuses that mean no run is going. `cancelled` is left out: T3
 * also cancels a queued run when it steers that message into an earlier run,
 * which is still going. Such a thread is read live.
 */
const FINISHED = new Set(['completed', 'failed', 'interrupted'])

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** What a send says next: the answer is not in this result. */
const collectNext = (threadId: string, cursor: string) =>
  'You do NOT have the answer yet. ' +
  `Next required call: t3_thread_show thread="${threadId}" since="${cursor}". It waits for the answer. ` +
  'While it says state=working the thread is busy and the connection is fine: check again the same way. ' +
  'Do not send it again.'

/** The finished answers in a check, as a result body, and they count as collected. */
function handOver(threadId: string, checked: Checked): string {
  for (const sent of [...checked.done, ...checked.lost]) forget(threadId, sent.cursor)
  const { replies, done, lost } = checked
  const count = `${replies.length} message${replies.length === 1 ? '' : 's'}`
  return [
    done.length > 1 ? `This covers ${done.length} messages of the user's whose answers had not been collected. Tell them so.` : '',
    ...lost.map(s => `This message never appeared in the thread, so tell the user it did not get through: ${s.text ?? '(unknown)'}`),
    replies.length > 0
      ? `The whole answer, ${count} in order. Answer the user from all of it:\n${replies.map(r => r.text.trim()).join('\n\n')}`
      : done.length > 0
        ? 'The turn ended without a written reply.'
        : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** Answers that finished and were never collected, added to the next result about that thread. */
async function uncollected(threadId: string): Promise<string> {
  const sends = owedTo(threadId)
  if (sends.length === 0) return ''
  const checked = await checkSends(threadId, sends).catch(() => undefined)
  if (!checked || checked.done.length + checked.lost.length === 0) return ''
  return `\n\nEARLIER ANSWER NOT YET COLLECTED. Tell the user about it too.\n${handOver(threadId, checked)}`
}

/**
 * Wait, inside one call, for the answers to what was sent to a thread: the
 * T3 counterpart of get_reply.
 */
async function awaitAnswer(threadId: string, name: string, sends: Sent[], startedAt: number) {
  let checked = await checkSends(threadId, sends)
  const left = () => CALL_CEILING_MS - (Date.now() - startedAt)
  while (checked.done.length + checked.lost.length === 0 && checked.thread.pending === 0 && left() > 1_000) {
    await sleep(Math.min(750, left() - 750))
    checked = await checkSends(threadId, sends)
  }
  const asking = checked.thread.pending > 0
  const open = checked.open[0]
  const state = asking ? 'needs_answer' : open ? 'working' : 'finished'
  const status = checked.thread.runs.at(-1)?.status
  const answered = checked.done.length > 0
  const body = handOver(threadId, checked)
  const opening = say(checked.replies.map(r => r.text).join('\n'))
  let failed = ''
  if (status === 'failed' && !open) {
    const reason = await readRunError(threadId)
    failed = `${name} failed. ${reason ? say(reason) : 'Send it again if you still want it done.'}`
  }
  const spoken = asking
    ? `${name} needs an answer from you. ${opening}`
    : failed ||
      (answered
        ? `${name} answered. ${opening || 'It finished without a written reply.'}`
        : open
          ? `${name} is still working on it. I'm connected and will check again.`
          : `Your message to ${name} did not get through.`)
  const next = asking
    ? 'Ask the user the question, and send what they say with t3_thread_send. What the thread has written is here or in a later check.'
    : open
      ? `${answered ? 'A newer message is still being worked on. ' : 'Nothing is wrong with the connection: the thread is still working. '}` +
        `Next required call: t3_thread_show thread="${threadId}" since="${open.cursor}". Do not send the message again, ` +
        'and never tell the user you cannot connect.'
      : ''
  return {
    text:
      `[t3 state=${state} status=${status ?? 'idle'} thread=${threadId}${open ? ` cursor="${open.cursor}"` : ''}]\n` +
      `SPEAK: ${spoken.trim()}` +
      [body, next].filter(Boolean).map(part => `\n\n${part}`).join(''),
    state,
    extra: { thread: threadId, status, replies: checked.replies.length, waitedMs: Date.now() - startedAt },
  }
}

function registerT3Tools(server: McpServer): void {
  server.registerTool(
    't3_thread_list',
    {
      title: 'List T3 Code threads',
      description:
        "Name the user's open T3 Code threads, newest first, with what each is doing. Settled threads are " +
        'left out. Give a project name for one project; leave it out for every project.',
      inputSchema: {
        project: z.string().optional().describe('Project name (or folder name). Omit for all projects.'),
        detailed: z.boolean().optional().describe('Name every thread in the spoken line, not just the first few.'),
      },
    },
    async ({ project, detailed }) => {
      describeClientOnce(server)
      return loggedCall('t3_thread_list', { project, detailed }, async () => {
        // From the database, not the CLI: the CLI takes 2-30 s depending on
        // load, which a voice call cannot afford for a read.
        const target = project ? await resolveProject(project) : undefined
        const rows = (await listThreads(target?.id)).map(t => ({
          id: t.id,
          title: t.title,
          status: statusWord(t.status, t.pendingRequests),
          project: t.projectTitle,
        }))
        const scope = target ? `in ${target.title}` : 'across your projects'

        if (rows.length === 0) {
          return { text: `[t3 state=listed count=0]\nSPEAK: No open threads ${scope}.`, state: 'listed', extra: { count: 0 } }
        }
        const cap = detailed ? rows.length : 6
        const spoken = rows
          .slice(0, cap)
          .map(r => `${r.title} (${r.status}${target ? '' : `, ${r.project}`})`)
          .join('; ')
        const more = rows.length > cap ? `; and ${rows.length - cap} more` : ''
        const lines = rows.map(r => `- ${r.title} | ${r.status} | project=${r.project} | thread=${r.id}`)
        return {
          text:
            `[t3 state=listed count=${rows.length}]\n` +
            `SPEAK: ${plural(rows.length, 'open thread')} ${scope}: ${spoken}${more}.\n\n` +
            `${lines.join('\n')}\n\n` +
            '(For you, not to read aloud. Check on one with t3_thread_show; message one with t3_thread_send; ' +
              'steer one that is working with t3_thread_steer; ' +
              'settle one whose job is done with t3_thread_settle.)',
          state: 'listed',
          extra: { count: rows.length, scope: target ? 'project' : 'all' },
        }
      })
    },
  )

  server.registerTool(
    't3_thread_start',
    {
      title: 'Start a T3 Code thread',
      description:
        'Start a new T3 Code thread in a project with the user\'s message as its first request, and return at ' +
        'once (check on it later with t3_thread_show). Runs in the project folder unless `worktree` is set. ' +
        'A worktree start takes two calls: the first starts nothing and returns a code and a question for ' +
        'the user; only after they say yes out loud, call again with the same arguments plus that code as ' +
        '`confirm`.',
      inputSchema: {
        project: z.string().min(1).describe('Project name (or folder name).'),
        message: z.string().min(1).describe(VERBATIM),
        title: z.string().optional().describe('Thread title. Defaults to the message\'s first line.'),
        worktree: z
          .string()
          .optional()
          .describe('Run in a new git worktree based on this branch, tag or commit (for example main). Needs a confirm.'),
        branch: z.string().optional().describe('Branch name for the new worktree.'),
        provider: z.string().optional().describe('Provider instance id. Pass with model.'),
        model: z.string().optional().describe('Model slug. Defaults to the project\'s default model.'),
        confirm: z
          .string()
          .optional()
          .describe('The code a previous worktree call returned, sent only after the user said yes.'),
      },
    },
    async ({ project, message, title, worktree, branch, provider, model, confirm }) => {
      describeClientOnce(server)
      return loggedCall(
        't3_thread_start',
        { project, messageChars: size(message), titleChars: size(title), worktree, branch, provider, model, confirm: confirm !== undefined },
        async startedAt => {
          assertT3Writable()
          if (branch && !worktree) throw new Error('A branch name only applies to a worktree start: also say which base to use.')
          if (provider && !model) throw new Error('A provider needs a model too.')
          const target = await resolveProject(project)
          const args = ['thread', 'start', '--json']
          const cleanTitle = title ? safeTitle(title) : ''
          if (cleanTitle) args.push('--title', cleanTitle)
          if (provider) args.push('--provider', checkId(provider, 'provider id'))
          if (model) args.push('--model', checkId(model, 'model'))

          if (worktree) {
            checkId(worktree, 'worktree base')
            if (branch) checkId(branch, 'branch name')
            const key = JSON.stringify({ project: target.id, message, title: cleanTitle, worktree, branch, provider, model })
            const now = Date.now()
            for (const [code, entry] of worktreeConfirms) if (entry.expires < now) worktreeConfirms.delete(code)

            if (confirm === undefined) {
              const code = randomBytes(4).toString('hex')
              worktreeConfirms.set(code, { args: key, expires: now + CONFIRM_TTL_MS })
              return {
                text:
                  `[t3 state=confirm_worktree code=${code}]\n` +
                  `SPEAK: Start a new thread in ${target.title} on a new worktree from ${worktree}? Say yes to confirm.\n\n` +
                  'Nothing has been started. Ask the user the SPEAK line and wait. Only if they say yes out loud, ' +
                  `call t3_thread_start again with exactly the same arguments plus confirm="${code}". ` +
                  'If they say no or anything else, do not call it. The code expires in 5 minutes.',
                state: 'confirm_worktree',
              }
            }
            const pending = worktreeConfirms.get(confirm)
            // Consumed before anything else can await, so a second call with
            // the same code cannot also start a thread.
            worktreeConfirms.delete(confirm)
            if (!pending || pending.expires < now) {
              throw new Error('That confirm code is unknown, used or expired. Ask the user again: call without confirm.')
            }
            if (pending.args !== key) {
              throw new Error('That confirm code was given for a different start. Ask the user again: call without confirm.')
            }
            args.push('--worktree', worktree)
            if (branch) args.push('--branch', branch)
          }

          args.push(checkId(target.id, 'project id'), '-')
          const name = cleanTitle || titleFrom(message)
          const cursor = nextSentAt()
          const { stdout, ms, timedOut } = await runCli(args, {
            stdin: message,
            timeoutMs: cliBudget(startedAt),
            onLate: logLate('t3_thread_start', { project: target.title }),
          })
          if (timedOut) {
            return {
              text:
                '[t3 state=pending]\n' +
                `SPEAK: T3 is slow right now, so "${name}" is still being started in ${target.title}. ` +
                'Ask me to list the threads in a minute to see it.\n\n' +
                'The start is still running and was not cut off. Do not call t3_thread_start again for it: ' +
                `check with t3_thread_list project="${target.title}".`,
              state: 'pending',
              extra: { worktree: worktree !== undefined, cliMs: ms },
            }
          }
          let threadId = ''
          try {
            const out = parseJson(stdout) as Record<string, unknown>
            const nested = out.thread as Record<string, unknown> | undefined
            threadId = String(out.threadId ?? nested?.threadId ?? out.id ?? '')
          } catch {
            // No id to report: a guessed one would point the follow-up at nothing.
          }
          if (threadId) remember(threadId, cursor, message)
          return {
            text:
              `[t3 state=started${threadId ? ` thread=${threadId} cursor="${cursor}"` : ''}]\n` +
              `SPEAK: Started "${name}" in ${target.title}${worktree ? ' on a new worktree' : ''}.\n\n` +
              (threadId
                ? collectNext(threadId, cursor)
                : `T3 did not say the new thread's id. Find it with t3_thread_list project="${target.title}", ` +
                  `or check on it with t3_thread_show thread="${name}".`),
            state: 'started',
            extra: { thread: threadId, worktree: worktree !== undefined, cliMs: ms },
          }
        },
      )
    },
  )

  server.registerTool(
    't3_thread_send',
    {
      title: 'Send a message to a T3 Code thread',
      description:
        ROUTING_RULE +
        'Send the user\'s message to a T3 Code thread, named by its title, and return at once. A busy ' +
        'thread takes it as its next turn; nothing is interrupted. To change or add to what it is doing right ' +
        'now, use t3_thread_steer instead. Check on it with t3_thread_show.',
      inputSchema: {
        thread: z.string().min(1).describe('Thread title (or id).'),
        message: z.string().min(1).describe(VERBATIM),
        project: z.string().optional().describe('Project name, to narrow the thread lookup.'),
      },
    },
    async ({ thread, message, project }) => {
      describeClientOnce(server)
      return loggedCall('t3_thread_send', { thread, project, messageChars: size(message) }, async startedAt => {
        assertT3Writable()
        const projectId = project ? (await resolveProject(project)).id : undefined
        const target = await resolveThread(thread, projectId)
        const busy = isBusy(target.status)
        const cursor = nextSentAt()
        const late = logLate('t3_thread_send', { thread: target.id })
        const { ms, timedOut } = await runCli(['thread', 'send', '--json', target.id, '-'], {
          stdin: message,
          timeoutMs: cliBudget(startedAt),
          onLate: outcome => {
            if (!outcome.ok) forget(target.id, cursor)
            late(outcome)
          },
        })
        // Only now: a send that failed returns an error alone, and must not use up an earlier answer.
        const earlier = timedOut ? '' : await uncollected(target.id)
        remember(target.id, cursor, message)
        if (timedOut) {
          return {
            text:
              `[t3 state=pending thread=${target.id} cursor="${cursor}"]\n` +
              `SPEAK: T3 is slow right now; your message to ${target.title} is still on its way.\n\n` +
              `The send is still running and was not cut off. ${collectNext(target.id, cursor)}`,
            state: 'pending',
            extra: { thread: target.id, busy, cliMs: ms },
          }
        }
        return {
          text:
            `[t3 state=sent thread=${target.id} cursor="${cursor}"]\n` +
            `SPEAK: Sent to ${target.title}.${busy ? " It's busy, so it will pick this up next." : ''}\n\n` +
            `${collectNext(target.id, cursor)}${earlier}`,
          state: 'sent',
          extra: { thread: target.id, busy, cliMs: ms },
        }
      })
    },
  )

  server.registerTool(
    't3_thread_show',
    {
      title: 'Check on a T3 Code thread',
      description:
        'Get a T3 Code thread\'s answer, or say where it stands. After sending it a message, call this with ' +
        'the cursor as `since`: it waits for the answer and returns all of it, or says the thread is still ' +
        'working, in which case call it again the same way. Answer the user from the whole answer, not the ' +
        'spoken line alone.',
      inputSchema: {
        thread: z.string().min(1).describe('Thread title (or id).'),
        project: z.string().optional().describe('Project name, to narrow the thread lookup.'),
        messages: z.number().int().min(1).optional().describe('How many recent messages to include (default 3).'),
        since: z.string().optional().describe('Cursor from t3_thread_send, t3_thread_steer, t3_thread_start or a previous check.'),
      },
    },
    async ({ thread, project, messages, since }) => {
      describeClientOnce(server)
      return loggedCall('t3_thread_show', { thread, project, messages }, async startedAt => {
        const projectId = project ? (await resolveProject(project)).id : undefined
        const target = await resolveThread(thread, projectId)
        // The database answers in milliseconds; the CLI in 2-30 s. The CLI
        // is only asked about an id the database does not know.
        let name: string
        let rawStatus: string | undefined
        let status: string
        let all: { role?: string; text?: string }[]
        let source: string
        if (target.known) {
          name = target.known.title || target.title
          rawStatus = target.known.status
          status = statusWord(rawStatus, target.known.pendingRequests)
          const sends = [...owedTo(target.id)]
          if (since !== undefined && !Number.isNaN(Date.parse(since)) && !sends.some(s => s.cursor === since)) {
            sends.push(sentWith(target.id, since))
          }
          // Nothing sent from here but the thread is busy: wait for the turn it is on.
          if (sends.length === 0 && isBusy(rawStatus) && target.known.pendingRequests === 0) {
            const asked = await lastAskedAt(target.id)
            if (asked) sends.push({ cursor: asked })
          }
          if (sends.length > 0) return awaitAnswer(target.id, name, sends, startedAt)
          all = await readMessages(target.id, Math.max(50, messages ?? 0))
          source = 'db'
        } else {
          const { stdout } = await runCli(['thread', 'show', '--messages', String(Math.max(50, messages ?? 0)), '--json', target.id], {
            timeoutMs: cliBudget(startedAt),
          })
          const out = parseJson(stdout) as {
            thread?: { title?: string; status?: string; pendingRequestCount?: number }
            messages?: { role?: string; text?: string }[]
          }
          const info = out.thread ?? {}
          name = info.title || target.title
          rawStatus = info.status
          status = statusWord(info.status, info.pendingRequestCount ?? 0)
          all = Array.isArray(out.messages) ? out.messages : []
          source = 'cli'
        }
        const lastReply = [...all].reverse().find(isWrittenReply)
        // A reply older than the newest message does not answer it.
        const unanswered = lastReply !== undefined && all.slice(all.lastIndexOf(lastReply) + 1).some(m => m.role === 'user')
        const stale = source === 'db' && (await workedSinceReply(target.id, all as T3Message[]))
        const reply = stale
          ? status === 'done'
            ? 'It finished without a written reply.'
            : 'No reply to the latest message yet.'
          : lastReply
          ? `${unanswered ? 'No reply to the latest message yet. The one before was' : 'Last reply'}: ${say(lastReply.text ?? '')}`
          : all.length >= 50
            ? 'No reply in its recent messages.'
            : 'No reply yet.'
        // "Failed" alone sounds as if a reply may still come.
        let failed: string | undefined
        if (rawStatus === 'failed') {
          const reason = await readRunError(target.id)
          failed =
            `${name} failed${unanswered ? ' and did not deal with your latest message' : ''}. ` +
            (reason ? say(reason) : 'Send it again if you still want it done.')
        }
        // An answer can be several messages of one turn.
        const runId = (lastReply as T3Message | undefined)?.runId
        const answer = runId === undefined ? (lastReply ? [lastReply] : []) : await readRunReplies(target.id, runId)
        const whole = answer.map(m => (m.text ?? '').trim()).join('\n\n')
        const about = stale || unanswered ? ' It does not answer the newest message.' : ''
        const shown = all
          .slice(-(messages ?? 3))
          .map(m =>
            (runId === undefined ? m === lastReply : isWrittenReply(m) && (m as T3Message).runId === runId)
              ? `[${m.role}] (in the latest reply, whole above)`
              : `[${m.role ?? '?'}] ${(m.text ?? '').trim()}`,
          )
        return {
          text:
            `[t3 state=shown status=${rawStatus ?? 'idle'} thread=${target.id}]\n` +
            `SPEAK: ${failed ?? `${name} ${status === 'needs an answer' ? 'needs an answer' : `is ${status}`}. ${reply}`}\n\n` +
            (whole ? `The latest written reply, whole.${about} Answer from all of it:\n${whole}\n\n` : '') +
            (shown.length > 0 ? `Recent messages (for you):\n${shown.join('\n\n')}` : 'No messages yet.'),
          state: 'shown',
          extra: { thread: target.id, status: rawStatus, source },
        }
      })
    },
  )

  server.registerTool(
    't3_thread_settle',
    {
      title: 'Settle a T3 Code thread once its job is done',
      description:
        'Settle a T3 Code thread once its job is done, named by its title, so it no longer appears in t3_thread_list. ' +
        'Use it only after t3_thread_show shows the thread is done and its job is really complete. A thread ' +
        'that is working, queued or waiting on an answer is left as it is, and nothing changes.',
      inputSchema: {
        thread: z.string().min(1).describe('Thread title (or id).'),
        project: z.string().optional().describe('Project name, to narrow the thread lookup.'),
      },
    },
    async ({ thread, project }) => {
      describeClientOnce(server)
      return loggedCall('t3_thread_settle', { thread, project }, async startedAt => {
        assertT3Writable()
        const projectId = project ? (await resolveProject(project)).id : undefined
        const target = await resolveThread(thread, projectId)
        const leftAlone = (
          name: string,
          why: string,
          state: 'busy' | 'waiting',
          extra: Record<string, unknown>,
          note = '',
        ) => ({
          text:
            `[t3 state=${state} thread=${target.id}]\n` +
            `SPEAK: ${name} ${why}, so I left it as it is.\n\n` +
            `Nothing was settled. Check on it with t3_thread_show and settle it once it is done.${note}`,
          state,
          extra: { thread: target.id, ...extra },
        })
        // The database answers in milliseconds: refuse what it already shows
        // busy before spending a CLI call. T3's live state is checked again
        // just before settling.
        if (target.known && target.known.pendingRequests > 0) {
          return leftAlone(target.title, 'is waiting on an answer from you', 'waiting', { source: 'db' })
        }
        if (target.known && isBusy(target.known.status)) {
          return leftAlone(target.title, 'is still working', 'busy', { status: target.known.status, source: 'db' })
        }
        const result = await settleThread(target.id, {
          timeoutMs: cliBudget(startedAt),
          onLate: logLate('t3_thread_settle', { thread: target.id }),
          onRevokeError: error => logCall('t3_thread_settle.revoke_failed', { thread: target.id, errorType: errorType(error) }),
        })
        const name = target.known ? target.title : (result.title ?? target.title)
        const revokeNote = result.revokeError
          ? `\n\nNote: the one-time T3 sign-in used for this could not be revoked (${brief(result.revokeError, 200)}). ` +
            'It is logged as t3_thread_settle.revoke_failed.'
          : ''
        const extra = { thread: target.id, ...(result.revokeError ? { revokeFailed: true } : {}) }
        switch (result.outcome) {
          case 'waiting':
            return leftAlone(name, 'is waiting on an answer from you', 'waiting', { ...extra, source: 't3' }, revokeNote)
          case 'busy':
            return leftAlone(name, result.why ?? 'is still working', 'busy', { ...extra, status: result.status, source: 't3' }, revokeNote)
          case 'already':
            return {
              text: `[t3 state=already_settled thread=${target.id}]\nSPEAK: ${name} is already settled.${revokeNote}`,
              state: 'already_settled',
              extra,
            }
          case 'archived':
            return {
              text: `[t3 state=archived thread=${target.id}]\nSPEAK: ${name} is archived, so I left it as it is.${revokeNote}`,
              state: 'archived',
              extra,
            }
          case 'pending':
            return {
              text:
                `[t3 state=pending thread=${target.id}]\n` +
                `SPEAK: T3 is slow right now; ${name} is still being settled.\n\n` +
                'Settling is still running and was not cut off. Do not settle it again: check with ' +
                't3_thread_list in a minute; once it is settled it is no longer listed.',
              state: 'pending',
              extra,
            }
          case 'settled':
            return {
              text:
                `[t3 state=settled thread=${target.id}]\n` +
                `SPEAK: Settled ${name}.\n\n` +
                `It no longer appears in t3_thread_list. To reopen it, send it a message with t3_thread_send ` +
                `thread="${target.id}".${revokeNote}`,
              state: 'settled',
              extra,
            }
        }
      })
    },
  )

  server.registerTool(
    't3_thread_steer',
    {
      title: 'Steer a running T3 Code thread',
      description:
        ROUTING_RULE +
        "Put the user's message into the turn a T3 Code thread is running now, named by its title. The agent " +
        'reads it while it works, and nothing is stopped. Use it when the user wants to change or add to what ' +
        'the thread is doing right now; use t3_thread_send when the message can wait for its next turn. A ' +
        'thread that is not working, has not started its turn, or is waiting on an answer is sent nothing.',
      inputSchema: {
        thread: z.string().min(1).describe('Thread title (or id).'),
        message: z.string().min(1).describe(VERBATIM),
        project: z.string().optional().describe('Project name, to narrow the thread lookup.'),
      },
    },
    async ({ thread, message, project }) => {
      describeClientOnce(server)
      return loggedCall('t3_thread_steer', { thread, project, messageChars: size(message) }, async startedAt => {
        assertT3Writable()
        const projectId = project ? (await resolveProject(project)).id : undefined
        const target = await resolveThread(thread, projectId)
        const check = `t3_thread_show thread="${target.id}"`
        const sendInstead = 'If the user wants it sent anyway, t3_thread_send sends it as a normal message.'
        const notSent = (
          state: 'idle' | 'waiting' | 'no_turn',
          why: string,
          note: string,
          extra: Record<string, unknown>,
          fields = '',
        ) => ({
          text:
            `[t3 state=${state} thread=${target.id}${fields}]\n` +
            `SPEAK: ${why}, so your message was not sent.\n\n${note}`,
          state,
          extra: { thread: target.id, ...extra },
        })
        const idle = (name: string, extra: Record<string, unknown>, note = '') =>
          notSent('idle', `${name} is not working right now`, `There is no turn to steer. ${sendInstead}${note}`, extra)
        const waiting = (name: string, extra: Record<string, unknown>, note = '') =>
          notSent(
            'waiting',
            `${name} is waiting on an answer from you`,
            `A steer is never used as that answer. Read the question with ${check}.${note}`,
            extra,
          )
        // The database answers in milliseconds: a thread that waits on an
        // answer, or whose last run has ended, needs no CLI call or T3
        // sign-in. Anything else is read live.
        if (target.known && target.known.pendingRequests > 0) return waiting(target.title, { source: 'db' })
        if (target.known && FINISHED.has(target.known.status ?? '')) {
          return idle(target.title, { status: target.known.status, source: 'db' })
        }
        const cursor = nextSentAt()
        const result = await steerThread(target.id, message, {
          timeoutMs: cliBudget(startedAt),
          onLate: (outcome, delivery) =>
            logLate('t3_thread_steer', { thread: target.id, ...(outcome.ok ? { delivery: delivery ?? 'unknown' } : {}) })(outcome),
          onRevokeError: error => logCall('t3_thread_steer.revoke_failed', { thread: target.id, errorType: errorType(error) }),
        })
        const name = target.known ? target.title : (result.title ?? target.title)
        const revokeNote = result.revokeError
          ? `\n\nNote: the one-time T3 sign-in used for this could not be revoked (${brief(result.revokeError, 200)}). ` +
            'It is logged as t3_thread_steer.revoke_failed.'
          : ''
        const extra = {
          thread: target.id,
          source: 't3',
          ...(result.status ? { status: result.status } : {}),
          ...(result.reason ? { reason: brief(result.reason, 300) } : {}),
          ...(result.revokeError ? { revokeFailed: true } : {}),
        }
        const reason = result.reason ?? ''
        let earlier = ''
        if (result.outcome === 'sent' || result.outcome === 'unconfirmed') {
          earlier = await uncollected(target.id)
          remember(target.id, cursor, message)
        }
        switch (result.outcome) {
          case 'idle':
            return idle(name, extra, revokeNote)
          case 'waiting':
            return waiting(name, extra, revokeNote)
          case 'no_turn': {
            // With a status, its live state showed no turn; without one, T3 refused the steer.
            const why = !result.status
              ? `${name} has no turn that can take it right now`
              : result.status === 'waiting'
                ? `${name} is between turns, waiting on background work`
                : `${name} has not started its turn yet`
            return notSent(
              'no_turn',
              why,
              `${reason ? `T3 refused the steer: ${reason}\n` : ''}Check on it with ${check}. ${sendInstead}${revokeNote}`,
              extra,
              result.status ? ` status=${result.status}` : '',
            )
          }
          case 'unconfirmed':
            return {
              text:
                `[t3 state=unconfirmed thread=${target.id} cursor="${cursor}"]\n` +
                `SPEAK: T3 did not confirm your message to ${name}; it may still have arrived.\n\n` +
                `The message may have gone out, but T3 did not confirm it (${reason}). Do not send it again, ` +
                `as a steer or with t3_thread_send: it could arrive twice. Check with ${check} since="${cursor}".${revokeNote}${earlier}`,
              state: 'unconfirmed',
              extra,
            }
          case 'sent': {
            const delivery = result.delivery ?? 'unknown'
            if (delivery === 'steered') {
              return {
                text:
                  `[t3 state=steered thread=${target.id} cursor="${cursor}"]\n` +
                  `SPEAK: Steered ${name}; it will read your message while it works.\n\n` +
                  `${collectNext(target.id, cursor)}${revokeNote}${earlier}`,
                state: 'steered',
                extra,
              }
            }
            const how =
              delivery === 'queued'
                ? 'but it was queued for its next turn, not steered'
                : delivery === 'started'
                  ? 'but it started a new turn instead of steering one'
                  : delivery === 'restarted'
                    ? 'but it restarted the turn instead of steering it'
                    : 'but T3 did not say it was steered'
            return {
              text:
                `[t3 state=sent thread=${target.id} delivery=${brief(delivery, 40)} cursor="${cursor}"]\n` +
                `SPEAK: ${name} got your message, ${how}.\n\n` +
                `T3 took the message. ${collectNext(target.id, cursor)}${revokeNote}${earlier}`,
              state: 'sent',
              extra: { ...extra, delivery: brief(delivery, 40) },
            }
          }
        }
      })
    },
  )

  server.registerTool(
    't3_thread_stop',
    {
      title: 'Stop a T3 Code thread',
      description:
        "Stop a T3 Code thread's running turn, named by its title. Use it only when the user asks to stop " +
        'a thread. A thread that is not working is left as it is. A thread waiting on an answer is stopped ' +
        "too. Whether it really stopped is read back from T3's own state.",
      inputSchema: {
        thread: z.string().min(1).describe('Thread title (or id).'),
        project: z.string().optional().describe('Project name, to narrow the thread lookup.'),
      },
    },
    async ({ thread, project }) => {
      describeClientOnce(server)
      return loggedCall('t3_thread_stop', { thread, project }, async startedAt => {
        assertT3Writable()
        const projectId = project ? (await resolveProject(project)).id : undefined
        const target = await resolveThread(thread, projectId)
        const idle = (name: string, extra: Record<string, unknown>, note = '') => ({
          text:
            `[t3 state=idle thread=${target.id}]\n` +
            `SPEAK: ${name} is not working right now, so there is nothing to stop.\n\n` +
            `Nothing was changed.${note}`,
          state: 'idle',
          extra: { thread: target.id, ...extra },
        })
        // The database answers in milliseconds: a thread whose last run has
        // ended and that waits on nothing needs no CLI call or T3 sign-in.
        // Anything else, including a status it does not know, is read live.
        if (target.known && target.known.pendingRequests === 0 && FINISHED.has(target.known.status ?? '')) {
          return idle(target.title, { status: target.known.status, source: 'db' })
        }
        const result = await stopThread(target.id, {
          timeoutMs: cliBudget(startedAt),
          onRevokeError: error => logCall('t3_thread_stop.revoke_failed', { thread: target.id, errorType: errorType(error) }),
        })
        const name = target.known ? target.title : (result.title ?? target.title)
        const revokeNote = result.revokeError
          ? `\n\nNote: the one-time T3 sign-in used for this could not be revoked (${brief(result.revokeError, 200)}). ` +
            'It is logged as t3_thread_stop.revoke_failed.'
          : ''
        const extra = {
          thread: target.id,
          source: 't3',
          ...(result.wasWaiting ? { wasWaiting: true } : {}),
          ...(result.revokeError ? { revokeFailed: true } : {}),
        }
        switch (result.outcome) {
          case 'idle':
            return idle(name, extra, revokeNote)
          case 'stopping':
            return {
              text:
                `[t3 state=stopping thread=${target.id}]\n` +
                `SPEAK: I asked ${name} to stop; it is still winding down.\n\n` +
                'T3 took the stop, but did not yet show the run as ended. Do not stop it again: check with ' +
                `t3_thread_show thread="${target.id}" in a moment.${revokeNote}`,
              state: 'stopping',
              extra,
            }
          case 'stopped':
            return {
              text:
                `[t3 state=stopped thread=${target.id}]\n` +
                `SPEAK: Stopped ${name}${result.wasWaiting ? '; it was waiting on an answer from you' : ''}.\n\n` +
                `T3 shows no run going.${revokeNote}`,
              state: 'stopped',
              extra,
            }
        }
      })
    },
  )
}

// ---------------------------------------------------------------------------
// Project files, read-only, locked to the files root (see files.ts).

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

function registerFileTools(server: McpServer): void {
  const pathArg = z
    .string()
    .optional()
    .describe(`A path under the files root (${ROOT_LABEL}), relative to it or absolute. Omit for the root itself.`)
  const includeIgnored = z.boolean().optional().describe('Also look inside .git and node_modules folders (skipped by default).')

  server.registerTool(
    'read_file',
    {
      title: 'Read a project file',
      description:
        `Read one text file under the files root (${ROOT_LABEL}); nothing outside it can be read. Returns numbered ` +
        'lines. At most the first 256 KB of a file is read, and binary files are not shown. Use offset and limit for a ' +
        'part of a long file. The retired tracking files (open-items.md, done.md, usage-log.md, t3-state.json and ' +
        'briefs/ in AgenticBizGenerator/tracking) are retired and cannot be read; get thread state with t3_thread_list and t3_thread_show.',
      inputSchema: {
        path: z.string().min(1).describe(`The file, relative to the files root (${ROOT_LABEL}) or absolute under it.`),
        offset: z.number().int().min(1).optional().describe('First line to show, counted from 1 (default 1).'),
        limit: z.number().int().min(1).max(5000).optional().describe('How many lines to show (default: all that fit).'),
      },
      annotations: READ_ONLY,
    },
    async ({ path, offset, limit }) => loggedCall('read_file', { path, offset, limit }, () => readFile({ path, offset, limit })),
  )

  server.registerTool(
    'list_files',
    {
      title: 'List project files',
      description:
        `List a folder under the files root (${ROOT_LABEL}); nothing outside it can be listed. Folders end in /, ` +
        'links end in @ and are never followed. At most 500 entries; .git and node_modules are skipped unless asked.',
      inputSchema: {
        path: pathArg,
        recursive: z.boolean().optional().describe('Include everything below the folder, not just what is directly in it.'),
        glob: z
          .string()
          .optional()
          .describe('Only entries matching this pattern, e.g. *.ts or src/**/*.md. A pattern without / matches the name.'),
        include_ignored: includeIgnored,
      },
      annotations: READ_ONLY,
    },
    async args => loggedCall('list_files', { ...args }, () => listFiles(args)),
  )

  server.registerTool(
    'search_files',
    {
      title: 'Search project files',
      description:
        `Search text files under the files root (${ROOT_LABEL}) for a regular expression; nothing outside it is ` +
        'searched. Returns path:line:text, at most 200 matches. Skips binary files, files over 1 MB, links, and ' +
        '.git and node_modules unless asked.',
      inputSchema: {
        pattern: z.string().min(1).describe('A JavaScript regular expression, or plain text with literal set.'),
        literal: z.boolean().optional().describe('Search for the pattern as plain text, not as a regular expression.'),
        path: pathArg.describe(`A file or folder under the files root (${ROOT_LABEL}) to search. Omit for the whole root.`),
        glob: z.string().optional().describe('Only search files matching this pattern, e.g. *.ts. A pattern without / matches the name.'),
        ignore_case: z.boolean().optional().describe('Match regardless of upper and lower case.'),
        include_ignored: includeIgnored,
      },
      annotations: READ_ONLY,
    },
    async args => {
      const { pattern, ...rest } = args
      return loggedCall('search_files', { ...rest, patternChars: size(pattern) }, () => searchFiles(args))
    },
  )
}

// ---------------------------------------------------------------------------
// Tracking folder writes, locked to the tracking folder (see tracking.ts).

function assertTrackingWritable(): void {
  if (isReadOnly()) {
    throw new Error('This server is running read-only (CLAUDE_REMOTE_MCP_READONLY=1). Nothing can be written or deleted.')
  }
}

function registerTrackingTools(server: McpServer): void {
  const where = `the tracking folder (${TRACKING_LABEL})`
  server.registerTool(
    'write_file',
    {
      title: 'Write a tracking file',
      description:
        `Create, overwrite or append to one text file in ${where}; nothing outside it can be written. Missing ` +
        'subfolders inside it are created. Never writes through a symlink or junction. At most 1 MB per call; an ' +
        'append may not make the file larger than 10 MB. Text only. The retired tracking files (open-items.md, ' +
        'done.md, usage-log.md, t3-state.json and briefs/) are retired and cannot be changed.',
      inputSchema: {
        path: z.string().min(1).describe(`The file, relative to ${where} or absolute in it.`),
        content: z.string().describe('The text to write.'),
        mode: z
          .enum(['overwrite', 'append', 'create_only'])
          .optional()
          .describe('overwrite (default) replaces the file whole; append adds to its end; create_only only creates a new file and leaves an existing one as it is.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ path, content, mode }) =>
      loggedCall('write_file', { path, mode: mode ?? 'overwrite', bytes: Buffer.byteLength(content) }, async () => {
        assertTrackingWritable()
        return writeFile({ path, content, mode })
      }),
  )

  server.registerTool(
    'delete_file',
    {
      title: 'Delete a tracking file',
      description:
        `Delete one file in ${where}; nothing outside it can be deleted. Never deletes a folder, the tracking ` +
        'folder itself, or anything through a symlink or junction. The retired tracking files (open-items.md, ' +
        'done.md, usage-log.md, t3-state.json and briefs/) are retired and cannot be changed.',
      inputSchema: {
        path: z.string().min(1).describe(`The file, relative to ${where} or absolute in it.`),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ path }) =>
      loggedCall('delete_file', { path }, async () => {
        assertTrackingWritable()
        return deleteFile({ path })
      }),
  )
}
