import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { toHistory } from "../src/history.ts"
import { promptByteLimit, splitPrompt } from "../src/prompt-parts.ts"
import { AcpServerManager } from "../src/server-manager.ts"

const agent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url))
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const LIMIT = 4_000
const messages = (count: number) =>
  Array.from({ length: count }, (_, i) => `${i % 2 ? "Assistant" : "User"}: 第 ${i} 則 ${"字".repeat(60)}`).join("\n\n")
const replay = (count: number, latest: string) => `INSTRUCTIONS\n\n---\n\nConversation so far:\n\n${messages(count)}\n\n---\n\n${latest}`

test("only limits agents known to cut prompts off", () => {
  expect(promptByteLimit("Antigravity ACP Server")).toBeLessThan(192_000)
  expect(promptByteLimit("@agentclientprotocol/codex-acp")).toBeUndefined()
  expect(splitPrompt("short", LIMIT)).toEqual(["short"])
})

test("splits between messages and keeps all of them", () => {
  const parts = splitPrompt(replay(40, "the new request"), LIMIT)
  expect(parts.length).toBeGreaterThan(2)
  for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(LIMIT)
  const all = parts.join("\n")
  for (let i = 0; i < 40; i++) expect(all).toContain(`第 ${i} 則 ${"字".repeat(60)}`)
  expect(parts[0]).toContain("INSTRUCTIONS")
  expect(parts.at(-1)).toEndWith("the new request")
  expect(all).not.toContain("omitted")
})

test("leaves out the oldest history beyond the most parts, not the instructions or the new message", () => {
  const parts = splitPrompt(replay(400, "the new request"), LIMIT)
  expect(parts).toHaveLength(4)
  for (const part of parts) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(LIMIT)
  expect(parts[0]).toContain("INSTRUCTIONS")
  expect(parts[0]).toContain("[...earlier history omitted...]")
  expect(parts.join("\n")).not.toContain("第 0 則")
  expect(parts.at(-1)).toContain("第 399 則")
  expect(parts.at(-1)).toEndWith("the new request")
})

test("keeps a new message whole after a history message larger than a part", () => {
  const latest = `start ${"y".repeat(2_000)} end`
  const parts = splitPrompt(`Conversation so far:\n\nUser: ${"字".repeat(3_000)}\n\n---\n\n${latest}`, LIMIT)
  expect(parts.at(-1)).toEndWith(`\n\n---\n\n${latest}`)
  expect(parts.join("")).not.toContain("\uFFFD")
})

/** Windows keeps the directory busy until the agent is gone. */
async function removeDir(dir: string) {
  for (let tries = 0; ; tries++) {
    try {
      return await rm(dir, { recursive: true, force: true })
    } catch (error) {
      if (tries >= 20) throw error
      await Bun.sleep(100)
    }
  }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "acp-parts-"))
  cleanups.push(() => removeDir(dir))
  const log = join(dir, "rpc.log")
  const instance = new AcpServerManager({
    servers: [{ id: "fake", command: [process.execPath, agent, "--agent-name", "Antigravity ACP Server", "--rpc-log", log] }],
    defaultCwd: dir,
  })
  cleanups.push(() => instance.stop())
  await instance.initialize()
  const prompts = async () =>
    (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => ({ session: params.sessionId as string, text: params.prompt[0].text as string }))
  const run = (id: string, text: string, options: { signal?: AbortSignal; onUpdate?: (update: any) => void } = {}) =>
    instance.run({
      server: "fake", key: "ses_parts", sessionKey: "ses_parts", ...options,
      prompt: { fresh: text, reused: text },
      history: toHistory([{ id, role: "user", content: text }]),
    })
  return { run, prompts }
}

test("sends a long prompt in parts and shows only the answer to the last", async () => {
  const { run, prompts } = await setup()
  const shown: string[] = []
  const result = await run("u1", `${"x".repeat(200_000)}\n\n---\n\nthe new request`, {
    onUpdate: (update) => update.sessionUpdate === "agent_message_chunk" && shown.push(update.content.text),
  })
  const sent = await prompts()
  expect(sent).toHaveLength(3)
  expect(new Set(sent.map(({ session }) => session)).size).toBe(1)
  expect(sent[2]!.text).toEndWith("the new request")
  expect(shown.join("")).toBe(result.text)
  expect(result.text).not.toContain("part 1 of 3")
})

test("a stop while the agent is still reading replaces the session", async () => {
  const { run, prompts } = await setup()
  const stop = new AbortController()
  const turn = run("u1", `hang ${"x".repeat(170_000)}\n\n---\n\n${"y".repeat(100_000)}`, { signal: stop.signal })
  while ((await prompts().catch(() => [])).length < 1) await Bun.sleep(10)
  stop.abort()
  expect((await turn).stopReason).toBe("cancelled")
  await run("u2", "next")
  const sent = await prompts()
  expect(sent).toHaveLength(2)
  expect(sent[1]!.session).not.toBe(sent[0]!.session)
})
