/**
 * Which global notes a workspace has put aside (see `reconcile.ts`).
 *
 * A workspace puts aside what a global note *said*. Global notes are reworded
 * as more projects share them, so the text is kept with the id: once the note
 * says something else, the workspace loads it again and the next check looks
 * at it afresh.
 *
 * @module @natgurlain/dsh-dreaming/settled
 */

import type { MemorySnapshot, Note, Settled } from './types.ts'

/** The global notes this workspace does not load, as they read now. */
export function hiddenGlobals(settled: Settled | undefined, globalNotes: readonly Note[]): Set<string> {
  const texts = new Map(globalNotes.map((note) => [note.id, note.text]))
  return new Set((settled?.hiddenGlobal ?? []).filter((id) => {
    const then = settled?.hiddenTexts?.[id]
    const now = texts.get(id)
    return then === undefined || now === undefined || then === now
  }))
}

/** Change what a workspace settled; empty parts are left out. */
export function settle(snapshot: MemorySnapshot, change: (settled: Settled) => Settled): MemorySnapshot {
  const next = change({ ...snapshot.settled })
  const hidden = [...new Set(next.hiddenGlobal ?? [])]
  const texts = Object.fromEntries(Object.entries(next.hiddenTexts ?? {}).filter(([id]) => hidden.includes(id)))
  const clean: Settled = {
    ...(next.kept !== undefined && next.kept.length > 0 ? { kept: [...new Set(next.kept)] } : {}),
    ...(hidden.length > 0 ? { hiddenGlobal: hidden } : {}),
    ...(Object.keys(texts).length > 0 ? { hiddenTexts: texts } : {}),
  }
  const { settled: _old, ...rest } = snapshot
  return Object.keys(clean).length === 0 ? rest : { ...rest, settled: clean }
}

/** Put a global note aside as it reads now. */
export function hide(settled: Settled, note: Pick<Note, 'id' | 'text'>): Settled {
  return { ...settled, hiddenGlobal: [...(settled.hiddenGlobal ?? []), note.id], hiddenTexts: { ...settled.hiddenTexts, [note.id]: note.text } }
}

/** Load a global note again. */
export function unhide(settled: Settled, id: string): Settled {
  return { ...settled, hiddenGlobal: (settled.hiddenGlobal ?? []).filter((entry) => entry !== id) }
}
