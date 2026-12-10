import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { AutoDreamer } from '../src/auto.ts'
import { runCommand, type CommandHost } from '../src/command.ts'
import { Dreamer } from '../src/dreamer.ts'
import { HistoryJob, parseProposals, toCandidate, type HistoryHost, type Proposal } from '../src/history.ts'
import { applyOps } from '../src/pipeline/consolidate.ts'
import type { DreamSettings } from '../src/pipeline/run.ts'
import { safeForSkills } from '../src/pipeline/skills.ts'
import { SkillBook } from '../src/skill-book.ts'
import { MemoryStore, storeFor } from '../src/store.ts'
import { chatHeader, claudeCodeEvents, eachLine, hostFolders, listChats, MAX_LINE_BYTES, readChat } from '../src/transcripts.ts'
import type { Candidate, Note } from '../src/types.ts'
import { FakeLlm, FakeSessions, tempRoot, type Pass } from './support/fakes.ts'

const SETTINGS: DreamSettings = {
  maxSessions: 20, taintPolicy: 'user-only', injectedMaxBytes: 2048, chunkChars: 60_000, candidatesPerCall: 150,
  budget: { maxCalls: 60, maxInputChars: 1_600_000, maxMinutes: 5 }, callTimeoutMs: 10_000, retryDelaysMs: [],
}

const jsonl = (records: unknown[]): string => records.map((record) => `${JSON.stringify(record)}\n`).join('')
const claude = (id: string, cwd: string, at: string, typed: string[], extra: unknown[] = []): string => jsonl([
  { type: 'queue-operation', sessionId: id, timestamp: at, content: 'queued text is not read' },
  ...typed.map((text, i) => ({ type: 'user', cwd, sessionId: id, isSidechain: false, timestamp: new Date(Date.parse(at) + i * 60_000).toISOString(), message: { role: 'user', content: text } })),
  { type: 'assistant', cwd, sessionId: id, message: { content: [{ type: 'text', text: 'AGENT-TEXT' }, { type: 'tool_use', name: 'Bash', input: { command: 'SECRET-ARGS' } }] } },
  { type: 'user', cwd, sessionId: id, message: { content: [{ type: 'tool_result', content: 'TOOL-OUTPUT' }] } },
  ...extra,
])
const codex = (id: string, cwd: string, at: string, typed: string[], source?: unknown): string => jsonl([
  { timestamp: at, type: 'session_meta', payload: { id, cwd, timestamp: at, ...(source === undefined ? {} : { source }) } },
  { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x</environment_context>' }] } },
  ...typed.map((text) => ({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })),
  { timestamp: at, type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"SECRET-ARGS"}' } },
  { timestamp: at, type: 'response_item', payload: { type: 'function_call_output', output: 'TOOL-OUTPUT' } },
])

/** Extracts one candidate per user line "kind: text"; consolidation adds each. */
const model = (pass: Pass, user: string): unknown => {
  if (pass === 'extract') {
    return { candidates: user.split('\n').flatMap((line) => {
      const found = /^#(\d+) \[USER\] (procedure|correction|pitfall|preference): (.*)$/.exec(line)
      return found === null ? [] : [{ text: found[3], kind: found[2], seqs: [Number(found[1])], confidence: 0.9 }]
    }) }
  }
  if (pass === 'consolidate') {
    const candidates = (user.split('\n\nNew candidates')[1] ?? '').split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as { id: string; kind: string; text: string })
    return { ops: candidates.map((c) => ({ op: 'add', text: c.text, kind: c.kind, candidates: [c.id] })) }
  }
  if (pass === 'wiki') return { pages: [] }
  if (pass === 'promote') return { injected: [] }
  return undefined
}

let base: string
let claudeHome: string
let codexHome: string
let remote: string
let store: MemoryStore
let llm: FakeLlm

beforeEach(async () => {
  base = await tempRoot()
  claudeHome = join(base, 'claude')
  codexHome = join(base, 'codex')
  remote = join(base, 'remote')
  store = new MemoryStore(join(base, 'dreaming'))
  llm = new FakeLlm(model)
})

