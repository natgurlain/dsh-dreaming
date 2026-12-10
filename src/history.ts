/**
 * The one-time history import: every old Claude Code and Codex chat, read
 * once, newest first, turned into memory.
 *
 * ```
 * <root>/history/state.json     progress (small: dsh-remote copies a host's)
 * <root>/history/chats.json     every chat with its read offset
 * <root>/history/control.json   on an SSH host: {"run": true|false, "all": true, "requestedAt", "by"}, written by dsh-remote
 * <root>/history/out/<n>.jsonl  proposals: candidate notes, one per line
 * ```
 *
 * Reading and merging are separate. A reader streams a chat from its offset
 * (see `transcripts.ts`), keeps what the user typed and the names of the
 * tools called, asks the model for candidate notes, and appends them as
 * whole lines to the current proposal file, with the folder, date and chat
 * they came from. Offsets are saved after every part, so the job resumes
 * after a restart.
 *
 * On this computer proposals are merged into memory through the usual dream
 * pipeline as dated candidates: a note they add carries the date the user
 * said it, and they never change or remove a note confirmed later (newer
 * wins). A skill needs procedures from two or more old chats. What was merged
 * is tracked as a byte offset per file, so no line merges twice.
 *
 * On an SSH host (`source: 'host'`, started by dsh-remote through
 * `control.json`) the job only writes proposals and its progress; it never
 * writes memory and never dreams. dsh-remote pulls them to
 * `~/.dsh/remote/<alias>/history/`, with `folders.json` mapping each host
 * folder to its placeholder here, and this computer merges them like its
 * own. This computer stays the only one that writes memory.
 *
 * Two ways to run: a few chats with every automatic dream (`daily`), or
 * everything in a background job (`all`) that pauses while a conversation is
 * busy and reads a few chats at once.
 *
 * When it ends: when every chat here is read and merged, and every SSH host
 * whose history run dsh-remote started (it has `~/.dsh/remote/<alias>/history/`)
 * is done (`history-done.json`) with all its proposals merged. A host that
 * sends nothing new for 14 days after this computer's part is done is given
 * up on, and the report says so. `/dream history stop` ends it at any time;
 * `/dream history start` picks up what is left.
 *
 * @module @natgurlain/dsh-dreaming/history
 */

import { existsSync } from 'node:fs'
import { appendFile, open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureDir, readJson, writeJson } from './files.ts'
import { DreamModel, type Budget, type LlmLike, type ModelChoice } from './llm.ts'
import { parseCandidates } from './pipeline/consolidate.ts'
import { EXTRACT_SYSTEM, extractPrompt } from './pipeline/prompts.ts'
import { chunkLines, formatLine, renderSession } from './pipeline/render.ts'
import { isTemporary } from './pipeline/skills.ts'
import { storeFor } from './store.ts'
import { chatHeader, hostFolders, listChats, readChat, type ChatFile, type ChatKind } from './transcripts.ts'
import type { Candidate, NoteKind, Speaker, StoreRef } from './types.ts'

const DAY_MS = 86_400_000
/** A host that sends nothing new for this long after this computer's part is done is given up on. */
export const HOST_WAIT_MS = 14 * DAY_MS
/** Candidates merged in one dream; more are merged in several. */
export const MERGE_CANDIDATES = 600
/** Most bytes of proposals merged from one file at a time. */
const MERGE_BYTES = 8 * 1024 * 1024

/** One line of a proposal file. */
export interface Proposal {
  v: 1
  type: 'note'
  /** The chat, `claude-code:<id>`, `claude-code:ssh:<id>` or `codex:<id>`. */
  chat: string
  /** The folder the chat ran in, where it ran. */
  cwd: string
  /** When the user said it. */
  at: string
  kind: NoteKind
  text: string
  speaker: Speaker
  confidence: number
  seqs: number[]
  tainted: boolean
  userOnly?: true
  /** How many chats support it. */
  evidence: number
}

