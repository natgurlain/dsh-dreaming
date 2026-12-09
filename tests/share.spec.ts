import { beforeEach, describe, expect, it } from 'vitest'
import { AutoDreamer, type AutoSettings } from '../src/auto.ts'
import { runCommand, type CommandHost } from '../src/command.ts'
import { Dreamer } from '../src/dreamer.ts'
import { registerSkillProvider, type SkillsServiceLike } from '../src/host.ts'
import type { DreamSettings } from '../src/pipeline/run.ts'
import { localDetail } from '../src/pipeline/share.ts'
import type { SkillDraft } from '../src/pipeline/skills.ts'
import { SkillBook } from '../src/skill-book.ts'
import { MemoryStore, storeFor } from '../src/store.ts'
import { FakeLlm, FakeSessions, tempRoot, type Pass } from './support/fakes.ts'

const SETTINGS: DreamSettings = {
  maxSessions: 20, taintPolicy: 'user-only', injectedMaxBytes: 2048, chunkChars: 60_000, candidatesPerCall: 150,
  budget: { maxCalls: 60, maxInputChars: 1_600_000, maxMinutes: 5 }, callTimeoutMs: 10_000, retryDelaysMs: [],
}
const AUTO: AutoSettings = { enabled: true, intervalHours: 24, retryAfterMinutes: 60, apply: true, startDelayMs: 0, checkEveryMs: 60_000, idleMinutes: 0, global: false, notify: false }
const CWD = '/Users/me/code/undertow'
const W = storeFor(CWD)
const G = storeFor(undefined)

const skill = (name: string, over: Partial<SkillDraft> = {}): SkillDraft => ({ name, description: `How to ${name.replace(/-/g, ' ')}.`, whenToUse: 'When needed.', body: `## Steps\n1. ${name.replace(/-/g, ' ')}`, notes: [`n-${name}`], createdAt: new Date().toISOString(), dreamId: 'd-1', ...over })

let store: MemoryStore
let changed: number

beforeEach(async () => {
  store = new MemoryStore(await tempRoot())
  changed = 0
})

const makeBook = (): SkillBook => new SkillBook(store, { auto: true, archiveAfterDays: 30 }, { others: async () => [], changed: () => { changed += 1 } })
/** A model that calls every skill it is asked about general, unless its name is in `local`. */
const judge = (local: string[] = []) => (pass: Pass, user: string): unknown => pass !== 'share' ? undefined : {
  skills: user.split('\n').map((line) => JSON.parse(line) as { id: string; name: string }).map((entry) => ({ id: entry.id, general: !local.includes(entry.name), reason: 'Works in any repository.' })),
}
const makeDreamer = (llm: FakeLlm, book: SkillBook): Dreamer => new Dreamer({ store, book, settings: SETTINGS, sessions: () => new FakeSessions([]), llm: () => llm, model: () => ({ provider: 'p', model: 'm' }) })
const names = async (key: string): Promise<string[]> => (await store.skills(key, 'approved')).map((entry) => entry.name)
const asked = (llm: FakeLlm): string[] => llm.calls.filter((call) => call.pass === 'share').flatMap((call) => call.user.split('\n').map((line) => (JSON.parse(line) as { name: string }).name))

