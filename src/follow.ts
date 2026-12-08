/**
 * Memory written by another process: another DSH profile on this machine
 * sharing the same root, or a copy of this machine's memory kept on an SSH
 * host (dsh-remote). Sessions load memory from the dreamer's cache, so the
 * cache follows the stores' `HEAD` files on disk: change notices make it quick,
 * and a regular check catches the notices the system drops (macOS loses them
 * while other programs write many files).
 *
 * @module @natgurlain/dsh-dreaming/follow
 */

import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'

/** The store key a changed path under `<root>/stores` belongs to, when the change can move its memory. */
export function changedStore(filename: string): string | undefined {
  const parts = filename.split(/[\\/]/).filter((part) => part !== '')
  if (parts.length === 0) return undefined
  // A store directory added or removed, its HEAD moved, or its store.json rewritten.
  if (parts.length === 1 || (parts.length === 2 && (parts[1] === 'HEAD' || parts[1] === 'store.json'))) return parts[0]
  // Written after every change to the skills.
  if (parts.length === 3 && parts[1] === 'skills' && parts[2] === 'changed') return parts[0]
  return undefined
}

/** How often the stores are checked for changes no notice arrived for. */
export const CHECK_EVERY_MS = 10_000

/** What identifies the current HEAD, store.json and skills of each store; both are replaced by rename. */
async function fingerprints(dir: string): Promise<Map<string, string>> {
  const prints = new Map<string, string>()
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const files = await Promise.all(['HEAD', 'store.json', 'skills/changed'].map((name) => stat(join(dir, entry.name, name)).then((s) => `${s.ino}:${s.mtimeMs}:${s.size}`, () => '-')))
    prints.set(entry.name, files.join(' '))
  }
  return prints
}

/**
 * Call `refresh(key)` for each store whose memory changes on disk, debounced.
 * The first check reloads every store, so a change made while this starts is
 * not missed either.
 * @returns the disposer.
 */
export function followStores(root: string, refresh: (key: string) => Promise<void>, warn: (message: string) => void, delayMs = 500, checkEveryMs = CHECK_EVERY_MS): () => void {
  const dir = join(root, 'stores')
  const timers = new Map<string, NodeJS.Timeout>()
  let watcher: FSWatcher | undefined
  let disposed = false
  const reload = async (key: string): Promise<void> => {
    try {
      await refresh(key)
    } catch (error) {
      warn(`reloading memory ${key}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    watcher = watch(dir, { recursive: true }, (_event, filename) => {
      const key = filename === null ? undefined : changedStore(filename.toString().split(sep).join('/'))
      if (key === undefined) return
      const pending = timers.get(key)
      if (pending !== undefined) clearTimeout(pending)
      const timer = setTimeout(() => {
        timers.delete(key)
        void reload(key)
      }, delayMs)
      timer.unref?.()
      timers.set(key, timer)
    })
    watcher.on('error', (error) => { warn(`following memory on disk: ${error.message}`) })
  } catch (error) {
    warn(`no change notices for ${dir}, checking it every ${checkEveryMs / 1000} s instead: ${error instanceof Error ? error.message : String(error)}`)
  }

  let known = new Map<string, string>()
  let checking = false
  const check = async (): Promise<void> => {
    if (checking) return
    checking = true
    try {
      // Read before reloading: a change during the reload shows up in the next check.
      const now = await fingerprints(dir)
      const changed = [...new Set([...known.keys(), ...now.keys()])].filter((key) => known.get(key) !== now.get(key))
      known = now
      for (const key of changed) {
        if (disposed) return
        await reload(key)
      }
    } catch {
      // The folder cannot be read right now; the next check tries again.
    } finally {
      checking = false
    }
  }
  const interval = setInterval(() => { void check() }, checkEveryMs)
  interval.unref?.()

  return () => {
    disposed = true
    watcher?.close()
    clearInterval(interval)
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }
}
