/**
 * The dream runner and the injected-memory cache.
 *
 * Dreams run in the background inside the Host process, one at a time per
 * store. A dream cut off by a restart is marked failed on the next start; its
 * checkpoints stay on disk.
 *
 * @module @natgurlain/dsh-dreaming/dreamer
 */

import { renderInjected, storeFor, type MemoryStore } from './store.ts'
import type { Candidate, DreamRecord, MemorySnapshot, StoreRef } from './types.ts'
import { runGlobalDream } from './pipeline/global.ts'
import { chooseInjected, fresh, overlap } from './pipeline/consolidate.ts'
import type { Note } from './types.ts'
import { hiddenGlobals } from './settled.ts'

/** Word overlap above which a global note stands in for a workspace note it came from. */
export const GLOBAL_COVER_OVERLAP = 0.3
import type { LlmLike, ModelChoice } from './llm.ts'
import type { SkillBook } from './skill-book.ts'
import { learnSkill } from './pipeline/learn.ts'
import { DreamModel } from './llm.ts'
import { CONFLICTS_SYSTEM, conflictsPrompt, parseConflicts, type ConflictInput, type ConflictPair } from './pipeline/conflicts.ts'
import { MAX_SHARE_CANDIDATES, parseVerdicts, SHARE_SYSTEM, sharePrompt, type ShareCandidate } from './pipeline/share.ts'
import { runDream, type DreamDeps, type DreamRequest, type DreamSettings, type SessionQueryLike } from './pipeline/run.ts'

export interface DreamerHost {
  store: MemoryStore
  settings: DreamSettings
  /** Puts drafts to use; without it they wait in the review queue. */
  book?: SkillBook
  sessions(): SessionQueryLike | undefined
  llm(): LlmLike | undefined
  model(): ModelChoice | undefined
  /** Called after a dream reaches a terminal status. */
  onSettled?(record: DreamRecord): void
}

export class Dreamer {
  private readonly running = new Map<string, { controller: AbortController; storeKey: string; done: Promise<DreamRecord> }>()
  private readonly snapshots = new Map<string, MemorySnapshot>()

  constructor(private readonly host: DreamerHost) {}

  /** Mark dreams a previous Host left running as failed, and load the cache. */
  async init(): Promise<void> {
    for (const record of await this.host.store.listDreams()) {
      if (record.status !== 'pending' && record.status !== 'running') continue
      record.status = 'failed'
      record.error = 'interrupted: the Host stopped while this dream was running'
      record.progress = 'failed'
      await this.host.store.saveDream(record)
    }
    for (const ref of await this.host.store.stores()) await this.refresh(ref.key)
  }

  /** Start the global pass (shared preferences across workspaces). */
  async startGlobal(): Promise<DreamRecord> {
    return this.start(storeFor(undefined), { global: true })
  }

  /** What a dream needs from DSH. @throws when something is missing. */
  private deps(): DreamDeps {
    const sessions = this.host.sessions()
    if (sessions === undefined) throw new Error('this DSH composition has no session history service (sessionQuery)')
    const llm = this.host.llm()
    if (llm === undefined) throw new Error('this DSH composition has no model service (llm)')
    const model = this.host.model()
    if (model === undefined) throw new Error('no model is selected; choose a default model in DSH or set `model` in the dreaming config')
    const book = this.host.book
    return {
      store: this.host.store,
      sessions,
      llm,
      model,
      settings: this.host.settings,
      ...(book === undefined ? {} : {
        improvable: (key: string) => book.improvable(key),
        skillUsed: async (cwd: string | undefined, name: string, at: number) => {
          for (const key of new Set([storeFor(cwd).key, 'global'])) await book.used(key, name, at)
        },
      }),
    }
  }

  /** Start a dream; resolves once it is recorded, not when it finishes. */
  async start(store: StoreRef, request: DreamRequest & { instructions?: string; global?: boolean }): Promise<DreamRecord> {
    const deps = this.deps()
    for (const entry of this.running.values()) {
      if (entry.storeKey === store.key) throw new Error('a dream is already running for this memory; wait for it or cancel it')
    }
    const record = await this.host.store.createDream(store, request.instructions?.slice(0, 1_000))
    const controller = new AbortController()
    const done = (request.global === true
      ? runGlobalDream(deps, record, controller.signal)
      : runDream(deps, record, request, controller.signal))
      .finally(() => { this.running.delete(record.id) })
    done.then((settled) => this.host.onSettled?.(settled), () => undefined)
    this.running.set(record.id, { controller, storeKey: store.key, done })
    return record
  }

