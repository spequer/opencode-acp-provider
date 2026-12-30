import { newestSeen, type HistoryCursor, type HistoryMessage } from "./history.ts"
import { textOf } from "./prompt.ts"

/** Where an ACP session answered a message, so the conversation can go on from there after a later one is reverted. */
export interface ForkPoint {
  sessionId: string
  /** The agent's last step of that answer. */
  messageId: string
  /** The end of that answer, to recognize it in the conversation. */
  answer: string
  cursor: HistoryCursor
}

/** The agent's newest message, while it is writing it. */
export interface AgentStep {
  id: string
  text: string
}

const MAX_POINTS = 64
const ANSWER_CHARS = 200

const compact = (text: string) => text.replace(/\s+/g, " ").trim()

export function followStep(step: AgentStep | undefined, update: { sessionUpdate: string; messageId?: unknown; content?: { type?: string; text?: string } }) {
  if (typeof update.messageId !== "string" || !update.messageId) return step
  const text = update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" ? update.content.text ?? "" : ""
  return { id: update.messageId, text: ((step?.id === update.messageId ? step.text : "") + text).slice(-2 * ANSWER_CHARS) }
}

/** Undefined when the step said nothing the answer could be recognized by later. */
export function forkPoint(sessionId: string, step: AgentStep, cursor: HistoryCursor): ForkPoint | undefined {
  const answer = compact(step.text).slice(-ANSWER_CHARS)
  return answer ? { sessionId, messageId: step.id, answer, cursor } : undefined
}

/** Whether the conversation still has the answer. Going back to one that was reverted would bring it back unseen. */
export function stillAnswered({ cursor, answer }: ForkPoint, history: readonly HistoryMessage[]) {
  const asked = history.findIndex(({ id }) => id === newestSeen(cursor))
  if (asked < 0) return false
  const next = history.findIndex(({ message }, i) => i > asked && message.role === "user")
  const replies = history.slice(asked + 1, next < 0 ? undefined : next)
  return replies.some(({ message }) => compact(textOf(message)).includes(answer))
}

/** Antigravity takes the step to fork at in an extension; since 1.5.28, and earlier versions ignore it. */
export function forksAtStep(agentName: string | undefined, agentVersion: string | undefined) {
  if (agentName !== "Antigravity ACP Server") return false
  const [major = 0, minor = 0, patch = 0] = (agentVersion ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0)
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 28)))
}

export function addForkPoint(points: readonly ForkPoint[], point: ForkPoint): ForkPoint[] {
  return [...points.filter(({ cursor }) => cursor.id !== point.cursor.id || cursor.since?.at(-1) !== point.cursor.since?.at(-1)), point].slice(-MAX_POINTS)
}

export function parseForkPoints(value: string | undefined): ForkPoint[] {
  const points = JSON.parse(value ?? "[]")
  if (!Array.isArray(points)) return []
  return points.filter(
    (point) => typeof point?.sessionId === "string" && typeof point.messageId === "string" && Boolean(point.answer) && typeof point.answer === "string" && typeof point.cursor?.id === "string",
  )
}
