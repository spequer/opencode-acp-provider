import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { toHistory } from "../src/history.ts"
import { AcpServerManager, type AcpSessionStore } from "../src/server-manager.ts"

const agent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url))
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Row = [id: string, text: string]
const KEY = "ses_sync"

async function conversation() {
  const dir = await mkdtemp(join(tmpdir(), "acp-history-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const log = join(dir, "rpc.log")
  const entries = new Map<string, string>()
  const sessions: AcpSessionStore = {
    get: async (key) => entries.get(key),
    set: async (key, value) => void entries.set(key, value),
    delete: async (key) => void entries.delete(key),
  }
  const open = async () => {
    const instance = new AcpServerManager({
      servers: [{ id: "fake", command: [process.execPath, agent, "--rpc-log", log, "--sessions-file", join(dir, "sessions.json")] }],
      defaultCwd: dir,
      sessions,
    })
    cleanups.push(() => instance.stop())
    await instance.initialize()
    return instance
  }
  /** Rows starting with `u` are the user's; the rest are replies. */
  const turn = (instance: AcpServerManager, ...rows: Row[]) =>
    instance.run({
      server: "fake",
      key: KEY,
      sessionKey: KEY,
      prompt: { fresh: `fresh ${rows.at(-1)![1]}`, reused: rows.at(-1)![1] },
      history: toHistory(rows.map(([id, text]) => ({ id, role: id.startsWith("u") ? "user" : "assistant", content: text }))),
    })
  const prompts = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => ({ session: params.sessionId as string, text: params.prompt[0].text as string }))
  return { open, turn, prompts }
}

const u1: Row = ["u1", "plan apple"]
const a1: Row = ["a1", "ok apple"]
const u2: Row = ["u2", "plan banana"]
const b2: Row = ["b2", "ok banana"]
const u3: Row = ["u3", "do the plan"]
const a3: Row = ["a3", "done"]
const u4: Row = ["u4", "thanks"]

test("tells an agent what another model said, once", async () => {
  const { open, turn, prompts } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  await turn(instance, u1, a1, u2, b2, u3)
  await turn(instance, u1, a1, u2, b2, u3, a3, u4)
  const sent = await prompts()
  expect(new Set(sent.map(({ session }) => session)).size).toBe(1)
  expect(sent[1]!.text).toContain("User: plan banana\n\nAssistant: ok banana\n</missed-conversation>\n\ndo the plan")
  expect(sent[1]!.text).not.toContain("apple")
  expect(sent[2]!.text).toBe("thanks")
})

test("replaces the ACP session after a revert and replays what is left", async () => {
  const { open, turn, prompts } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  await turn(instance, u1, a1, u2)
  await turn(instance, u1, a1, u3)
  await turn(instance, u1, a1, u3, a3, u4)
  const sent = await prompts()
  expect(sent[2]!.session).not.toBe(sent[1]!.session)
  expect(sent[2]!.text).toBe("Conversation so far:\n\nUser: plan apple\n\nAssistant: ok apple\n\n---\n\ndo the plan")
  expect(sent[3]).toEqual({ session: sent[2]!.session, text: "thanks" })
})

test("still knows what a session has seen after a restart", async () => {
  const { open, turn, prompts } = await conversation()
  const first = await open()
  await turn(first, u1)
  await first.stop()
  const second = await open()
  await turn(second, u1, a1, u2, b2, u3)
  await second.stop()
  const third = await open()
  await turn(third, u1, a1, u4)
  const sent = await prompts()
  expect(sent[1]!.session).toBe(sent[0]!.session)
  expect(sent[1]!.text).toContain("Assistant: ok banana")
  expect(sent[2]!.session).not.toBe(sent[0]!.session)
  expect(sent[2]!.text).toStartWith("Conversation so far:")
})

test("repeats what was missed when the turn that carried it failed", async () => {
  const { open, turn, prompts } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  await expect(turn(instance, u1, a1, u2, b2, ["u3", "fail"])).rejects.toThrow()
  await turn(instance, u1, a1, u2, b2, ["u3", "fail"], u4)
  expect((await prompts())[2]!.text).toContain("Assistant: ok banana")
})

test("keeps a slash command first and tells what was missed on the next turn", async () => {
  const { open, turn, prompts } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  const command: Row = ["u3", "/compact"]
  await turn(instance, u1, a1, u2, b2, command)
  await turn(instance, u1, a1, u2, b2, command, a3, u4)
  const sent = await prompts()
  expect(sent[1]!.text).toBe("/compact")
  expect(sent[2]!.text).toContain("Assistant: ok banana")
})
