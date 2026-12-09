/**
 * Reading old Claude Code and Codex chats for the history import, without
 * ever holding a whole file: transcripts are read line by line from a byte
 * offset, and only the user's own typing and the names of the tools called
 * are kept. Lines longer than {@link MAX_LINE_BYTES} (pasted images, huge
 * tool output) are skipped as they stream past.
 *
 * Event seqs are `<byte offset of the end of the line> * 100 + <block>`, so a
 * later read resumes exactly after what an earlier one covered.
 *
 * @module @natgurlain/dsh-dreaming/transcripts
 */

import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { EventLike } from './pipeline/render.ts'

export type ChatKind = 'claude-code' | 'codex'

/** Longest line parsed; longer ones never hold something the user typed. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024

export interface ChatFile { path: string; kind: ChatKind; size: number; mtimeMs: number; ssh?: true }

/** What the first lines of a chat say about it. */
export interface ChatHeader { id: string; cwd: string; createdAt: number }

const text = (value: string): Array<{ type: 'text'; text: string }> => [{ type: 'text', text: value }]

/** Injected context, command echoes, reminders and harness stubs are not the user's typing. */
export function isTyped(value: string): boolean {
  const trimmed = value.trim()
  return trimmed !== ''
    && !trimmed.startsWith('<')
    && !trimmed.startsWith('Caveat:')
    && !trimmed.startsWith('[Request interrupted')
    && !trimmed.startsWith('This session is being continued')
    && !trimmed.startsWith('# AGENTS.md')
    && !/<(system-reminder|INSTRUCTIONS|environment_context|user_instructions)>/.test(trimmed)
}

/**
 * Whether a Claude Code `user` record is something the person typed. Newer
 * records say so (`origin.kind: "human"`); compaction summaries, meta
 * records and transcript-only records never are.
 */
function isHumanRecord(record: Record<string, unknown>): boolean {
  if (record.isCompactSummary === true || record.isVisibleInTranscriptOnly === true || record.isMeta === true) return false
  const origin = record.origin as { kind?: unknown } | undefined
  return origin === undefined || origin.kind === 'human'
}

const timeOf = (record: Record<string, unknown>): number | undefined => {
  const value = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN
  return Number.isFinite(value) ? value : undefined
}

/** The events of one Claude Code record: typed user text and tool names. */
export function claudeCodeEvents(record: Record<string, unknown>, end: number): EventLike[] {
  if (record.isSidechain === true) return []
  const message = record.message as { content?: unknown } | undefined
  const time = timeOf(record)
  const blocks = typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message?.content) ? message.content as Array<Record<string, unknown>> : []
  const events: EventLike[] = []
  const human = record.type === 'user' && isHumanRecord(record)
  blocks.forEach((block, part) => {
    const seq = end * 100 + Math.min(part, 99)
    if (human && block.type === 'text' && typeof block.text === 'string' && isTyped(block.text)) {
      events.push({ type: 'user/message', seq, ...(time === undefined ? {} : { time }), data: { role: 'user', source: { kind: 'user' }, content: text(block.text) } })
    } else if (record.type === 'assistant' && block.type === 'tool_use') {
      events.push({ type: 'tool/call', seq, data: { name: String(block.name ?? 'tool'), arguments: '' } })
    }
  })
  return events
}

/** The events of one Codex record: typed user text and tool names. */
export function codexEvents(record: Record<string, unknown>, end: number): EventLike[] {
  const payload = record.payload as Record<string, unknown> | undefined
  if (record.type !== 'response_item' || payload === undefined) return []
  const seq = end * 100
  const time = timeOf(record)
  if (payload.type === 'message' && payload.role === 'user') {
    const content = Array.isArray(payload.content) ? (payload.content as Array<{ text?: unknown }>).map((item) => typeof item.text === 'string' ? item.text : '').join('\n') : ''
    return isTyped(content) ? [{ type: 'user/message', seq, ...(time === undefined ? {} : { time }), data: { role: 'user', source: { kind: 'user' }, content: text(content) } }] : []
  }
  if (payload.type === 'function_call' || payload.type === 'custom_tool_call') return [{ type: 'tool/call', seq, data: { name: String(payload.name ?? 'tool'), arguments: '' } }]
  if (payload.type === 'web_search_call') return [{ type: 'tool/call', seq, data: { name: 'web_search', arguments: '' } }]
  return []
}

