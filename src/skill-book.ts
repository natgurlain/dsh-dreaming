/**
 * The life of a skill after it was drafted: going live, improving, being
 * archived when nobody uses it, and being undone by the user.
 *
 * What happened is logged to `<root>/skill-log.jsonl` and shown in the dream
 * report. When a skill was last used is in `<root>/skill-usage.json`, outside
 * the stores, so using a skill does not count as a change of memory.
 *
 * @module @natgurlain/dsh-dreaming/skill-book
 */

import { join } from 'node:path'
import { readJson, readText, writeJson, writePrivate } from './files.ts'
import type { MemoryStore } from './store.ts'
import type { StoreRef } from './types.ts'
import { isTemporary, skillProblem, type KnownSkill, type SkillDraft } from './pipeline/skills.ts'
import { localDetail, type ShareVerdict } from './pipeline/share.ts'
import { storeFor } from './store.ts'

const DAY_MS = 86_400_000
const KEPT_EVENTS = 500

export interface SkillBookSettings {
  /** Drafts that pass the checks go live, and dreams improve live skills. */
  auto: boolean
  /** Archive a live skill unused for this many days (0: never). */
  archiveAfterDays: number
}

export interface SkillBookHost {
  /** Skills that exist besides dreaming's own (the user's, the project's, DSH's). */
  others?(cwd: string | undefined): Promise<readonly KnownSkill[]>
  /** The skills sessions can use changed. */
  changed?(): void
  now?(): number
}

export interface SkillUse {
  /** When it went live, was improved or was restored. */
  since?: string
  lastUsed?: string
  /** Never archived. */
  pinned?: true
  /** The user took back an update: dreams leave it as it is. */
  locked?: true
  /** Whether it fits every workspace, as judged at this version. */
  shared?: { version: number; general: boolean; reason: string }
  /** The user moved it back to its workspace: it stays there. */
  local?: true
}

export type SkillAction = 'live' | 'updated' | 'shared' | 'unshared' | 'held' | 'archived' | 'dropped'
export interface SkillEvent { at: string; store: StoreRef; name: string; action: SkillAction; detail: string }

type Usage = Record<string, Record<string, SkillUse>>

const GLOBAL: StoreRef = storeFor(undefined)

export class SkillBook {
  /** One change at a time: the usage file is read, changed and written back. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly store: MemoryStore, readonly settings: SkillBookSettings, private readonly host: SkillBookHost = {}) {}

  private now(): number {
    return this.host.now?.() ?? Date.now()
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work)
    this.queue = next.catch(() => undefined)
    return next
  }

  private usagePath(): string {
    return join(this.store.root, 'skill-usage.json')
  }

  private logPath(): string {
    return join(this.store.root, 'skill-log.jsonl')
  }

  async use(key: string, name: string): Promise<SkillUse> {
    return (await readJson<Usage>(this.usagePath(), {}))[key]?.[name] ?? {}
  }

  private async change(key: string, name: string, edit: (use: SkillUse) => void): Promise<void> {
    const usage = await readJson<Usage>(this.usagePath(), {})
    const use = (usage[key] ??= {})[name] ??= {}
    edit(use)
    await writeJson(this.usagePath(), usage)
  }

  private async log(store: StoreRef, name: string, action: SkillAction, detail: string): Promise<void> {
    const lines = (await readText(this.logPath()) ?? '').split('\n').filter((line) => line !== '').slice(-(KEPT_EVENTS - 1))
    lines.push(JSON.stringify({ at: this.iso(), store, name, action, detail } satisfies SkillEvent))
    await writePrivate(this.logPath(), `${lines.join('\n')}\n`)
  }

  /** What happened to skills after `since`, oldest first. */
  async events(since?: string): Promise<SkillEvent[]> {
    const events: SkillEvent[] = []
    for (const line of (await readText(this.logPath()) ?? '').split('\n')) {
      if (line === '') continue
      try {
        events.push(JSON.parse(line) as SkillEvent)
      } catch {
        // A damaged line loses one report entry, nothing else.
      }
    }
    return since === undefined ? events : events.filter((event) => event.at > since)
  }

