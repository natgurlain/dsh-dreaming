/**
 * Make a skill from one conversation, because the user asked for it.
 *
 * Tool results are never read. Of a conversation that used the web, only what
 * the user typed is read, whatever the taint policy: the skill goes live
 * without the user reading it first.
 *
 * @module @natgurlain/dsh-dreaming/pipeline/learn
 */

import { DreamModel } from '../llm.ts'
import type { DreamRecord } from '../types.ts'
import type { DreamDeps } from './run.ts'
import { formatLine, renderSession } from './render.ts'
import { LEARN_SYSTEM, skillFields, type SkillDraft } from './skills.ts'

export type Learned = { draft: SkillDraft } | { reason: string }

export interface LearnRequest {
  sessionId: string
  /** What to focus on, typed by the user. Never text the agent wrote. */
  focus?: string
  /** Live skills this may improve. */
  live: readonly SkillDraft[]
  /** Names that are in use or were rejected. */
  taken: ReadonlySet<string>
}

/** Reads the conversation and proposes a skill; the caller decides whether it goes live. Fills in `record`. */
export async function learnSkill(deps: DreamDeps, record: DreamRecord, request: LearnRequest, signal: AbortSignal): Promise<Learned> {
  const { settings } = deps
  const { events } = await deps.sessions.readSession(request.sessionId)
  const rendered = renderSession(request.sessionId, events, { taintPolicy: 'user-only' })
  const lines = (rendered?.lines ?? []).filter((line) => line.speaker !== 'tool').map(formatLine)
  if (rendered === undefined || lines.length === 0) return { reason: 'there is nothing in this chat to learn from yet' }
  // The end of a long conversation holds what finally worked.
  const kept: string[] = []
  let size = 0
  for (const line of lines.reverse()) {
    if (size + line.length > settings.chunkChars * 2) break
    kept.unshift(line)
    size += line.length + 1
  }
  const user = [
    request.focus === undefined || request.focus === '' ? '' : `The user asked to focus on: ${request.focus}`,
    request.live.length === 0 ? '' : `Existing skills:\n${request.live.map((skill) => JSON.stringify({ name: skill.name, description: skill.description, whenToUse: skill.whenToUse, body: skill.body })).join('\n')}`,
    rendered.userOnly ? 'This conversation used the web, so only the user\'s own messages are shown. Use only steps the user spelled out; do not guess what the agent did.' : '',
    `Transcript:\n${kept.join('\n')}`,
  ].filter((part) => part !== '').join('\n\n')
  const model = new DreamModel(deps.llm, deps.model, { ...settings.budget, deadline: Date.now() + settings.budget.maxMinutes * 60_000 }, signal, settings.callTimeoutMs, settings.retryDelaysMs)
  try {
    return await model.json(LEARN_SYSTEM, user, (value): Learned => {
      if (typeof value !== 'object' || value === null || !('skill' in value)) throw new Error('expected {"skill":...}')
      const { skill, reason } = value as { skill: unknown; reason?: unknown }
      if (skill === null) return { reason: typeof reason === 'string' && reason !== '' ? reason.slice(0, 300) : 'this chat holds no repeatable procedure' }
      const fields = typeof skill === 'object' ? skillFields(skill as Record<string, unknown>) : undefined
      if (fields === undefined) throw new Error('the skill has no usable name, description or body')
      const now = (deps.now?.() ?? new Date()).toISOString()
      const current = request.live.find((entry) => entry.name === fields.name)
      const web = rendered.tainted || current?.web === true ? { web: true as const } : {}
      if (current !== undefined) {
        const version = current.version ?? 1
        return { draft: { ...fields, notes: current.notes, createdAt: current.createdAt, updatedAt: now, dreamId: record.id, version: version + 1, updates: version, ...web } }
      }
      let name = fields.name
      for (let n = 2; request.taken.has(name); n += 1) name = `${fields.name.slice(0, 44)}-${n}`
      return { draft: { ...fields, name, notes: [], createdAt: now, dreamId: record.id, ...web } }
    })
  } finally {
    record.stats = { llmCalls: model.calls, inputChars: model.inputChars, candidates: 0, quarantined: 0, added: 0, updated: 0, merged: 0, dropped: 0, confirmed: 0, rejectedOps: 0, ...(model.retries > 0 ? { retries: model.retries } : {}) }
    Object.assign(record, model.describe())
  }
}
