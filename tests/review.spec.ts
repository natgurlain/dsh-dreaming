/** Regressions for the Fable 5.2 review of 0.3.0. */
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { Dreamer } from '../src/dreamer.ts'
import { lastActivity } from '../src/host.ts'
import { applyGroups, linkKey, pickEntries, retireGlobal } from '../src/pipeline/global.ts'
import type { DreamSettings } from '../src/pipeline/run.ts'
import { skillSources } from '../src/pipeline/skills.ts'
import { SINGLE_SESSION_SLOTS } from '../src/pipeline/consolidate.ts'
import { MemoryStore, storeFor } from '../src/store.ts'
import type { MemorySnapshot, Note } from '../src/types.ts'
import { ev, FakeLlm, FakeSessions, session, tempRoot } from './support/fakes.ts'

const NOW = '2026-11-26T12:00:00.000Z'
const SETTINGS: DreamSettings = {
  maxSessions: 20, taintPolicy: 'user-only', injectedMaxBytes: 2048, chunkChars: 60_000, candidatesPerCall: 150,
  budget: { maxCalls: 60, maxInputChars: 1_600_000, maxMinutes: 5 }, callTimeoutMs: 10_000, retryDelaysMs: [],
}
function note(id: string, overrides: Partial<Note> = {}): Note {
  return { id, text: `note ${id}`, kind: 'preference', trust: 'user', sources: [{ sessionId: `s-${id}`, seqs: [1] }], firstSeen: NOW, lastConfirmed: new Date().toISOString(), ...overrides }
}

let store: MemoryStore
beforeEach(async () => {
  ev.reset()
  store = new MemoryStore(await tempRoot())
})

/** Write a snapshot as the store's next version (through a completed dream). */
async function seed(cwd: string | undefined, snapshot: MemorySnapshot): Promise<void> {
  const record = await store.createDream(storeFor(cwd), undefined)
  record.status = 'completed'
  await store.saveDream(record)
  await store.writeStaged(record.id, snapshot)
  await store.apply(record.id)
}