  /**
   * Make a skill from one conversation, or improve the one that covers it.
   * Recorded as a dream, so its tokens are counted; it does not touch memory.
   * @param focus - typed by the user, never by the agent.
   * @returns what became of it, in a sentence for the user.
   */
  async learn(sessionId: string, cwd: string | undefined, focus?: string): Promise<string> {
    const book = this.host.book
    if (book === undefined || this.host.settings.skills === false) throw new Error('skills are switched off in the dreaming config')
    const deps = this.deps()
    const store = storeFor(cwd)
    const storeKey = `learn:${sessionId}`
    for (const entry of this.running.values()) if (entry.storeKey === storeKey) throw new Error('a skill is already being made from this chat')
    const record = await this.host.store.createDream(store, focus?.slice(0, 1_000))
    const controller = new AbortController()
    let answer = ''
    const work = async (): Promise<DreamRecord> => {
      record.status = 'running'
      record.progress = 'making a skill from a chat'
      await this.host.store.saveDream(record)
      try {
        const live = await book.improvable(store.key)
        const { names } = await this.host.store.skillHistory(store.key)
        const learned = await learnSkill(deps, record, { sessionId, live, taken: names, ...(record.instructions === undefined ? {} : { focus: record.instructions }) }, controller.signal)
        answer = 'draft' in learned ? await book.add(store, learned.draft) : `No skill was made: ${learned.reason}`
        record.status = 'completed'
        record.progress = answer
        // Settled: there is no memory to apply.
        record.outcome = 'applied'
      } catch (error) {
        record.status = controller.signal.aborted ? 'canceled' : 'failed'
        record.progress = record.status
        if (!controller.signal.aborted) record.error = error instanceof Error ? error.message : String(error)
      }
      await this.host.store.saveDream(record)
      return record
    }
    const done = work().finally(() => { this.running.delete(record.id) })
    this.running.set(record.id, { controller, storeKey, done })
    await done
    if (record.status !== 'completed') throw new Error(record.error ?? 'making the skill was canceled')
    return answer
  }

  /**
   * Move live workspace skills that fit any project to global memory, so
   * every workspace can use them. Code rules out skills that name their
   * project; the model judges the rest in one call. Recorded as a dream on
   * global memory, so its tokens are counted; it changes no notes.
   * @returns the record, or undefined when there was nothing to judge.
   */
  async shareSkills(): Promise<DreamRecord | undefined> {
    const book = this.host.book
    if (book === undefined || this.host.settings.skills === false) return undefined
    const storeKey = 'share-skills'
    for (const entry of this.running.values()) if (entry.storeKey === storeKey) return undefined
    const found = (await book.shareCandidates()).slice(0, MAX_SHARE_CANDIDATES)
    if (found.length === 0) return undefined
    const deps = this.deps()
    const record = await this.host.store.createDream(storeFor(undefined), undefined)
    const controller = new AbortController()
    const work = async (): Promise<DreamRecord> => {
      record.status = 'running'
      record.progress = 'checking which skills fit every workspace'
      await this.host.store.saveDream(record)
      const { settings } = deps
      const model = new DreamModel(deps.llm, deps.model, { ...settings.budget, deadline: Date.now() + settings.budget.maxMinutes * 60_000 }, controller.signal, settings.callTimeoutMs, settings.retryDelaysMs)
      try {
        const candidates: ShareCandidate[] = found.map((entry, i) => ({ id: `s${i + 1}`, project: entry.store.cwd, skill: entry.skill }))
        const verdicts = await model.json(SHARE_SYSTEM, sharePrompt(candidates), (value) => parseVerdicts(value, candidates))
        const moved: string[] = []
        for (const [i, entry] of found.entries()) {
          const verdict = verdicts.get(`s${i + 1}`) ?? { general: false, reason: 'the model gave no verdict' }
          if (await book.judged(entry.store, entry.skill.name, verdict)) moved.push(entry.skill.name)
        }
        record.status = 'completed'
        record.progress = moved.length === 0 ? `checked ${found.length} skill${found.length === 1 ? '' : 's'}; none fits every workspace` : `moved to every workspace: ${moved.join(', ')}`
        // Settled: there is no memory to apply.
        record.outcome = 'applied'
      } catch (error) {
        record.status = controller.signal.aborted ? 'canceled' : 'failed'
        record.progress = record.status
        if (!controller.signal.aborted) record.error = error instanceof Error ? error.message : String(error)
      } finally {
        record.stats = { llmCalls: model.calls, inputChars: model.inputChars, candidates: 0, quarantined: 0, added: 0, updated: 0, merged: 0, dropped: 0, confirmed: 0, rejectedOps: 0, ...(model.retries > 0 ? { retries: model.retries } : {}) }
        Object.assign(record, model.describe())
      }
      await this.host.store.saveDream(record)
      return record
    }
    const done = work().finally(() => { this.running.delete(record.id) })
    this.running.set(record.id, { controller, storeKey, done })
    return done
  }

