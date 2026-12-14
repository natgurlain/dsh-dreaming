/**
 * Records shared by the store and the dream pipeline.
 *
 * @module @natgurlain/dsh-dreaming/types
 */

/** What a note is about. */
export const NOTE_KINDS = ['preference', 'fact', 'procedure', 'correction', 'pitfall'] as const
export type NoteKind = typeof NOTE_KINDS[number]

/** Who a piece of evidence came from. */
export const SPEAKERS = ['user', 'agent', 'tool'] as const
export type Speaker = typeof SPEAKERS[number]

/** `user`: the user said it. `inferred`: the agent concluded it. */
export type Trust = 'user' | 'inferred'

/** Where a note came from: one session and the event seqs that support it. */
export interface NoteSource {
  sessionId: string
  seqs: number[]
  /** The session read untrusted content (web pages, fetched URLs, MCP tools). */
  tainted?: true
  /** Of a tainted session, the dream saw only what the user typed. */
  userOnly?: true
}

/** One memory note (layer 2). */
export interface Note {
  id: string
  text: string
  kind: NoteKind
  trust: Trust
  sources: NoteSource[]
  firstSeen: string
  lastConfirmed: string
  /** Ids of notes this one replaced. */
  supersedes?: string[]
  /** Global notes: the workspace notes this one generalizes. */
  derivedFrom?: Array<{ store: string; note: string }>
  /** Since when every new session loads this note. */
  loadedSince?: string
  /** Sessions in which the user had to make this correction again although it was loaded. */
  repeats?: string[]
  /** When the note was reworded because it did not help. */
  reworked?: string
  /** It did not help after rewording either: still searchable, no longer loaded into every session. */
  unhelpful?: true
}

/** One wiki page (layer 3). */
export interface WikiPage {
  slug: string
  title: string
  body: string
}

/** The full contents of one memory version. */
export interface MemorySnapshot {
  notes: Note[]
  wiki: WikiPage[]
  /** Ids of notes rendered into the injected context (layer 4). */
  injected: string[]
  /** What the user settled on the Memory page; kept by every later version. */
  settled?: Settled
}

/** The user's decisions about conflicting notes (see `reconcile.ts`). */
export interface Settled {
  /** Pairs the user chose to keep both of, as `a|b` with the ids sorted; `g:` marks a global note. */
  kept?: string[]
  /** Global notes this workspace does not load, because one of its own notes says otherwise. */
  hiddenGlobal?: string[]
  /** What each of those notes said then; one that says something else now is loaded again. */
  hiddenTexts?: Record<string, string>
}

/** A memory store: `global` or one workspace. */
export interface StoreRef {
  key: string
  /** The workspace path, absent for `global`. */
  cwd?: string
}

/** A candidate memory extracted from one transcript chunk. */
export interface Candidate {
  id: string
  text: string
  kind: NoteKind
  speaker: Speaker
  confidence: number
  sessionId: string
  seqs: number[]
  tainted: boolean
  /** Of a tainted session, only what the user typed was read. */
  userOnly?: true
  /** When the session started (ms); for a chat from history, when the user said it. */
  startedAt?: number
  /** From an old chat read by the history import: dated, and never newer than memory. */
  history?: true
}

/** Dream lifecycle, mirroring Anthropic's dreams API. */
export type DreamStatus = 'pending' | 'running' | 'completed' | 'failed' | 'canceled'

/** What happened to a staged dream. */
export type DreamOutcome = 'applied' | 'discarded'

/** One dream, as recorded in `dreams/<id>/dream.json`. */
/** Tokens a dream's model calls used, summed over the usage each call reported. */
export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Part of outputTokens. */
  reasoningTokens: number
  totalTokens: number
}

export interface DreamRecord {
  id: string
  store: StoreRef
  status: DreamStatus
  createdAt: string
  updatedAt: string
  /** The HEAD version the dream started from (0: empty store). */
  baseVersion: number
  instructions?: string
  /** Sessions read, with the last seq covered for each. */
  sessions: Array<{ sessionId: string; throughSeq: number; tainted: boolean }>
  progress: string
  /** Budget ran out before every session was read. */
  truncated?: true
  error?: string
  outcome?: DreamOutcome
  /** The version an applied dream became. */
  appliedVersion?: number
  stats?: DreamStats
  /** The model the dream called. */
  model?: { provider: string; model: string }
  /** Tokens its calls used, when the provider reported them. */
  usage?: TokenUsage
}

/** Counts reported for a finished dream. */
export interface DreamStats {
  llmCalls: number
  inputChars: number
  candidates: number
  quarantined: number
  added: number
  updated: number
  merged: number
  dropped: number
  confirmed: number
  rejectedOps: number
  /** Temporary model errors that were retried. */
  retries?: number
  /** Notes a tidy pass rewrote as rules. */
  reworded?: number
  /** Loaded corrections the user had to repeat. */
  repeated?: number
}
