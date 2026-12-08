import { describe, expect, it } from 'vitest'
import { isTransient } from '../src/llm.ts'

describe('isTransient', () => {
  it.each([
    'the dream model ended with error: Connection error.',
    'fetch failed',
    '503 loading model',
    'connect ECONNREFUSED 127.0.0.1:18081',
  ])('retries %s', (message) => {
    expect(isTransient(new Error(message))).toBe(true)
  })

  it.each(['401 invalid api key', 'no JSON object in the reply'])('does not retry %s', (message) => {
    expect(isTransient(new Error(message))).toBe(false)
  })
})