  /** A session loaded a skill. Unknown names are ignored. */
  async used(key: string, name: string, at: number = this.now()): Promise<void> {
    await this.serial(async () => {
      if (!(await this.store.skills(key, 'approved')).some((skill) => skill.name === name)) return
      const when = new Date(at).toISOString()
      await this.change(key, name, (use) => {
        if (use.lastUsed === undefined || use.lastUsed < when) use.lastUsed = when
      })
    })
  }

  private async known(store: StoreRef, except: string): Promise<KnownSkill[]> {
    const own = [...await this.store.skills(store.key, 'approved'), ...(store.key === 'global' ? [] : await this.store.skills('global', 'approved'))].filter((skill) => skill.name !== except)
    let others: readonly KnownSkill[] = []
    try {
      others = await this.host.others?.(store.cwd) ?? []
    } catch {
      // Without the list, a skill of the same name still wins over dreaming's (see host.ts).
    }
    return [...own, ...others]
  }

  /** Let the waiting drafts of a store go live, if they pass the checks. */
  async release(store: StoreRef): Promise<void> {
    if (!this.settings.auto) return
    await this.serial(async () => {
      let changed = false
      for (const skill of await this.store.skills(store.key, 'staged')) {
        if (skill.held !== undefined) continue
        const { state: _state, ...draft } = skill
        if (isTemporary(store.cwd)) {
          await this.store.moveSkill(store.key, draft.name, 'staged', 'rejected')
          await this.log(store, draft.name, 'dropped', 'it came from a temporary folder')
          continue
        }
        const problem = skillProblem(draft, await this.known(store, ''))
        if (problem !== undefined) {
          await this.store.putSkill(store, 'staged', { ...draft, held: problem })
          await this.log(store, draft.name, 'held', problem)
          continue
        }
        await this.goLive(store, draft)
        changed = true
      }
      if (changed) this.host.changed?.()
    })
  }

  private async goLive(store: StoreRef, draft: SkillDraft): Promise<void> {
    await this.store.moveSkill(store.key, draft.name, 'staged', 'approved')
    await this.change(store.key, draft.name, (use) => { use.since = this.iso() })
    await this.log(store, draft.name, 'live', draft.description)
  }

  /** Live skills a dream may improve. */
  async improvable(key: string): Promise<SkillDraft[]> {
    if (!this.settings.auto) return []
    const live: SkillDraft[] = []
    for (const { state: _state, ...skill } of await this.store.skills(key, 'approved')) {
      if ((await this.use(key, skill.name)).locked !== true) live.push(skill)
    }
    // Moved to every workspace from here: this workspace's dreams still improve them.
    if (key !== GLOBAL.key) {
      for (const { state: _state, ...skill } of await this.store.skills(GLOBAL.key, 'approved')) {
        if (skill.from?.store === key && !live.some((other) => other.name === skill.name) && (await this.use(GLOBAL.key, skill.name)).locked !== true) live.push(skill)
      }
    }
    return live
  }

  /** Where a live skill of a workspace is kept: there, or in global memory when it was moved there from it. */
  private async home(store: StoreRef, name: string): Promise<{ owner: StoreRef; current: SkillDraft } | undefined> {
    const own = (await this.store.skills(store.key, 'approved')).find((skill) => skill.name === name)
    if (own !== undefined) return { owner: store, current: own }
    if (store.key === GLOBAL.key) return undefined
    const moved = (await this.store.skills(GLOBAL.key, 'approved')).find((skill) => skill.name === name && skill.from?.store === store.key)
    return moved === undefined ? undefined : { owner: GLOBAL, current: moved }
  }

  /** After a dream was applied: new drafts go live and live skills take their updates. */
  async afterDream(store: StoreRef, drafts: readonly SkillDraft[]): Promise<void> {
    await this.release(store)
    for (const draft of drafts) if (draft.updates !== undefined) await this.update(store, draft)
  }

