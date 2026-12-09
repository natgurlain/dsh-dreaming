/**
 * Host integrations: the skill provider for approved skills, the desktop
 * notification, and the activity check for idle-time dreaming.
 *
 * @module @natgurlain/dsh-dreaming/host
 */

import { execFile } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { storeFor, type MemoryStore } from './store.ts'
import type { KnownSkill } from './pipeline/skills.ts'

/** The slice of `ctx.skills` used here (same shape the browser agent uses). */
export interface SkillsServiceLike {
  registerProvider(create: (control: { signal: AbortSignal; invalidate: () => void }) => {
    name: string
    list: (options: { cwd?: string | undefined }) => Promise<readonly unknown[]>
    get: (candidate: { locator: unknown }, options: { cwd?: string | undefined }) => Promise<unknown>
  }): () => void
  /** Every skill a folder has, from all providers. */
  list?(options: { cwd?: string | undefined }): Promise<ReadonlyArray<{ name: string; description?: string; whenToUse?: string; provider?: string }>>
}

/** Skill rank (lower wins): after project and user skills, before the ones DSH ships. Your own skill always wins. */
const SKILL_RANK = 550
const PROVIDER = 'dsh-dreaming'

/**
 * Offer the approved skills of the looked-up workspace (and global ones).
 * Staged, rejected and archived skills are never offered.
 * @param used - called when a session loads one.
 */
export function registerSkillProvider(skills: SkillsServiceLike, store: MemoryStore, used: (key: string, name: string) => void = () => undefined): { dispose: () => void; invalidate: () => void } {
  let invalidate = (): void => {}
  const keys = (cwd: string | undefined): string[] => [...(cwd !== undefined && isAbsolute(cwd) ? [storeFor(cwd).key] : []), 'global']
  const dispose = skills.registerProvider((control) => {
    invalidate = control.invalidate
    return {
      name: PROVIDER,
      list: async ({ cwd }) => {
        const candidates = []
        const seen = new Set<string>()
        // The workspace's own skill first: a global one of the same name is not offered twice.
        for (const key of keys(cwd)) {
          for (const skill of await store.skills(key, 'approved')) {
            if (seen.has(skill.name)) continue
            seen.add(skill.name)
            candidates.push({
              name: skill.name,
              description: skill.description,
              whenToUse: skill.whenToUse,
              invocation: { modelInvocable: true, userInvocable: true },
              source: 'runtime',
              provider: PROVIDER,
              rank: SKILL_RANK,
              locator: { key, name: skill.name },
            })
          }
        }
        return candidates
      },
      get: async (candidate, { cwd }) => {
        const locator = candidate.locator as { key?: unknown; name?: unknown }
        if (typeof locator.key !== 'string' || typeof locator.name !== 'string') return undefined
        // A lookup from another workspace never reads this one's skills.
        if (!keys(cwd).includes(locator.key)) return undefined
        const content = await store.readSkill(locator.key, 'approved', locator.name).catch(() => undefined)
        if (content === undefined) return undefined
        used(locator.key, locator.name)
        const { rank: _rank, locator: _locator, ...summary } = candidate as Record<string, unknown>
        return { ...summary, content }
      },
    }
  })
  return { dispose, invalidate: () => { invalidate() } }
}

/** The skills a folder has from everyone but dreaming, to not repeat them. */
export async function otherSkills(skills: SkillsServiceLike | undefined, cwd: string | undefined): Promise<KnownSkill[]> {
  const all = await skills?.list?.({ cwd }) ?? []
  return all.filter((skill) => skill.provider !== PROVIDER).map((skill) => ({ name: skill.name, description: skill.description ?? '', whenToUse: skill.whenToUse }))
}

/** Show a desktop notification (macOS or Linux); text goes in as an argument, never through a shell. */
export function notifyDesktop(title: string, message: string): void {
  if (process.platform === 'darwin') {
    execFile('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, message], { timeout: 10_000 }, () => undefined)
  } else if (process.platform === 'linux') {
    execFile('notify-send', ['--app-name=DSH', title, message], { timeout: 10_000 }, () => undefined)
  }
}

/**
 * When the user last did anything in DSH: the newest modification time of a
 * session log under `sessionsDir`. Reads directory entries and file times
 * only, never the logs themselves.
 */
export async function lastActivity(sessionsDir: string): Promise<number | undefined> {
  let newest: number | undefined
  let workspaces: string[]
  try {
    workspaces = await readdir(sessionsDir)
  } catch {
    return undefined
  }
  for (const workspace of workspaces) {
    let sessions: string[]
    try {
      sessions = await readdir(join(sessionsDir, workspace))
    } catch {
      continue
    }
    for (const session of sessions) {
      let files: string[]
      try {
        files = await readdir(join(sessionsDir, workspace, session))
      } catch {
        continue
      }
      for (const file of files) {
        if (!file.startsWith('session.')) continue
        const info = await stat(join(sessionsDir, workspace, session, file)).catch(() => undefined)
        if (info !== undefined && (newest === undefined || info.mtimeMs > newest)) newest = info.mtimeMs
      }
    }
  }
  return newest
}
