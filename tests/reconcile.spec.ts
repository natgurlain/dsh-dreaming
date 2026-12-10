import { beforeEach, describe, expect, it } from 'vitest'
import { Dreamer } from '../src/dreamer.ts'
import type { DreamSettings } from '../src/pipeline/run.ts'
import { parseConflicts } from '../src/pipeline/conflicts.ts'
import { MemoryDesk, renderReconcile, storeLabel, winner } from '../src/reconcile.ts'
import { MemoryStore, storeFor } from '../src/store.ts'
import type { MemorySnapshot, Note, StoreRef } from '../src/types.ts'
import { FakeLlm, FakeSessions, tempRoot, type Pass } from './support/fakes.ts'

const NOW = new Date().toISOString()
const SETTINGS: DreamSettings = {
  maxSessions: 20, taintPolicy: 'user-only', injectedMaxBytes: 4096, chunkChars: 60_000, candidatesPerCall: 150,
  budget: { maxCalls: 60, maxInputChars: 1_600_000, maxMinutes: 5 }, callTimeoutMs: 10_000, retryDelaysMs: [],
}
const W = storeFor('/Users/me/code/leitro')
const G = storeFor(undefined)

function note(id: string, text: string, over: Partial<Note> = {}): Note {
  return { id, text, kind: 'preference', trust: 'user', sources: [{ sessionId: `s-${id}`, seqs: [1] }], firstSeen: NOW, lastConfirmed: NOW, ...over }
}

let store: MemoryStore
let llm: FakeLlm
let dreamer: Dreamer
let desk: MemoryDesk
let answer: (user: string) => unknown

async function seed(ref: StoreRef, snapshot: MemorySnapshot): Promise<void> {
  const record = await store.createDream(ref, 'seed')
  record.status = 'completed'
  await store.saveDream(record)
  await store.writeStaged(record.id, snapshot)
  await store.apply(record.id)
  await dreamer.refresh(ref.key)
}

