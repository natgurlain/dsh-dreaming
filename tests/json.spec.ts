import { describe, expect, it } from 'vitest'
import { extractJson } from '../src/llm.ts'

describe('reading JSON from a reply', () => {
  const skill = { skill: { name: 'release', body: '## Steps\n```sh\nnode -e "const {a} = {}"\n```\n\n```js\nx = {\n```' } }

  it('keeps code blocks and braces inside strings', () => {
    expect(extractJson(JSON.stringify(skill))).toEqual(skill)
    expect(extractJson(`Here it is:\n\`\`\`json\n${JSON.stringify(skill, null, 2)}\n\`\`\`\nDone {ok}.`)).toEqual(skill)
  })

  it('skips braces in prose before the object', () => {
    expect(extractJson('I use {} and {name} here. {"ops":[]}')).toEqual({ ops: [] })
  })

  it('says what is wrong with a reply it cannot use', () => {
    expect(() => extractJson('nothing')).toThrow('no JSON object')
    expect(() => extractJson('{"skill":{"name":"x","body":"cut')).toThrow('not complete')
    expect(() => extractJson('{"a":{"b":1},}')).toThrow(/JSON/)
  })
})
