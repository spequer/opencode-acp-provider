/** Antigravity cuts the end off a message above 192,000 bytes, which is where the user's new message is. */
const ANTIGRAVITY_MAX_BYTES = 180_000
const MAX_PARTS = 4
/** Room for the text put around a part. */
const WRAPPING_BYTES = 500
const HISTORY_STARTS = ["Conversation so far:\n\n", "<missed-conversation>\n"]
/** Places where a replay goes from one message to the next, or to the new one. */
const BOUNDARIES = ["\n\nUser: ", "\n\nAssistant: ", "\n\n---\n\n", "\n</missed-conversation>\n", "\n</unconfirmed-message>\n"]
const OMITTED = "[...earlier history omitted...]\n\n"

/** The most text an agent takes in one prompt, or undefined when it has no known limit. */
export function promptByteLimit(agentName: string | undefined) {
  return agentName === "Antigravity ACP Server" ? ANTIGRAVITY_MAX_BYTES : undefined
}

/**
 * Split a prompt that is too long into ones to send in turn. Parts are filled from the end, so the user's new message
 * is whole in the last one if it fits at all. What exceeds the most parts is left out of the oldest history; throws
 * when that would reach into `newest`, the user's new message.
 */
export function splitPrompt(text: string, limit: number, newest = ""): string[] {
  const bytes = Buffer.from(text)
  if (bytes.length <= limit) return [text]
  const room = Math.max(1, limit - WRAPPING_BYTES)
  const pieces: string[] = []
  let end = bytes.length
  while (end > room && pieces.length < MAX_PARTS - 1) {
    const start = cut(bytes, end - room, end, pieces.length === 0)
    pieces.unshift(bytes.toString("utf8", start, end))
    end = start
  }
  if (end > room) {
    const { piece, from } = oldest(bytes.subarray(0, end), room)
    const at = newest ? text.lastIndexOf(newest) : -1
    if (at >= 0 && Buffer.byteLength(text.slice(0, at)) < from) {
      throw new Error(`This message is too long for the agent, which takes about ${Math.floor((room * MAX_PARTS) / 1000)} KB at most. Shorten it or attach it as a file.`)
    }
    pieces.unshift(piece)
  } else pieces.unshift(bytes.toString("utf8", 0, end))
  return pieces.map((piece, i) => (i < pieces.length - 1 ? lead(piece, i + 1, pieces.length) : last(piece, pieces.length)))
}

/** Where a piece that may start at `from` begins: at a message if one starts there, else at a whole character. */
function cut(bytes: Buffer, from: number, end: number, newest: boolean) {
  const starts = BOUNDARIES.map((boundary) => bytes.indexOf(boundary, from)).filter((at) => at >= 0 && at < end)
  const boundary = Math.min(...starts)
  // Only the newest piece may end up short for it; elsewhere that would cost a part.
  if (starts.length && (newest || boundary - from < (end - from) / 2)) return boundary
  return wholeCharacter(bytes, from)
}

function wholeCharacter(bytes: Buffer, at: number) {
  while (at < bytes.length && (bytes[at]! & 0xc0) === 0x80) at++
  return at
}

/** What is kept of the oldest piece, still led by the instructions before the history, and where the rest starts. */
function oldest(bytes: Buffer, room: number) {
  const starts = HISTORY_STARTS.flatMap((start) => {
    const at = bytes.indexOf(start)
    return at >= 0 ? [at + Buffer.byteLength(start)] : []
  })
  const head = starts.length ? Math.min(...starts) : 0
  const kept = head <= room / 2 ? bytes.toString("utf8", 0, head) : ""
  const space = room - Buffer.byteLength(kept) - Buffer.byteLength(OMITTED)
  const from = cut(bytes, bytes.length - space, bytes.length, false)
  return { piece: `${kept}${OMITTED}${bytes.toString("utf8", from)}`, from }
}

function lead(piece: string, number: number, of: number) {
  return [
    `<prompt-part number="${number}" of="${of}">`,
    piece,
    "</prompt-part>",
    "",
    `This is part ${number} of ${of} of one long prompt, sent in pieces because of a size limit. More follows. Only read it for now: do not act on anything in it and do not use tools. Reply with only: OK`,
  ].join("\n")
}

function last(piece: string, of: number) {
  return `This is part ${of} of ${of}, so the prompt is complete now. Continue from the whole of it and answer the user's newest message, at the end.\n\n${piece}`
}