  /** @returns why the update was refused, or undefined when it was made. */
  private async update(store: StoreRef, draft: SkillDraft): Promise<string | undefined> {
    if (!this.settings.auto) return 'skills do not change by themselves here'
    return this.serial(async () => {
      const found = await this.home(store, draft.name)
      const current = found?.current
      // The user, or another dream, changed it since this update was written.
      if (found === undefined || current === undefined || (current.version ?? 1) !== draft.updates) return 'the skill changed in the meantime'
      const { owner } = found
      if ((await this.use(owner.key, draft.name)).locked === true) return 'you took back an update of this skill, so it stays as it is'
      const problem = skillProblem(draft, await this.known(owner, draft.name))
      if (problem !== undefined) {
        await this.log(store, draft.name, 'held', `the update was not used: ${problem}`)
        return problem
      }
      await this.store.putSkill(owner, 'approved', current.from === undefined ? draft : { ...draft, from: current.from })
      await this.change(owner.key, draft.name, (use) => { use.since = this.iso() })
      await this.log(store, draft.name, 'updated', changes(current.body, draft.body))
      this.host.changed?.()
      return undefined
    })
  }

  /**
   * Add a skill the user asked for, or improve the one of that name.
   * @returns what became of it, in a sentence for the user.
   */
  async add(store: StoreRef, draft: SkillDraft): Promise<string> {
    if (draft.updates !== undefined) {
      const problem = await this.update(store, draft)
      return problem === undefined ? `Improved the skill ${draft.name} (version ${draft.version}): ${draft.description} Undo with /dream skills undo ${draft.name}.` : `The skill ${draft.name} was not changed: ${problem}.`
    }
    await this.serial(() => this.store.putSkill(store, 'staged', draft))
    if (!this.settings.auto) return `Drafted the skill ${draft.name}: ${draft.description} It is used once you type /dream skills approve ${draft.name}.`
    const before = (await this.store.skills(store.key, 'approved')).some((skill) => skill.name === draft.name)
    // Asked for by name: a temporary folder is no reason to drop it.
    await (isTemporary(store.cwd) ? this.serial(async () => {
      if (skillProblem(draft, await this.known(store, '')) === undefined) { await this.goLive(store, draft); this.host.changed?.() }
    }) : this.release(store))
    const live = !before && (await this.store.skills(store.key, 'approved')).some((skill) => skill.name === draft.name)
    if (live) return `Made the skill ${draft.name}: ${draft.description} New sessions in this workspace can use it. Undo with /dream skills undo ${draft.name}.`
    const held = (await this.store.skills(store.key, 'staged')).find((skill) => skill.name === draft.name)?.held
    return `Drafted the skill ${draft.name}, but it did not go live: ${held ?? 'it did not pass the checks'}. Read it with /dream skills show ${draft.name}; /dream skills approve ${draft.name} uses it anyway.`
  }

  /** Archive live skills nobody used for a while. Nothing is deleted. */
  async archiveUnused(store: StoreRef): Promise<void> {
    const days = this.settings.archiveAfterDays
    if (days <= 0) return
    await this.serial(async () => {
      let changed = false
      for (const skill of await this.store.skills(store.key, 'approved')) {
        const use = await this.use(store.key, skill.name)
        if (use.pinned === true) continue
        // Live since before this was tracked: the clock starts now.
        if (use.since === undefined) {
          await this.change(store.key, skill.name, (entry) => { entry.since = this.iso() })
          continue
        }
        const last = Math.max(Date.parse(use.since), use.lastUsed === undefined ? 0 : Date.parse(use.lastUsed))
        if (this.now() - last < days * DAY_MS) continue
        await this.store.moveSkill(store.key, skill.name, 'approved', 'archived')
        await this.log(store, skill.name, 'archived', `not used for ${days} days; /dream skills restore ${skill.name} brings it back`)
        changed = true
      }
      if (changed) this.host.changed?.()
    })
  }

