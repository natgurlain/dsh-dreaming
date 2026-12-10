/**
 * Automatic dreaming: when a run is due and the user has been idle, dream
 * every workspace with new sessions, apply each result, promote preferences
 * shared across workspaces to global memory, write one report, and notify.
 *
 * Applying automatically skips the user's review, not the rules: every note
 * still passes the code checks in `pipeline/consolidate.ts`, tainted sessions
 * still contribute only what the user typed, the injected block keeps its cap,
 * new and improved skills pass the checks in `pipeline/skills.ts` before
 * sessions can use them, and each apply is a new version `/dream rollback`
 * can undo (`/dream skills undo` for a skill).
 *
 * @module @natgurlain/dsh-dreaming/auto
 */

import { join } from 'node:path'
import type { Dreamer } from './dreamer.ts'
import { readJson, readText, writeJson, writePrivate } from './files.ts'
import { storeFor, type MemoryStore } from './store.ts'
import type { SessionQueryLike } from './pipeline/run.ts'
import type { SkillAction, SkillBook, SkillEvent } from './skill-book.ts'
import type { DreamRecord, StoreRef } from './types.ts'

export interface AutoSettings {
  enabled: boolean
  intervalHours: number
  /** After a run in which some workspace failed, try again this soon. */
  retryAfterMinutes: number
  apply: boolean
  /** Delay before the first check after the Host starts. */
  startDelayMs: number
  /** How often to check whether a run is due. */
  checkEveryMs: number
  /** Wait until no session has had activity for this long (0: do not wait). */
  idleMinutes: number
  /** Promote preferences shared by several workspaces to global memory. */
  global: boolean
  /** Show a desktop notification when a report has news. */
  notify: boolean
}

interface AutoState { lastRunAt?: string; lastReport?: string; nextRunAt?: string }


export interface AutoRunResult {
  startedAt: string
  finishedAt: string
  dreams: Array<{ record: DreamRecord; applied?: number; note: string }>
  /** The run stopped early because the user became active. */
  paused?: true
  report: string
  reportPath: string
}

export interface AutoHost {
  /** Time of the most recent session activity, if it can be told. */
  lastActivity?(): Promise<number | undefined>
  /** Show a desktop notification. */
  notify?(title: string, message: string): void
  /** Puts waiting skills to use and archives unused ones. */
  book?: SkillBook
  /** Moves workspace skills that fit any project to global memory. */
  shareSkills?(): Promise<DreamRecord | undefined>
  log?(message: string): void
  /** Checks every changed memory for notes that contradict each other and settles them; returns report lines. */
  reconcile?(stop: () => boolean): Promise<string[]>
  /** The run is over and its report written. */
  afterRun?(): void
  /** The one-time import of old chats: a few with every run, and a line in the report. */
  history?: { daily(): Promise<void>; reportLine(): Promise<string | undefined> }
}

/** How long to wait before checking again when the user is active. */
const ACTIVE_RECHECK_MS = 30 * 60_000

export class AutoDreamer {
  private timer: NodeJS.Timeout | undefined
  private firstTimer: NodeJS.Timeout | undefined
  private running: Promise<AutoRunResult | undefined> | undefined
  private stopped = false

  constructor(
    private readonly dreamer: Dreamer,
    private readonly store: MemoryStore,
    private readonly sessions: () => SessionQueryLike | undefined,
    private readonly settings: AutoSettings,
    private readonly host: AutoHost = {},
  ) {}

  private statePath(): string {
    return join(this.store.root, 'auto.json')
  }

  private log(message: string): void {
    this.host.log?.(message)
  }

  start(): void {
    if (!this.settings.enabled) return
    // Drafts from before skills went live by themselves get their chance now, not at the next dream.
    void this.releaseSkills()
    this.firstTimer = setTimeout(() => { void this.tick() }, this.settings.startDelayMs)
    this.timer = setInterval(() => { void this.tick() }, this.settings.checkEveryMs)
    this.firstTimer.unref?.()
    this.timer.unref?.()
  }