  /** True while a dream runs for that memory: a change made now would be lost when it applies. */
  busy(key: string): boolean {
    for (const entry of this.running.values()) if (entry.storeKey === key) return true
    return false
  }

  /**
   * Change a memory by hand (the Memory page): recorded as a dream that is
   * applied at once, so it becomes a new version `/dream rollback` undoes.
   * @returns the new version.
   */
  async change(store: StoreRef, why: string, edit: (snapshot: MemorySnapshot) => MemorySnapshot): Promise<number> {
    if (this.busy(store.key)) throw new Error('a dream is running for this memory; try again when it has finished')
    const { snapshot } = await this.host.store.current(store.key)
    const next = edit(snapshot)
    const record = await this.host.store.createDream(store, why)
    record.status = 'completed'
    record.progress = `changed on the Memory page: ${why}`
    await this.host.store.saveDream(record)
    await this.host.store.writeStaged(record.id, next)
    return (await this.apply(record.id)).version
  }

  /**
   * Pairs of loaded notes that contradict each other, for one workspace
   * (with the global notes it loads) or for global memory. One model call,
   * recorded as a dream on that memory so its tokens are counted; it
   * changes no notes.
   */
  async findConflicts(store: StoreRef, inputs: ConflictInput[]): Promise<ConflictPair[]> {
    if (inputs.length < 2) return []
    const deps = this.deps()
    const record = await this.host.store.createDream(store, 'look for notes that contradict each other')
    const controller = new AbortController()
    const storeKey = `conflicts:${store.key}`
    const work = async (): Promise<DreamRecord> => {
      record.status = 'running'
      record.progress = 'looking for notes that contradict each other'
      await this.host.store.saveDream(record)
      const { settings } = deps
      const model = new DreamModel(deps.llm, deps.model, { ...settings.budget, deadline: Date.now() + settings.budget.maxMinutes * 60_000 }, controller.signal, settings.callTimeoutMs, settings.retryDelaysMs)
      try {
        found = await model.json(CONFLICTS_SYSTEM, conflictsPrompt(inputs), (value) => parseConflicts(value, inputs))
        record.status = 'completed'
        record.progress = found.length === 0 ? `checked ${inputs.length} notes; none contradict each other` : `found ${found.length} pair${found.length === 1 ? '' : 's'} of notes that contradict each other`
        // Settled: there is no memory to apply.
        record.outcome = 'applied'
      } catch (error) {
        record.status = controller.signal.aborted ? 'canceled' : 'failed'
        record.progress = record.status
        if (!controller.signal.aborted) record.error = error instanceof Error ? error.message : String(error)
      } finally {
        record.stats = { llmCalls: model.calls, inputChars: model.inputChars, candidates: 0, quarantined: 0, added: 0, updated: 0, merged: 0, dropped: 0, confirmed: 0, rejectedOps: 0, ...(model.retries > 0 ? { retries: model.retries } : {}) }
        Object.assign(record, model.describe())
      }
      await this.host.store.saveDream(record)
      return record
    }
    let found: ConflictPair[] = []
    const done = work().finally(() => { this.running.delete(record.id) })
    this.running.set(record.id, { controller, storeKey, done })
    const settled = await done
    if (settled.status !== 'completed') throw new Error(settled.error ?? `the check was ${settled.status}`)
    return found
  }

