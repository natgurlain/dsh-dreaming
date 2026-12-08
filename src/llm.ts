/**
 * Tool-less model calls with a JSON answer and a hard budget.
 *
 * A dream reads untrusted transcripts, so it never runs as an agent with
 * tools: every pass is one `ctx.llm.stream` call whose output is parsed and
 * validated in code. A tool call in the stream fails the call.
 *
 * @module @natgurlain/dsh-dreaming/llm
 */

/** The slice of DSH's LLM service used here. */
import type { TokenUsage } from './types.ts'

export interface LlmLike {
  stream(options: {
    provider: string
    model: string
    system: string
    messages: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>
    temperature?: number
    signal?: AbortSignal
    purpose?: string
  }): AsyncIterable<unknown>
}

export function isLlmLike(value: unknown): value is LlmLike {
  return typeof value === 'object' && value !== null && typeof (value as { stream?: unknown }).stream === 'function'
}

export interface ModelChoice {
  provider: string
  model: string
}

/** Limits for one dream. */
export interface Budget {
  maxCalls: number
  maxInputChars: number
  deadline: number
}

export class BudgetExceeded extends Error {
  constructor(what: string) {
    super(`dream budget exhausted: ${what}`)
    this.name = 'BudgetExceeded'
  }
}

/** Collect text deltas; fail on tool calls or an abnormal finish. `onUsage` gets the call's last usage report, also when it fails. */
export async function readText(stream: AsyncIterable<unknown>, onUsage?: (usage: unknown) => void): Promise<string> {
  let usage: unknown
  try {
    return await collect(stream, (value) => { usage = value })
  } finally {
    if (usage !== undefined) onUsage?.(usage)
  }
}

async function collect(stream: AsyncIterable<unknown>, onUsage: (usage: unknown) => void): Promise<string> {
  let text = ''
  let finished = false
  for await (const raw of stream) {
    const chunk = raw as { type?: unknown; text?: unknown; usage?: unknown; reason?: { kind?: unknown; failure?: { message?: unknown } } }
    if (chunk.type === 'usage' && typeof chunk.usage === 'object' && chunk.usage !== null) onUsage(chunk.usage)
    else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
    else if (chunk.type === 'tool-call-delta') throw new Error('the dream model tried to call a tool')
    else if (chunk.type === 'finish') {
      finished = true
      if (chunk.reason?.kind !== 'stop' && chunk.reason?.kind !== 'length') {
        const detail = typeof chunk.reason?.failure?.message === 'string' ? `: ${chunk.reason.failure.message}` : ''
        throw new Error(`the dream model ended with ${String(chunk.reason?.kind)}${detail}`)
      }
    }
  }
  if (!finished) throw new Error('the dream model stream ended without a finish')
  return text
}

const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 }
}

/** Add one call's reported usage (DSH's usage chunk shape) to a running sum. */
export function addUsage(sum: TokenUsage, raw: unknown): void {
  const usage = (raw ?? {}) as Record<string, unknown>
  const input = count(usage.inputTokens)
  const output = count(usage.outputTokens)
  const cacheRead = count(usage.cacheReadTokens)
  const cacheWrite = count(usage.cacheWriteTokens)
  sum.inputTokens += input
  sum.outputTokens += output
  sum.cacheReadTokens += cacheRead
  sum.cacheWriteTokens += cacheWrite
  sum.reasoningTokens += Math.min(count(usage.reasoningTokens), output)
  sum.totalTokens += Math.max(count(usage.totalTokens), input + output + cacheRead + cacheWrite)
}

/** Where the object opening at `start` closes, skipping braces inside strings; -1 when it never does. */
function objectEnd(text: string, start: number): number {
  let depth = 0
  let quoted = false
  for (let i = start; i < text.length; i += 1) {
    const char = text[i]
    if (quoted) {
      if (char === '\\') i += 1
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === '{') depth += 1
    else if (char === '}' && --depth === 0) return i
  }
  return -1
}