  /** Let the skills that wait in every store go live, if they pass the checks. */
  async releaseSkills(): Promise<void> {
    try {
      for (const ref of await this.store.stores()) await this.host.book?.release(ref)
    } catch (error) {
      this.log(`skills: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.firstTimer !== undefined) clearTimeout(this.firstTimer)
    if (this.timer !== undefined) clearInterval(this.timer)
    await this.running
  }

  /** Whether the user has been idle long enough to dream. */
  async idle(): Promise<boolean> {
    if (this.settings.idleMinutes <= 0 || this.host.lastActivity === undefined) return true
    let last: number | undefined
    try {
      last = await this.host.lastActivity()
    } catch {
      return true
    }
    return last === undefined || Date.now() - last >= this.settings.idleMinutes * 60_000
  }

  /** Run when due and the user is idle. */
  async tick(): Promise<AutoRunResult | undefined> {
    if (this.stopped || this.running !== undefined) return undefined
    const state = await readJson<AutoState>(this.statePath(), {})
    const last = state.lastRunAt === undefined ? 0 : Date.parse(state.lastRunAt)
    let due = state.nextRunAt === undefined ? last + this.settings.intervalHours * 3_600_000 : Date.parse(state.nextRunAt)
    if (state.nextRunAt === undefined && state.lastRunAt !== undefined) {
      // State from before retries existed: a run whose dreams failed is due for a retry.
      const since = state.lastRunAt
      const failed = (await this.store.listDreams()).some((record) => record.status === 'failed' && record.createdAt >= since)
      if (failed) due = last + this.settings.retryAfterMinutes * 60_000
    }
    if (Date.now() < due || !await this.idle()) return undefined
    return this.runNow({ respectIdle: true })
  }

  /** Whether an automatic run is in progress. */
  get busy(): boolean {
    return this.running !== undefined
  }

  /** Run now, regardless of the interval. Resolves when the run finishes. */
  async runNow(options: { respectIdle?: boolean } = {}): Promise<AutoRunResult | undefined> {
    if (this.running !== undefined) return this.running
    this.running = this.run(options.respectIdle === true).catch((error: unknown) => {
      this.log(`automatic dream failed: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }).finally(() => { this.running = undefined })
    return this.running
  }

  /** The latest report, if any. */
  async latestReport(): Promise<string | undefined> {
    const state = await readJson<AutoState>(this.statePath(), {})
    if (state.lastReport === undefined) return undefined
    return readText(state.lastReport)
  }

  private async targets(): Promise<StoreRef[]> {
    const sessions = this.sessions()
    if (sessions === undefined) return []
    const workspaces = [...new Set((await sessions.listSessions())
      .map((entry) => entry.header)
      .filter((header) => header.origin !== 'subagent' && typeof header.cwd === 'string' && header.cwd !== '')
      .map((header) => header.cwd as string))].sort()
    return workspaces.map((cwd) => storeFor(cwd))
  }

