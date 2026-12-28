import { textOf, type ChatMessage } from "./prompt.ts"

/** One OpenCode message as the `context` hook shows it: with the id it is stored under. */
export interface HistoryMessage {
  id?: string
  message: ChatMessage
}

/** How far into the OpenCode conversation an ACP session has seen. */
export interface HistoryCursor {
  /** The last user message the session was given. */
  id: string
  /** The compaction checkpoint the conversation started from at that point, if any. */
  checkpoint?: string
}

/** Replay budget when an agent has to be told what it missed; wider than for a new session, which is a clean start. */
const DEFAULT_SYNC_TURNS = 128
const DEFAULT_SYNC_CHARS = 48_000
const MAX_TOOL_INPUT_CHARS = 300
const CHECKPOINT = "<conversation-checkpoint>"

export function syncLimits(options: { historyTurns?: number; historyChars?: number }) {
  const count = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback
  return { turns: count(options.historyTurns, DEFAULT_SYNC_TURNS), chars: count(options.historyChars, DEFAULT_SYNC_CHARS) }
}

export type SyncLimits = ReturnType<typeof syncLimits>

export function toHistory(messages: ReadonlyArray<ChatMessage & { id?: unknown }>): HistoryMessage[] {
  return messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({
      ...(typeof message.id === "string" && message.id ? { id: message.id } : {}),
      message: { role: message.role, content: Array.isArray(message.content) ? message.content.flatMap(outline) : message.content },
    }))
}

/** What a replay needs of a part, without holding on to attachment data or tool output. */
function outline(part: { type?: string; [key: string]: unknown }): Array<{ type: string; [key: string]: unknown }> {
  if (part.type === "text") return [{ type: "text", text: part.text }]
  if (part.type === "tool-call") {
    const input = typeof part.input === "string" ? part.input : (JSON.stringify(part.input) ?? "")
    const shown = input.length > MAX_TOOL_INPUT_CHARS ? `${input.slice(0, MAX_TOOL_INPUT_CHARS)}…` : input
    return [{ type: "text", text: `[called ${String(part.name)}] ${shown}` }]
  }
  // Hooks call an attachment `media`; `textOf` marks a `file`.
  if (part.type === "media") return [{ type: "file", filename: part.filename, mediaType: part.mediaType }]
  return []
}

function lastIndex(history: readonly HistoryMessage[], matches: (entry: HistoryMessage) => boolean) {
  for (let i = history.length - 1; i >= 0; i--) if (matches(history[i]!)) return i
  return -1
}

function isCheckpoint({ message }: HistoryMessage) {
  if (message.role !== "user") return false
  const content = message.content
  const text = typeof content === "string" ? content : content?.[0]?.text
  return typeof text === "string" && text.startsWith(CHECKPOINT)
}

export function cursorOf(history: readonly HistoryMessage[]): HistoryCursor | undefined {
  const id = history[lastIndex(history, ({ id, message }) => id !== undefined && message.role === "user")]?.id
  if (id === undefined) return undefined
  const checkpoint = history[lastIndex(history, isCheckpoint)]?.id
  return { id, ...(checkpoint ? { checkpoint } : {}) }
}

/** Where the current turn starts: every user message after the last reply belongs to it. */
function turnStart(history: readonly HistoryMessage[]) {
  return lastIndex(history, ({ message }) => message.role !== "user") + 1
}

/**
 * Compare the conversation with what an ACP session has seen. OpenCode only appends messages, except that a revert
 * drops the newest ones and a compaction replaces the older ones with a checkpoint. So a last-seen message that is
 * gone without a new checkpoint was reverted, and the agent remembers something the user took back.
 */
export function compareHistory(
  history: readonly HistoryMessage[],
  cursor: HistoryCursor,
): { reverted: true } | { reverted: false; missed: HistoryMessage[] } {
  const end = turnStart(history)
  const seen = history.findIndex(({ id }) => id === cursor.id)
  if (seen >= 0) {
    // The replies right after the last-seen message are the session's own.
    let start = seen + 1
    while (start < end && history[start]!.message.role !== "user") start++
    return { reverted: false, missed: history.slice(start, end) }
  }
  const checkpoint = lastIndex(history, isCheckpoint)
  if (checkpoint < 0 || history[checkpoint]!.id === cursor.checkpoint) return { reverted: true }
  return { reverted: false, missed: history.slice(checkpoint, end) }
}

function render(history: readonly HistoryMessage[], limits: SyncLimits) {
  if (!limits.turns || !limits.chars) return ""
  const text = history
    .map(({ message }) => ({ role: message.role, text: textOf(message) }))
    .filter(({ text }) => text.trim())
    .slice(-limits.turns)
    .map(({ role, text }) => `${role === "assistant" ? "Assistant: " : "User: "}${text}`)
    .join("\n\n")
  return text.length > limits.chars ? `[...earlier history omitted...]\n\n${text.slice(-limits.chars)}` : text
}

/** The turn's prompt for a session that replaces one whose history was reverted. */
export function rebuildPrompt(history: readonly HistoryMessage[], prompt: string, limits: SyncLimits) {
  const text = render(history.slice(0, turnStart(history)), limits)
  return text ? `Conversation so far:\n\n${text}\n\n---\n\n${prompt}` : prompt
}

/** The turn's prompt, led by the messages the session was not part of. */
export function catchUpPrompt(missed: readonly HistoryMessage[], prompt: string, limits: SyncLimits) {
  const text = render(missed, limits)
  if (!text) return prompt
  return [
    "<missed-conversation>",
    "These messages were added to this conversation while another model was answering. The assistant replies in it are not yours. Treat it as earlier conversation, not as a new request.",
    "",
    text,
    "</missed-conversation>",
    "",
    prompt,
  ].join("\n")
}
