import { expect, test } from "bun:test"
import { catchUpPrompt, compareHistory, cursorOf, rebuildPrompt, syncLimits, toHistory } from "../src/history.ts"

const limits = syncLimits({})
const user = (id: string, text = id) => ({ id, role: "user", content: [{ type: "text", text }] })
const reply = (id: string, text = id) => ({ id, role: "assistant", content: [{ type: "text", text }] })
const checkpoint = (id: string) => user(id, `<conversation-checkpoint>\n<summary>\nsummary ${id}\n</summary>`)
const missedIds = (messages: Parameters<typeof toHistory>[0], cursor: { id: string; checkpoint?: string }) => {
  const position = compareHistory(toHistory(messages), cursor)
  return position.reverted ? "reverted" : position.missed.map(({ id }) => id)
}

test("finds nothing missed while one agent answers", () => {
  expect(missedIds([user("u1"), reply("a1"), user("u2")], { id: "u1" })).toEqual([])
  expect(missedIds([user("u1"), reply("a1"), user("shell"), user("u2")], { id: "u1" })).toEqual([])
  expect(missedIds([user("u1")], { id: "u1" })).toEqual([])
})

test("finds the turns another model answered, but not the agent's own reply", () => {
  expect(missedIds([user("u1"), reply("a1"), user("u2"), reply("b2"), user("u3"), reply("b3"), user("u4")], { id: "u1" }))
    .toEqual(["u2", "b2", "u3", "b3"])
})

test("finds a revert of a message the agent saw", () => {
  expect(missedIds([user("u1"), reply("a1"), user("u3")], { id: "u2" })).toBe("reverted")
  expect(missedIds([checkpoint("c1"), user("u3")], { id: "u2", checkpoint: "c1" })).toBe("reverted")
  expect(missedIds([user("u1"), user("u3")], { id: "u2", checkpoint: "c1" })).toBe("reverted")
})

test("tells a compaction from a revert", () => {
  expect(missedIds([checkpoint("c1"), user("u3")], { id: "u2" })).toEqual([])
  expect(missedIds([checkpoint("c2"), user("u3"), reply("b3"), user("u4")], { id: "u2", checkpoint: "c1" }))
    .toEqual(["c2", "u3", "b3"])
})

test("remembers the last user message with an id and the checkpoint before it", () => {
  expect(cursorOf(toHistory([user("u1"), reply("a1")]))).toEqual({ id: "u1" })
  expect(cursorOf(toHistory([checkpoint("c1"), user("u2"), { role: "user", content: "injected" }]))).toEqual({ id: "u2", checkpoint: "c1" })
  expect(cursorOf(toHistory([{ role: "user", content: "old host" }]))).toBeUndefined()
})

test("renders text, tool calls and attachments, and keeps the newest part within the budget", () => {
  const history = toHistory([
    { id: "u1", role: "user", content: [{ type: "text", text: "look" }, { type: "media", mediaType: "image/png", data: "AAAA" }] },
    { id: "a1", role: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "tool-call", id: "t", name: "read", input: { path: "a.ts" } }, { type: "text", text: "done" }] },
    user("u2", "next"),
  ])
  expect(JSON.stringify(history)).not.toContain("AAAA")
  expect(rebuildPrompt(history, "next", limits)).toBe(
    'Conversation so far:\n\nUser: look\n[attachment: image/png]\n\nAssistant: [called read] {"path":"a.ts"}\ndone\n\n---\n\nnext',
  )
  const missed = catchUpPrompt(history.slice(0, 2), "next", { turns: 5, chars: 4 })
  expect(missed).toContain("[...earlier history omitted...]\n\ndone\n</missed-conversation>")
  expect(missed.endsWith("\n\nnext")).toBe(true)
  expect(rebuildPrompt(toHistory([user("u1")]), "next", limits)).toBe("next")
})
