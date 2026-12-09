/**
 * Skills shared with Claude Code, which uses the same `SKILL.md` format.
 *
 * Export: every live global skill is copied to `~/.claude/skills/dsh-<name>/`.
 * Only global skills: they fit any project by construction (see
 * `pipeline/share.ts`), and writing into project folders would leave
 * untracked files in the user's repositories. What was written is listed,
 * with a hash of each file, in `<root>/claude-code-export.json`; a file is
 * only rewritten or removed while it still holds exactly what was written, so
 * a skill of the user's, or a copy the user edited, is never touched.
 *
 * Import: the user's own Claude Code skills (`~/.claude/skills/<name>/SKILL.md`,
 * not plugin skills and not the `dsh-` copies) are offered to DSH, read-only,
 * ranked after every skill folder DSH reads itself. DSH 0.2.3 does not read
 * `~/.claude/skills`.
 *
 * @module @natgurlain/dsh-dreaming/claude-skills
 */

import { createHash } from 'node:crypto'
import { readdir, readFile, rm, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readJson, writeJson, writePrivate } from './files.ts'
import type { MemoryStore } from './store.ts'
import type { SkillDraft } from './pipeline/skills.ts'
import type { SkillsServiceLike } from './host.ts'

/** Folder prefix of exported skills: never a name of the user's own. */
export const EXPORT_PREFIX = 'dsh-'
export const IMPORT_PROVIDER = 'dsh-dreaming-claude-code'
/** After the user's DSH and `.agents` skills (400, 500), before dreaming's own (550). */
const IMPORT_RANK = 520
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

interface Manifest { files: Record<string, string> }

const hash = (text: string): string => createHash('sha256').update(text).digest('hex')

/** The Claude Code copy of a skill. */
export function claudeSkill(skill: SkillDraft): string {
  const yaml = (value: string): string => JSON.stringify(value.replace(/\s+/g, ' ').trim())
  const description = skill.whenToUse === '' ? skill.description : `${skill.description} Use when: ${skill.whenToUse}`
  return [
    '---',
    `name: ${EXPORT_PREFIX}${skill.name}`,
    `description: ${yaml(description)}`,
    '---',
    '',
    '<!-- Kept in step with DeepSeek Harness memory by dsh-dreaming. Edits here stop the updates of this copy. -->',
    '',
    skill.body.trim(),
    '',
  ].join('\n')
}

