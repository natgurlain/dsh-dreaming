import { EventEmitter } from 'node:events'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { followStores } from '../src/follow.ts'
import { tempRoot } from './support/fakes.ts'

// A system that never delivers a change notice, as macOS does under heavy file activity.
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  watch: () => Object.assign(new EventEmitter(), { close: () => undefined }),
}))

let stop: (() => void) | undefined
afterEach(() => { stop?.(); stop = undefined })

async function writeHead(root: string, key: string, version: number): Promise<void> {
  const dir = join(root, 'stores', key)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'HEAD.tmp'), `${version}\n`)
  await rename(join(dir, 'HEAD.tmp'), join(dir, 'HEAD'))
}

describe('following memory without change notices', () => {
  it('reloads a store that was added, changed or removed, and only then', async () => {
    const root = await tempRoot()
    const seen: string[] = []
    await writeHead(root, 'ws-a', 1)
    stop = followStores(root, async (key) => { seen.push(key) }, () => undefined, 0, 10)
    await vi.waitFor(() => { expect(seen).toEqual(['ws-a']) }, 5_000)
    await writeHead(root, 'ws-a', 2)
    await vi.waitFor(() => { expect(seen.length).toBeGreaterThan(1) }, 5_000)
    await new Promise((r) => setTimeout(r, 100))
    const settled = seen.length
    await new Promise((r) => setTimeout(r, 100))
    expect(seen.length).toBe(settled)
    await rm(join(root, 'stores', 'ws-a'), { recursive: true })
    await vi.waitFor(() => { expect(seen.length).toBeGreaterThan(settled) }, 5_000)
    expect(new Set(seen)).toEqual(new Set(['ws-a']))
  })

  it('reports a store that cannot be reloaded and keeps following the others', async () => {
    const root = await tempRoot()
    const seen: string[] = []
    const warnings: string[] = []
    await writeHead(root, 'ws-bad', 1)
    await writeHead(root, 'ws-good', 1)
    stop = followStores(root, async (key) => { if (key === 'ws-bad') throw new Error('broken'); seen.push(key) }, (message) => { warnings.push(message) }, 0, 10)
    await vi.waitFor(() => { expect(seen).toContain('ws-good') }, 5_000)
    await vi.waitFor(() => { expect(warnings).toContain('reloading memory ws-bad: broken') }, 5_000)
  })
})