/** Lines worth parsing; the rest (tool output, reasoning, token counts) are skipped unparsed. */
const MAYBE: Record<ChatKind, (line: string) => boolean> = {
  'claude-code': (line) => line.includes('"type":"user"') || line.includes('"tool_use"'),
  codex: (line) => line.includes('"response_item"'),
}

/**
 * Stream the lines of a file from `from`, with the byte offset after each.
 * `stop` ends the read early (the rest is read next time).
 */
export async function eachLine(path: string, from: number, visit: (line: string, end: number) => boolean | void): Promise<{ end: number; eof: boolean }> {
  const stream = createReadStream(path, { start: from, highWaterMark: 1024 * 1024 })
  let pending: Buffer[] = []
  let pendingBytes = 0
  let skipping = false
  let position = from
  let consumed = from
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let start = 0
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
        const end = position + i + 1
        // Too long to be typed text, though it ends in this chunk.
        if (!skipping && pendingBytes + i - start > MAX_LINE_BYTES) skipping = true
        if (!skipping) {
          pending.push(chunk.subarray(start, i))
          const line = Buffer.concat(pending).toString('utf8')
          pending = []
          pendingBytes = 0
          consumed = end
          if (visit(line, end) === false) return { end, eof: false }
        } else {
          skipping = false
          pending = []
          pendingBytes = 0
          consumed = end
        }
        start = i + 1
      }
      if (start < chunk.length && !skipping) {
        pending.push(chunk.subarray(start))
        pendingBytes += chunk.length - start
        // Too long to be typed text: drop it as it streams past.
        if (pendingBytes > MAX_LINE_BYTES) { skipping = true; pending = []; pendingBytes = 0 }
      }
      position += chunk.length
    }
  } finally {
    stream.destroy()
  }
  // A last line without a newline.
  if (!skipping && pendingBytes > 0) visit(Buffer.concat(pending).toString('utf8'), position)
  return { end: Math.max(consumed, position), eof: true }
}

export interface ChatPart {
  events: EventLike[]
  /** Where the next read starts. */
  end: number
  done: boolean
}

/**
 * Read a chat from byte `from` until about `maxChars` of the user's text were
 * kept, or the end. Holds one line at a time.
 */