async function readMaybe(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

export interface ExportResult { written: string[]; removed: string[]; left: string[] }

/**
 * Bring the `dsh-` copies in `dir` in step with the live global skills.
 * @param manifestPath - what this wrote before, with hashes.
 */
export async function exportSkills(store: MemoryStore, dir: string, manifestPath: string): Promise<ExportResult> {
  const manifest = await readJson<Manifest>(manifestPath, { files: {} })
  const files: Record<string, string> = {}
  const result: ExportResult = { written: [], removed: [], left: [] }
  const wanted = new Map<string, string>()
  for (const skill of await store.skills('global', 'approved')) wanted.set(join(dir, `${EXPORT_PREFIX}${skill.name}`, 'SKILL.md'), claudeSkill(skill))
  for (const [path, text] of wanted) {
    const existing = await readMaybe(path)
    const ours = manifest.files[path]
    if (existing !== undefined && (ours === undefined || hash(existing) !== ours)) {
      // Not written by this, or edited since: the user's.
      result.left.push(path)
      continue
    }
    if (existing !== text) {
      await writePrivate(path, text)
      result.written.push(path)
    }
    files[path] = hash(text)
  }
  for (const [path, written] of Object.entries(manifest.files)) {
    if (wanted.has(path)) continue
    const existing = await readMaybe(path)
    if (existing !== undefined && hash(existing) !== written) { result.left.push(path); continue }
    await rm(path, { force: true })
    // Only an empty folder: anything the user put next to it stays.
    await rmdir(join(path, '..')).catch(() => undefined)
    if (existing !== undefined) result.removed.push(path)
  }
  if (JSON.stringify(files) !== JSON.stringify(manifest.files)) await writeJson(manifestPath, { files } satisfies Manifest)
  return result
}

/** Runs {@link exportSkills} after changes, one at a time, a moment after the last change. */
export class SkillExporter {
  private timer: NodeJS.Timeout | undefined
  private running: Promise<unknown> = Promise.resolve()
  private stopped = false

  constructor(private readonly run: () => Promise<unknown>, private readonly warn: (message: string) => void, private readonly delayMs = 2_000) {}

  schedule(): void {
    if (this.stopped) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.running.then(() => this.stopped ? undefined : this.run()).catch((error: unknown) => {
        this.warn(`copying skills to Claude Code: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, this.delayMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    await this.running
  }
}

/** The front matter of a SKILL.md (simple `key: value` lines) and the text after it. */
export function parseSkillFile(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (match === null) return { fields: {}, body: text }
  const fields: Record<string, string> = {}
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (pair === null) continue
    let value = (pair[2] ?? '').trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      try { value = JSON.parse(value) as string } catch { value = value.slice(1, -1) }
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) value = value.slice(1, -1).replace(/''/g, "'")
    fields[pair[1] as string] = value
  }
  return { fields, body: text.slice(match[0].length) }
}

interface Found { folder: string; path: string; name: string; description: string; whenToUse?: string; model: boolean; user: boolean }

/** The user's own Claude Code skills in `dir`; `dsh-` copies and unusable ones are skipped. */
export async function claudeCodeSkills(dir: string): Promise<Found[]> {
  let entries: string[]
  try {
    entries = (await readdir(dir)).sort()
  } catch {
    return []
  }
  const found: Found[] = []
  for (const entry of entries) {
    if (entry.startsWith(EXPORT_PREFIX) || entry.startsWith('.')) continue
    const folder = join(dir, entry)
    const path = join(folder, 'SKILL.md')
    const text = await readMaybe(path)
    if (text === undefined) continue
    const { fields, body } = parseSkillFile(text)
    const name = fields.name ?? entry
    if (!NAME.test(name) || name.startsWith(EXPORT_PREFIX) || name.length > 64) continue
    const description = fields.description ?? body.split('\n').find((line) => line.trim() !== '' && !line.startsWith('#'))?.trim() ?? ''
    if (description === '') continue
    found.push({
      folder, path, name, description: description.slice(0, 1_000),
      ...(fields.when_to_use === undefined ? {} : { whenToUse: fields.when_to_use.slice(0, 1_000) }),
      model: fields['disable-model-invocation'] !== 'true',
      user: fields['user-invocable'] !== 'false',
    })
  }
  return found
}

/** What tells whether the skills in `dir` changed: folder names and SKILL.md times. */
async function fingerprint(dir: string): Promise<string> {
  let entries: string[]
  try {
    entries = (await readdir(dir)).sort()
  } catch {
    return '-'
  }
  const parts = await Promise.all(entries.map((entry) => stat(join(dir, entry, 'SKILL.md')).then((s) => `${entry}:${s.mtimeMs}:${s.size}`, () => entry)))
  return parts.join('\n')
}

/**
 * Offer the user's Claude Code skills to DSH, read-only.
 * @returns the disposer.
 */
export function registerClaudeCodeSkills(skills: SkillsServiceLike, dir: string, checkEveryMs = 30_000): () => void {
  let invalidate = (): void => {}
  const dispose = skills.registerProvider((control) => {
    invalidate = control.invalidate
    return {
      name: IMPORT_PROVIDER,
      list: async () => (await claudeCodeSkills(dir)).map((skill) => ({
        name: skill.name,
        description: skill.description,
        ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
        invocation: { modelInvocable: skill.model, userInvocable: skill.user },
        source: 'user-claude-code',
        provider: IMPORT_PROVIDER,
        path: skill.path,
        resourceBase: { kind: 'directory', path: skill.folder },
        rank: IMPORT_RANK,
        locator: { name: skill.name },
      })),
      get: async (candidate) => {
        const name = (candidate.locator as { name?: unknown }).name
        const skill = (await claudeCodeSkills(dir)).find((entry) => entry.name === name)
        if (skill === undefined) return undefined
        const text = await readMaybe(skill.path)
        if (text === undefined) return undefined
        const { rank: _rank, locator: _locator, ...summary } = candidate as Record<string, unknown>
        return { ...summary, content: parseSkillFile(text).body }
      },
    }
  })
  let last: string | undefined
  let checking = false
  const interval = setInterval(() => {
    if (checking) return
    checking = true
    void fingerprint(dir).then((now) => {
      if (last !== undefined && now !== last) invalidate()
      last = now
    }).finally(() => { checking = false })
  }, checkEveryMs)
  interval.unref?.()
  void fingerprint(dir).then((now) => { last ??= now })
  return () => {
    clearInterval(interval)
    dispose()
  }
}