describe('skills that fit every workspace', () => {
  it('keeps skills that name their project, a folder or a project script in their workspace', () => {
    expect(localDetail(skill('pause-all-running-agents'), CWD)).toBeUndefined()
    expect(localDetail(skill('deploy-undertow'), CWD)).toMatch(/names the project \(undertow\)/)
    expect(localDetail(skill('x-y', { body: `cd ${CWD} && go` }), CWD)).toMatch(/project folder/)
    expect(localDetail(skill('x-y', { body: 'Open /Users/me/notes/todo.md' }), CWD)).toMatch(/folder on this computer/)
    expect(localDetail(skill('x-y', { body: 'Edit ~/work/plan.md' }), CWD)).toMatch(/folder on this computer/)
    expect(localDetail(skill('x-y', { body: 'Read ~/.claude/settings.json' }), CWD)).toBeUndefined()
    expect(localDetail(skill('x-y', { body: 'Run `./bin/release.sh`' }), CWD)).toMatch(/file of the project/)
    expect(localDetail(skill('x-y', { body: 'Run scripts/seed.ts' }), CWD)).toMatch(/script/)
    expect(localDetail(skill('x-y', { body: 'Run `pnpm run replay`' }), CWD)).toMatch(/script/)
    expect(localDetail(skill('x-y', { body: 'Run `pnpm run test`, and make sure it passes' }), CWD)).toBeUndefined()
    expect(localDetail(skill('x-y', { body: 'make deploy' }), CWD)).toMatch(/build file/)
    // A common folder name tells nothing.
    expect(localDetail(skill('x-y', { body: 'Look in src for the app code' }), '/Users/me/src')).toBeUndefined()
  })

  it('knows the project of a workspace mirrored from another computer', () => {
    const mirrored = '/Users/me/.dsh/remote/box/workspaces/home_me_repos_undertow'
    expect(localDetail(skill('x-y', { body: 'The status doc in the undertow repo is stale.' }), mirrored)).toMatch(/names the project \(undertow\)/)
    expect(localDetail(skill('pause-all-running-agents'), mirrored)).toBeUndefined()
    // Only mirrored folders are split: my_tools is one name.
    expect(localDetail(skill('x-y', { body: 'Use the tools folder.' }), '/Users/me/code/my_tools')).toBeUndefined()
  })

  it('keeps rules about approval and when to commit in their workspace', () => {
    expect(localDetail(skill('x-y', { body: '1. Do not commit or push unless explicitly asked.' }), CWD)).toMatch(/commit or push/)
    expect(localDetail(skill('x-y', { body: 'Never push to main without the maintainer approval.' }), CWD)).toMatch(/commit or push/)
    expect(localDetail(skill('x-y', { body: 'Write the plan and wait for the user approval.' }), CWD)).toMatch(/approval/)
    expect(localDetail(skill('paste-back-authorization-gate'), CWD)).toMatch(/approval/)
    // Plain git steps are fine.
    expect(localDetail(skill('x-y', { body: 'Commit each fix with a message that says why. Push before review.' }), CWD)).toBeUndefined()
    expect(localDetail(skill('x-y', { body: 'Run the fast tests before you commit.' }), CWD)).toBeUndefined()
  })

  it('puts a shared skill that fails today\'s checks back in its workspace, and says so', async () => {
    const book = makeBook()
    await store.putSkill(W, 'approved', skill('hand-off-work', { body: '1. Do not commit or push unless explicitly asked.' }))
    // It moved under older checks, as they would have moved it.
    await store.moveSkillToStore(W.key, G, 'hand-off-work')
    await store.putSkill(G, 'approved', { ...skill('hand-off-work', { body: '1. Do not commit or push unless explicitly asked.' }), from: { store: W.key, cwd: CWD, version: 1, at: new Date().toISOString() } })
    expect(await names(G.key)).toContain('hand-off-work')
    expect(await book.recheckShared()).toEqual(['hand-off-work'])
    expect(await names(G.key)).not.toContain('hand-off-work')
    expect(await names(W.key)).toContain('hand-off-work')
    expect((await book.events()).at(-1)).toMatchObject({ name: 'hand-off-work', action: 'unshared' })
    // Kept there: not asked about again.
    expect((await book.shareCandidates()).map((entry) => entry.skill.name)).not.toContain('hand-off-work')
  })

  it('moves a general skill to global memory with its history, asks once per version, and undo puts it back for good', async () => {
    const book = makeBook()
    await store.putSkill(W, 'approved', skill('pause-all-running-agents'))
    await store.putSkill(W, 'approved', skill('pause-all-running-agents', { version: 2, body: '## Steps\n1. list agents\n2. pause each' }))
    await store.putSkill(W, 'approved', skill('deploy-undertow'))
    await store.putSkill(W, 'approved', skill('tidy-imports'))
    const temp = storeFor('/private/tmp/demo')
    await store.putSkill(temp, 'approved', skill('rotate-logs'))
    await book.used(W.key, 'pause-all-running-agents', Date.parse('2026-12-01T00:00:00Z'))

    const llm = new FakeLlm(() => undefined, judge(['tidy-imports']))
    const dreamer = makeDreamer(llm, book)
    const record = await dreamer.shareSkills()
    expect(record).toMatchObject({ status: 'completed', outcome: 'applied', progress: 'moved to every workspace: pause-all-running-agents' })
    // Code kept the project skill without asking; the temporary folder is never considered.
    expect(asked(llm)).toEqual(['pause-all-running-agents', 'tidy-imports'])
    expect(await names(W.key)).toEqual(['deploy-undertow', 'tidy-imports'])
    expect(await names(G.key)).toEqual(['pause-all-running-agents'])
    const moved = (await store.skills(G.key, 'approved'))[0]
    expect(moved).toMatchObject({ version: 2, from: { store: W.key, cwd: CWD, version: 2 } })
    expect((await store.skillVersions(G.key, 'approved', 'pause-all-running-agents')).map((entry) => entry.version ?? 1)).toEqual([1])
    expect((await book.use(G.key, 'pause-all-running-agents')).lastUsed).toBe('2026-12-01T00:00:00.000Z')
    expect((await book.use(W.key, 'deploy-undertow')).shared).toMatchObject({ general: false, reason: 'it names the project (undertow)' })
    expect((await book.events()).at(-1)).toMatchObject({ store: W, name: 'pause-all-running-agents', action: 'shared' })
    expect(changed).toBe(1)

    // Nothing new to judge: no model call.
    expect(await dreamer.shareSkills()).toBeUndefined()
    expect(llm.count('share')).toBe(1)

    // Another workspace sees it; the workspace's own skill of a name wins over a global one.
    let provider: Parameters<SkillsServiceLike['registerProvider']>[0] extends (control: never) => infer P ? P : never
    registerSkillProvider({ registerProvider: (create) => { provider = create({ signal: new AbortController().signal, invalidate: () => undefined }); return () => undefined } }, store)
    expect((await provider!.list({ cwd: '/Users/me/code/other' })).map((entry) => (entry as { name: string }).name)).toEqual(['pause-all-running-agents'])

    // Listed with where it was learned; undo moves it back, and it stays.
    const host: CommandHost = { dreamer, store, book, cwdOf: async () => '/Users/me/code/other' }
    expect((await runCommand(host, 'skills', 's1')).text).toContain(`learned in ${CWD}`)
    expect((await runCommand(host, 'skills undo pause-all-running-agents', 's1')).text).toContain(`back in ${CWD} only`)
    expect(await names(G.key)).toEqual([])
    expect((await store.skills(W.key, 'approved')).find((entry) => entry.name === 'pause-all-running-agents')).not.toHaveProperty('from')
    expect((await book.use(W.key, 'pause-all-running-agents')).local).toBe(true)
    expect(await book.shareCandidates()).toEqual([])
  })

  it('skips a skill global memory has under its name or its purpose', async () => {
    const book = makeBook()
    await store.putSkill(G, 'approved', skill('pause-all-running-agents', { body: 'mine' }))
    await store.putSkill(G, 'rejected', skill('clean-branches'))
    await store.putSkill(G, 'approved', skill('format-code'))
    await store.putSkill(W, 'approved', skill('pause-all-running-agents'))
    await store.putSkill(W, 'approved', skill('clean-branches'))
    await store.putSkill(W, 'approved', skill('code-format', { description: 'How to format code.' }))
    await makeDreamer(new FakeLlm(() => undefined, judge()), book).shareSkills()
    expect(await names(W.key)).toEqual(['clean-branches', 'code-format', 'pause-all-running-agents'])
    expect((await store.skills(G.key, 'approved')).find((entry) => entry.name === 'pause-all-running-agents')?.body).toBe('mine')
    expect((await book.use(W.key, 'clean-branches')).shared?.reason).toMatch(/has, or had, a skill named/)
    expect((await book.use(W.key, 'code-format')).shared?.reason).toMatch(/repeats the skill format-code/)
  })

  it('the workspace it came from still improves it, and undo takes the improvement back first', async () => {
    const book = makeBook()
    await store.putSkill(W, 'approved', skill('pause-all-running-agents'))
    await makeDreamer(new FakeLlm(() => undefined, judge()), book).shareSkills()
    expect((await book.improvable(W.key)).map((entry) => entry.name)).toEqual(['pause-all-running-agents'])
    expect(await book.improvable(storeFor('/Users/me/code/other').key)).toEqual([])
    await book.afterDream(W, [skill('pause-all-running-agents', { version: 2, updates: 1, body: '## Steps\n1. pause each\n2. check none runs' })])
    expect((await store.skills(G.key, 'approved'))[0]).toMatchObject({ version: 2, from: { store: W.key, version: 1 } })
    expect(await book.undo(G, 'pause-all-running-agents')).toContain('back at version 1')
    expect((await store.skills(G.key, 'approved'))[0]).toMatchObject({ from: { store: W.key } })
    expect(await book.undo(G, 'pause-all-running-agents')).toContain(`back in ${CWD} only`)
    expect(await names(W.key)).toEqual(['pause-all-running-agents'])
  })

  it('reports the move after an automatic run, and only when switched on', async () => {
    const book = makeBook()
    await store.putSkill(W, 'approved', skill('pause-all-running-agents'))
    const dreamer = makeDreamer(new FakeLlm(() => undefined, judge()), book)
    const off = await new AutoDreamer(dreamer, store, () => new FakeSessions([]), AUTO, { book }).runNow()
    expect(off?.report).not.toContain('Now in every workspace')
    expect(await names(G.key)).toEqual([])
    const on = await new AutoDreamer(dreamer, store, () => new FakeSessions([]), AUTO, { book, shareSkills: () => dreamer.shareSkills() }).runNow()
    expect(on?.report).toContain('Now in every workspace:')
    expect(on?.report).toContain(`\`pause-all-running-agents\` (${CWD}): Works in any repository.`)
    expect(await names(G.key)).toEqual(['pause-all-running-agents'])
  })
})
