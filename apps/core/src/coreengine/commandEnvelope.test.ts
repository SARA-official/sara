import { describe, expect, test } from 'vitest'
import { coreCommandEnvelopeSchema } from './commandEnvelope'

describe('coreCommandEnvelopeSchema', () => {
  test('parses answer_only envelope', () => {
    const parsed = coreCommandEnvelopeSchema.parse({
      type: 'answer_only',
      answer: 'Hello',
    })
    expect(parsed.type).toBe('answer_only')
  })

  test('parses tool_call envelope', () => {
    const parsed = coreCommandEnvelopeSchema.parse({
      type: 'tool_call',
      intent: {
        intent: 'tasks.search',
        payload: {
          limit: 5,
        },
      },
    })
    expect(parsed.type).toBe('tool_call')
  })

  test('parses clarify envelope', () => {
    const parsed = coreCommandEnvelopeSchema.parse({
      type: 'clarify',
      question: 'Which thread?',
      options: ['A', 'B'],
    })
    expect(parsed.type).toBe('clarify')
  })
})
