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
const MAX_TEXT = 600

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
      return { key: ref.key, ...(ref.cwd === undefined ? {} : { cwd: ref.cwd }), ...storeLabel(ref), version, notes: snapshot.notes.length, loaded: snapshot.injected.length, conflicts, ...(check === undefined ? {} : { checkedAt: check.checkedAt }) }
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
