/**
 * Memory written by another process: another DSH profile on this machine
 * sharing the same root, or a copy of this machine's memory kept on an SSH
 * host (dsh-remote). Sessions load memory from the dreamer's cache, so the
 * cache follows the stores' `HEAD` files on disk.
 *
 * @module @natgurlain/dsh-dreaming/follow
 */

import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs'
import { join, sep } from 'node:path'

/** The store key a changed path under `<root>/stores` belongs to, when the change can move its memory. */
export function changedStore(filename: string): string | undefined {
  const parts = filename.split(/[\\/]/).filter((part) => part !== '')
  if (parts.length === 0) return undefined
  // A store directory added or removed, its HEAD moved, or its store.json rewritten.
  if (parts.length === 1 || (parts.length === 2 && (parts[1] === 'HEAD' || parts[1] === 'store.json'))) return parts[0]
  return undefined
}

/**
 * Call `refresh(key)` for each store whose memory changes on disk, debounced.
 * @returns the disposer.
 */
export function followStores(root: string, refresh: (key: string) => Promise<void>, warn: (message: string) => void, delayMs = 500): () => void {
  const dir = join(root, 'stores')
  const timers = new Map<string, NodeJS.Timeout>()
  let watcher: FSWatcher | undefined
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    watcher = watch(dir, { recursive: true }, (_event, filename) => {
      const key = filename === null ? undefined : changedStore(filename.toString().split(sep).join('/'))
      if (key === undefined) return
      const pending = timers.get(key)
      if (pending !== undefined) clearTimeout(pending)
      const timer = setTimeout(() => {
        timers.delete(key)
        refresh(key).catch((error: unknown) => { warn(`reloading memory ${key}: ${error instanceof Error ? error.message : String(error)}`) })
      }, delayMs)
      timer.unref?.()
      timers.set(key, timer)
    })
    watcher.on('error', (error) => { warn(`following memory on disk: ${error.message}`) })
  } catch (error) {
    warn(`not following memory changes in ${dir}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return () => {
    watcher?.close()
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
  }
}