export interface ChatEntry {
  path: string
  kind: ChatKind
  id: string
  /** The id the tool gave it, to tell copies apart. */
  raw: string
  /** The folder its memory belongs to here (a placeholder for an SSH host's folder). */
  cwd: string
  at: number
  size: number
  offset: number
  done?: true
  skipped?: string
}

export interface HostProgress { processed: number; total: number; done: boolean; merged: number; lastNew?: string; gaveUp?: true }

/** `history/state.json`; the fields dsh-remote reads from a host are `done`, `processed`, `total`, `ratePerHour`, `etaAt`, `paused`, `pausedReason` and `error`. */
export interface HistoryState {
  v: 1
  source: 'local' | 'host'
  mode: 'daily' | 'all'
  active: boolean
  done: boolean
  processed: number
  total: number
  ratePerHour?: number
  etaAt?: string
  paused?: true
  pausedReason?: string
  error?: string
  startedAt: string
  finishedAt?: string
  /** When every chat here was read and merged. */
  localDoneAt?: string
  listed: boolean
  skipped: number
  /** The proposal file being written, and how many chats went into it. */
  out: number
  outChats: number
  proposals: number
  /** Notes added, confirmed or updated by merges. */
  merged: number
  /** Bytes of each proposal file merged, and a part being merged store by store. */
  mergedFiles: Record<string, { offset: number; pending?: { to: number; stores: string[] } }>
  /** Chats read since it was (re)started, for the rate. */
  readSince: { at: string; chats: number }
  hosts: Record<string, HostProgress>
  /** Proposals whose host folder has no placeholder here. */
  unmapped: number
  /** The last `control.json` acted on. */
  control?: string
}

export interface HistorySettings {
  /** Chats read with each automatic dream (`daily`). */
  chatsPerRun: number
  /** Chats read at once (`all`). */
  concurrency: number
  /** About this many characters of the user's text read from one chat at a time. */
  chatChars: number
  /** Start a new proposal file, and merge, after this many chats (`all`). */
  batchChats: number
  chunkChars: number
  callTimeoutMs: number
  retryDelaysMs?: readonly number[]
}

export interface HistoryHost {
  root: string
  source: 'local' | 'host'
  claudeHome?: string
  codexHome?: string
  /** dsh-remote's folder for SSH hosts (`~/.dsh/remote`). */
  remoteRoot?: string
  settings: HistorySettings
  llm(): LlmLike | undefined
  model(): ModelChoice | undefined
  /** Whether a conversation is busy: model calls wait. */
  busy?(): Promise<boolean>
  /** Merge candidates into a store as one applied dream (this computer only). */
  merge?(store: StoreRef, candidates: Candidate[]): Promise<{ notes: number }>
  log?(message: string): void
  now?(): number
  /** How long to wait while busy, and between checks for host batches. */
  waitMs?: number
  /** Waits before trying again after the job failed (a model call that broke off): 5, 10, 20, then every 30 minutes. */
  retryMs?: readonly number[]
}

const RETRY_MS = [5, 10, 20, 30].map((minutes) => minutes * 60_000)