describe('global memory', () => {
  const entries = [
    { store: 'ws-a', note: note('a1', { text: 'Give honest critique' }), ref: 'w1:a1' },
    { store: 'ws-b', note: note('b1', { text: 'Be blunt in reviews' }), ref: 'w2:b1' },
  ]
  const group = { groups: [{ notes: ['w1:a1', 'w2:b1'], text: 'Give honest, critical feedback.' }] }

  it('does not rewrite a global note when the same notes are grouped again', () => {
    const first = applyGroups(group, entries, [], NOW, () => 'g1')
    const again = applyGroups({ groups: [{ notes: ['w1:a1', 'w2:b1'], text: 'Reworded by the model today.' }] }, entries, first.notes, '2026-11-27T12:00:00.000Z', () => 'g2')
    expect(again.notes).toEqual(first.notes)
  })

  it('never lets a group that only shares a note take over another rule', () => {
    const more = [...entries, { store: 'ws-c', note: note('c1', { text: 'Short answers' }), ref: 'w3:c1' }, { store: 'ws-d', note: note('d1', { text: 'Be brief' }), ref: 'w4:d1' }]
    const honest = applyGroups({ groups: [{ notes: ['w1:a1', 'w2:b1'], text: 'Give honest, evidence-based critique rather than validation.' }] }, more, [], NOW, () => 'g1').notes
    // b1 also backs a rule about length: it becomes a note of its own.
    const both = applyGroups({ groups: [{ notes: ['w2:b1', 'w3:c1', 'w4:d1'], text: 'Keep output tight and fast: short verdicts, no exhaustive audits.' }] }, more, honest, NOW, () => 'g2')
    expect(both).toMatchObject({ added: 1, updated: 0 })
    expect(both.notes.map((n) => [n.id, n.text.slice(0, 11)])).toEqual([['g1', 'Give honest'], ['g2', 'Keep output']])
    expect(both.notes[0]!.derivedFrom).toHaveLength(2)
    // The same rule with one more project is refined in place.
    const refined = applyGroups({ groups: [{ notes: ['w1:a1', 'w2:b1', 'w3:c1'], text: 'Give honest, evidence-based critique with concrete weaknesses.' }] }, more, both.notes, NOW, () => 'g3')
    expect(refined).toMatchObject({ added: 0, updated: 1 })
    expect(refined.notes[0]).toMatchObject({ id: 'g1', text: 'Give honest, evidence-based critique with concrete weaknesses.' })
    expect(refined.notes[0]!.derivedFrom).toHaveLength(3)
  })

  it('shows the model notes of every workspace when they do not all fit, the loaded ones first', () => {
    const of = (store: string, count: number) => Array.from({ length: count }, (_, i) => ({ store, note: note(`${store}-${i}`), ref: `${store}:${i}` }))
    expect(pickEntries([of('a', 50), of('b', 1), of('c', 3)], 6).map((entry) => entry.ref)).toEqual(['a:0', 'b:0', 'c:0', 'a:1', 'c:1', 'a:2'])
    expect(pickEntries([], 6)).toEqual([])
  })

  it('retires a global note once its workspace notes are gone, and follows merges', () => {
    const global = applyGroups(group, entries, [], NOW, () => 'g1').notes
    const merged = retireGlobal(global, new Map([['ws-a', [note('a9', { supersedes: ['a1'] })]], ['ws-b', [entries[1]!.note]]]))
    expect(merged.notes[0]?.derivedFrom).toEqual([{ store: 'ws-a', note: 'a9' }, { store: 'ws-b', note: 'b1' }])
    expect(retireGlobal(global, new Map([['ws-a', [entries[0]!.note]], ['ws-b', []]]))).toEqual({ notes: [], retired: 1 })
  })

  it('does not promote again what the user rolled back', async () => {
    const promoted = applyGroups(group, entries, [], NOW, () => 'g1').notes
    await seed(undefined, { notes: promoted, wiki: [], injected: ['g1'] })
    await store.rollback('global')
    expect(await store.globalTombstones()).toEqual([linkKey(promoted[0]!.derivedFrom!)])
    expect(applyGroups(group, entries, [], NOW, () => 'g2', await store.globalTombstones())).toMatchObject({ added: 0, rejected: 1 })
  })
})

describe('skills', () => {
  it('does not re-draft a rejected procedure after it is merged, or offer unchanged procedures', () => {
    const merged = note('p2', { kind: 'procedure', supersedes: ['p1'] })
    expect(skillSources([merged], new Set(['p1']))).toEqual([])
    const unchanged = note('p3', { kind: 'procedure' })
    expect(skillSources([unchanged], new Set(), [unchanged])).toEqual([])
    expect(skillSources([unchanged], new Set(), [])).toEqual([unchanged])
  })
})

describe('loading memory', () => {
  it('keeps a project-specific workspace note even when a global note came from it', async () => {
    const specific = note('w1', { text: 'Run pnpm test:unit before every commit in this repo', sources: [{ sessionId: 'x', seqs: [1] }, { sessionId: 'y', seqs: [1] }] })
    await seed('/w', { notes: [specific], wiki: [], injected: ['w1'] })
    await seed(undefined, { notes: [note('g1', { text: 'Test before committing', derivedFrom: [{ store: storeFor('/w').key, note: 'w1' }, { store: 'ws-other', note: 'o1' }], sources: [{ sessionId: 'x', seqs: [1] }, { sessionId: 'z', seqs: [1] }] })], wiki: [], injected: ['g1'] })
    const dreamer = new Dreamer({ store, settings: SETTINGS, sessions: () => undefined, llm: () => undefined, model: () => undefined })
    await dreamer.init()
    expect(dreamer.contextFor('/w')).toContain('Run pnpm test:unit before every commit in this repo')
  })

  it('stops loading a single-session note after two weeks, even with no new dream', async () => {
    await seed('/w', { notes: [note('old', { text: 'Prefer tabs', lastConfirmed: '2026-01-01T00:00:00.000Z' })], wiki: [], injected: ['old'] })
    const dreamer = new Dreamer({ store, settings: SETTINGS, sessions: () => undefined, llm: () => undefined, model: () => undefined })
    await dreamer.init()
    expect(dreamer.contextFor('/w')).toBe('')
  })
})

