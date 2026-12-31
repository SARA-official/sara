import { describe, expect, it } from 'vitest'
import { toChatMessageView } from '../../data/chat-read-model'
import { placeResearchResultsAtOrigin } from '../read-model'

const row = (id: string, options: Record<string, unknown> = {}) => toChatMessageView({
  id, thread_id: 'thread-1', role: 'assistant', content: id, ...options,
})
const question = row('question', { role: 'user' })
const handoff = row('handoff', {
  semantic_type: 'evidence_research_handoff', message_params: { runId: 'run-1' },
  attachments: [{ type: 'evidence_research', ref_id: 'run-1' }],
})
const hello = row('hello', { role: 'user', content: 'Hallo' })
const answer = row('answer', { attachments: [{ type: 'evidence_research', ref_id: 'run-1' }] })
const ids = (rows: ReturnType<typeof row>[]) => rows.map(message => message.id)

describe('research reply placement', () => {
  it('keeps the late result with its handoff after another question and after reload', () => {
    const serverOrder = [question, handoff, hello, row('hello-answer'), answer]
    const expected = ['question', 'handoff', 'answer', 'hello', 'hello-answer']
    expect(ids(placeResearchResultsAtOrigin(serverOrder))).toEqual(expected)
    expect(ids(placeResearchResultsAtOrigin(JSON.parse(JSON.stringify(serverOrder))))).toEqual(expected)
    expect(ids(serverOrder)).toEqual(['question', 'handoff', 'hello', 'hello-answer', 'answer'])
  })
  it('keeps independent runs at their own questions without moving unrelated replies', () => {
    const second = row('second', { semantic_type: 'evidence_research_handoff', message_params: { runId: 'run-2' } })
    const secondAnswer = row('second-answer', { attachments: [{ type: 'evidence_research', ref_id: 'run-2' }] })
    expect(ids(placeResearchResultsAtOrigin([question, handoff, hello, second, row('ordinary'), secondAnswer, answer])))
      .toEqual(['question', 'handoff', 'answer', 'hello', 'second', 'second-answer', 'ordinary'])
  })
  it('retains every result when the origin is not loaded, and never associates across threads', () => {
    const foreign = { ...handoff, threadId: 'other-thread' }
    expect(ids(placeResearchResultsAtOrigin([foreign, hello, answer]))).toEqual(['handoff', 'hello', 'answer'])
    expect(ids(placeResearchResultsAtOrigin([hello, answer]))).toEqual(['hello', 'answer'])
  })
})
