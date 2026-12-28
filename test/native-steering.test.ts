import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { SessionUpdate } from "../src/acp-client.ts"
import { AcpServerManager } from "../src/server-manager.ts"

const fixture = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url))
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Windows keeps the directory busy until the agent that ran in it is gone. */
async function removeDir(dir: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(dir, { recursive: true, force: true })
    } catch (error) {
      if (attempt >= 30) throw error
      await Bun.sleep(100)
    }
  }
}

async function setup(args = ["--steering"], options: Partial<ConstructorParameters<typeof AcpServerManager>[0]> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "acp-steer-"))
  const log = join(dir, "rpc.jsonl")
  const command = [process.execPath, fixture, "--rpc-log", log, ...args]
  const instance = new AcpServerManager({
    servers: [{ id: "a", command, autoApprove: !options.requestPermission }, { id: "b", command: [...command, "--agent-name", "b"] }],
    defaultCwd: dir,
    ...options,
  })
  cleanups.push(() => removeDir(dir), () => instance.stop())
  await instance.initialize()
  const methods = async () =>
    (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line).method as string)
      .filter((method) => method === "session/prompt" || method === "_session/steering")
  return { instance, methods }
}

function step(instance: AcpServerManager, prompt: string, extra: Partial<Parameters<AcpServerManager["run"]>[0]> = {}) {
  const updates: SessionUpdate[] = []
  const working = Promise.withResolvers<void>()
  const result = instance.run({
    server: "a", key: "ses", sessionKey: "ses", prompt: { fresh: prompt, reused: prompt }, ...extra,
    onUpdate: (update) => {
      updates.push(update)
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "agent_message_chunk") working.resolve()
    },
  })
  return { updates, working: working.promise, result }
}

test("a steer joins the running turn, and its tool reports to the step that brought the message", async () => {
  const { instance, methods } = await setup()
  const first = step(instance, "steer-me")
  await first.working
  instance.steer("ses")
  expect(await first.result).toMatchObject({ stopReason: "end_turn", released: true })
  expect(instance.running("ses")).toBe(true)

  const second = step(instance, "also do this")
  expect(await second.result).toEqual({ stopReason: "end_turn", text: "steered:also do this" })
  expect(second.updates.find((update) => update.sessionUpdate === "tool_call_update")).toMatchObject({
    toolCallId: "long:result", status: "completed", title: "build",
  })
  expect(await methods()).toEqual(["session/prompt", "_session/steering"])
  expect(instance.running("ses")).toBe(false)

  expect((await step(instance, "next").result).text).toBe("got:next")
})

test("takes one steer after another", async () => {
  const { instance, methods } = await setup()
  const first = step(instance, "steer-me")
  await first.working
  instance.steer("ses")
  await first.result
  const second = step(instance, "keep going")
  await second.working
  while (!second.updates.some((update) => update.sessionUpdate === "agent_message_chunk")) await Bun.sleep(5)
  instance.steer("ses")
  expect(await second.result).toMatchObject({ released: true, text: "steered:keep going" })
  expect((await step(instance, "finish").result).text).toBe("steered:finish")
  expect(await methods()).toEqual(["session/prompt", "_session/steering", "_session/steering"])
})

test("cancels the turn as before when the agent takes no messages mid-turn", async () => {
  const { instance, methods } = await setup([])
  const first = step(instance, "steer-me")
  while (!first.updates.length) await Bun.sleep(5)
  instance.steer("ses")
  expect(await first.result).toMatchObject({ stopReason: "cancelled" })
  expect((await step(instance, "new").result).text).toBe("got:new")
  expect(await methods()).toEqual(["session/prompt", "session/prompt"])
})

test("ends the released turn when the message goes to another model or another agent", async () => {
  const { instance, methods } = await setup()
  const first = step(instance, "steer-me")
  await first.working
  instance.steer("ses")
  await first.result
  expect((await step(instance, "with slow", { model: "slow" }).result).text).toEndWith("got:with slow")

  const third = step(instance, "steer-me", { model: "slow" })
  await third.working
  instance.steer("ses")
  await third.result
  expect((await step(instance, "for b", { server: "b" }).result).text).toBe("got:for b")
  while (instance.running("ses")) await Bun.sleep(5)
  expect(await methods()).not.toContain("_session/steering")
})

test("aborting the step that joined cancels the agent's turn", async () => {
  const { instance } = await setup()
  const first = step(instance, "steer-me")
  await first.working
  instance.steer("ses")
  await first.result
  const stop = new AbortController()
  const second = step(instance, "keep going", { signal: stop.signal })
  await second.working
  stop.abort()
  expect((await second.result).stopReason).toBe("cancelled")
  expect(instance.running("ses")).toBe(false)
})

test("does not take the step away from a permission prompt the user has not answered", async () => {
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<boolean>()
  const { instance } = await setup(["--steering"], {
    requestPermission: async () => {
      asked.resolve()
      return await answer.promise
    },
  })
  const first = step(instance, "permission")
  await asked.promise
  instance.steer("ses")
  answer.resolve(true)
  expect((await first.result).released).toBeUndefined()
})
