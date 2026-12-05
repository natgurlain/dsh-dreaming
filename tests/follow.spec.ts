import { describe, expect, it } from 'vitest'
import { changedStore } from '../src/follow.ts'

describe('following memory on disk', () => {
  it('maps changed paths to the store whose memory they move', () => {
    expect(changedStore('ws-0123456789ab/HEAD')).toBe('ws-0123456789ab')
    expect(changedStore('global/store.json')).toBe('global')
    expect(changedStore('global')).toBe('global')
    expect(changedStore('global\\HEAD')).toBe('global')
    expect(changedStore('global/versions/v0001/snapshot.json')).toBeUndefined()
    expect(changedStore('global/skills/approved/x/SKILL.md')).toBeUndefined()
    expect(changedStore('')).toBeUndefined()
  })
})
