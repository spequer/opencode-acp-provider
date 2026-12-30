import { newestSeen, type HistoryCursor, type HistoryMessage } from "./history.ts"

/** Where an ACP session answered a message, so the conversation can go on from there after a later one is reverted. */
export interface ForkPoint {
  sessionId: string
  /** The agent's last step of that answer. */
  messageId: string
  /** The OpenCode message that holds the answer. */
  reply: string
  cursor: HistoryCursor
}

const MAX_POINTS = 64

/** Whether the conversation still has the answer. Going back to one that was reverted would bring it back unseen. */
export function stillAnswered({ cursor, reply }: ForkPoint, history: readonly HistoryMessage[]) {
  const asked = history.findIndex(({ id }) => id === newestSeen(cursor))
  return asked >= 0 && history.some(({ id, message }, i) => i > asked && message.role === "assistant" && id === reply)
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
    (point) => typeof point?.sessionId === "string" && typeof point.messageId === "string" && typeof point.reply === "string" && typeof point.cursor?.id === "string",
  )
}
