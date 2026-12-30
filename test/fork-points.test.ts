import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { addForkPoint, forksAtStep, parseForkPoints, type ForkPoint } from "../src/fork-points.ts"
import { toHistory } from "../src/history.ts"
import { AcpServerManager } from "../src/server-manager.ts"

const agent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url))
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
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

type Row = [id: string, text: string]
type Lookup = (key: string, id: string) => Promise<string | null | undefined>

/** The host has no reply before the turn and the agent's after it. */
function storedOnce(): Lookup {
  const asked = new Set<string>()
  return async (_key, id) => (asked.has(id) ? id.replace("u", "a") : (asked.add(id), null))
}

async function conversation(args: string[] = [], version = "1.6.1", mcp?: any, reply = storedOnce()) {
  const dir = await mkdtemp(join(tmpdir(), "acp-forks-"))
  cleanups.push(() => removeDir(dir))
  const log = join(dir, "rpc.log")
  const entries = new Map<string, string>()
  const command = [process.execPath, agent, "--agent-name", "Antigravity ACP Server", "--agent-version", version, "--forks",
    "--rpc-log", log, "--sessions-file", join(dir, "sessions.json"), ...args]
  const open = async () => {
    const instance = new AcpServerManager({
      servers: [{ id: "fake", command }],
      defaultCwd: dir,
      ...(mcp ? { mcp } : {}),
      conversations: { exists: async () => undefined, replied: async () => undefined, reply },
      sessions: {
        get: async (key) => entries.get(key),
        set: async (key, value) => void entries.set(key, value),
        delete: async (key) => void entries.delete(key),
      },
    })
    cleanups.push(() => instance.stop())
    await instance.initialize()
    return instance
  }
  const turn = (instance: AcpServerManager, rows: Row[], options: { signal?: AbortSignal; model?: string } = {}) =>
    instance.run({
      server: "fake", key: "ses_forks", sessionKey: "ses_forks", model: "fast", ...options,
      prompt: { fresh: `fresh ${rows.at(-1)![1]}`, reused: rows.at(-1)![1] },
      history: toHistory(rows.map(([id, text]) => ({ id, role: id.startsWith("u") ? "user" : "assistant", content: text }))),
    })
  const calls = async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const prompts = async () => (await calls()).filter(({ method }) => method === "session/prompt")
    .map(({ params }) => ({ session: params.sessionId as string, text: params.prompt[0].text as string }))
  const forks = async () => (await calls()).filter(({ method }) => method === "session/fork")
    .map(({ params }) => [params.sessionId, params._meta.jetbrains.air.fork.messageId])
  return { open, turn, calls, prompts, forks, entries }
}

const u1: Row = ["u1", "plan apple"]
const a1: Row = ["a1", "got:fresh plan apple"]
const u2: Row = ["u2", "plan banana"]
const a2: Row = ["a2", "got:plan banana"]
const u3: Row = ["u3", "plan cherry"]
const a3: Row = ["a3", "got:plan cherry"]
const u4: Row = ["u4", "do the plan"]

test("goes back to the last answer left after a revert, without a replay", async () => {
  const { open, turn, prompts, forks, calls } = await conversation()
  const instance = await open()
  await turn(instance, [u1])
  await turn(instance, [u1, a1, u2])
  await turn(instance, [u1, a1, u2, a2, u3])
  await turn(instance, [u1, a1, u4])
  const sent = await prompts()
  expect(await forks()).toEqual([[sent[0]!.session, "step-1"]])
  expect(sent[3]).toEqual({ session: "sess-101", text: "do the plan" })
  // The source had moved on to other settings since.
  const model = (await calls()).filter(({ method, params }) => method === "session/set_config_option" && params.sessionId === "sess-101")
  expect(model.map(({ params }) => params.value)).toContain("fast")
})

test("can go back past an earlier fork, also after a restart", async () => {
  const { open, turn, prompts, forks } = await conversation()
  const first = await open()
  await turn(first, [u1])
  await turn(first, [u1, a1, u2])
  await turn(first, [u1, a1, u2, a2, u3])
  await turn(first, [u1, a1, u2, a2, u4])
  await first.stop()
  const second = await open()
  await turn(second, [u1, a1, u3])
  const sent = await prompts()
  expect(await forks()).toEqual([[sent[0]!.session, "step-2"], [sent[0]!.session, "step-1"]])
  expect(sent.at(-1)!.text).toBe("plan cherry")
  expect(new Set(sent.map(({ session }) => session)).size).toBe(3)
})

test("tells a fork what other models said after its point", async () => {
  const { open, turn, prompts, forks } = await conversation()
  const instance = await open()
  await turn(instance, [u1])
  await turn(instance, [u1, a1, u2, a2, u3])
  await turn(instance, [u1, a1, u2, a2, u4])
  const sent = await prompts()
  expect(await forks()).toEqual([[sent[0]!.session, "step-1"]])
  expect(sent[2]!.text).toContain("<missed-conversation>")
  expect(sent[2]!.text).toContain("plan banana")
  expect(sent[2]!.text).not.toContain("plan apple")
  expect(sent[2]!.text).toEndWith("do the plan")
})

test("a stopped message that is reverted leaves the answers before it", async () => {
  const { open, turn, prompts, forks } = await conversation()
  const instance = await open()
  await turn(instance, [u1])
  const stop = new AbortController()
  const stopped = turn(instance, [u1, a1, ["u2", "hang"]], { signal: stop.signal })
  while ((await prompts()).length < 2) await Bun.sleep(10)
  stop.abort()
  expect((await stopped).stopReason).toBe("cancelled")
  await turn(instance, [u1, a1, u3])
  const sent = await prompts()
  expect(await forks()).toEqual([[sent[0]!.session, "step-1"]])
  expect(sent[2]).toEqual({ session: "sess-101", text: "plan cherry" })
})