describe('store safety', () => {
  it('keeps checkpoint files inside the dream folder whatever the session id', async () => {
    const record = await store.createDream(storeFor('/w'), undefined)
    await store.writeCheckpoint(record.id, 'claude-code:../../../escape-1-p2', [])
    expect(await readdir(join(store.dreamDir(record.id), 'checkpoints'))).toHaveLength(1)
    expect(await store.readCheckpoint(record.id, 'claude-code:../../../escape-1-p2')).toEqual([])
    await expect(readdir(join(store.root, 'escape-1-p2.json'))).rejects.toThrow()
  })

  it('applies a dream even if its skill drafts cannot be staged', async () => {
    const record = await store.createDream(storeFor('/w'), undefined)
    record.status = 'completed'
    await store.saveDream(record)
    await store.writeStaged(record.id, { notes: [], wiki: [], injected: [] })
    await mkdir(join(store.dreamDir(record.id), 'skills', 'bad'), { recursive: true })
    await writeFile(join(store.dreamDir(record.id), 'skills', 'bad', 'meta.json'), JSON.stringify({ name: '../../evil', notes: [] }))
    expect(await store.apply(record.id)).toBe(1)
    expect((await store.readDream(record.id))?.error).toMatch(/skill drafts were not staged/)
  })
})

describe('idle check', () => {
  it('reads session log times without opening the logs', async () => {
    const dir = await tempRoot()
    await mkdir(join(dir, 'ws', 'session-1'), { recursive: true })
    await writeFile(join(dir, 'ws', 'session-1', 'session.v4.jsonl.zstd'), 'x')
    const when = new Date('2026-11-26T10:00:00Z')
    await utimes(join(dir, 'ws', 'session-1', 'session.v4.jsonl.zstd'), when, when)
    expect(await lastActivity(dir)).toBe(when.getTime())
    expect(await lastActivity(join(dir, 'missing'))).toBeUndefined()
  })
})

describe('memory written under older rules', () => {
  it('obeys the injection rules on load, with no model call and no new version', async () => {
    const words = ['alpha bravo charlie', 'delta echo foxtrot', 'golf hotel india', 'juliet kilo lima', 'mike november oscar', 'papa quebec romeo']
    const notes = words.map((text, i) => note(`a${i}`, { text: `Prefer ${text}.` }))
    await seed('/a', { notes, wiki: [], injected: notes.map((n) => n.id) })
    const llm = new FakeLlm(() => ({}))
    const dreamer = new Dreamer({ store, settings: SETTINGS, sessions: () => new FakeSessions([]), llm: () => llm, model: () => ({ provider: 'p', model: 'm' }) })
    await dreamer.init()
    const loaded = dreamer.contextFor('/a').split('\n').filter((line) => line.startsWith('- '))
    expect(loaded).toHaveLength(SINGLE_SESSION_SLOTS)
    expect((await dreamer.memory(storeFor('/a').key)).snapshot.injected).toHaveLength(SINGLE_SESSION_SLOTS)
    expect((await store.current(storeFor('/a').key)).version).toBe(1)
    expect(llm.calls).toHaveLength(0)
  })
})

describe('readText', () => {
  it('reports the last usage chunk, also when the call fails', async () => {
    const { readText } = await import('../src/llm.ts')
    async function* stream(kind: string) {
      yield { type: 'usage', usage: { inputTokens: 1 } }
      yield { type: 'text-delta', text: 'x' }
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 2 } }
      yield { type: 'finish', reason: { kind } }
    }
    const seen: unknown[] = []
    expect(await readText(stream('stop'), (usage) => seen.push(usage))).toBe('x')
    await expect(readText(stream('error'), (usage) => seen.push(usage))).rejects.toThrow(/ended with error/)
    expect(seen).toEqual([{ inputTokens: 5, outputTokens: 2 }, { inputTokens: 5, outputTokens: 2 }])
  })
})
