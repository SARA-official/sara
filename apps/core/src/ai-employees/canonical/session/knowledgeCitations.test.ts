import { expect, it } from 'vitest'
import { matchReturnedPages } from '../sdk/returnedPages'
import { bindKnowledgeCitations } from './knowledgeCitations'

const title = 'Reported fix · 2026-12-22 19:45:00 Vienna'
const entry = (id: string) => ({
  tool: 'workspace_read' as const, purpose: 'result' as const, entity_type: 'atomic_unit', kind: 'atomic_unit',
  title, entity_id: id, evidence_ids: [id],
})
const first = entry('atomic_unit:one')
const second = entry('atomic_unit:two')

it('binds exact titles to a single current-turn original across duplicate deliveries', () => {
  expect(bindKnowledgeCitations([title, { ref: title }, { reference: title }], [first, first])).toEqual([
    { ref: first.entity_id }, { ref: first.entity_id }, { ref: first.entity_id, reference: first.entity_id },
  ])
})

it('leaves ambiguous, unsupported and unrelated references unresolved', () => {
  const requested = [{ ref: title }]
  for (const sources of [[], [first, second, first], [{ ...first, evidence_ids: [] }],
    [{ ...first, entity_type: 'task' }], [{ ...first, purpose: 'source' as const }]]) {
    expect(bindKnowledgeCitations(requested, sources)).toEqual(requested)
  }
  const other = [{ ref: title, reference: 'conflict' }, { ref: title + ' ' }, { ref: 'record_mail_1' }]
  expect(bindKnowledgeCitations(other, [first])).toEqual(other)
})

it('binds only one proven mail for an exact title and refuses collisions across domains', () => {
  const mail = { ...entry('email_message:one'), entity_type: 'email_message', kind: 'email_message' }
  expect(bindKnowledgeCitations([title], [mail])).toEqual([{ ref: mail.entity_id }])
  expect(bindKnowledgeCitations([title], [mail, first])).toEqual([{ ref: title }])
  expect(bindKnowledgeCitations([title], [{ ...mail, evidence_ids: [] }])).toEqual([{ ref: title }])
})

it('recovers in host order if identical SDK pages hide different original records', () => {
  const calls = [{ call: 1 }, { call: 2 }]
  const page = { items: [{ title, value: 'Shared wording' }] }
  const issued = new WeakMap(calls.map(call => [call, page] as const))
  const refs = new Map([[1, [first.entity_id]], [2, [second.entity_id]]])
  expect(matchReturnedPages([page, page], calls, issued, refs)).toBeUndefined()
  refs.set(2, [first.entity_id])
  expect(matchReturnedPages([page, page], calls, issued, refs)).toHaveLength(2)
})