const put = async (path: string, text: string): Promise<void> => {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, text)
}
const dreamer = (): Dreamer => new Dreamer({ store, book: new SkillBook(store, { auto: true, archiveAfterDays: 30 }), settings: SETTINGS, sessions: () => new FakeSessions([]), llm: () => llm, model: () => ({ provider: 'p', model: 'm' }) })
const job = (over: Partial<HistoryHost> = {}, d = dreamer()): HistoryJob => new HistoryJob({
  root: store.root, source: 'local', claudeHome, codexHome, remoteRoot: remote,
  settings: { chatsPerRun: 30, concurrency: 2, chatChars: 60_000, batchChats: 200, chunkChars: 60_000, callTimeoutMs: 10_000, retryDelaysMs: [] },
  llm: () => llm, model: () => ({ provider: 'p', model: 'm' }), merge: (ref, candidates) => d.mergeCandidates(ref, candidates), waitMs: 5,
  ...over,
})
const notes = async (cwd: string | undefined): Promise<Note[]> => (await store.current(storeFor(cwd).key)).snapshot.notes

describe('old chats are read line by line', () => {
  it('keeps only typed text and tool names, from an offset, in parts, and skips huge lines', async () => {
    const path = join(base, 'chat.jsonl')
    const huge = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x'.repeat(MAX_LINE_BYTES + 10) }] } })
    await put(path, claude('c1', '/proj', '2026-05-01T10:00:00Z', ['preference: Use pnpm.', 'correction: Run the tests first.'], [{ type: 'user', isCompactSummary: true, message: { content: 'SUMMARY' } }, { type: 'user', origin: { kind: 'task-notification' }, message: { content: 'NOTICE' } }]) + `${huge}\n` + jsonl([{ type: 'user', sessionId: 'c1', message: { content: 'preference: After the huge line.' } }]))
    const whole = await readChat({ path, kind: 'claude-code' }, 0, 1_000_000)
    const text = JSON.stringify(whole.events)
    expect(whole.done).toBe(true)
    expect(whole.events.filter((e) => e.type === 'user/message')).toHaveLength(3)
    expect(text).toContain('Bash')
    for (const hidden of ['AGENT-TEXT', 'SECRET-ARGS', 'TOOL-OUTPUT', 'SUMMARY', 'NOTICE', 'queued text', 'xxxx']) expect(text).not.toContain(hidden)
    // A part, then the rest from where it stopped.
    const first = await readChat({ path, kind: 'claude-code' }, 0, 10)
    expect(first.done).toBe(false)
    expect(first.events.filter((e) => e.type === 'user/message')).toHaveLength(1)
    const rest = await readChat({ path, kind: 'claude-code' }, first.end, 1_000_000)
    expect(rest.events.filter((e) => e.type === 'user/message')).toHaveLength(2)
    expect(Math.min(...rest.events.map((e) => e.seq))).toBeGreaterThan(Math.max(...first.events.map((e) => e.seq)))
    // Lines are held one at a time: the huge one never reaches a visitor.
    let longest = 0
    await eachLine(path, 0, (line) => { longest = Math.max(longest, line.length) })
    expect(longest).toBeLessThan(MAX_LINE_BYTES)
    expect(claudeCodeEvents({ type: 'user', isSidechain: true, message: { content: 'x' } }, 1)).toEqual([])
  })

  it('lists main chats newest first, without subagents, and marks Claude desktop SSH chats', async () => {
    await put(join(claudeHome, 'projects', '-proj', 'a.jsonl'), claude('a', '/proj', '2026-05-01T10:00:00Z', ['hi']))
    await put(join(claudeHome, 'projects', '-proj', 'agent-1.jsonl'), claude('a', '/proj', '2026-05-01T10:00:00Z', ['hi']))
    await put(join(claudeHome, 'projects', '-proj', 'a', 'subagents', 'x.jsonl'), claude('a', '/proj', '2026-05-01T10:00:00Z', ['hi']))
    await put(join(claudeHome, 'projects', '-proj', 'side.jsonl'), jsonl([{ type: 'user', sessionId: 's', isSidechain: true, cwd: '/proj', message: { content: 'x' } }]))
    await put(join(claudeHome, 'projects', 'ssh-b', 'b.jsonl'), claude('b', '/home/me/repo', '2026-05-02T10:00:00Z', ['hi']))
    await put(join(codexHome, 'sessions', '2026', '05', '03', 'rollout-c.jsonl'), codex('c', '/proj', '2026-05-03T10:00:00Z', ['hi']))
    await put(join(codexHome, 'sessions', '2026', '05', '03', 'rollout-d.jsonl'), codex('d', '/proj', '2026-05-03T10:00:00Z', ['hi'], { subagent: { thread_spawn: {} } }))
    const files = await listChats({ claudeHome, codexHome })
    expect(files.map((f) => f.path.split('/').pop()).sort()).toEqual(['a.jsonl', 'b.jsonl', 'rollout-c.jsonl', 'rollout-d.jsonl', 'side.jsonl'])
    expect(files.find((f) => f.path.endsWith('b.jsonl'))?.ssh).toBe(true)
    const headers = await Promise.all(files.map((f) => chatHeader(f)))
    expect(headers.filter((h) => h !== undefined).map((h) => h?.id).sort()).toEqual(['a', 'b', 'c'])
  })

  it('reads dsh-remote\'s folders whichever way they point', async () => {
    const placeholder = join(remote, 'jupyter', 'workspaces', 'home_me_repo')
    await put(join(remote, 'jupyter', 'history', 'folders.json'), JSON.stringify({ '/home/me/repo': placeholder, [join(remote, 'jupyter', 'workspaces', 'home_me_gleanly')]: '/home/me/gleanly', '/x': '/y' }))
    await put(join(remote, 'jupyter', 'claude-code', 'folders.json'), JSON.stringify({ '/home/me/old': join(remote, 'jupyter', 'workspaces', 'old') }))
    await put(join(remote, 'cache', 'x.tar'), '')
    const hosts = await hostFolders(remote)
    expect([...hosts.keys()]).toEqual(['jupyter'])
    expect(Object.fromEntries(hosts.get('jupyter') ?? [])).toEqual({ '/home/me/repo': placeholder, '/home/me/gleanly': join(remote, 'jupyter', 'workspaces', 'home_me_gleanly') })
  })
})