const plural = (n: number, word: string): string => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`
const count = (n: number): string => n.toLocaleString('en-US')

export function toCandidate(proposal: Proposal, chat = proposal.chat): Candidate {
  return {
    id: '',
    text: proposal.text,
    kind: proposal.kind,
    speaker: proposal.speaker,
    confidence: proposal.confidence,
    sessionId: chat,
    seqs: proposal.seqs,
    tainted: proposal.tainted,
    ...(proposal.userOnly === true ? { userOnly: true as const } : {}),
    startedAt: Date.parse(proposal.at),
    history: true,
  }
}

export function parseProposals(text: string): Proposal[] {
  const proposals: Proposal[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const value = JSON.parse(line) as Partial<Proposal>
      if (value.v === 1 && value.type === 'note' && typeof value.chat === 'string' && typeof value.cwd === 'string' && typeof value.text === 'string' && typeof value.at === 'string' && Number.isFinite(Date.parse(value.at)) && Array.isArray(value.seqs)) proposals.push(value as Proposal)
    } catch {
      // A damaged line loses one proposal.
    }
  }
  return proposals
}

/** The whole lines of a file between `from` and at most `from + max` bytes. */
async function wholeLines(path: string, from: number, max: number): Promise<{ text: string; to: number }> {
  const size = (await stat(path)).size
  if (size <= from) return { text: '', to: from }
  const length = Math.min(size - from, max)
  const buffer = Buffer.alloc(length)
  const handle = await open(path, 'r')
  try {
    await handle.read(buffer, 0, length, from)
  } finally {
    await handle.close()
  }
  const whole = buffer.lastIndexOf(0x0a) + 1
  return { text: buffer.subarray(0, whole).toString('utf8'), to: from + whole }
}

export class HistoryJob {
  private state: HistoryState | undefined
  private chats: ChatEntry[] = []
  private running: Promise<void> | undefined
  private controller: AbortController | undefined
  private retry: NodeJS.Timeout | undefined
  /** Failures in a row, for the wait before the next try. */
  private failures = 0
  private saving: Promise<void> = Promise.resolve()

  constructor(private readonly host: HistoryHost) {}

  /** Where this job runs: here (writes memory) or on an SSH host (writes proposals only). */
  private source(): 'local' | 'host' {
    return this.state?.source ?? this.host.source
  }

  private dir(): string {
    return join(this.host.root, 'history')
  }

  private outPath(): string {
    return join(this.dir(), 'out', `${this.state?.out ?? 1}.jsonl`)
  }

  private now(): number {
    return this.host.now?.() ?? Date.now()
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }

  async load(): Promise<HistoryState | undefined> {
    if (this.state === undefined) {
      this.state = await readJson<HistoryState | undefined>(join(this.dir(), 'state.json'), undefined)
      if (this.state !== undefined) this.chats = await readJson<ChatEntry[]>(join(this.dir(), 'chats.json'), [])
    }
    return this.state
  }

  private async save(chats = true): Promise<void> {
    const state = this.state
    if (state === undefined) return
    this.progress(state)
    const list = this.chats
    const write = async (): Promise<void> => {
      if (chats) await writeJson(join(this.dir(), 'chats.json'), list)
      await writeJson(join(this.dir(), 'state.json'), state)
    }
    this.saving = this.saving.then(write, write)
    await this.saving
  }

  /** Counts, rate and expected end, for the status and for dsh-remote. */
  private progress(state: HistoryState): void {
    const counted = this.chats.filter((chat) => chat.skipped === undefined)
    state.total = counted.length
    state.processed = counted.filter((chat) => chat.done === true).length
    state.skipped = this.chats.length - counted.length
    const hours = Math.max(0, this.now() - Date.parse(state.readSince.at)) / 3_600_000
    if (hours > 0.005 && state.readSince.chats > 0) {
      state.ratePerHour = Math.round(state.readSince.chats / hours * 10) / 10
      const left = state.total - state.processed
      if (state.active && state.mode === 'all' && left > 0) state.etaAt = new Date(this.now() + left / state.ratePerHour * 3_600_000).toISOString()
      else delete state.etaAt
    }
  }

  /** Whether the history import was ever started here. */
  async started(): Promise<boolean> {
    return (await this.load()) !== undefined
  }

  get busy(): boolean {
    return this.running !== undefined
  }

  /**
   * Start, or pick up where it stopped. With `all`, a background job reads
   * everything; otherwise each automatic dream reads a few chats.
   */
  async start(options: { all?: boolean; source?: 'local' | 'host' } = {}): Promise<string> {
    const state = await this.load()
    const mode = options.all === true ? 'all' : 'daily'
    if (state !== undefined && options.source !== undefined && state.source !== options.source) throw new Error(`the history import here already runs as ${state.source === 'host' ? 'an SSH host\'s' : 'this computer\'s'}`)
    if (state === undefined) {
      this.state = { v: 1, source: options.source ?? this.host.source, mode, active: true, done: false, processed: 0, total: 0, startedAt: this.iso(), listed: false, skipped: 0, out: 1, outChats: 0, proposals: 0, merged: 0, mergedFiles: {}, readSince: { at: this.iso(), chats: 0 }, hosts: {}, unmapped: 0 }
    } else {
      state.mode = mode
      state.active = true
      state.done = false
      delete state.finishedAt
      delete state.error
      state.readSince = { at: this.iso(), chats: 0 }
    }
    await this.save(false)
    if (mode === 'all') this.runAll()
    return mode === 'all'
      ? 'Reading every old chat in the background, a few at a time, pausing while you work. /dream history status shows progress.'
      : 'Reading old chats a few at a time with every automatic dream. /dream history start --all reads them all now.'
  }

  async stop(): Promise<string> {
    const state = await this.load()
    if (state === undefined || !state.active) return 'The history import is not running.'
    state.active = false
    this.clearRetry()
    this.controller?.abort(new Error('stopped'))
    await this.running
    delete state.paused
    delete state.pausedReason
    await this.save(false)
    return 'Stopped the history import. /dream history start picks up where it stopped.'
  }

  /** Wait for the background job (tests, shutdown). */
  async settled(): Promise<void> {
    await this.running
  }

  /** Stop working without changing what was asked for (the plugin is unloading). */
  async dispose(): Promise<void> {
    this.clearRetry()
    this.controller?.abort(new Error('the plugin stopped'))
    await this.running
  }

  /** Resume a job that was running when DSH stopped. */
  async resume(): Promise<void> {
    const state = await this.load()
    if (state?.active === true && state.mode === 'all') this.runAll()
  }

  /**
   * On an SSH host: follow `history/control.json`, which dsh-remote writes,
   * starting or stopping the job when it changes.
   * @returns the disposer.
   */
  followControl(everyMs = 5_000): () => void {
    let checking = false
    const check = async (): Promise<void> => {
      if (checking) return
      checking = true
      try {
        const control = await readJson<{ run?: unknown; all?: unknown; requestedAt?: unknown } | undefined>(join(this.dir(), 'control.json'), undefined).catch(() => undefined)
        if (control === undefined || typeof control.requestedAt !== 'string') return
        const state = await this.load()
        if (state?.control === control.requestedAt) return
        if (control.run === true) await this.start({ all: control.all !== false, source: 'host' })
        else if (control.run === false && state !== undefined) await this.stop()
        const now = await this.load()
        if (now !== undefined) {
          now.control = control.requestedAt
          await this.save(false)
        }
      } catch (error) {
        this.host.log?.(`history import: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        checking = false
      }
    }
    void check()
    const timer = setInterval(() => { void check() }, everyMs)
    timer.unref?.()
    return () => { clearInterval(timer) }
  }

  private runAll(): void {
    if (this.running !== undefined) return
    this.clearRetry()
    const controller = new AbortController()
    this.controller = controller
    this.running = this.all(controller.signal).catch(async (error: unknown) => {
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      // One failed model call must not end the job: try again after a wait that grows.
      const waits = this.host.retryMs ?? RETRY_MS
      const wait = waits[Math.min(this.failures, waits.length - 1)] ?? 30 * 60_000
      this.failures += 1
      const minutes = Math.max(1, Math.round(wait / 60_000))
      this.host.log?.(`history import: ${message}; trying again in ${plural(minutes, 'minute')}`)
      if (this.state !== undefined) { this.state.error = `${message} (trying again at ${new Date(this.now() + wait).toISOString()})`; await this.save(false) }
      this.retry = setTimeout(() => {
        this.retry = undefined
        if (this.state?.active === true && this.state.mode === 'all') this.runAll()
      }, wait)
      this.retry.unref?.()
    }).finally(() => { this.running = undefined })
  }

  private clearRetry(): void {
    if (this.retry !== undefined) clearTimeout(this.retry)
    this.retry = undefined
  }

  /** With an automatic dream: read a few chats, then merge. */
  async daily(): Promise<void> {
    const state = await this.load()
    if (state === undefined || !state.active || state.mode !== 'daily' || this.running !== undefined) return
    const controller = new AbortController()
    this.controller = controller
    this.running = (async () => {
      await this.list(controller.signal)
      await this.read(this.host.settings.chatsPerRun, 1, controller.signal, false)
      await this.nextFile()
      await this.mergeAll(controller.signal)
      await this.finishIfDone()
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) this.host.log?.(`history import: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => { this.running = undefined })
    await this.running
  }

  private async all(signal: AbortSignal): Promise<void> {
    await this.list(signal)
    const state = this.state as HistoryState
    while (!signal.aborted && state.active) {
      const read = await this.read(this.host.settings.batchChats, this.host.settings.concurrency, signal, true)
      if (read > 0) {
        this.failures = 0
        if (state.error !== undefined) { delete state.error; await this.save(false) }
      }
      await this.nextFile()
      await this.mergeAll(signal)
      if (await this.finishIfDone()) return
      // This computer's chats are read: wait for the hosts' batches.
      if (read === 0) await this.sleep(this.host.waitMs ?? 10 * 60_000, signal)
    }
  }

  private async sleep(ms: number, signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    })
  }

  private async waitIdle(signal: AbortSignal): Promise<void> {
    const state = this.state as HistoryState
    while (!signal.aborted && await this.host.busy?.() === true) {
      if (state.paused !== true) { state.paused = true; state.pausedReason = 'a conversation is busy'; await this.save(false) }
      await this.sleep(this.host.waitMs ?? 30_000, signal)
    }
    signal.throwIfAborted()
    if (state.paused === true) { delete state.paused; delete state.pausedReason; await this.save(false) }
  }

  /** Find every chat once, newest first, with its folder here. */
  private async list(signal: AbortSignal): Promise<void> {
    const state = this.state as HistoryState
    if (state.listed) return
    const hosts = this.source() === 'local' && this.host.remoteRoot !== undefined ? await hostFolders(this.host.remoteRoot) : new Map<string, Map<string, string>>()
    const known = new Set(this.chats.map((chat) => chat.path))
    for (const file of await listChats({ claudeHome: this.host.claudeHome, codexHome: this.host.codexHome })) {
      signal.throwIfAborted()
      if (known.has(file.path)) continue
      const entry = await this.entry(file, hosts)
      if (entry !== undefined) this.chats.push(entry)
    }
    this.chats.sort((a, b) => b.at - a.at)
    state.listed = true
    await this.save()
  }

  private async entry(file: ChatFile, hosts: ReadonlyMap<string, ReadonlyMap<string, string>>): Promise<ChatEntry | undefined> {
    const header = await chatHeader(file)
    if (header === undefined) return undefined
    const base = { path: file.path, kind: file.kind, raw: header.id, at: header.createdAt, size: file.size, offset: 0 }
    const ssh = file.ssh === true && this.source() === 'local'
    const id = `${file.kind}:${ssh ? 'ssh:' : ''}${header.id}`
    if (isTemporary(header.cwd)) return { ...base, id, cwd: header.cwd, skipped: 'it ran in a temporary folder' }
    if (!ssh) return { ...base, id, cwd: header.cwd }
    // Claude's desktop app keeps the chats it ran over SSH here, with the host's folder.
    const matches = [...hosts.values()].map((folders) => folders.get(header.cwd)).filter((cwd): cwd is string => cwd !== undefined)
    if (matches.length !== 1) return { ...base, id, cwd: header.cwd, skipped: matches.length === 0 ? 'no SSH host here has its folder' : 'several SSH hosts have its folder' }
    return { ...base, id, cwd: matches[0] as string }
  }

  /** Read up to `limit` chats (whole chats with `whole`, else one part of each), `parallel` at a time. @returns chats finished. */
  private async read(limit: number, parallel: number, signal: AbortSignal, whole: boolean): Promise<number> {
    const state = this.state as HistoryState
    const queue = this.chats.filter((chat) => chat.done !== true && chat.skipped === undefined).slice(0, limit)
    let finished = 0
    const worker = async (): Promise<void> => {
      for (let chat = queue.shift(); chat !== undefined && !signal.aborted && state.active; chat = queue.shift()) {
        do {
          await this.readPart(chat, signal)
        } while (whole && chat.done !== true && !signal.aborted)
        if (chat.done === true) finished += 1
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker))
    return finished
  }

  /** Read one part of a chat and write its proposals. */
  private async readPart(chat: ChatEntry, signal: AbortSignal): Promise<void> {
    const state = this.state as HistoryState
    const settings = this.host.settings
    const part = await readChat(chat, chat.offset, settings.chatChars)
    const rendered = renderSession(chat.id, part.events, { taintPolicy: 'user-only' })
    const proposals: Proposal[] = []
    if (rendered !== undefined && rendered.lines.some((line) => line.speaker === 'user')) {
      const llm = this.host.llm()
      const choice = this.host.model()
      if (llm === undefined || choice === undefined) throw new Error('no model is available for the history import')
      const times = new Map(part.events.filter((event) => event.time !== undefined).map((event) => [event.seq, event.time as number]))
      for (const chunk of chunkLines(rendered.lines, settings.chunkChars)) {
        await this.waitIdle(signal)
        const budget: Budget = { maxCalls: 2, maxInputChars: settings.chunkChars * 3, deadline: Date.now() + 30 * 60_000 }
        const model = new DreamModel(llm, choice, budget, signal, settings.callTimeoutMs, settings.retryDelaysMs)
        const user = extractPrompt(chunk.map(formatLine).join('\n'), undefined, rendered.tainted)
        const found = await model.json(EXTRACT_SYSTEM, user, (value) => parseCandidates(value, chunk, { ...rendered, startedAt: chat.at }))
        for (const candidate of found) {
          const said = Math.max(...candidate.seqs.map((seq) => times.get(seq) ?? 0))
          proposals.push({
            v: 1, type: 'note', chat: chat.id, cwd: chat.cwd, at: new Date(said > 0 ? said : chat.at).toISOString(),
            kind: candidate.kind, text: candidate.text, speaker: candidate.speaker, confidence: candidate.confidence, seqs: candidate.seqs,
            tainted: candidate.tainted, ...(candidate.userOnly === true ? { userOnly: true as const } : {}), evidence: 1,
          })
        }
      }
    }
    signal.throwIfAborted()
    if (proposals.length > 0) {
      await ensureDir(join(this.dir(), 'out'))
      // Whole lines in one write: dsh-remote pulls only whole lines.
      await appendFile(this.outPath(), proposals.map((proposal) => `${JSON.stringify(proposal)}\n`).join(''), { mode: 0o600 })
      state.proposals += proposals.length
    }
    chat.offset = part.end
    if (part.done) {
      chat.done = true
      state.outChats += 1
      state.readSince.chats += 1
    }
    await this.save()
  }

  /** Start a new proposal file after a batch. */
  private async nextFile(): Promise<void> {
    const state = this.state as HistoryState
    if (!existsSync(this.outPath())) return
    state.out += 1
    state.outChats = 0
    await this.save(false)
  }

  /** Proposal files: this computer's, and what dsh-remote pulled from each host. */
  private async files(): Promise<Array<{ path: string; key: string; alias?: string }>> {
    const files: Array<{ path: string; key: string; alias?: string }> = []
    const own = join(this.dir(), 'out')
    for (const name of (await readdir(own).catch(() => [] as string[])).sort()) {
      if (name.endsWith('.jsonl')) files.push({ path: join(own, name), key: `out/${name}` })
    }
    for (const alias of await this.hostAliases()) {
      const dir = join(this.host.remoteRoot as string, alias, 'history', 'out')
      for (const name of (await readdir(dir).catch(() => [] as string[])).sort()) {
        if (/^[A-Za-z0-9._-]+\.jsonl$/.test(name)) files.push({ path: join(dir, name), key: `${alias}/out/${name}`, alias })
      }
    }
    return files
  }

  /** SSH hosts whose history run dsh-remote started. */
  private async hostAliases(): Promise<string[]> {
    if (this.source() !== 'local' || this.host.remoteRoot === undefined) return []
    const aliases: string[] = []
    for (const alias of (await readdir(this.host.remoteRoot).catch(() => [] as string[])).sort()) {
      if (existsSync(join(this.host.remoteRoot, alias, 'history'))) aliases.push(alias)
    }
    return aliases
  }

  /** Merge every proposal line not merged yet, store by store (this computer only). */
  private async mergeAll(signal: AbortSignal): Promise<void> {
    const state = this.state as HistoryState
    if (this.source() !== 'local' || this.host.merge === undefined) return
    const hosts = this.host.remoteRoot === undefined ? new Map<string, Map<string, string>>() : await hostFolders(this.host.remoteRoot)
    const localRaw = new Set(this.chats.map((chat) => chat.raw))
    await this.hostProgress()
    for (const file of await this.files()) {
      for (;;) {
        signal.throwIfAborted()
        const merged = state.mergedFiles[file.key] ??= { offset: 0 }
        const { text, to } = merged.pending === undefined ? await wholeLines(file.path, merged.offset, MERGE_BYTES) : { text: (await wholeLines(file.path, merged.offset, merged.pending.to - merged.offset)).text, to: merged.pending.to }
        if (to <= merged.offset) break
        const first = merged.pending === undefined
        const done = new Set(merged.pending?.stores ?? [])
        const byStore = new Map<string, { ref: StoreRef; candidates: Candidate[] }>()
        const proposals = parseProposals(text)
        // dsh-remote adds a host folder to folders.json just after pulling its lines: wait for it until the host is done.
        if (file.alias !== undefined && !this.hostDone(file.alias) && proposals.some((proposal) => !isTemporary(proposal.cwd) && hosts.get(file.alias as string)?.get(proposal.cwd) === undefined)) break
        for (const proposal of proposals) {
          let cwd = proposal.cwd
          let chat = proposal.chat
          if (file.alias !== undefined) {
            if (isTemporary(proposal.cwd)) continue
            // The same chat read here (an SSH chat of Claude's desktop app) is not merged twice.
            if (localRaw.has(proposal.chat.split(':').at(-1) ?? '')) continue
            const mapped = hosts.get(file.alias)?.get(cwd)
            if (mapped === undefined) { if (first) state.unmapped += 1; continue }
            cwd = mapped
            chat = chat.replace(/^(claude-code|codex):/, `$1:${file.alias}:`)
          }
          const ref = storeFor(cwd)
          if (done.has(ref.key)) continue
          const entry = byStore.get(ref.key) ?? { ref, candidates: [] }
          entry.candidates.push(toCandidate(proposal, chat))
          byStore.set(ref.key, entry)
        }
        let complete = true
        for (const { ref, candidates } of byStore.values()) {
          signal.throwIfAborted()
          candidates.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
          try {
            for (let i = 0; i < candidates.length; i += MERGE_CANDIDATES) {
              const { notes } = await this.host.merge(ref, candidates.slice(i, i + MERGE_CANDIDATES))
              state.merged += notes
              if (file.alias !== undefined) (state.hosts[file.alias] ??= { processed: 0, total: 0, done: false, merged: 0 }).merged += notes
            }
            done.add(ref.key)
          } catch (error) {
            // Memory was busy (a dream running there): this store is merged next time.
            complete = false
            this.host.log?.(`history import: merging into ${ref.cwd ?? 'global memory'} waits: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        state.mergedFiles[file.key] = complete ? { offset: to } : { offset: merged.offset, pending: { to, stores: [...done] } }
        await this.save(false)
        if (!complete) break
      }
    }
  }

  private hostDone(alias: string): boolean {
    return existsSync(join(this.host.remoteRoot as string, alias, 'history-done.json'))
  }

  /** What each host's progress says (dsh-remote copies its state.json). */
  private async hostProgress(): Promise<void> {
    const state = this.state as HistoryState
    for (const alias of await this.hostAliases()) {
      const dir = join(this.host.remoteRoot as string, alias)
      const host = await readJson<Partial<HistoryState> | undefined>(join(dir, 'history', 'state.json'), undefined).catch(() => undefined)
      const progress = state.hosts[alias] ??= { processed: 0, total: 0, done: false, merged: 0 }
      const processed = typeof host?.processed === 'number' ? host.processed : progress.processed
      if (processed !== progress.processed || progress.lastNew === undefined) progress.lastNew = this.iso()
      progress.processed = processed
      if (typeof host?.total === 'number') progress.total = host.total
      progress.done = this.hostDone(alias)
    }
  }

  /** Mark the job finished when nothing is left. @returns whether it is. */
  private async finishIfDone(): Promise<boolean> {
    const state = this.state as HistoryState
    if (this.chats.some((chat) => chat.done !== true && chat.skipped === undefined)) return false
    if (this.source() === 'host') {
      state.done = true
      state.active = false
      state.finishedAt = this.iso()
      await this.save(false)
      return true
    }
    for (const file of await this.files()) {
      const merged = state.mergedFiles[file.key]
      if (merged === undefined || merged.pending !== undefined || merged.offset < (await stat(file.path)).size) return false
    }
    state.localDoneAt ??= this.iso()
    for (const alias of await this.hostAliases()) {
      const progress = state.hosts[alias]
      if (progress?.done === true || progress?.gaveUp === true) continue
      const since = Math.max(Date.parse(progress?.lastNew ?? state.localDoneAt), Date.parse(state.localDoneAt))
      if (this.now() - since < HOST_WAIT_MS) return false
      ;(state.hosts[alias] ??= { processed: 0, total: 0, done: false, merged: 0 }).gaveUp = true
    }
    state.active = false
    state.done = true
    state.finishedAt = this.iso()
    await this.save(false)
    return true
  }

  /** One line for the dream report, or undefined when there is no history import. */
  async reportLine(): Promise<string | undefined> {
    const state = await this.load()
    if (state === undefined) return undefined
    if (state.finishedAt !== undefined && Date.parse(state.finishedAt) < this.now() - 2 * DAY_MS) return undefined
    this.progress(state)
    const parts = [state.finishedAt !== undefined ? 'History import finished' : `History: ${count(state.processed)} of ${count(state.total)} read`]
    for (const [alias, host] of Object.entries(state.hosts)) {
      parts.push(`${alias} history: ${count(host.processed)} of ${count(host.total)} read, ${plural(host.merged, 'proposal')} merged${host.gaveUp === true ? ' (stopped waiting for it)' : ''}`)
    }
    return `${parts.join('. ')}.`
  }

  /** For `/dream history status`. */
  async status(): Promise<string> {
    const state = await this.load()
    if (state === undefined) return 'The history import has not been started. /dream history start reads your old Claude Code and Codex chats into memory.'
    this.progress(state)
    const lines = [
      state.finishedAt !== undefined ? `History import finished ${state.finishedAt.slice(0, 16).replace('T', ' ')} UTC.` : state.active ? `History import running (${state.mode === 'all' ? 'all at once, in the background' : 'a few chats with every automatic dream'})${state.paused === true ? `, paused: ${state.pausedReason ?? ''}` : ''}.` : 'History import stopped; /dream history start picks it up.',
      `Chats: ${count(state.processed)} of ${count(state.total)} read${state.listed ? '' : ' (still listing)'}${state.skipped > 0 ? `; ${plural(state.skipped, 'chat')} skipped (temporary folder, or an SSH folder without a placeholder)` : ''}.`,
      `Notes proposed: ${count(state.proposals)}; merged into memory: ${count(state.merged)}.`,
      ...(state.ratePerHour === undefined ? [] : [`Rate: ${state.ratePerHour} chats an hour${state.etaAt === undefined ? '' : `; done about ${state.etaAt.slice(0, 16).replace('T', ' ')} UTC`}.`]),
      ...Object.entries(state.hosts).map(([alias, host]) => `${alias}: ${count(host.processed)} of ${count(host.total)} read${host.done ? ' (done)' : ''}, ${plural(host.merged, 'proposal')} merged${host.gaveUp === true ? '; stopped waiting for it' : ''}.`),
      ...(state.unmapped > 0 ? [`${plural(state.unmapped, 'proposal')} from SSH hosts skipped: their folder has no placeholder here.`] : []),
      ...(state.error === undefined ? [] : [`Last error: ${state.error}`]),
    ]
    return lines.join('\n')
  }
}
