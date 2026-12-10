/**
 * The Memory page's server half: what each memory holds, the check for notes
 * that contradict each other, and the user's changes. Every change is a new
 * memory version (see `Dreamer.change`), so `/dream rollback` and the page's
 * Undo take it back.
 *
 * Served on `POST /api/dreaming.memory`, DSH's `/api` channel, which only the
 * owner can use; the JSON body also keeps another site's page from sending it.
 *
 * @module @natgurlain/dsh-dreaming/reconcile
 */

import type { Dreamer } from './dreamer.ts'
import type { MemoryStore } from './store.ts'
import type { MemorySnapshot, Note, Settled, StoreRef } from './types.ts'
import type { ConflictInput, ConflictPair } from './pipeline/conflicts.ts'

export const MEMORY_API_PATH = '/api/dreaming.memory'
const CONFLICTS_FILE = 'conflicts.json'
const SETTLED_FILE = 'settled.json'
const MAX_TEXT = 600
/** Automatic settlements kept per memory, newest first, for the page's per-pair Undo. */
const MAX_SETTLED = 50

/** One pair settled without the user; `removed` is the note that lost (`g:` for a global note only hidden here). */
export interface AutoSettlement {
  at: string
  a: string
  b: string
  why: string
  kept: string
  keptText: string
  removed: string
  removedText: string
  /** The removed workspace note, so Undo can put it back. */
  note?: Note
  /** It was loaded into every chat. */
  wasLoaded?: boolean
}

/** What one automatic pass did, for the dream report. */
export interface ReconcileSummary {
  checked: number
  settled: Array<{ store: StoreRef; name: string; entries: AutoSettlement[] }>
  failed: Array<{ name: string; error: string }>
}