/**
 * Pull the first JSON object out of a reply. Tolerates prose and code fences
 * around it; fences inside its strings (a skill's commands) belong to it.
 */
export function extractJson(text: string): unknown {
  let problem: unknown
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    const end = objectEnd(text, start)
    if (end === -1) { problem ??= new Error('the JSON object in the reply is not complete'); continue }
    try {
      const value = JSON.parse(text.slice(start, end + 1)) as object
      if (Object.keys(value).length > 0) return value
    } catch (error) {
      problem ??= error
      // Inside a broken object, a part that parses is not the answer.
      start = end
    }
  }
  throw problem ?? new Error('no JSON object in the reply')
}

/** Waits before retrying a temporary model error: about 2.5 minutes in all. */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [10_000, 30_000, 90_000]

const TRANSIENT = /\b(408|425|429|500|502|503|504|529)\b|unavailable|overloaded|loading model|rate.?limit|too many requests|timed? ?out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|connection error|fetch failed|network/i

/** Whether a model error is worth retrying: busy, loading, rate-limited, or the network. */
export function isTransient(error: unknown): boolean {
  if (error instanceof BudgetExceeded) return false
  if (error instanceof Error && (error.name === 'TimeoutError' || TRANSIENT.test(`${error.name} ${error.message}`))) return true
  return typeof error === 'string' && TRANSIENT.test(error)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = (): void => { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Calls the model within one dream's budget. */
export class DreamModel {
  calls = 0
  inputChars = 0
  /** Temporary errors that were retried. */
  retries = 0
  /** Tokens used so far, retried and failed calls included. */
  readonly usage: TokenUsage = emptyUsage()

  constructor(
    private readonly llm: LlmLike,
    private readonly choice: ModelChoice,
    private readonly budget: Budget,
    private readonly signal: AbortSignal,
    private readonly callTimeoutMs: number,
    private readonly retryDelaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS,
  ) {}

  /** Whether another call of about `chars` input still fits. */
  fits(chars: number): boolean {
    return this.calls < this.budget.maxCalls && this.inputChars + chars <= this.budget.maxInputChars && Date.now() < this.budget.deadline
  }

  private async call(system: string, user: string): Promise<string> {
    this.signal.throwIfAborted()
    if (this.calls >= this.budget.maxCalls) throw new BudgetExceeded('model calls')
    if (this.inputChars + system.length + user.length > this.budget.maxInputChars) throw new BudgetExceeded('input size')
    if (Date.now() >= this.budget.deadline) throw new BudgetExceeded('time')
    this.calls += 1
    this.inputChars += system.length + user.length
    for (let attempt = 0; ; attempt += 1) {
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(this.callTimeoutMs)])
      try {
        return await readText(this.llm.stream({
          provider: this.choice.provider,
          model: this.choice.model,
          system,
          messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
          temperature: 0,
          signal,
          purpose: 'dreaming',
        }), (usage) => { addUsage(this.usage, usage) })
      } catch (error) {
        const delay = this.retryDelaysMs[attempt]
        if (this.signal.aborted || delay === undefined || !isTransient(error) || Date.now() + delay >= this.budget.deadline) throw error
        this.retries += 1
        await sleep(delay, this.signal)
      }
    }
  }

  /** The model and what it used, for the dream record. */
  describe(): { model: { provider: string; model: string }; usage?: TokenUsage } {
    return { model: { provider: this.choice.provider, model: this.choice.model }, ...(this.usage.totalTokens > 0 ? { usage: { ...this.usage } } : {}) }
  }

  /** Ask for JSON, validate with `parse`, retry once with the error shown. */
  async json<T>(system: string, user: string, parse: (value: unknown) => T): Promise<T> {
    const first = await this.call(system, user)
    try {
      return parse(extractJson(first))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const retry = await this.call(system, `${user}\n\nYour previous reply could not be used (${message}). Reply again with only the JSON object described above.`)
      return parse(extractJson(retry))
    }
  }
}
