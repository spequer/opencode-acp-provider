import { afterEach, expect, test } from "bun:test"
import { access, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { AcpClient } from "../src/acp-client.ts"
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

test("refuses to leave out part of the new message", () => {
  const latest = `first requirement ${"y".repeat(5 * LIMIT)}`
  const prompt = `Conversation so far:\n\n${messages(10)}\n\n---\n\n${latest}`
  expect(() => splitPrompt(prompt, LIMIT, latest)).toThrow("too long")
  const fits = `first requirement ${"y".repeat(2 * LIMIT)}`
  expect(splitPrompt(replay(400, fits), LIMIT, fits).join("")).toContain("first requirement")
  // Its start shares the oldest part with the history that is left out.
  const barely = `first requirement ${"y".repeat(3 * LIMIT)}`
  expect(splitPrompt(replay(400, barely), LIMIT, barely)[0]).toContain("first requirement")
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

async function setup(entries = new Map<string, string>(), delay = 0) {
  const dir = await mkdtemp(join(tmpdir(), "acp-parts-"))
  cleanups.push(() => removeDir(dir))
  const log = join(dir, "rpc.log")
  const instance = new AcpServerManager({
    servers: [{ id: "fake", command: [process.execPath, agent, "--agent-name", "Antigravity ACP Server", "--rpc-log", log] }],
    defaultCwd: dir,
    sessions: {
      get: async (key) => entries.get(key),
      set: async (key, value) => void entries.set(key, value),
      delete: async (key) => {
        if (delay < 0) throw new Error("store is gone")
        await Bun.sleep(delay)
        entries.delete(key)
      },
    },
  })
  cleanups.push(() => instance.stop())
  await instance.initialize()
  const prompts = async () =>
    (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => ({ session: params.sessionId as string, text: params.prompt[0].text as string }))
  const run = (id: string | undefined, text: string, options: { signal?: AbortSignal; onUpdate?: (update: any) => void } = {}) =>
    instance.run({
      server: "fake", key: "ses_parts", sessionKey: "ses_parts", ...options,
      prompt: { fresh: text, reused: text },
      history: id === undefined ? undefined : toHistory([{ id, role: "user", content: text }]),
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

test("a restart while the agent is still reading does not go back to the half told session", async () => {
  const entries = new Map<string, string>()
  const { run, prompts } = await setup(entries)
  await run("u1", "hello")
  const linked = () => [...entries.values()].some((value) => value.startsWith("sess-"))
  expect(linked()).toBe(true)

  const stop = new AbortController()
  const turn = run("u2", `hang ${"x".repeat(170_000)}\n\n---\n\n${"y".repeat(100_000)}`, { signal: stop.signal })
  while ((await prompts()).length < 2) await Bun.sleep(10)
  expect(linked()).toBe(false)
  stop.abort()
  await turn

  await run("u3", `${"x".repeat(200_000)}\n\n---\n\nnext`)
  await Bun.sleep(20)
  expect(linked()).toBe(true)
})

for (const id of ["u2", undefined]) {
  test(`unlinks the session before the first part is sent, ${id ? "with" : "without"} a history`, async () => {
    const entries = new Map<string, string>()
    const { run, prompts } = await setup(entries, 100)
    await run(id && "u1", "hello")
    const linked = () => [...entries.values()].some((value) => value.startsWith("sess-"))
    const stop = new AbortController()
    const turn = run(id, `hang ${"x".repeat(170_000)}\n\n---\n\n${"y".repeat(100_000)}`, { signal: stop.signal })
    while ((await prompts()).length < 2) {
      await Bun.sleep(5)
    }
    expect(linked()).toBe(false)
    stop.abort()
    await turn
    await run(id && "u3", `${"x".repeat(200_000)}\n\n---\n\nnext`)
    await Bun.sleep(150)
    expect(linked()).toBe(true)
  })
}

test("sends no part when the session cannot be unlinked", async () => {
  const { run, prompts } = await setup(undefined, -1)
  await run("u1", "hello")
  const failed = await run("u2", `${"x".repeat(200_000)}\n\n---\n\nnext`).catch((error: Error) => error.message)
  expect(failed).toContain("store is gone")
  expect(await prompts()).toHaveLength(1)
})

test("a last part that failed does not leave the others behind", async () => {
  const { run, prompts } = await setup()
  await run("u1", "hello")
  const failed = await run("u2", `${"x".repeat(200_000)}\n\n---\n\nplease fail`).catch((error: Error) => error.message)
  expect(failed).toContain("scripted failure")
  await run("u3", "next")
  const sent = await prompts()
  expect(sent.at(-1)!.session).not.toBe(sent[1]!.session)
})

async function client(options: { promptTimeoutMs?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "acp-parts-"))
  cleanups.push(() => removeDir(dir))
  const log = join(dir, "rpc.log")
  const acp = new AcpClient({
    command: process.execPath,
    args: [agent, "--agent-name", "Antigravity ACP Server", "--rpc-log", log, "--sessions-file", join(dir, "sessions.json")],
    cwd: dir,
    autoApprove: true,
    elicitation: true,
    ...options,
  })
  cleanups.push(() => acp.stop())
  const methods = async () =>
    (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line).method as string)
  return { acp, dir, methods }
}

test("grants nothing the agent asks for while it is still reading", async () => {
  const { acp, dir } = await client()
  let asked = 0
  const { sessionId } = await acp.newSession(dir, {
    requestElicitation: async () => {
      asked += 1
      return { action: "decline" }
    },
  })
  for (const request of ["write files", "elicit", "permission"]) {
    const result = await acp.prompt(sessionId, `${request} ${"x".repeat(170_000)}\n\n---\n\n${"y".repeat(100_000)}`)
    expect(result.stopReason).toBe("end_turn")
  }
  expect(asked).toBe(0)
  expect(await access(join(dir, "inside.txt")).then(() => true, () => false)).toBe(false)

  await acp.prompt(sessionId, "write files")
  await access(join(dir, "inside.txt"))
})

test("a cancel the agent did not notice still ends the prompt between parts", async () => {
  const { acp, dir, methods } = await client()
  const { sessionId } = await acp.newSession(dir)
  const reading: boolean[] = []
  const turn = acp.prompt(sessionId, "x".repeat(500_000), {
    onReading: (now) => void reading.push(now),
    onUpdate: () => acp.cancelTurn(sessionId),
  })
  expect((await turn).stopReason).toBe("cancelled")
  expect(reading).toEqual([true])
  expect((await methods()).filter((method) => method === "session/prompt")).toHaveLength(1)
})

test("a new owner waits for all the parts", async () => {
  const { acp, dir, methods } = await client()
  const { sessionId } = await acp.newSession(dir, { owner: client })
  const turn = acp.prompt(sessionId, "x".repeat(500_000), { owner: client })
  const restored = acp.restoreSession(sessionId, { cwd: dir, owner: setup })
  expect((await turn).stopReason).toBe("end_turn")
  expect(await restored).toBe("resumed")
  const called = await methods()
  expect(called.filter((method) => method === "session/prompt")).toHaveLength(3)
  expect(called.indexOf("session/resume")).toBeGreaterThan(called.lastIndexOf("session/prompt"))
})

test("the parts share one timeout", async () => {
  const { acp, dir } = await client({ promptTimeoutMs: 400 })
  const { sessionId } = await acp.newSession(dir)
  const startedAt = Date.now()
  const slow = acp.prompt(sessionId, "x".repeat(200_000) + " hang", {
    onUpdate: () => {
      // Uses up most of the time in the first part.
      const until = startedAt + 300
      while (Date.now() < until);
    },
  })
  await expect(slow).rejects.toMatchObject({ code: -32001 })
  expect(Date.now() - startedAt).toBeLessThan(650)
})