  /** Put an archived, waiting or rejected skill into use, because the user said so. */
  async approve(store: StoreRef, name: string): Promise<void> {
    await this.serial(async () => {
      const found = (await this.store.skills(store.key)).find((skill) => skill.name === name)
      if (found === undefined) throw new Error(`no skill named ${name}`)
      const { state, held: _held, ...skill } = found
      if (state !== 'approved') {
        if (found.held !== undefined) await this.store.putSkill(store, state, skill)
        await this.store.moveSkill(store.key, name, state, 'approved')
      }
      await this.change(store.key, name, (use) => { use.since = this.iso(); delete use.locked })
      this.host.changed?.()
    })
  }

  /** Stop using a skill for good: it is not drafted again. */
  async reject(store: StoreRef, name: string): Promise<void> {
    await this.serial(async () => {
      const found = (await this.store.skills(store.key)).find((skill) => skill.name === name)
      if (found === undefined) throw new Error(`no skill named ${name}`)
      if (found.state !== 'rejected') await this.store.moveSkill(store.key, name, found.state, 'rejected')
      this.host.changed?.()
    })
  }

  /** Take back the last change: an update returns to the version before it, a new skill is rejected. */
  async undo(store: StoreRef, name: string): Promise<string> {
    const current = (await this.store.skills(store.key, 'approved')).find((skill) => skill.name === name)
    if (current === undefined) throw new Error(`${name} is not in use`)
    // Moved to every workspace and not improved since: the move is the last change.
    if (current.from !== undefined && (current.version ?? 1) === current.from.version) return this.unshare(current)
    const previous = (await this.store.skillVersions(store.key, 'approved', name)).find((skill) => (skill.version ?? 1) < (current.version ?? 1))
    if (previous === undefined) {
      await this.reject(store, name)
      return `${name} is no longer used and will not be drafted again.`
    }
    await this.serial(async () => {
      await this.store.putSkill(store, 'approved', current.from === undefined || previous.from !== undefined ? previous : { ...previous, from: current.from })
      await this.change(store.key, name, (use) => { use.locked = true })
      this.host.changed?.()
    })
    return `${name} is back at version ${previous.version ?? 1}. Dreams leave it as it is until you type /dream skills approve ${name}.`
  }

  /**
   * Live workspace skills not yet judged at their version, and not kept in
   * their workspace by the user. Ones that name their project stay there
   * without asking the model; skills from temporary folders are never moved.
   */
  async shareCandidates(): Promise<Array<{ store: StoreRef & { cwd: string }; skill: SkillDraft }>> {
    await this.recheckShared()
    const candidates: Array<{ store: StoreRef & { cwd: string }; skill: SkillDraft }> = []
    for (const ref of await this.store.stores()) {
      const cwd = ref.cwd
      if (ref.key === GLOBAL.key || cwd === undefined || isTemporary(cwd)) continue
      for (const { state: _state, ...skill } of await this.store.skills(ref.key, 'approved')) {
        const use = await this.use(ref.key, skill.name)
        const version = skill.version ?? 1
        if (use.local === true || use.shared?.version === version) continue
        const detail = localDetail(skill, cwd)
        if (detail !== undefined) {
          await this.serial(() => this.change(ref.key, skill.name, (entry) => { entry.shared = { version, general: false, reason: detail } }))
          continue
        }
        candidates.push({ store: { ...ref, cwd }, skill })
      }
    }
    return candidates
  }

