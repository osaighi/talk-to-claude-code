/**
 * Waiting for a T3 Code thread's answer.
 *
 * A voice client sends a message and may never come back for the reply, or come
 * back too early. So every send is remembered until its answer has been handed
 * over, and a check waits for it, as get_reply does for a session.
 */
import { isWrittenReply, readThreadSince, type ThreadSince } from './t3.js'

export interface Sent {
  /** When it was sent: the cursor the client holds. */
  cursor: string
  /** What was sent, to find it in the thread. Unknown for a cursor from before a restart. */
  text?: string
}

/** A message the thread still has not shown after this long did not arrive. */
const LOST_AFTER_MS = 10 * 60_000
const ACTIVE = new Set(['preparing', 'starting', 'running', 'queued', 'waiting'])

/** Sends whose answers have not been collected, oldest first. Shared by every client connection. */
const owed = new Map<string, Sent[]>()
/** Every send, collected or not: where one question's answer ends and the next one's begins. */
const history = new Map<string, Sent[]>()

/** The send behind a cursor, or just the cursor when it is from before a restart. */
export const sentAt = (threadId: string, cursor: string): Sent =>
  history.get(threadId)?.find(s => s.cursor === cursor) ?? { cursor }

export const owedTo = (threadId: string): Sent[] => owed.get(threadId) ?? []

export function remember(threadId: string, cursor: string, text: string): void {
  owed.set(threadId, [...owedTo(threadId), { cursor, text }])
  history.set(threadId, [...(history.get(threadId) ?? []), { cursor, text }])
}

export function forget(threadId: string, cursor: string): void {
  const left = owedTo(threadId).filter(s => s.cursor !== cursor)
  if (left.length > 0) owed.set(threadId, left)
  else owed.delete(threadId)
}

export interface Checked {
  /** Sends whose turn has ended. */
  done: Sent[]
  /** Sends still being worked on, or not yet in the thread. */
  open: Sent[]
  /** Sends that never turned up in the thread. */
  lost: Sent[]
  /** Every reply to the finished sends, in order. */
  replies: ThreadSince['messages']
  thread: ThreadSince
}

/** Where each send stands, from the thread as it is now. */
export async function checkSends(threadId: string, sends: Sent[]): Promise<Checked> {
  const from = sends.map(s => s.cursor).sort()[0]!
  const thread = await readThreadSince(threadId, from)
  const runs = new Map(thread.runs.map(r => [r.id, r]))
  const busy = thread.runs.some(r => ACTIVE.has(r.status))
  const replies = new Set<ThreadSince['messages'][number]>()
  const out: Checked = { done: [], open: [], lost: [], replies: [], thread }

  const find = (sent: Sent) => {
    const needle = sent.text?.trim()
    return thread.messages.find(
      m => m.role === 'user' && m.at >= sent.cursor && (needle === undefined || m.text.includes(needle)),
    )
  }

  for (const sent of sends) {
    const mine = find(sent)
    if (!mine) {
      if (Date.now() - Date.parse(sent.cursor) > LOST_AFTER_MS) out.lost.push(sent)
      else out.open.push(sent)
      continue
    }
    // T3 cancels a queued run when it steers that message into the running one.
    const found = mine.runId === undefined ? undefined : runs.get(mine.runId)
    const run = found?.status === 'cancelled' ? undefined : found
    const since = thread.messages.filter(m => m.at >= mine.at && isWrittenReply(m))
    const ended = run
      ? !ACTIVE.has(run.status)
      : !busy && (since.length > 0 || thread.runs.some(r => r.requestedAt >= mine.at))
    if (!ended) {
      out.open.push(sent)
      continue
    }
    out.done.push(sent)
    // The answer ends where the next turn started from here begins. A message
    // steered into this same turn shares its answer, so look past those.
    const next = (history.get(threadId) ?? [])
      .filter(s => s.cursor > sent.cursor)
      .map(find)
      .find(m => m !== undefined && (m.runId === undefined || m.runId !== mine.runId))
    const nextRun = next?.runId === undefined ? undefined : runs.get(next.runId)
    for (const reply of since) {
      const by = reply.runId === undefined ? undefined : runs.get(reply.runId)
      // Not the tail of an earlier turn, and not a later turn still being written.
      if (by && run && by.requestedAt < run.requestedAt) continue
      if (by && ACTIVE.has(by.status)) continue
      if (next) {
        if (by && nextRun ? by.requestedAt >= nextRun.requestedAt : reply.at >= next.at) continue
      }
      replies.add(reply)
    }
  }
  out.replies = thread.messages.filter(m => replies.has(m))
  return out
}
