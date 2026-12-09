import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { AutoDreamer } from '../src/auto.ts'
import { backUp, GitBackup, gitIn } from '../src/backup.ts'
import { Dreamer } from '../src/dreamer.ts'
import { MemoryStore } from '../src/store.ts'
import { FakeLlm, FakeSessions, tempRoot } from './support/fakes.ts'

let base: string
let root: string
let remote: string

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const put = async (path: string, text: string): Promise<void> => {
  await mkdir(join(root, path, '..'), { recursive: true })
  await writeFile(join(root, path), text)
}

beforeEach(async () => {
  base = await tempRoot()
  root = join(base, 'dreaming')
  remote = join(base, 'remote.git')
  git(base, 'init', '-q', '--bare', '-b', 'main', remote)
})

describe('memory is backed up with git', () => {
  it('commits what changed, leaves out working files and secrets, pushes, and another computer restores from it', async () => {
    await put('stores/global/HEAD', '1\n')
    await put('stores/global/skills/approved/tidy/SKILL.md', '# Tidy')
    await put('skill-log.jsonl', '{}\n')
    await put('dreams/d-1/checkpoints/s.json', '{"extract":"from a transcript"}')
    await put('auto.json', '{}')
    await put('stores/global/x.tmp', 'half')
    await put('reports/latest.md', 'the key sk-abcdefghijklmnopqrstuvwx leaked')
    const settings = { enabled: true, remote, branch: 'main' }
    const first = await backUp(root, settings, 'first')
    expect(first).toMatchObject({ pushed: true, left: ['reports/latest.md'] })
    expect(first.commit).toMatch(/^[0-9a-f]+$/)
    const files = git(root, 'ls-files').split('\n').sort()
    expect(files).toEqual(['.gitignore', 'skill-log.jsonl', 'stores/global/HEAD', 'stores/global/skills/approved/tidy/SKILL.md'])
    expect(git(remote, 'log', '--format=%s', 'main')).toBe('first')

    // Nothing new: no commit, no push.
    expect(await backUp(root, settings, 'again')).toEqual({ left: ['reports/latest.md'] })
    await put('stores/global/HEAD', '2\n')
    await put('reports/latest.md', 'all fine now')
    const second = await backUp(root, settings, 'second')
    expect(second).toMatchObject({ pushed: true, left: [] })
    expect(git(remote, 'log', '--format=%s', 'main').split('\n')).toEqual(['second', 'first'])

    // Another computer.
    const other = join(base, 'other')
    git(base, 'clone', '-q', remote, other)
    expect(await readFile(join(other, 'stores/global/HEAD'), 'utf8')).toBe('2\n')
    expect(existsSync(join(other, 'dreams'))).toBe(false)
  })

  it('keeps local history only without a remote, and a push that fails is tried again next time', async () => {
    await put('stores/global/HEAD', '1\n')
    expect(await backUp(root, { enabled: true, remote: '', branch: 'main' }, 'local')).toMatchObject({ left: [] })
    expect(git(root, 'remote')).toBe('')
    const missing = join(base, 'missing.git')
    const failed = await backUp(root, { enabled: true, remote: missing, branch: 'main' }, 'x')
    expect(failed.pushed).toBe(false)
    expect(failed.commit).toBeUndefined()
    git(base, 'init', '-q', '--bare', '-b', 'main', missing)
    expect(await backUp(root, { enabled: true, remote: missing, branch: 'main' }, 'x')).toMatchObject({ pushed: true })
    expect(git(missing, 'log', '--format=%s', 'main')).toBe('local')
  })

  it('waits for changes to settle, skips a copy of another machine\'s memory, and stops without git', async () => {
    const logs: string[] = []
    await put('stores/global/HEAD', '1\n')
    let copy = true
    const backup = new GitBackup(root, { enabled: true, remote: '', branch: 'main' }, (m) => logs.push(m), () => copy, 10)
    expect(await backup.now()).toBeUndefined()
    copy = false
    backup.schedule()
    backup.schedule()
    await expect.poll(() => existsSync(join(root, '.git')) && git(root, 'log', '--oneline').split('\n').length, { timeout: 15_000 }).toBe(1)
    await backup.stop()
    const off = new GitBackup(root, { enabled: false, remote: '', branch: 'main' }, (m) => logs.push(m))
    await put('stores/global/HEAD', '2\n')
    expect(await off.now()).toBeUndefined()
    const broken = new GitBackup(root, { enabled: true, remote: '', branch: 'main' }, (m) => logs.push(m), () => false, 10, gitIn(root, 'no-such-git-program'))
    expect((await broken.now())?.error).toMatch(/ENOENT/)
    expect(await broken.now()).toBeUndefined()
    expect(logs).toHaveLength(1)
  })

  it('backs up after an automatic run', async () => {
    const store = new MemoryStore(root)
    let ran = 0
    const dreamer = new Dreamer({ store, settings: { maxSessions: 1, taintPolicy: 'user-only', injectedMaxBytes: 2048, chunkChars: 60_000, candidatesPerCall: 150, budget: { maxCalls: 1, maxInputChars: 100_000, maxMinutes: 1 }, callTimeoutMs: 1_000 }, sessions: () => new FakeSessions([]), llm: () => new FakeLlm(() => undefined), model: () => ({ provider: 'p', model: 'm' }) })
    await new AutoDreamer(dreamer, store, () => new FakeSessions([]), { enabled: true, intervalHours: 24, retryAfterMinutes: 60, apply: true, startDelayMs: 0, checkEveryMs: 60_000, idleMinutes: 0, global: false, notify: false }, { afterRun: () => { ran += 1 } }).runNow()
    expect(ran).toBe(1)
  })
})
