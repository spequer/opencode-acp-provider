import type { PromptResult, SessionUpdate } from "./acp-client.ts"

/** How long a turn runs on with no OpenCode step reading it; the steer that released it normally follows at once. */
const DEFAULT_RELEASED_TTL_MS = 60_000

export interface LiveTurnStep {
  result: PromptResult
  /** The step ended to make room for a steered message while the agent works on. */
  released: boolean
  /** The step carried an answer or tool call. */
  produced: boolean
}

/**
 * One agent turn read by consecutive OpenCode steps. OpenCode delivers a steered message only between steps, so
 * the step reading the turn ends early, and the step that brings the message reads what the agent does next.
 */
export class LiveTurn {
  private readonly controller = new AbortController()
  private readonly ttlMs: number
  private buffered: SessionUpdate[] = []
  private reader?: (update: SessionUpdate) => void
  private endStep?: () => void
  private timer?: ReturnType<typeof setTimeout>
  private done!: Promise<PromptResult>
  private ended = false

  constructor(ttlMs = DEFAULT_RELEASED_TTL_MS) {
    this.ttlMs = ttlMs
  }

  /** Aborts the agent's turn, whichever step is reading it. */
  get signal() {
    return this.controller.signal
  }

  /** A step is reading the turn, so there is one to end. */
  get reading() {
    return this.endStep !== undefined
  }

  /** The agent works on with no step reading it. */
  get released() {
    return !this.ended && this.endStep === undefined
  }

  start(done: Promise<PromptResult>) {
    this.done = done
    const end = () => {
      this.ended = true
      clearTimeout(this.timer)
    }
    done.then(end, end)
  }

  push(update: SessionUpdate) {
    if (this.reader) this.reader(update)
    else this.buffered.push(update)
  }

  /** End the current step and let the agent work on. */
  release() {
    if (!this.endStep) return
    this.endStep()
    this.timer = setTimeout(() => this.cancel(), this.ttlMs)
    this.timer.unref?.()
  }

  cancel() {
    this.controller.abort()
  }

  /** Cancel a turn nobody will read on, and wait until the agent is free. */
  async settle() {
    if (!this.ended) this.cancel()
    await this.done.catch(() => {})
  }

  /** What arrived between steps, for a step that cannot join the turn but must not lose it. */
  takeBuffered() {
    return this.buffered.splice(0)
  }

  async read(onUpdate?: (update: SessionUpdate) => void, signal?: AbortSignal): Promise<LiveTurnStep> {
    clearTimeout(this.timer)
    let text = ""
    let produced = false
    const reader = (update: SessionUpdate) => {
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        text += update.content.text ?? ""
        if (update.content.text?.trim()) produced = true
      } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") produced = true
      onUpdate?.(update)
    }
    const released = new Promise<undefined>((resolve) => {
      this.endStep = () => {
        this.reader = undefined
        this.endStep = undefined
        resolve(undefined)
      }
    })
    const abort = () => this.cancel()
    if (signal?.aborted) abort()
    else signal?.addEventListener("abort", abort, { once: true })
    this.reader = reader
    for (const update of this.takeBuffered()) reader(update)
    try {
      const result = await Promise.race([this.done, released])
      return result
        ? { result: { ...result, text }, released: false, produced }
        : { result: { stopReason: "end_turn", text }, released: true, produced }
    } finally {
      signal?.removeEventListener("abort", abort)
      if (this.reader === reader) this.reader = undefined
      if (this.ended) this.endStep = undefined
    }
  }
}