for (const [name, args, version, tried] of [
  ["the agent refuses the fork", ["--refuse-forks"], "1.6.1", 1],
  ["the agent is too old to fork at a step", [], "1.5.27", 0],
] as const) {
  test(`replays the conversation when ${name}`, async () => {
    const { open, turn, prompts, forks } = await conversation([...args], version)
    const instance = await open()
    await turn(instance, [u1])
    await turn(instance, [u1, a1, u2])
    await turn(instance, [u1, a1, u3])
    const sent = await prompts()
    expect(await forks()).toHaveLength(tried)
    expect(sent[2]!.session).not.toBe(sent[1]!.session)
    expect(sent[2]!.text).toBe("Conversation so far:\n\nUser: plan apple\n\nAssistant: got:fresh plan apple\n\n---\n\nplan cherry")
  })
}

test("replays when nothing the agent answered is left", async () => {
  const { open, turn, prompts, forks } = await conversation()
  const instance = await open()
  await turn(instance, [u1])
  await turn(instance, [u3])
  expect(await forks()).toEqual([])
  expect((await prompts())[1]!.text).toBe("plan cherry")
})

test("only trusts versions that know the extension, and bounds what it keeps", () => {
  expect(["1.5.27", "1.5.28", "1.6.0", "2.0.0", undefined].map((version) => forksAtStep("Antigravity ACP Server", version)))
    .toEqual([false, true, true, true, false])
  expect(forksAtStep("@agentclientprotocol/codex-acp", "9.0.0")).toBe(false)
  let points: ForkPoint[] = []
  for (let i = 0; i < 100; i++) points = addForkPoint(points, { sessionId: "s", messageId: `step-${i}`, reply: "a", cursor: { id: `u${i}` } })
  points = addForkPoint(points, { sessionId: "t", messageId: "step-1", reply: "a", cursor: { id: "u99" } })
  expect(points).toHaveLength(64)
  expect(points.at(-1)).toEqual({ sessionId: "t", messageId: "step-1", reply: "a", cursor: { id: "u99" } })
  expect(points.at(-2)!.cursor.id).toBe("u98")
  expect(parseForkPoints(JSON.stringify([...points, { sessionId: 1 }]))).toEqual(points)
  expect(parseForkPoints(undefined)).toEqual([])
})

test("does not bring back a reverted reply whose message is still there", async () => {
  const { open, turn, prompts, forks } = await conversation()
  const instance = await open()
  await turn(instance, [u1])
  await turn(instance, [u1, a1, u2])
  // Only the reply to u1 went, and everything after it.
  await turn(instance, [u1, u3])
  // Another model answered u1 instead, in the same words.
  await turn(instance, [u1, ["b1", a1[1]], u4])
  expect(await forks()).toEqual([])
  expect((await prompts()).at(-1)!.text).toContain(`Assistant: ${a1[1]}`)
})

test("does not fork when OpenCode cannot say which message holds the answer", async () => {
  const { open, turn, forks } = await conversation([], "1.6.1", undefined, async () => undefined)
  const instance = await open()
  await turn(instance, [u1])
  await turn(instance, [u1, a1, u2])
  await turn(instance, [u1, a1, u3])
  expect(await forks()).toEqual([])
})

test("does not take an earlier reply to the same message for the new one", async () => {
  const { open, turn, forks } = await conversation([], "1.6.1", undefined, async (_key, id) => id.replace("u", "a"))
  const instance = await open()
  await turn(instance, [u1])
  await turn(instance, [u1, a1, u2])
  await turn(instance, [u1, a1, u3])
  expect(await forks()).toEqual([])
})

test("a lookup still open when the manager stops or the turn is stopped records nothing", async () => {
  for (const end of ["stop", "abort"]) {
    let answer = (_id: string) => {}
    let asked = 0
    const { open, turn, entries } = await conversation([], "1.6.1", undefined, (_key, _id) =>
      ++asked === 1 ? Promise.resolve(null) : new Promise((resolve) => (answer = resolve)))
    const instance = await open()
    const stop = new AbortController()
    const running = turn(instance, [u1], { signal: stop.signal }).catch(() => undefined)
    while (asked < 2) await Bun.sleep(5)
    if (end === "stop") await instance.stop()
    else {
      stop.abort()
      await running
    }
    answer("a1")
    await running
    await Bun.sleep(20)
    expect([...entries.keys()].filter((key) => key.startsWith("\u0001forks"))).toEqual([])
  }
})

test("does not take what was done with other MCP servers along", async () => {
  let scope = "one"
  const { open, turn, prompts, forks } = await conversation([], "1.6.1", {
    prepare: async () => ({ scope, open: async () => ({ servers: [], release: () => {} }) }),
  })
  const instance = await open()
  await turn(instance, [u1])
  scope = "two"
  await turn(instance, [u1, a1, u2])
  await turn(instance, [u1, a1, u3])
  expect(await forks()).toEqual([])
  expect((await prompts()).at(-1)!.text).toContain("plan apple")
})

test("replays when the fork cannot be set up", async () => {
  const { open, turn, prompts, forks } = await conversation(["--refuse-fork-options"])
  const instance = await open()
  await turn(instance, [u1])
  await turn(instance, [u1, a1, u2])
  await turn(instance, [u1, a1, u3])
  expect(await forks()).toHaveLength(1)
  expect((await prompts()).at(-1)!.text).toContain("Conversation so far:")
})