const RISKY = /\b(upload|submi(t|ssion)|deploy|publish|releas|delet|drop|wipe|spend|pay|purchas|trad(e|ing)|transfer|live|production|prod\b|credential|secret|money|capital|order)/i
const LIMIT = /\b(never|do not|don't|must not|not allowed|without (the )?(explicit |written )?(user'?s? |operator'?s? )?(approval|permission|confirmation|go-ahead|sign-off)|until (the )?(user|operator) (approves|confirms|says))/i

/** The note stops or gates a risky, outward or irreversible step (uploading, deploying, deleting, spending, live systems). */
export function guards(text: string): boolean {
  return LIMIT.test(text) && RISKY.test(text)
}

/**
 * Which note of a contradicting pair wins, without asking: in a project, its
 * own note wins over a global one (the global note stays everywhere else);
 * within one memory, the note confirmed most recently wins, as a later
 * correction replaces an earlier one.
 */
export function winner(a: { ref: string; note?: Note }, b: { ref: string; note?: Note }): 'a' | 'b' | 'both' {
  if (a.ref.startsWith('g:') !== b.ref.startsWith('g:')) return a.ref.startsWith('g:') ? 'b' : 'a'
  // A note that guards a risky step is an exception to a broader note, never replaced by it.
  const guardA = guards(a.note?.text ?? '')
  if (guardA !== guards(b.note?.text ?? '')) return 'both'
  const time = (side: { note?: Note }): string => `${side.note?.lastConfirmed ?? ''}|${side.note?.firstSeen ?? ''}`
  return time(b) > time(a) ? 'b' : 'a'
}

interface SavedCheck { version: number; globalVersion: number; checkedAt: string; pairs: ConflictPair[] }

/** A short name for a workspace path; folders mirrored from an SSH host say which. */
export function storeLabel(ref: StoreRef): { name: string; host?: string } {
  if (ref.cwd === undefined) return { name: 'All projects (global)' }
  const mirrored = /\/\.dsh\/remote\/([^/]+)\/workspaces\/([^/]+)$/.exec(ref.cwd)
  if (mirrored !== null) return { name: (mirrored[2] as string).replace(/^home_[^_]+_(repos_)?/, ''), host: mirrored[1] as string }
  return { name: ref.cwd.split('/').filter(Boolean).pop() ?? ref.cwd }
}

const pairKey = (a: string, b: string): string => [a, b].sort().join('|')

function settle(snapshot: MemorySnapshot, change: (settled: Settled) => Settled): MemorySnapshot {
  const next = change({ ...snapshot.settled })
  const clean: Settled = {
    ...(next.kept !== undefined && next.kept.length > 0 ? { kept: [...new Set(next.kept)] } : {}),
    ...(next.hiddenGlobal !== undefined && next.hiddenGlobal.length > 0 ? { hiddenGlobal: [...new Set(next.hiddenGlobal)] } : {}),
  }
  const { settled: _old, ...rest } = snapshot
  return Object.keys(clean).length === 0 ? rest : { ...rest, settled: clean }
}

function dropNotes(snapshot: MemorySnapshot, ids: ReadonlySet<string>): MemorySnapshot {
  return { ...snapshot, notes: snapshot.notes.filter((note) => !ids.has(note.id)), injected: snapshot.injected.filter((id) => !ids.has(id)) }
}

function reword(snapshot: MemorySnapshot, id: string, text: string): MemorySnapshot {
  if (!snapshot.notes.some((note) => note.id === id)) throw new Error(`no note ${id}`)
  return { ...snapshot, notes: snapshot.notes.map((note) => note.id === id ? { ...note, text, lastConfirmed: new Date().toISOString() } : note) }
}

function cleanText(value: unknown): string {
  if (typeof value !== 'string') throw new Error('text is missing')
  const text = value.replace(/\s+/g, ' ').trim()
  if (text === '') throw new Error('text is empty')
  if (text.length > MAX_TEXT) throw new Error(`text is longer than ${MAX_TEXT} characters`)
  return text
}

export class MemoryDesk {
  constructor(private readonly store: MemoryStore, private readonly dreamer: Dreamer, private readonly readOnly: () => boolean) {}

  private async ref(key: unknown): Promise<StoreRef> {
    if (key === 'global') return { key: 'global' }
    if (typeof key !== 'string' || !/^ws-[0-9a-f]{12}$/.test(key)) throw new Error('unknown memory')
    const ref = (await this.store.stores()).find((entry) => entry.key === key)
    if (ref === undefined) throw new Error('unknown memory')
    return ref
  }

  /** Every memory, global first, then by name. */
  async overview(): Promise<unknown> {
    const refs = await this.store.stores()
    if (!refs.some((ref) => ref.key === 'global')) refs.push({ key: 'global' })
    const rows = await Promise.all(refs.map(async (ref) => {
      const { version, snapshot } = await this.dreamer.memory(ref.key)
      const check = await this.store.readStoreFile<SavedCheck | undefined>(ref.key, CONFLICTS_FILE, undefined)
      const conflicts = check === undefined ? 0 : this.openPairs(check.pairs, snapshot, await this.globalSnapshot(ref)).length
      const settledCount = (await this.store.readStoreFile<AutoSettlement[]>(ref.key, SETTLED_FILE, [])).length
      return { key: ref.key, ...(ref.cwd === undefined ? {} : { cwd: ref.cwd }), ...storeLabel(ref), version, notes: snapshot.notes.length, loaded: snapshot.injected.length, conflicts, settled: settledCount, ...(check === undefined ? {} : { checkedAt: check.checkedAt }) }
    }))
    const shown = rows.filter((row) => row.key === 'global' || row.notes > 0)
    shown.sort((a, b) => a.key === 'global' ? -1 : b.key === 'global' ? 1 : a.name.localeCompare(b.name) || (a.host ?? '').localeCompare(b.host ?? ''))
    return { readOnly: this.readOnly(), stores: shown }
  }

  private async globalSnapshot(ref: StoreRef): Promise<MemorySnapshot | undefined> {
    return ref.key === 'global' ? undefined : (await this.dreamer.memory('global')).snapshot
  }

  /** Saved pairs whose notes are still there and that the user has not settled. */
  private openPairs(pairs: readonly ConflictPair[], snapshot: MemorySnapshot, global: MemorySnapshot | undefined): ConflictPair[] {
    const kept = new Set(snapshot.settled?.kept ?? [])
    const hidden = new Set(snapshot.settled?.hiddenGlobal ?? [])
    const exists = (ref: string): boolean => ref.startsWith('g:')
      ? global?.notes.some((note) => note.id === ref.slice(2)) === true && !hidden.has(ref.slice(2))
      : snapshot.notes.some((note) => note.id === ref)
    return pairs.filter((pair) => !kept.has(pairKey(pair.a, pair.b)) && exists(pair.a) && exists(pair.b))
  }

  /** One memory: its notes (loaded first), the global notes it loads, open conflicts and skills. */
  async detail(key: unknown): Promise<unknown> {
    const ref = await this.ref(key)
    const { version, snapshot } = await this.dreamer.memory(ref.key)
    const global = await this.globalSnapshot(ref)
    const loaded = new Set(snapshot.injected)
    const hidden = new Set(snapshot.settled?.hiddenGlobal ?? [])
    const noteRow = (note: Note): Record<string, unknown> => ({
      id: note.id, text: note.text, kind: note.kind, trust: note.trust, loaded: loaded.has(note.id),
      firstSeen: note.firstSeen, lastConfirmed: note.lastConfirmed, sources: note.sources.length,
      ...(note.derivedFrom === undefined ? {} : { projects: new Set(note.derivedFrom.map((link) => link.store)).size }),
      ...(note.unhelpful === true ? { unhelpful: true } : {}),
    })
    const notes = [...snapshot.notes].sort((a, b) => Number(loaded.has(b.id)) - Number(loaded.has(a.id)) || b.lastConfirmed.localeCompare(a.lastConfirmed))
    const globalLoaded = global === undefined ? [] : global.notes.filter((note) => global.injected.includes(note.id)).map((note) => ({ id: note.id, text: note.text, hidden: hidden.has(note.id) }))
    const check = await this.store.readStoreFile<SavedCheck | undefined>(ref.key, CONFLICTS_FILE, undefined)
    const textOf = (id: string): string | undefined => id.startsWith('g:') ? global?.notes.find((note) => note.id === id.slice(2))?.text : snapshot.notes.find((note) => note.id === id)?.text
    const conflicts = check === undefined ? [] : this.openPairs(check.pairs, snapshot, global).map((pair) => ({ ...pair, aText: textOf(pair.a), bText: textOf(pair.b) }))
    const skills = (await this.store.skills(ref.key, 'approved')).map((skill) => ({ name: skill.name, description: skill.description }))
    const versions = await this.store.versions(ref.key)
    return {
      key: ref.key, ...(ref.cwd === undefined ? {} : { cwd: ref.cwd }), ...storeLabel(ref), version,
      canUndo: [0, ...versions].some((n) => n < version) && version > 0,
      busy: this.dreamer.busy(ref.key), readOnly: this.readOnly(),
      notes: notes.map(noteRow), globalLoaded, conflicts, skills,
      autoSettled: (await this.store.readStoreFile<AutoSettlement[]>(ref.key, SETTLED_FILE, [])).map(({ note: _note, ...entry }) => entry),
      ...(check === undefined ? {} : { checkedAt: check.checkedAt, checkedStale: check.version !== version || (global !== undefined && check.globalVersion !== (await this.store.head('global'))) }),
    }
  }

  /** Ask the model which loaded notes contradict each other, and save the answer. */
  async check(key: unknown): Promise<unknown> {
    const ref = await this.ref(key)
    const { version, snapshot } = await this.dreamer.memory(ref.key)
    const global = await this.globalSnapshot(ref)
    const hidden = new Set(snapshot.settled?.hiddenGlobal ?? [])
    const inputs: ConflictInput[] = [
      ...snapshot.notes.filter((note) => snapshot.injected.includes(note.id)).map((note) => ({ ref: note.id, note, global: false })),
      ...(global?.notes ?? []).filter((note) => global?.injected.includes(note.id) === true && !hidden.has(note.id)).map((note) => ({ ref: `g:${note.id}`, note, global: true })),
    ]
    const pairs = await this.dreamer.findConflicts(ref, inputs)
    await this.store.writeStoreFile(ref.key, CONFLICTS_FILE, { version, globalVersion: await this.store.head('global'), checkedAt: new Date().toISOString(), pairs } satisfies SavedCheck)
    return this.detail(ref.key)
  }

  /**
   * Check every memory whose notes changed since its last check (or that was
   * never checked), and settle what the check finds by `winner`. Each memory
   * gets one new version for all its pairs; the page lists them with an Undo.
   * @param stop - asked between memories; true ends the pass early.
   */
  async reconcileAll(stop: () => boolean = () => false): Promise<ReconcileSummary> {
    // One pass at a time: the startup pass and a dream run's may overlap.
    this.pass ??= this.reconcilePass(stop).finally(() => { this.pass = undefined })
    return this.pass
  }

  private pass: Promise<ReconcileSummary> | undefined

  private async reconcilePass(stop: () => boolean): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = { checked: 0, settled: [], failed: [] }
    if (this.readOnly()) return summary
    const refs = (await this.store.stores()).sort((a, b) => a.key === 'global' ? -1 : b.key === 'global' ? 1 : 0)
    const globalHead = async (): Promise<number> => this.store.head('global')
    for (const ref of refs) {
      if (stop()) break
      if (this.dreamer.busy(ref.key)) continue
      const { version, snapshot } = await this.dreamer.memory(ref.key)
      if (snapshot.injected.length === 0) continue
      const saved = await this.store.readStoreFile<SavedCheck | undefined>(ref.key, CONFLICTS_FILE, undefined)
      if (saved !== undefined && saved.version === version && (ref.key === 'global' || saved.globalVersion === await globalHead())) continue
      const name = storeLabel(ref)
      const label = name.host === undefined ? name.name : `${name.name} (${name.host})`
      try {
        await this.check(ref.key)
        summary.checked += 1
        const entries = await this.settleAll(ref)
        if (entries.length > 0) summary.settled.push({ store: ref, name: label, entries })
      } catch (error) {
        summary.failed.push({ name: label, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return summary
  }

  /** Settle every open pair of one memory by `winner`, as one new version. */
  async settleAll(ref: StoreRef): Promise<AutoSettlement[]> {
    const { version: before, snapshot: current } = await this.store.current(ref.key)
    const global = await this.globalSnapshot(ref)
    const check = await this.store.readStoreFile<SavedCheck | undefined>(ref.key, CONFLICTS_FILE, undefined)
    if (check === undefined) return []
    const pairs = this.openPairs(check.pairs, current, global)
    if (pairs.length === 0) return []
    const isGlobalStore = ref.key === 'global'
    const loaded = new Set(current.injected)
    const find = (id: string): Note | undefined => id.startsWith('g:') ? global?.notes.find((note) => note.id === id.slice(2)) : next.notes.find((note) => note.id === id)
    let next = current
    const entries: AutoSettlement[] = []
    let kept = 0
    const stones: Note[] = []
    const now = new Date().toISOString()
    for (const pair of pairs) {
      const a = find(pair.a)
      const b = find(pair.b)
      // An earlier pair already removed one of them.
      const hiddenNow = (id: string): boolean => id.startsWith('g:') && next.settled?.hiddenGlobal?.includes(id.slice(2)) === true
      if (a === undefined || b === undefined || hiddenNow(pair.a) || hiddenNow(pair.b)) continue
      const side = winner({ ref: pair.a, note: a }, { ref: pair.b, note: b })
      if (side === 'both') {
        // Not settled: remembered as kept both, so it is not flagged again.
        next = settle(next, (s) => ({ ...s, kept: [...(s.kept ?? []), pairKey(pair.a, pair.b)] }))
        kept += 1
        continue
      }
      const [keptRef, keptNote, lostRef, lostNote] = side === 'a' ? [pair.a, a, pair.b, b] : [pair.b, b, pair.a, a]
      if (lostRef.startsWith('g:')) {
        next = settle(next, (s) => ({ ...s, hiddenGlobal: [...(s.hiddenGlobal ?? []), lostRef.slice(2)] }))
      } else {
        next = dropNotes(next, new Set([lostRef]))
        if (isGlobalStore) stones.push(lostNote)
      }
      entries.push({ at: now, a: pair.a, b: pair.b, why: pair.why, kept: keptRef, keptText: keptNote.text, removed: lostRef, removedText: lostNote.text, ...(lostRef.startsWith('g:') ? {} : { note: lostNote, ...(loaded.has(lostRef) ? { wasLoaded: true } : {}) }) })
    }
    if (entries.length === 0) {
      if (kept > 0) await this.dreamer.change(ref, `kept ${kept} pair${kept === 1 ? '' : 's'} where one note guards a risky step`, () => next)
      return []
    }
    const why = entries.length === 1 ? 'settled a contradiction by rule' : `settled ${entries.length} contradictions by rule`
    const after = await this.dreamer.change(ref, why, () => next)
    await this.store.addGlobalTombstones(stones)
    if (check.version === before) await this.store.writeStoreFile(ref.key, CONFLICTS_FILE, { ...check, version: after, ...(isGlobalStore ? { globalVersion: after } : {}) })
    const log = await this.store.readStoreFile<AutoSettlement[]>(ref.key, SETTLED_FILE, [])
    await this.store.writeStoreFile(ref.key, SETTLED_FILE, [...entries, ...log].slice(0, MAX_SETTLED))
    return entries
  }

  /** Take one automatic settlement back: the losing note returns, and the pair is kept both. */
  async restore(body: Record<string, unknown>): Promise<unknown> {
    this.guard()
    const ref = await this.ref(body.key)
    const log = await this.store.readStoreFile<AutoSettlement[]>(ref.key, SETTLED_FILE, [])
    const entry = log.find((item) => item.at === body.at && item.removed === body.removed)
    if (entry === undefined) throw new Error('that change is no longer listed')
    await this.dreamer.change(ref, `put back note ${entry.removed.replace(/^g:/, 'global ')}, which a contradiction check had removed`, (current) => {
      let next = settle(current, (s) => ({ ...s, kept: [...(s.kept ?? []), pairKey(entry.a, entry.b)], ...(entry.removed.startsWith('g:') ? { hiddenGlobal: (s.hiddenGlobal ?? []).filter((id) => id !== entry.removed.slice(2)) } : {}) }))
      if (entry.note !== undefined && !next.notes.some((note) => note.id === entry.removed)) {
        next = { ...next, notes: [...next.notes, entry.note], injected: entry.wasLoaded === true ? [...next.injected, entry.removed] : next.injected }
      }
      return next
    })
    await this.store.writeStoreFile(ref.key, SETTLED_FILE, log.filter((item) => item !== entry))
    return this.detail(ref.key)
  }

  private guard(): void {
    if (this.readOnly()) throw new Error('this is a copy of another machine\'s memory; change it on that machine')
  }

  /**
   * Settle a pair: keep `a`, keep `b`, keep both, or merge them into `text`.
   * A global note that loses is only hidden in this workspace; in global
   * memory itself it is removed.
   */
  async resolve(body: Record<string, unknown>): Promise<unknown> {
    this.guard()
    const ref = await this.ref(body.key)
    const { a, b, choice } = body
    if (typeof a !== 'string' || typeof b !== 'string' || a === b) throw new Error('a pair of notes is missing')
    const isGlobalStore = ref.key === 'global'
    const stones: Note[] = []
    const lose = async (snapshot: MemorySnapshot, id: string): Promise<MemorySnapshot> => {
      if (id.startsWith('g:')) {
        if (isGlobalStore) throw new Error('bad note id')
        return settle(snapshot, (s) => ({ ...s, hiddenGlobal: [...(s.hiddenGlobal ?? []), id.slice(2)] }))
      }
      if (isGlobalStore) stones.push(...snapshot.notes.filter((note) => note.id === id))
      if (!snapshot.notes.some((note) => note.id === id)) throw new Error(`no note ${id}`)
      return dropNotes(snapshot, new Set([id]))
    }
    let why: string
    let edit: (snapshot: MemorySnapshot) => Promise<MemorySnapshot>
    if (choice === 'both') {
      why = 'kept both notes of a pair the check flagged'
      edit = async (snapshot) => settle(snapshot, (s) => ({ ...s, kept: [...(s.kept ?? []), pairKey(a, b)] }))
    } else if (choice === 'a' || choice === 'b') {
      const loser = choice === 'a' ? b : a
      why = loser.startsWith('g:') ? `this project no longer loads global note ${loser.slice(2)}` : `removed note ${loser}, which contradicted ${choice === 'a' ? a : b}`
      edit = (snapshot) => lose(snapshot, loser)
    } else if (choice === 'merge') {
      const text = cleanText(body.text)
      // The merged text goes into a note of this memory; the other one loses.
      const [keep, other] = a.startsWith('g:') ? [b, a] : [a, b]
      if (keep.startsWith('g:')) throw new Error('bad note id')
      why = `merged notes ${keep} and ${other.replace(/^g:/, 'global ')}`
      edit = async (snapshot) => lose(reword(snapshot, keep, text), other)
    } else throw new Error('choice must be a, b, both or merge')
    const { version: before, snapshot: current } = await this.store.current(ref.key)
    const next = await edit(current)
    const after = await this.dreamer.change(ref, why, () => next)
    await this.store.addGlobalTombstones(stones)
    // Settling a pair adds no new note: the check still holds for the rest.
    const check = await this.store.readStoreFile<SavedCheck | undefined>(ref.key, CONFLICTS_FILE, undefined)
    if (check !== undefined && check.version === before) await this.store.writeStoreFile(ref.key, CONFLICTS_FILE, { ...check, version: after, ...(isGlobalStore ? { globalVersion: after } : {}) })
    return this.detail(ref.key)
  }

  async forget(body: Record<string, unknown>): Promise<unknown> {
    this.guard()
    const ref = await this.ref(body.key)
    const id = body.id
    if (typeof id !== 'string') throw new Error('note id is missing')
    const { snapshot } = await this.store.current(ref.key)
    const note = snapshot.notes.find((entry) => entry.id === id)
    if (note === undefined) throw new Error(`no note ${id}`)
    await this.dreamer.change(ref, `forgot note ${id}`, (current) => dropNotes(current, new Set([id])))
    if (ref.key === 'global') await this.store.addGlobalTombstones([note])
    return this.detail(ref.key)
  }

  async edit(body: Record<string, unknown>): Promise<unknown> {
    this.guard()
    const ref = await this.ref(body.key)
    const id = body.id
    if (typeof id !== 'string') throw new Error('note id is missing')
    const text = cleanText(body.text)
    await this.dreamer.change(ref, `reworded note ${id}`, (current) => reword(current, id, text))
    return this.detail(ref.key)
  }

  /** Load a global note in this workspace again. */
  async unhide(body: Record<string, unknown>): Promise<unknown> {
    this.guard()
    const ref = await this.ref(body.key)
    const id = body.id
    if (typeof id !== 'string' || ref.key === 'global') throw new Error('note id is missing')
    await this.dreamer.change(ref, `this project loads global note ${id} again`, (current) => settle(current, (s) => ({ ...s, hiddenGlobal: (s.hiddenGlobal ?? []).filter((entry) => entry !== id) })))
    return this.detail(ref.key)
  }

  /** Take the last change back (any change: a dream or one made here). */
  async undo(body: Record<string, unknown>): Promise<unknown> {
    this.guard()
    const ref = await this.ref(body.key)
    if (this.dreamer.busy(ref.key)) throw new Error('a dream is running for this memory; try again when it has finished')
    await this.dreamer.rollback(ref)
    return this.detail(ref.key)
  }

  async handle(request: Request): Promise<Response> {
    if (!/^application\/json\b/iu.test(request.headers.get('content-type') ?? '')) return json({ ok: false, error: 'bad-request' }, 415)
    let body: Record<string, unknown>
    try {
      const value = await request.json() as unknown
      if (typeof value !== 'object' || value === null) throw new Error('not an object')
      body = value as Record<string, unknown>
    } catch {
      return json({ ok: false, error: 'bad-request' }, 400)
    }
    try {
      const ops: Record<string, (b: Record<string, unknown>) => Promise<unknown>> = {
        overview: () => this.overview(),
        detail: (b) => this.detail(b.key),
        check: (b) => this.check(b.key),
        resolve: (b) => this.resolve(b),
        forget: (b) => this.forget(b),
        edit: (b) => this.edit(b),
        unhide: (b) => this.unhide(b),
        undo: (b) => this.undo(b),
        restore: (b) => this.restore(b),
      }
      const op = typeof body.op === 'string' ? ops[body.op] : undefined
      if (op === undefined) return json({ ok: false, error: 'bad-request', message: 'unknown op' }, 400)
      return json({ ok: true, data: await op(body) })
    } catch (error) {
      return json({ ok: false, error: 'failed', message: error instanceof Error ? error.message : String(error) }, 500)
    }
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

/** The dream report's lines for one automatic pass (none when it found nothing). */
export function renderReconcile(summary: ReconcileSummary): string[] {
  const lines: string[] = []
  const count = summary.settled.reduce((sum, entry) => sum + entry.entries.length, 0)
  if (count > 0) {
    lines.push(`Contradictions settled (${count}), checked in ${summary.checked} memor${summary.checked === 1 ? 'y' : 'ies'}. A project's own note wins over a global one there; otherwise the newer note wins. Settings → Memory takes any of them back.`, '')
    for (const { name, entries } of summary.settled) {
      for (const entry of entries) {
        lines.push(`- **${name}**: kept "${entry.keptText}"`, `  - ${entry.removed.startsWith('g:') ? 'no longer loaded here (global)' : 'removed'}: "${entry.removedText}"`)
      }
    }
    lines.push('')
  }
  for (const { name, error } of summary.failed) lines.push(`Could not check ${name} for contradictions: ${error}`)
  if (summary.failed.length > 0) lines.push('')
  return lines
}
