import type { ConversationStore } from "./history.ts"
import type { LocalService } from "./steering.ts"
import { basicAuth } from "./util.ts"

const TIMEOUT_MS = 2_000
const RECENT_MESSAGES = 100
const TURN_TYPES = new Set(["user", "synthetic", "skill", "assistant"])

/** Stored messages of the OpenCode server hosting this plugin, over its local HTTP API; plugins have no other lookup. */
export function createConversationStore(options: {
  localService: () => Promise<LocalService | undefined>
  directory: string
}): ConversationStore {
  const request = async (path: string) => {
    const service = await options.localService()
    if (!service) return undefined
    return await fetch(`${service.url.replace(/\/+$/, "")}/api/session/${path}`, {
      headers: {
        authorization: basicAuth(service.password),
        "x-opencode-directory": encodeURIComponent(options.directory),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  }
  /** What was said after a message, oldest first, without what can sit between a message and its reply. */
  const turnsAfter = async (sessionID: string, messageID: string) => {
    const response = await request(`${encodeURIComponent(sessionID)}/message?order=desc&limit=${RECENT_MESSAGES}`)
    if (!response?.ok) return undefined
    const { data } = (await response.json()) as { data?: Array<{ id?: unknown; type?: unknown }> }
    const position = data?.findIndex(({ id }) => id === messageID) ?? -1
    if (position < 0) return undefined
    return data!.slice(0, position).reverse().filter(({ type }) => typeof type === "string" && TURN_TYPES.has(type))
  }
  return {
    async exists(sessionID, messageID) {
      const response = await request(`${encodeURIComponent(sessionID)}/message/${encodeURIComponent(messageID)}`)
      if (!response) return undefined
      const body = (await response.json().catch(() => undefined)) as { _tag?: unknown } | undefined
      if (response.ok) return true
      // Another 404, such as an unknown route or session, says nothing about the message.
      return response.status === 404 && body?._tag === "MessageNotFoundError" ? false : undefined
    },
    async replied(sessionID, messageID) {
      const turns = await turnsAfter(sessionID, messageID)
      return turns && turns[0]?.type === "assistant"
    },
    async reply(sessionID, messageID) {
      const turns = await turnsAfter(sessionID, messageID)
      if (!turns) return undefined
      const next = turns.findIndex(({ type }) => type !== "assistant")
      const newest = (next < 0 ? turns : turns.slice(0, next)).at(-1)
      if (!newest) return null
      return typeof newest.id === "string" ? newest.id : undefined
    },
  }
}
