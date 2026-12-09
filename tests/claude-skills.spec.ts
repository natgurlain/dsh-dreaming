import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { claudeCodeSkills, exportSkills, IMPORT_PROVIDER, parseSkillFile, registerClaudeCodeSkills } from '../src/claude-skills.ts'
import { otherSkills, type SkillsServiceLike } from '../src/host.ts'
import type { SkillDraft } from '../src/pipeline/skills.ts'
import { SkillBook } from '../src/skill-book.ts'
import { MemoryStore, storeFor } from '../src/store.ts'
import { tempRoot } from './support/fakes.ts'

const G = storeFor(undefined)
const skill = (name: string, over: Partial<SkillDraft> = {}): SkillDraft => ({ name, description: `How to ${name.replace(/-/g, ' ')}.`, whenToUse: 'When asked.', body: `## Steps\n1. ${name}`, notes: [], createdAt: new Date().toISOString(), dreamId: 'd-1', ...over })

let store: MemoryStore
let dir: string
let manifest: string

beforeEach(async () => {
  const root = await tempRoot()
  store = new MemoryStore(join(root, 'dreaming'))
  dir = join(root, 'claude', 'skills')
  manifest = join(store.root, 'claude-code-export.json')
})

const sync = () => exportSkills(store, dir, manifest)
const folders = async (): Promise<string[]> => (await readdir(dir).catch(() => [])).sort()
const write = async (folder: string, text: string): Promise<void> => {
  await mkdir(join(dir, folder), { recursive: true })
  await writeFile(join(dir, folder, 'SKILL.md'), text)
}

describe('global skills are copied to Claude Code', () => {
  it('writes dsh- copies, follows changes, archive and undo, and never touches the user\'s skills', async () => {
    await write('my-own', '---\nname: my-own\ndescription: Mine.\n---\nbody')
    await write('dsh-clash', 'the user wrote this')
    await store.putSkill(G, 'approved', skill('pause-agents'))
    await store.putSkill(G, 'approved', skill('clash'))
    await store.putSkill(storeFor('/w'), 'approved', skill('only-here'))
    const first = await sync()
    expect(await folders()).toEqual(['dsh-clash', 'dsh-pause-agents', 'my-own'])
    expect(first.left).toEqual([join(dir, 'dsh-clash', 'SKILL.md')])
    const copy = await readFile(join(dir, 'dsh-pause-agents', 'SKILL.md'), 'utf8')
    expect(parseSkillFile(copy).fields).toEqual({ name: 'dsh-pause-agents', description: 'How to pause agents. Use when: When asked.' })
    expect(copy).toContain('1. pause-agents')
    expect(await readFile(join(dir, 'dsh-clash', 'SKILL.md'), 'utf8')).toBe('the user wrote this')
    expect((await sync()).written).toEqual([])

    const book = new SkillBook(store, { auto: true, archiveAfterDays: 30 })
    await book.afterDream(G, [skill('pause-agents', { version: 2, updates: 1, body: '## Steps\n1. pause each agent' })])
    await sync()
    expect(await readFile(join(dir, 'dsh-pause-agents', 'SKILL.md'), 'utf8')).toContain('pause each agent')
    // Undo goes back; rejecting it removes the copy.
    await book.undo(G, 'pause-agents')
    await sync()
    expect(await readFile(join(dir, 'dsh-pause-agents', 'SKILL.md'), 'utf8')).toContain('1. pause-agents')
    await book.reject(G, 'pause-agents')
    expect((await sync()).removed).toEqual([join(dir, 'dsh-pause-agents', 'SKILL.md')])
    expect(await folders()).toEqual(['dsh-clash', 'my-own'])

    // An edited copy is the user's from then on.
    await store.putSkill(G, 'approved', skill('tidy-up'))
    await sync()
    await writeFile(join(dir, 'dsh-tidy-up', 'SKILL.md'), 'edited by hand')
    await store.moveSkill(G.key, 'tidy-up', 'approved', 'archived')
    expect((await sync()).removed).toEqual([])
    expect(await readFile(join(dir, 'dsh-tidy-up', 'SKILL.md'), 'utf8')).toBe('edited by hand')
    expect(JSON.parse(await readFile(manifest, 'utf8'))).toEqual({ files: {} })
  })
})

describe('Claude Code skills are offered to DSH', () => {
  it('reads the user\'s skills, read-only, skipping dsh- copies and unusable ones', async () => {
    await write('review-pr', '---\nname: review-pr\ndescription: "Review a pull request."\nwhen_to_use: When a PR link is pasted.\n---\n\n# Review\nSteps.')
    await write('no-front', '# Title\n\nDeploy the site with care.')
    await write('quiet', '---\ndescription: Only for people.\ndisable-model-invocation: true\n---\nx')
    await write('dsh-pause-agents', '---\nname: dsh-pause-agents\ndescription: copy\n---\nx')
    await write('Bad_Name', '---\ndescription: x\n---\nx')
    await mkdir(join(dir, 'empty'), { recursive: true })
    expect((await claudeCodeSkills(dir)).map((entry) => [entry.name, entry.description, entry.model])).toEqual([
      ['no-front', 'Deploy the site with care.', true],
      ['quiet', 'Only for people.', false],
      ['review-pr', 'Review a pull request.', true],
    ])
    expect(await claudeCodeSkills(join(dir, 'missing'))).toEqual([])

    let provider: Parameters<SkillsServiceLike['registerProvider']>[0] extends (control: never) => infer P ? P : never
    let invalidated = 0
    const service: SkillsServiceLike = { registerProvider: (create) => { provider = create({ signal: new AbortController().signal, invalidate: () => { invalidated += 1 } }); return () => undefined } }
    const dispose = registerClaudeCodeSkills(service, dir, 20)
    const listed = await provider!.list({}) as Array<Record<string, unknown>>
    expect(listed.find((entry) => entry.name === 'review-pr')).toMatchObject({ provider: IMPORT_PROVIDER, whenToUse: 'When a PR link is pasted.', resourceBase: { kind: 'directory', path: join(dir, 'review-pr') } })
    const loaded = await provider!.get(listed.find((entry) => entry.name === 'review-pr') as never, {}) as { content: string }
    expect(loaded.content).toBe('\n# Review\nSteps.')
    // Dreaming does not draft a copy of them.
    expect((await otherSkills({ ...service, list: async () => listed as never }, undefined)).map((entry) => entry.name)).toContain('review-pr')
    // A new skill appears without a restart.
    await new Promise((resolve) => setTimeout(resolve, 60))
    await write('new-one', '---\ndescription: New.\n---\nx')
    await expect.poll(() => invalidated, { timeout: 2_000 }).toBeGreaterThan(0)
    dispose()
  })
})