  /**
   * Act on the judgement of whether a workspace skill fits every workspace:
   * move it to global memory, or remember that it stays.
   * @returns whether it moved.
   */
  async judged(store: StoreRef & { cwd: string }, name: string, verdict: ShareVerdict): Promise<boolean> {
    return this.serial(async () => {
      const skill = (await this.store.skills(store.key, 'approved')).find((entry) => entry.name === name)
      if (skill === undefined) return false
      const { state: _state, ...draft } = skill
      const version = draft.version ?? 1
      const keep = async (reason: string): Promise<false> => {
        await this.change(store.key, name, (use) => { use.shared = { version, general: false, reason } })
        return false
      }
      if (!verdict.general) return keep(verdict.reason)
      // Code has the last word: the same checks again, and nothing global of that name or purpose.
      const detail = localDetail(draft, store.cwd)
      if (detail !== undefined) return keep(detail)
      if ((await this.store.skillHistory(GLOBAL.key)).names.has(name)) return keep(`global memory has, or had, a skill named ${name}`)
      const problem = skillProblem(draft, await this.known(GLOBAL, ''))
      if (problem !== undefined) return keep(`in global memory ${problem}`)
      const use = await this.use(store.key, name)
      await this.store.moveSkillToStore(store.key, GLOBAL, name)
      await this.store.putSkill(GLOBAL, 'approved', { ...draft, from: { store: store.key, cwd: store.cwd, version, at: this.iso() } })
      await this.moveUse(store.key, GLOBAL.key, name, { ...use, shared: { version, general: true, reason: verdict.reason } })
      await this.log(store, name, 'shared', `${verdict.reason === '' ? 'it fits any project' : verdict.reason} /dream skills undo ${name} keeps it in this workspace only.`)
      this.host.changed?.()
      return true
    })
  }

  /**
   * Skills moved to every workspace that today's checks would have kept in
   * their workspace go back there, unless improved since they moved.
   */
  async recheckShared(): Promise<string[]> {
    const moved: string[] = []
    for (const { state: _state, ...skill } of await this.store.skills(GLOBAL.key, 'approved')) {
      const from = skill.from
      if (from === undefined || (skill.version ?? 1) !== from.version) continue
      const detail = localDetail(skill, from.cwd)
      if (detail === undefined) continue
      await this.unshare(skill)
      await this.log({ key: from.store, cwd: from.cwd }, skill.name, 'unshared', `${detail}, so it is back in its workspace only.`)
      moved.push(skill.name)
    }
    return moved
  }

  /** Put a skill moved to every workspace back into the workspace it came from, for good. */
  private async unshare(skill: SkillDraft): Promise<string> {
    const from = skill.from
    if (from === undefined) throw new Error(`${skill.name} was not moved from a workspace`)
    await this.serial(async () => {
      const home: StoreRef = { key: from.store, cwd: from.cwd }
      const use = await this.use(GLOBAL.key, skill.name)
      await this.store.moveSkillToStore(GLOBAL.key, home, skill.name)
      const { from: _from, state: _state, ...rest } = skill as SkillDraft & { state?: unknown }
      await this.store.putSkill(home, 'approved', rest)
      await this.moveUse(GLOBAL.key, home.key, skill.name, { ...use, local: true })
      this.host.changed?.()
    })
    return `${skill.name} is back in ${from.cwd} only, and stays there.`
  }

  private async moveUse(from: string, to: string, name: string, use: SkillUse): Promise<void> {
    const usage = await readJson<Usage>(this.usagePath(), {})
    if (usage[from] !== undefined) delete usage[from][name]
    ;(usage[to] ??= {})[name] = use
    await writeJson(this.usagePath(), usage)
  }

  async pin(store: StoreRef, name: string, pinned: boolean): Promise<void> {
    if (!(await this.store.skills(store.key, 'approved')).some((skill) => skill.name === name)) throw new Error(`${name} is not in use`)
    await this.serial(() => this.change(store.key, name, (use) => { if (pinned) use.pinned = true; else delete use.pinned }))
  }
}

/** The lines an update added and removed, for the report. */
export function changes(before: string, after: string): string {
  const lines = (text: string): string[] => text.split('\n').map((line) => line.trim()).filter((line) => line !== '')
  const old = new Set(lines(before))
  const next = new Set(lines(after))
  const diff = [...[...old].filter((line) => !next.has(line)).map((line) => `- ${line}`), ...[...next].filter((line) => !old.has(line)).map((line) => `+ ${line}`)]
  return diff.length === 0 ? 'new description' : diff.slice(0, 40).join('\n')
}