const post = async (body: unknown): Promise<{ ok: boolean; data?: any; message?: string }> => {
  const response = await desk.handle(new Request('http://x/api/dreaming.memory', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  return response.json() as Promise<{ ok: boolean; data?: any; message?: string }>
}

beforeEach(async () => {
  store = new MemoryStore(await tempRoot())
  answer = () => ({ conflicts: [] })
  llm = new FakeLlm(() => undefined, (pass: Pass, user: string) => pass === 'conflicts' ? answer(user) : undefined)
  dreamer = new Dreamer({ store, settings: SETTINGS, sessions: () => new FakeSessions([]), llm: () => llm, model: () => ({ provider: 'p', model: 'm' }) })
  desk = new MemoryDesk(store, dreamer, () => false)
  await seed(G, { notes: [note('n-g1', 'Always commit and push when a task is done.', { derivedFrom: [{ store: 'ws-aaaaaaaaaaaa', note: 'n-x' }] }), note('n-g2', 'Keep answers short.')], wiki: [], injected: ['n-g1', 'n-g2'] })
  await seed(W, { notes: [note('n-a', 'Never commit or push unless the user asks.'), note('n-b', 'Draft a plan and wait for approval.'), note('n-c', 'Do not pause for approval.'), note('n-d', 'An old fact.')], wiki: [], injected: ['n-a', 'n-b', 'n-c'] })
})

describe('the conflict check', () => {
  it('keeps only pairs between known notes, once, and never two global notes', () => {
    const inputs = ['n-a', 'n-b', 'g:n-g1', 'g:n-g2'].map((ref) => ({ ref, note: note(ref, ref), global: ref.startsWith('g:') }))
    const pairs = parseConflicts({ conflicts: [{ a: 'n-a', b: 'g:n-g1', why: 'commit' }, { a: 'g:n-g1', b: 'n-a', why: 'again' }, { a: 'n-a', b: 'n-zz' }, { a: 'g:n-g1', b: 'g:n-g2' }, { a: 'n-a', b: 'n-a' }] }, inputs)
    expect(pairs).toEqual([{ a: 'n-a', b: 'g:n-g1', why: 'commit' }])
  })

  it('sends the loaded notes of the project and the global ones, and saves what it found', async () => {
    answer = () => ({ conflicts: [{ a: 'n-a', b: 'g:n-g1', why: 'Whether to commit.' }, { a: 'n-b', b: 'n-c', why: 'Whether to wait.' }] })
    const result = await post({ op: 'check', key: W.key })
    expect(result.ok).toBe(true)
    const sent = llm.calls.find((call) => call.pass === 'conflicts')?.user.split('\n').map((line) => (JSON.parse(line) as { id: string }).id)
    expect(sent).toEqual(['n-a', 'n-b', 'n-c', 'g:n-g1', 'g:n-g2'])
    expect(result.data.conflicts.map((pair: { a: string; aText: string }) => [pair.a, pair.aText])).toEqual([['n-a', 'Never commit or push unless the user asks.'], ['n-b', 'Draft a plan and wait for approval.']])
    const overview = await post({ op: 'overview' })
    expect(overview.data.stores.map((row: { key: string; conflicts: number }) => [row.key, row.conflicts])).toEqual([[G.key, 0], [W.key, 2]])
  })
})

describe('settling a pair', () => {
  beforeEach(async () => {
    answer = () => ({ conflicts: [{ a: 'n-a', b: 'g:n-g1', why: 'Whether to commit.' }, { a: 'n-b', b: 'n-c', why: 'Whether to wait.' }] })
    await post({ op: 'check', key: W.key })
  })

  it('keeping the newer note removes the older one as a new version that Undo takes back', async () => {
    const result = await post({ op: 'resolve', key: W.key, a: 'n-b', b: 'n-c', choice: 'b' })
    expect(result.data.notes.map((n: { id: string }) => n.id)).not.toContain('n-b')
    expect(result.data.conflicts).toHaveLength(1)
    expect(result.data.checkedStale).toBe(false)
    expect(await store.head(W.key)).toBe(2)
    const undone = await post({ op: 'undo', key: W.key })
    expect(undone.data.notes.map((n: { id: string }) => n.id)).toContain('n-b')
    expect(undone.data.conflicts).toHaveLength(2)
  })

  it('a global note that loses is only hidden in this project, and can be loaded again', async () => {
    const result = await post({ op: 'resolve', key: W.key, a: 'n-a', b: 'g:n-g1', choice: 'a' })
    expect(result.data.globalLoaded).toContainEqual({ id: 'n-g1', text: 'Always commit and push when a task is done.', hidden: true })
    expect(dreamer.contextFor('/Users/me/code/leitro')).not.toContain('Always commit')
    expect(dreamer.contextFor('/Users/me/code/other')).toContain('Always commit')
    expect((await store.current('global')).snapshot.notes).toHaveLength(2)
    await post({ op: 'unhide', key: W.key, id: 'n-g1' })
    expect(dreamer.contextFor('/Users/me/code/leitro')).toContain('Always commit')
  })

  it('keeping both is remembered, and the pair is not shown again after the next check', async () => {
    await post({ op: 'resolve', key: W.key, a: 'n-b', b: 'n-c', choice: 'both' })
    const again = await post({ op: 'check', key: W.key })
    expect(again.data.conflicts.map((pair: { a: string }) => pair.a)).toEqual(['n-a'])
  })

  it('merging writes the text into the project note and drops the other', async () => {
    const result = await post({ op: 'resolve', key: W.key, a: 'n-b', b: 'n-c', choice: 'merge', text: 'Plan big changes up front, then carry on without waiting.' })
    const ids = result.data.notes.map((n: { id: string; text: string }) => `${n.id}:${n.text}`)
    expect(ids).toContain('n-b:Plan big changes up front, then carry on without waiting.')
    expect(ids.some((entry: string) => entry.startsWith('n-c:'))).toBe(false)
  })

  it('a later dream keeps the decisions', async () => {
    await post({ op: 'resolve', key: W.key, a: 'n-a', b: 'g:n-g1', choice: 'a' })
    await dreamer.change(W, 'another change', (snapshot) => snapshot)
    expect((await store.current(W.key)).snapshot.settled?.hiddenGlobal).toEqual(['n-g1'])
  })
})

describe('notes by hand', () => {
  it('forgets and rewords notes; a forgotten global note is not promoted again', async () => {
    await post({ op: 'edit', key: W.key, id: 'n-d', text: '  A   fresher fact. ' })
    expect((await store.current(W.key)).snapshot.notes.find((n) => n.id === 'n-d')?.text).toBe('A fresher fact.')
    await post({ op: 'forget', key: G.key, id: 'n-g1' })
    expect((await store.current('global')).snapshot.notes.map((n) => n.id)).toEqual(['n-g2'])
    expect(await store.globalTombstones()).toEqual([['ws-aaaaaaaaaaaa:n-x']])
  })

  it('refuses changes to a copy of another machine\'s memory, and bad requests', async () => {
    desk = new MemoryDesk(store, dreamer, () => true)
    expect((await post({ op: 'forget', key: W.key, id: 'n-d' })).message).toMatch(/another machine/)
    expect((await post({ op: 'detail', key: '../../etc' })).message).toBe('unknown memory')
    expect((await post({ op: 'edit', key: W.key, id: 'n-d', text: '' })).ok).toBe(false)
    const plain = await desk.handle(new Request('http://x/api/dreaming.memory', { method: 'POST', body: '{"op":"overview"}' }))
    expect(plain.status).toBe(415)
  })

  it('names workspaces mirrored from an SSH host by project and host', () => {
    expect(storeLabel({ key: 'ws-1', cwd: '/Users/me/.dsh/remote/jupyter/workspaces/home_pawel_repos_leitro' })).toEqual({ name: 'leitro', host: 'jupyter' })
    expect(storeLabel({ key: 'ws-2', cwd: '/Users/me/code/godsview' })).toEqual({ name: 'godsview' })
  })
})

describe('the automatic pass', () => {
  const LATER = new Date(Date.now() + 60_000).toISOString()
  beforeEach(async () => {
    // n-c is the later correction.
    await seed(W, { notes: [note('n-a', 'Never commit or push unless the user asks.'), note('n-b', 'Draft a plan and wait for approval.'), note('n-c', 'Do not pause for approval.', { lastConfirmed: LATER }), note('n-d', 'An old fact.')], wiki: [], injected: ['n-a', 'n-b', 'n-c'] })
    answer = (user) => user.includes('"n-a"')
      ? { conflicts: [{ a: 'g:n-g1', b: 'n-a', why: 'Whether to commit.' }, { a: 'n-b', b: 'n-c', why: 'Whether to wait.' }] }
      : { conflicts: [] }
  })

  it('picks the project note over a global one, and otherwise the newer note', () => {
    expect(winner({ ref: 'g:n-1', note: note('n-1', 'x', { lastConfirmed: LATER }) }, { ref: 'n-2', note: note('n-2', 'y') })).toBe('b')
    expect(winner({ ref: 'n-1', note: note('n-1', 'x') }, { ref: 'n-2', note: note('n-2', 'y', { lastConfirmed: LATER }) })).toBe('b')
    expect(winner({ ref: 'n-1', note: note('n-1', 'x', { lastConfirmed: LATER }) }, { ref: 'n-2', note: note('n-2', 'y') })).toBe('a')
    // A newer broad note never removes one that guards a risky step.
    const guard = note('n-1', 'Never upload submissions or change live slots without explicit operator approval.')
    const broad = note('n-2', 'Execute multi-ticket plans autonomously without pausing for confirmation.', { lastConfirmed: LATER })
    expect(winner({ ref: 'n-1', note: guard }, { ref: 'n-2', note: broad })).toBe('both')
  })

  it('keeps both notes of a pair when one guards a risky step, without flagging it again', async () => {
    await seed(W, { notes: [note('n-a', 'Never deploy to production without explicit approval.'), note('n-c', 'Work straight through without pausing.', { lastConfirmed: LATER })], wiki: [], injected: ['n-a', 'n-c'] })
    answer = (user) => user.includes('"n-a"') ? { conflicts: [{ a: 'n-a', b: 'n-c', why: 'Whether to stop.' }] } : { conflicts: [] }
    const summary = await desk.reconcileAll()
    expect(summary.settled).toEqual([])
    const { snapshot } = await store.current(W.key)
    expect(snapshot.notes.map((n) => n.id)).toEqual(['n-a', 'n-c'])
    expect((await post({ op: 'detail', key: W.key })).data.conflicts).toEqual([])
  })

  it('checks every memory with loaded notes, settles each one in a single version, and skips unchanged ones next time', async () => {
    const before = await store.head(W.key)
    const summary = await desk.reconcileAll()
    expect(summary.checked).toBe(2)
    expect(summary.settled.map((entry) => [entry.name, entry.entries.map((e) => e.removed)])).toEqual([['leitro', ['g:n-g1', 'n-b']]])
    expect(await store.head(W.key)).toBe(before + 1)
    const { snapshot } = await store.current(W.key)
    expect(snapshot.notes.map((n) => n.id)).toEqual(['n-a', 'n-c', 'n-d'])
    expect(snapshot.settled?.hiddenGlobal).toEqual(['n-g1'])
    expect(dreamer.contextFor('/Users/me/code/leitro')).not.toContain('Always commit')
    const calls = llm.count('conflicts')
    expect((await desk.reconcileAll()).checked).toBe(0)
    expect(llm.count('conflicts')).toBe(calls)
    const report = renderReconcile(summary).join('\n')
    expect(report).toContain('Contradictions settled (2)')
    expect(report).toContain('removed: "Draft a plan and wait for approval."')
  })

  it('Undo on one settlement puts the note back where it was and keeps the pair from coming back', async () => {
    await desk.reconcileAll()
    const detail = (await post({ op: 'detail', key: W.key })).data
    expect(detail.autoSettled).toHaveLength(2)
    const entry = detail.autoSettled.find((e: { removed: string }) => e.removed === 'n-b')
    const back = await post({ op: 'restore', key: W.key, at: entry.at, removed: 'n-b' })
    expect(back.data.notes.find((n: { id: string; loaded: boolean }) => n.id === 'n-b')?.loaded).toBe(true)
    expect(back.data.autoSettled).toHaveLength(1)
    await post({ op: 'restore', key: W.key, at: entry.at, removed: 'g:n-g1' })
    expect(dreamer.contextFor('/Users/me/code/leitro')).toContain('Always commit')
    // Changed memory is checked again, but the pairs the user took back stay.
    await desk.reconcileAll()
    expect((await store.current(W.key)).snapshot.notes.map((n) => n.id)).toContain('n-b')
  })

  it('does nothing to a copy of another machine\'s memory', async () => {
    desk = new MemoryDesk(store, dreamer, () => true)
    expect(await desk.reconcileAll()).toEqual({ checked: 0, settled: [], failed: [] })
    expect(llm.count('conflicts')).toBe(0)
  })
})