  /** Wait for a started dream and apply it (or leave it for review). */
  private async settle(record: DreamRecord): Promise<AutoRunResult['dreams'][number] | undefined> {
    const settled = await this.dreamer.settled(record.id) ?? record
    if (settled.status !== 'completed') return { record: settled, note: settled.status === 'failed' ? `failed: ${settled.error ?? 'unknown error'}` : settled.status }
    if (settled.progress === 'no changes') {
      await this.store.discard(settled.id)
      return settled.sessions.length > 0 ? { record: settled, note: 'read new sessions; nothing worth remembering' } : undefined
    }
    if (!this.settings.apply) return { record: settled, note: `waiting for review: /dream apply ${settled.id}` }
    try {
      const { version } = await this.dreamer.apply(settled.id)
      return { record: settled, applied: version, note: `applied as v${version}` }
    } catch (error) {
      return { record: settled, note: `not applied: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  private async run(respectIdle: boolean): Promise<AutoRunResult | undefined> {
    const startedAt = new Date().toISOString()
    const previous = await readJson<AutoState>(this.statePath(), {})
    const dreams: AutoRunResult['dreams'] = []
    let paused = false
    for (const ref of await this.targets()) {
      if (this.stopped) break
      if (respectIdle && !await this.idle()) { paused = true; break }
      let record: DreamRecord
      try {
        record = await this.dreamer.start(ref, {})
      } catch (error) {
        this.log(`dream skipped ${ref.cwd ?? ref.key}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const entry = await this.settle(record)
      if (entry !== undefined) dreams.push(entry)
    }
    // Old chats after the new sessions, so new ones always come first.
    if (!paused && !this.stopped && this.host.history !== undefined) {
      try {
        await this.host.history.daily()
      } catch (error) {
        this.log(`history import: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // Only when some workspace memory changed in this run: otherwise there is nothing new to generalize.
    if (this.settings.global && !paused && !this.stopped && dreams.some((dream) => dream.applied !== undefined)) {
      try {
        const entry = await this.settle(await this.dreamer.startGlobal())
        if (entry !== undefined) dreams.push(entry)
      } catch (error) {
        this.log(`global pass skipped: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // After the workspaces' dreams, so skills that just went live or improved are judged.
    if (!paused && !this.stopped && this.host.shareSkills !== undefined) {
      try {
        const record = await this.host.shareSkills()
        if (record?.status === 'failed') this.log(`skills for every workspace: ${record.error ?? 'failed'}`)
      } catch (error) {
        this.log(`skills for every workspace: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // After the dreams and the global pass, so the check sees the memory they made.
    let contradictions: string[] = []
    if (!paused && !this.stopped && this.host.reconcile !== undefined) {
      try {
        contradictions = await this.host.reconcile(() => this.stopped)
      } catch (error) {
        this.log(`contradictions: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // After reading the sessions, so skills used in them count as used.
    if (!paused && !this.stopped && !dreams.some((dream) => dream.record.status === 'failed')) {
      for (const ref of await this.store.stores()) await this.host.book?.archiveUnused(ref)
    }
    const skills = await this.host.book?.events(previous.lastRunAt) ?? []
    const finishedAt = new Date().toISOString()
    const failed = dreams.filter((dream) => dream.record.status === 'failed').length
    const nextRunAt = new Date(paused
      ? Date.now() + ACTIVE_RECHECK_MS
      : failed > 0
        ? Date.now() + this.settings.retryAfterMinutes * 60_000
        : Date.parse(startedAt) + this.settings.intervalHours * 3_600_000).toISOString()
    const history = await this.host.history?.reportLine().catch(() => undefined)
    const report = await this.renderReport({ startedAt, finishedAt, dreams, skills, failed, nextRunAt, paused, contradictions, ...(history === undefined ? {} : { history }) })
    const reportPath = join(this.store.root, 'reports', `${startedAt.replace(/[:.]/g, '-')}.md`)
    await writePrivate(reportPath, report)
    await writePrivate(join(this.store.root, 'reports', 'latest.md'), report)
    await writeJson(this.statePath(), { lastRunAt: startedAt, lastReport: reportPath, nextRunAt } satisfies AutoState)
    this.announce(dreams, skills, failed, paused)
    this.host.afterRun?.()
    return { startedAt, finishedAt, dreams, ...(paused ? { paused: true as const } : {}), report, reportPath }
  }

  private announce(dreams: AutoRunResult['dreams'], skills: readonly SkillEvent[], failed: number, paused: boolean): void {
    if (!this.settings.notify || this.host.notify === undefined) return
    const applied = dreams.filter((dream) => dream.applied !== undefined).length
    const review = dreams.filter((dream) => dream.note.startsWith('waiting for review')).length
    const learned = new Set(skills.filter((event) => event.action === 'live' || event.action === 'updated' || event.action === 'shared').map((event) => `${event.store.key}/${event.name}`)).size
    if (applied === 0 && failed === 0 && review === 0 && learned === 0) return
    const parts = [
      applied > 0 ? `Updated memory for ${applied} workspace${applied === 1 ? '' : 's'}` : '',
      learned > 0 ? `${learned} skill${learned === 1 ? '' : 's'} added or improved` : '',
      review > 0 ? `${review} waiting for review` : '',
      failed > 0 ? `${failed} failed` : '',
      paused ? 'paused while you work' : '',
    ].filter((part) => part !== '')
    try {
      this.host.notify('DSH dreaming', `${parts.join('; ')}. /dream report for details.`)
    } catch (error) {
      this.log(`notification failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async renderReport(run: { startedAt: string; finishedAt: string; dreams: AutoRunResult['dreams']; skills: readonly SkillEvent[]; failed: number; nextRunAt: string; paused: boolean; history?: string; contradictions?: string[] }): Promise<string> {
    const { startedAt, finishedAt, dreams, skills, failed, nextRunAt, paused } = run
    const contradictions = run.contradictions ?? []
    const lines = [`# Dream report, ${startedAt.slice(0, 16).replace('T', ' ')} UTC`, '', ...(run.history === undefined ? [] : [run.history, ''])]
    if (paused) lines.push(`Paused because you were active; the remaining workspaces are dreamed after ${nextRunAt.slice(11, 16)} UTC once you have been idle for ${this.settings.idleMinutes} minutes.`, '')
    if (dreams.length === 0) {
      lines.push(contradictions.length > 0 ? 'No workspace had new sessions.' : 'No workspace had new sessions. Memory is unchanged.', '', ...contradictions, ...renderSkillEvents(skills))
      return `${lines.join('\n').trimEnd()}\n`
    }
    const applied = dreams.filter((dream) => dream.applied !== undefined)
    const sessionsRead = dreams.reduce((sum, dream) => sum + dream.record.sessions.length, 0)
    const calls = dreams.reduce((sum, dream) => sum + (dream.record.stats?.llmCalls ?? 0), 0)
    const tokens = dreams.reduce((sum, dream) => sum + (dream.record.usage?.totalTokens ?? 0), 0)
    const models = [...new Set(dreams.flatMap((dream) => dream.record.model === undefined ? [] : [`${dream.record.model.provider}/${dream.record.model.model}`]))]
    const used = [tokens > 0 ? `${formatTokens(tokens)} tokens` : '', models.length > 0 ? `on ${models.join(', ')}` : ''].filter((part) => part !== '').join(' ')
    lines.push(`Read ${sessionsRead} session${sessionsRead === 1 ? '' : 's'} across ${dreams.length} store${dreams.length === 1 ? '' : 's'}; updated memory for ${applied.length}. ${calls} model calls${used === '' ? '' : ` (${used})`}; finished ${finishedAt.slice(11, 16)} UTC.`, '')
    if (failed > 0) lines.push(`${failed} failed; the next try is at ${nextRunAt.slice(11, 16)} UTC. Sessions in a failed workspace are read again then.`, '')
    lines.push('Undo any of these with `/dream rollback` in that workspace (`/dream rollback global` for global memory).', '', ...contradictions, ...renderSkillEvents(skills))
    for (const dream of dreams) {
      lines.push(`---`, '', `**${dream.record.store.cwd ?? 'global (all workspaces)'}**: ${dream.note}`, '')
      const diff = await this.store.readDiff(dream.record.id)
      if (diff !== undefined) lines.push(diff.split('\n').filter((line) => !line.startsWith('# Dream ') && !line.startsWith('Apply with')).join('\n').trim(), '')
    }
    return `${lines.join('\n').trimEnd()}\n`
  }
}

const SKILL_WORDS: Record<SkillAction, string> = { live: 'New skills, in use now', updated: 'Improved skills', shared: 'Now in every workspace', unshared: 'Back in one workspace', held: 'Not used, because a check failed', archived: 'Archived', dropped: 'Dropped' }

/** What happened to skills since the last report. */
export function renderSkillEvents(events: readonly SkillEvent[]): string[] {
  if (events.length === 0) return []
  const lines = ['## Skills', '']
  for (const action of Object.keys(SKILL_WORDS) as SkillAction[]) {
    const some = events.filter((event) => event.action === action)
    if (some.length === 0) continue
    lines.push(`${SKILL_WORDS[action]}:`, '')
    for (const event of some) {
      const [first = '', ...rest] = event.detail.split('\n')
      const where = event.store.cwd ?? 'all workspaces'
      if (action === 'updated') lines.push(`- \`${event.name}\` (${where})`, ...[first, ...rest].map((line) => `  - \`${line.replace(/`/g, "'")}\``))
      else lines.push(`- \`${event.name}\` (${where}): ${first}`)
    }
    lines.push('')
  }
  lines.push('In that workspace, `/dream skills undo <name>` takes a skill, its last improvement or its move to every workspace back.', '')
  return lines
}

/** 1234 -> 1.23k, 4560000 -> 4.56M. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  const [value, unit] = n < 1e6 ? [n / 1e3, 'k'] : n < 1e9 ? [n / 1e6, 'M'] : [n / 1e9, 'B']
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)}${unit}`
}
