/**
 * Results too large for one tool response, handed over in parts.
 *
 * Nothing is ever cut. A client drops or truncates a result past its own size
 * limit: about 150,000 characters on claude.ai, 25,000 tokens in Claude Code
 * (https://claude.com/docs/connectors/building). A part stays inside both.
 */
export const PART_CHARS = 50_000

/** How long the later parts stay readable. */
const KEEP_MS = 60 * 60_000

const kept = new Map<string, { parts: string[]; at: number }>()
let lastId = 0

/** Split at a line break or space where there is one, never inside a character. */
function split(body: string): string[] {
  const parts: string[] = []
  let rest = body
  while (rest.length > PART_CHARS) {
    const head = rest.slice(0, PART_CHARS)
    let end = Math.max(head.lastIndexOf('\n'), head.lastIndexOf(' ')) + 1
    if (end < PART_CHARS / 2) end = /[\uD800-\uDBFF]$/.test(head) ? PART_CHARS - 1 : PART_CHARS
    parts.push(rest.slice(0, end))
    rest = rest.slice(end)
  }
  parts.push(rest)
  return parts
}

function frame(id: string, parts: string[], part: number): string {
  const left = parts.length - part
  const note =
    left > 0
      ? `INCOMPLETE: this is part ${part} of ${parts.length}, ${left} remain. Before you answer, call ` +
        `read_more result="${id}" part=${part + 1}.`
      : `This is part ${part} of ${parts.length}, the last one. You now have the whole result.`
  // The note goes after the state and SPEAK lines of part 1, and again at the end of every part.
  const head = part === 1 ? (/^\[[^\n]*\]\n(SPEAK: [^\n]*\n)?/.exec(parts[0]!)?.[0] ?? '') : ''
  return `${head}${note}\n\n${parts[part - 1]!.slice(head.length)}\n\n${note}`
}

/** The result itself when it fits, otherwise its first part. */
export function firstPart(body: string): string {
  if (body.length <= PART_CHARS) return body
  for (const [id, entry] of kept) if (Date.now() - entry.at > KEEP_MS) kept.delete(id)
  const id = `r${Date.now().toString(36)}-${++lastId}`
  const parts = split(body)
  kept.set(id, { parts, at: Date.now() })
  return frame(id, parts, 1)
}

export function readPart(id: string, part: number): string {
  const entry = kept.get(id)
  if (!entry) {
    throw new Error('That result is no longer held (the relay restarted or an hour passed). Make the first call again.')
  }
  if (part > entry.parts.length) throw new Error(`That result has only ${entry.parts.length} parts.`)
  return frame(id, entry.parts, part)
}