  /**
   * Merge dated candidates from old chats (the history import) into a store,
   * as one dream that is applied at once.
   * @throws when a dream is running for that memory, or the dream fails.
   * @returns how many notes were added, confirmed or updated.
   */
  async mergeCandidates(store: StoreRef, candidates: Candidate[]): Promise<{ notes: number }> {
    const record = await this.start(store, { candidates })
    const settled = await this.settled(record.id) ?? record
    if (settled.status !== 'completed') throw new Error(settled.error ?? `the merge was ${settled.status}`)
    if (settled.progress === 'no changes') {
      await this.host.store.discard(settled.id)
      return { notes: 0 }
    }
    await this.apply(settled.id)
    const stats = settled.stats
    return { notes: (stats?.added ?? 0) + (stats?.updated ?? 0) + (stats?.confirmed ?? 0) }
  }

  /** Wait for a running dream (tests, shutdown). */
  async settled(id: string): Promise<DreamRecord | undefined> {
    return this.running.get(id)?.done ?? this.host.store.readDream(id)
  }

  cancel(id: string): boolean {
    const entry = this.running.get(id)
    if (entry === undefined) return false
    entry.controller.abort(new Error('canceled'))
    return true
  }

  /** Abort every running dream and wait for them to record it. */
  async stop(): Promise<void> {
    const entries = [...this.running.values()]
    for (const entry of entries) entry.controller.abort(new Error('the plugin stopped'))
    await Promise.allSettled(entries.map((entry) => entry.done))
  }

  async apply(id: string): Promise<{ record: DreamRecord; version: number }> {
    const version = await this.host.store.apply(id)
    const record = await this.host.store.readDream(id) as DreamRecord
    await this.refresh(record.store.key)
    // The memory is applied; a problem with a skill does not undo that.
    await this.host.book?.afterDream(record.store, await this.host.store.dreamSkills(id)).catch(() => undefined)
    return { record, version }
  }

  async rollback(store: StoreRef, version?: number): Promise<number> {
    const target = await this.host.store.rollback(store.key, version)
    await this.refresh(store.key)
    return target
  }

  async refresh(key: string): Promise<void> {
    this.snapshots.set(key, (await this.memory(key)).snapshot)
  }

  /**
   * A store's current memory as sessions see it: the injection rules
   * (single-session cap, duplicates, expiry, byte limit) apply on load, so
   * memory saved under older rules obeys them without being rewritten.
   */
  async memory(key: string): Promise<{ version: number; snapshot: MemorySnapshot }> {
    const { version, snapshot } = await this.host.store.current(key)
    return { version, snapshot: { ...snapshot, injected: chooseInjected(snapshot.notes, snapshot.injected, this.host.settings.injectedMaxBytes) } }
  }

  /**
   * The memory block for a session (global plus its workspace). Synchronous:
   * the system prompt evaluates contexts without awaiting.
   */
  contextFor(cwd: string | undefined): string {
    const globalSnapshot = this.snapshots.get('global')
    const key = cwd === undefined ? undefined : storeFor(cwd).key
    const snapshot = key === undefined ? undefined : this.snapshots.get(key)
    // Global notes this workspace settled against on the Memory page.
    const hidden = hiddenGlobals(snapshot?.settled, globalSnapshot?.notes ?? [])
    const global = globalSnapshot === undefined ? '' : renderInjected({ ...globalSnapshot, injected: globalSnapshot.injected.filter((id) => { const note = globalSnapshot.notes.find((n) => n.id === id); return note !== undefined && !hidden.has(id) && fresh(note) }) })
    let workspace = ''
    if (snapshot !== undefined) {
      // A workspace note that a global note generalizes is loaded once, as the global one,
      // but only when the two really say the same thing: a project-specific detail stays.
      const globals = (globalSnapshot?.notes ?? []).filter((note) => globalSnapshot?.injected.includes(note.id) && !hidden.has(note.id))
      const byId = new Map(snapshot.notes.map((note) => [note.id, note]))
      const now = new Date().toISOString()
      const covered = (id: string): boolean => {
        const note = byId.get(id)
        if (note === undefined) return false
        const names = new Set([note.id, ...(note.supersedes ?? [])])
        return globals.some((global) => (global.derivedFrom ?? []).some((link) => link.store === key && names.has(link.note)) && overlap(global.text, note.text) >= GLOBAL_COVER_OVERLAP)
      }
      workspace = renderInjected({ ...snapshot, injected: snapshot.injected.filter((id) => !covered(id) && byId.get(id) !== undefined && fresh(byId.get(id) as Note, now)) })
    }
    const parts = [global === '' ? '' : `Across all workspaces. ${global}`, workspace === '' ? '' : `For this workspace. ${workspace}`].filter((part) => part !== '')
    return parts.join('\n')
  }
}