describe('the history import on this computer', () => {
  it('reads every chat into the right memory, dated, and merges what SSH hosts send', async () => {
    const placeholder = join(remote, 'jupyter', 'workspaces', 'home_me_repo')
    await put(join(remote, 'jupyter', 'history', 'folders.json'), JSON.stringify({ '/home/me/repo': placeholder }))
    await put(join(claudeHome, 'projects', '-proj', 'a.jsonl'), claude('a', '/proj', '2026-04-01T10:00:00Z', ['preference: Use pnpm in this repo.']))
    await put(join(claudeHome, 'projects', 'ssh-b', 'b.jsonl'), claude('b', '/home/me/repo', '2026-05-01T10:00:00Z', ['preference: Keep the GPU queue short.']))
    await put(join(claudeHome, 'projects', 'ssh-c', 'c.jsonl'), claude('c', '/home/me/unknown', '2026-05-01T10:00:00Z', ['preference: Never read.']))
    await put(join(claudeHome, 'projects', '-tmp', 't.jsonl'), claude('t', '/tmp/demo', '2026-05-01T10:00:00Z', ['preference: Never read either.']))
    await put(join(codexHome, 'sessions', '2026', '03', '01', 'rollout-x.jsonl'), codex('x', '/proj', '2026-03-01T10:00:00Z', ['correction: Commit in small steps.']))
    const history = job()
    expect(await history.start({ all: true })).toContain('background')
    // The host has not sent its last batch: the job keeps going, waiting for it.
    await expect.poll(async () => (await notes(placeholder)).length + (await notes('/proj')).length, { timeout: 15_000 }).toBe(3)
    const proj = await notes('/proj')
    expect(proj.map((n) => n.text).sort()).toEqual(['Commit in small steps.', 'Use pnpm in this repo.'])
    expect(proj.find((n) => n.text === 'Use pnpm in this repo.')).toMatchObject({ firstSeen: '2026-04-01T10:00:00.000Z', lastConfirmed: '2026-04-01T10:00:00.000Z', sources: [{ sessionId: 'claude-code:a' }] })
    expect((await notes(placeholder)).map((n) => [n.text, n.sources[0]?.sessionId])).toEqual([['Keep the GPU queue short.', 'claude-code:ssh:b']])
    expect(JSON.stringify(llm.calls)).not.toContain('Never read')
    let status = await history.status()
    expect(status).toContain('Chats: 3 of 3 read')
    expect(status).toContain('2 chats skipped')
    expect(JSON.parse(await readFile(join(store.root, 'history', 'state.json'), 'utf8'))).toMatchObject({ processed: 3, total: 3, done: false })
    expect((await history.load())?.finishedAt).toBeUndefined()

    // jupyter's lines arrive: its folders are mapped, a chat already read here is not merged twice,
    // a line still being written waits, and an unmapped folder waits until the host is done.
    const proposal = (chat: string, cwd: string, text: string): string => JSON.stringify({ v: 1, type: 'note', chat, cwd, at: '2026-06-01T09:00:00.000Z', kind: 'preference', text, speaker: 'user', confidence: 0.9, seqs: [100], tainted: false, evidence: 1 } satisfies Proposal)
    const out = join(remote, 'jupyter', 'history', 'out')
    await put(join(out, '1.jsonl'), `${proposal('codex:h1', '/home/me/repo', 'Prefer uv over pip.')}\n${proposal('claude-code:b', '/home/me/repo', 'Read twice.')}\n`)
    const whole = proposal('codex:h3', '/home/me/repo', 'Third.')
    const half = proposal('codex:h4', '/home/me/repo', 'Fourth.')
    await put(join(out, '2.jsonl'), `${whole}\n${half.slice(0, 40)}`)
    await put(join(remote, 'jupyter', 'history', 'state.json'), JSON.stringify({ done: false, processed: 2, total: 3 }))
    await expect.poll(async () => (await notes(placeholder)).length, { timeout: 15_000 }).toBe(3)
    expect((await notes(placeholder)).map((n) => [n.text, n.sources[0]?.sessionId]).sort()).toEqual([['Keep the GPU queue short.', 'claude-code:ssh:b'], ['Prefer uv over pip.', 'codex:jupyter:h1'], ['Third.', 'codex:jupyter:h3']])
    await writeFile(join(out, '2.jsonl'), `${whole}\n${half}\n${proposal('codex:h5', '/home/me/elsewhere', 'Unmapped.')}\n`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    // Held at the unmapped line until dsh-remote maps it or the host is done.
    expect((await notes(placeholder)).length).toBe(3)
    await put(join(remote, 'jupyter', 'history', 'state.json'), JSON.stringify({ done: true, processed: 3, total: 3 }))
    await put(join(remote, 'jupyter', 'history-done.json'), JSON.stringify({ finishedAt: '2026-06-02T00:00:00Z' }))
    await history.settled()
    expect((await notes(placeholder)).map((n) => n.text)).toContain('Fourth.')
    status = await history.status()
    expect(status).toContain('History import finished')
    expect(status).toContain('jupyter: 3 of 3 read (done), 3 proposals merged')
    expect(status).toContain('1 proposal from SSH hosts skipped')
    expect(await history.reportLine()).toBe('History import finished. jupyter history: 3 of 3 read, 3 proposals merged.')
  })

  it('reads a few chats with each automatic dream, a part at a time, and resumes from where it stopped', async () => {
    await put(join(codexHome, 'sessions', '2026', '03', '01', 'rollout-x.jsonl'), codex('x', '/proj', '2026-03-01T10:00:00Z', ['preference: One.', 'preference: Two.']))
    await put(join(codexHome, 'sessions', '2026', '03', '02', 'rollout-y.jsonl'), codex('y', '/proj', '2026-03-02T10:00:00Z', ['preference: Three.']))
    const d = dreamer()
    await job({ settings: { chatsPerRun: 1, concurrency: 1, chatChars: 10, batchChats: 200, chunkChars: 60_000, callTimeoutMs: 10_000, retryDelaysMs: [] } }, d).start()
    // A new job object, as after a restart.
    const again = (): HistoryJob => job({ settings: { chatsPerRun: 1, concurrency: 1, chatChars: 10, batchChats: 200, chunkChars: 60_000, callTimeoutMs: 10_000, retryDelaysMs: [] } }, d)
    const auto = new AutoDreamer(d, store, () => new FakeSessions([]), { enabled: true, intervalHours: 24, retryAfterMinutes: 60, apply: true, startDelayMs: 0, checkEveryMs: 60_000, idleMinutes: 0, global: false, notify: false }, { history: again() })
    const first = await auto.runNow()
    expect(first?.report).toContain('History: 0 of 2 read.')
    expect((await notes('/proj')).map((n) => n.text)).toEqual(['Three.'])
    for (let i = 0; i < 4; i++) await again().daily()
    expect((await notes('/proj')).map((n) => n.text).sort()).toEqual(['One.', 'Three.', 'Two.'])
    expect(await again().status()).toContain('History import finished')
  })

  it('tries again after a model call broke off, instead of stopping for good', async () => {
    await put(join(codexHome, 'sessions', '2026', '03', '01', 'rollout-x.jsonl'), codex('x', '/proj', '2026-03-01T10:00:00Z', ['preference: One.']))
    let failed = 0
    const flaky = new FakeLlm((pass, user) => {
      if (pass === 'extract' && failed === 0) { failed += 1; throw new Error('Request was aborted') }
      return model(pass, user)
    })
    const logged: string[] = []
    const history = job({ llm: () => flaky, retryMs: [20], log: (line) => { logged.push(line) } })
    await history.start({ all: true })
    for (let i = 0; i < 200 && !(await history.status()).includes('History import finished'); i++) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(failed).toBe(1)
    expect(logged.some((line) => line.includes('Request was aborted') && line.includes('trying again'))).toBe(true)
    expect(await history.status()).toContain('History import finished')
    expect((await notes('/proj')).map((n) => n.text)).toEqual(['One.'])
  })

  it('waits while a conversation is busy, and stops when asked', async () => {
    await put(join(codexHome, 'sessions', '2026', '03', '01', 'rollout-x.jsonl'), codex('x', '/proj', '2026-03-01T10:00:00Z', ['preference: One.']))
    let busy = true
    const history = job({ busy: async () => busy })
    await history.start({ all: true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(llm.count('extract')).toBe(0)
    busy = false
    await history.settled()
    expect(llm.count('extract')).toBe(1)
    const host: CommandHost = { dreamer: dreamer(), store, book: new SkillBook(store, { auto: true, archiveAfterDays: 30 }), cwdOf: async () => '/proj', history: job() }
    expect((await runCommand(host, 'history', 's1')).text).toContain('History import finished')
    expect((await runCommand(host, 'history stop', 's1')).text).toContain('not running')
    expect((await runCommand(host, 'history bogus', 's1')).kind).toBe('error')
  })
})

describe('the history import on an SSH host', () => {
  it('writes proposals and its state, never memory, and this computer reads them back', async () => {
    await put(join(codexHome, 'sessions', '2026', '03', '01', 'rollout-x.jsonl'), codex('x', '/home/me/repo', '2026-03-01T10:00:00Z', ['procedure: To deploy, build then push.']))
    const history = job({ source: 'local', remoteRoot: undefined })
    delete (history as unknown as { host: { merge?: unknown } }).host.merge
    await history.start({ all: true, source: 'host' })
    await history.settled()
    expect(await store.stores()).toEqual([])
    const state = JSON.parse(await readFile(join(store.root, 'history', 'state.json'), 'utf8')) as { done?: boolean; source: string; out: number }
    expect(state).toMatchObject({ done: true, source: 'host', out: 2, processed: 1, total: 1 })
    expect(await readdir(join(store.root, 'history', 'out'))).toEqual(['1.jsonl'])
    const proposals = parseProposals(await readFile(join(store.root, 'history', 'out', '1.jsonl'), 'utf8') + 'not json\n')
    expect(proposals).toEqual([expect.objectContaining({ v: 1, type: 'note', chat: 'codex:x', cwd: '/home/me/repo', at: '2026-03-01T10:00:00.000Z', kind: 'procedure', text: 'To deploy, build then push.', speaker: 'user', evidence: 1 })])
    expect(toCandidate(proposals[0] as Proposal, 'codex:jupyter:x')).toMatchObject({ sessionId: 'codex:jupyter:x', history: true, startedAt: Date.parse('2026-03-01T10:00:00Z'), kind: 'procedure' })
  })
})

describe('dsh-remote starts and stops the host job', () => {
  it('follows history/control.json', async () => {
    await put(join(codexHome, 'sessions', '2026', '03', '01', 'rollout-x.jsonl'), codex('x', '/home/me/repo', '2026-03-01T10:00:00Z', ['preference: One.']))
    let busy = true
    const history = job({ source: 'host', remoteRoot: undefined, busy: async () => busy })
    const control = (run: boolean, at: string): Promise<void> => put(join(store.root, 'history', 'control.json'), JSON.stringify({ run, all: true, requestedAt: at, by: 'dsh-remote' }))
    await control(true, '2026-06-01T00:00:00.000Z')
    const unfollow = history.followControl(20)
    await expect.poll(async () => (await history.load())?.paused, { timeout: 15_000 }).toBe(true)
    await expect.poll(async () => JSON.parse(await readFile(join(store.root, 'history', 'state.json'), 'utf8')) as unknown, { timeout: 15_000 }).toMatchObject({ source: 'host', paused: true, pausedReason: 'a conversation is busy', done: false })
    await control(false, '2026-06-01T00:01:00.000Z')
    await expect.poll(async () => (await history.load())?.active, { timeout: 15_000 }).toBe(false)
    busy = false
    await control(true, '2026-06-01T00:02:00.000Z')
    await expect.poll(async () => (await history.load())?.done, { timeout: 15_000 }).toBe(true)
    unfollow()
    expect(await store.stores()).toEqual([])
  })
})

describe('old chats never overrule newer memory', () => {
  const NOW = '2026-12-01T00:00:00.000Z'
  const note: Note = { id: 'n1', text: 'Use npm.', kind: 'preference', trust: 'user', sources: [{ sessionId: 'dsh-1', seqs: [1] }], firstSeen: '2026-11-01T00:00:00.000Z', lastConfirmed: '2026-11-01T00:00:00.000Z' }
  const old = (id: string, at: string, sessionId = 'codex:a'): Candidate => ({ id, text: 'x', kind: 'preference', speaker: 'user', confidence: 0.9, sessionId, seqs: [1], tainted: false, startedAt: Date.parse(at), history: true })

  it('dates what old chats add, and refuses changes older than the note', () => {
    const added = applyOps([], [old('c1', '2026-04-01T00:00:00Z')], [{ op: 'add', text: 'Use pnpm.', kind: 'preference', candidates: ['c1'] }], NOW, () => 'n2')
    expect(added.notes[0]).toMatchObject({ firstSeen: '2026-04-01T00:00:00.000Z', lastConfirmed: '2026-04-01T00:00:00.000Z' })
    const stale = applyOps([note], [old('c1', '2026-04-01T00:00:00Z')], [{ op: 'update', note: 'n1', text: 'Use yarn.', candidates: ['c1'] }, { op: 'drop', note: 'n1', candidates: ['c1'], reason: 'x' }], NOW)
    expect(stale.notes[0]?.text).toBe('Use npm.')
    expect(stale.rejected.map((r) => r.reason)).toEqual(['older chats cannot change a note confirmed later', 'older chats cannot remove a note confirmed later'])
    const confirmed = applyOps([note], [old('c1', '2026-04-01T00:00:00Z')], [{ op: 'confirm', note: 'n1', candidates: ['c1'] }], NOW)
    expect(confirmed.notes[0]).toMatchObject({ lastConfirmed: '2026-11-01T00:00:00.000Z', firstSeen: '2026-04-01T00:00:00.000Z' })
    const newer = applyOps([note], [old('c1', '2026-11-20T00:00:00Z')], [{ op: 'update', note: 'n1', text: 'Use pnpm.', candidates: ['c1'] }], NOW)
    expect(newer.notes[0]).toMatchObject({ text: 'Use pnpm.', lastConfirmed: '2026-11-20T00:00:00.000Z' })
  })

  it('makes no skill from one old chat', () => {
    const procedure = (sessions: string[]): Note => ({ ...note, kind: 'procedure', sources: sessions.map((sessionId) => ({ sessionId, seqs: [1] })) })
    expect(safeForSkills(procedure(['codex:a']))).toBe(false)
    expect(safeForSkills(procedure(['codex:a', 'claude-code:jupyter:b']))).toBe(true)
    expect(safeForSkills(procedure(['dsh-1']))).toBe(true)
  })
})