export async function readChat(file: Pick<ChatFile, 'path' | 'kind'>, from: number, maxChars: number): Promise<ChatPart> {
  const events: EventLike[] = []
  let chars = 0
  const toEvents = file.kind === 'claude-code' ? claudeCodeEvents : codexEvents
  const { end, eof } = await eachLine(file.path, from, (line, lineEnd) => {
    if (line.length > MAX_LINE_BYTES || !MAYBE[file.kind](line)) return
    let record: Record<string, unknown>
    try {
      record = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    for (const event of toEvents(record, lineEnd)) {
      events.push(event)
      if (event.type === 'user/message') chars += JSON.stringify(event.data).length
    }
    if (chars >= maxChars) return false
  })
  // The end of what was read, so the chat counts as read up to here even when nothing in it was typed.
  events.push({ type: 'history/read', seq: end * 100 + 99 })
  return { events, end, done: eof }
}

/** Read a chat's id, folder and start; undefined for subagent chats and ones that say nothing. */
export async function chatHeader(file: ChatFile): Promise<ChatHeader | undefined> {
  let cwd: string | undefined
  let id: string | undefined
  let created: number | undefined
  let subagent = false
  let lines = 0
  await eachLine(file.path, 0, (line) => {
    lines += 1
    if (lines > 200) return false
    let record: Record<string, unknown>
    try {
      record = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (file.kind === 'claude-code') {
      if (typeof record.sessionId === 'string' && record.isSidechain === true) subagent = true
      if (cwd === undefined && typeof record.cwd === 'string') cwd = record.cwd
      if (id === undefined && typeof record.sessionId === 'string') id = record.sessionId
      if (created === undefined) created = timeOf(record)
    } else if (record.type === 'session_meta') {
      const payload = record.payload as { cwd?: unknown; id?: unknown; timestamp?: unknown; source?: unknown } | undefined
      if (typeof payload?.cwd === 'string') cwd = payload.cwd
      if (typeof payload?.id === 'string') id = payload.id
      if (typeof payload?.timestamp === 'string') created = Date.parse(payload.timestamp)
      // Codex subagents: the user's typing is in the chat that started them.
      if (typeof payload?.source === 'object' && payload.source !== null && 'subagent' in payload.source) subagent = true
    }
    if (cwd !== undefined && id !== undefined && created !== undefined) return false
  })
  if (subagent) return undefined
  id ??= basename(file.path).replace(/\.jsonl$/, '')
  if (cwd === undefined || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) return undefined
  return { id, cwd, createdAt: created !== undefined && Number.isFinite(created) ? created : file.mtimeMs }
}

async function walk(dir: string, depth: number, match: (name: string, parent: string) => boolean, out: ChatFile[], kind: ChatKind, ssh: boolean): Promise<void> {
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && depth > 0) await walk(path, depth - 1, match, out, kind, ssh || (kind === 'claude-code' && entry.name.startsWith('ssh-')))
    else if (entry.isFile() && match(entry.name, dir)) {
      const info = await stat(path).catch(() => undefined)
      if (info !== undefined && info.size > 0) out.push({ path, kind, size: info.size, mtimeMs: info.mtimeMs, ...(ssh ? { ssh: true as const } : {}) })
    }
  }
}

/**
 * Every main chat: Claude Code's `<home>/projects/<project>/<id>.jsonl`
 * (not `agent-*` or `subagents/` files) and Codex's
 * `<home>/sessions/YYYY/MM/DD/rollout-*.jsonl`. Newest first.
 */
export async function listChats(sources: { claudeHome?: string | undefined; codexHome?: string | undefined }): Promise<ChatFile[]> {
  const files: ChatFile[] = []
  if (sources.claudeHome !== undefined) await walk(join(sources.claudeHome, 'projects'), 1, (name) => name.endsWith('.jsonl') && !name.startsWith('agent-'), files, 'claude-code', false)
  if (sources.codexHome !== undefined) await walk(join(sources.codexHome, 'sessions'), 4, (name) => name.startsWith('rollout-') && name.endsWith('.jsonl'), files, 'codex', false)
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/**
 * Each SSH host's folders, from dsh-remote: host folder → the placeholder
 * folder here. Read from `<remote>/<alias>/folders.json` and the
 * `claude-code/`, `codex/` and `history/` ones next to it; whichever way an
 * entry points, the side under `remoteRoot` is the placeholder.
 */
export async function hostFolders(remoteRoot: string): Promise<Map<string, Map<string, string>>> {
  const hosts = new Map<string, Map<string, string>>()
  let aliases: string[]
  try {
    aliases = await readdir(remoteRoot)
  } catch {
    return hosts
  }
  for (const alias of aliases.sort()) {
    const folders = new Map<string, string>()
    for (const file of ['history/folders.json']) {
      let value: unknown
      try {
        value = JSON.parse(await readFile(join(remoteRoot, alias, file), 'utf8'))
      } catch {
        continue
      }
      if (typeof value !== 'object' || value === null) continue
      for (const [key, other] of Object.entries(value as Record<string, unknown>)) {
        if (typeof other !== 'string') continue
        const under = (path: string): boolean => path.startsWith(`${remoteRoot}/`)
        if (under(key) && !under(other)) folders.set(other, key)
        else if (under(other) && !under(key)) folders.set(key, other)
      }
    }
    if (folders.size > 0) hosts.set(alias, folders)
  }
  return hosts
}
