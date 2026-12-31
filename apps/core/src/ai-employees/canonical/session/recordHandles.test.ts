import { expect, it } from 'vitest'
import { createRecordHandles } from './recordHandles'

const board = '11111111-1111-4111-8111-111111111111', person = '22222222-2222-4222-8222-222222222222'
const printed: Record<number, string> = { 56: `board:${board}`, 71: `record_type:${board}`, 3: `person:${person}`, 12: `atomic_unit:${person}`, 7: `integration_account:${person}` }
const handles = () => createRecordHandles(position => printed[position])

it('takes every reference field as a list printed it, with or without the brackets', () => {
  const { resolve } = handles()
  for (const sign of ['[56]', '56']) expect(resolve({ board_id: sign })).toEqual({ board_id: board })
  // An entry to forget or correct is named by its heading, or by the reference a program returned.
  for (const sign of ['[12]', '12', `atomic_unit:${person}`]) expect(resolve({ operation: 'knowledge_retract', arguments: { action: 'retract', unit_id: sign } }))
    .toEqual({ operation: 'knowledge_retract', arguments: { action: 'retract', unit_id: person } })
  // Only board_id tells a record type from a board, so it keeps the type.
  expect(resolve({ board_id: '71' })).toEqual({ board_id: `record_type:${board}` })
  expect(resolve({ participants: [{ person_ref: '3' }] })).toEqual({ participants: [{ person_ref: `person:${person}` }] })
  expect(resolve({ source_account_ids: ['7'] })).toEqual({ source_account_ids: [person] })
  expect(resolve({ operation: 'data.change', arguments: { entity: 'board', reference: '[56]', fields: { reference: '[56]', board_id: '[56]' } } }))
    .toEqual({ operation: 'data.change', arguments: { entity: 'board', reference: `board:${board}`, fields: { reference: '[56]', board_id: board } } })
  expect(resolve({ sources: [{ reference: '[56]', as_of: null }] })).toEqual({ sources: [{ reference: '[56]', as_of: null }] })
  expect(resolve({ filter: [{ field: 'board', op: 'eq', value: '[56]' }] })).toEqual({ filter: [{ field: 'board', op: 'eq', value: board }] })
})

it('leaves numbers that can mean something else, unknown signs and plain text alone', () => {
  const { resolve } = handles()
  for (const value of [{ external_id: '56' }, { query: '56' }, { board_id: '99' }, { board_id: 'Karten' }, { record_ref: 'SARA-222' },
    { filter: [{ field: 'text', op: 'text', value: '56' }] }]) expect(resolve(value)).toEqual(value)
})

it('takes a number without brackets in the fields of our own actions only', () => {
  const task = '33333333-3333-4333-8333-333333333333', all: Record<number, string> = { ...printed, 5: `task:${task}`, 8: `email_message:${task}` }
  const { resolve } = createRecordHandles(position => all[position])
  const call = (operation: string, args: object) => (resolve({ operation, arguments: args }) as { arguments: object }).arguments
  expect(call('task_status_move', { task_ids: ['5', 5, '[5]'], status: 'done' })).toEqual({ task_ids: [task, task, task], status: 'done' })
  expect(call('crm_contact_merge', { target_contact_id: '3', field_choices: { email: '[3]' } })).toEqual({ target_contact_id: person, field_choices: { email: person } })
  expect(call('crm_contact_enrich_from_mail', { selections: [{ sourceMailId: '8' }] })).toEqual({ selections: [{ sourceMailId: task }] })
  // The contact 3 of a connected system is not the heading [3].
  expect(call('operation:abc', { contact_id: '3' })).toEqual({ contact_id: '3' })
  expect(call('task_create', { title: '5', external_id: '5' })).toEqual({ title: '5', external_id: '5' })
})

it('gives each action the form its field takes', () => {
  const type = `record_type:${board}`, all: Record<number, string> = { 1: type, 2: 'artifact:art_0123456789abcdef', 4: `revision:${board}`, 3: `person:${person}` }
  const { resolve } = createRecordHandles(position => all[position])
  // Only board_id tells a record type from a board.
  expect(resolve({ entity_type_id: '[1]', board_id: '[1]', artifact_ref: '[2]' })).toEqual({ entity_type_id: board, board_id: type, artifact_ref: 'art_0123456789abcdef' })
  expect(resolve({ revision_ref: '[4]' })).toEqual({ revision_ref: board })
  expect(resolve({ operation: 'my_topics', arguments: { sources: ['[3]', '3', 'https://example.com'] } })).toEqual({ operation: 'my_topics', arguments: { sources: [all[3], all[3], 'https://example.com'] } })
  expect(resolve({ operation: 'chat_message_create', arguments: { sources: ['[3]', 3] } })).toEqual({ operation: 'chat_message_create', arguments: { sources: ['[3]', 3] } })
})

it('keeps the kind of a record that the field does not take, so the refusal can name it', () => {
  const { resolve } = createRecordHandles(position => ({ 3: `person:${person}`, 4: `initiative:${person}` })[position])
  expect(resolve({ task_id: '[3]' })).toEqual({ task_id: `person:${person}` })
  expect(resolve({ contact_id: '[3]', owner_id: '[3]', project_id: '[4]' })).toEqual({ contact_id: person, owner_id: person, project_id: person })
})

it('resolves a unique task sign on detail only and leaves competing tasks unresolved', () => {
  const first = 'task:' + person, second = 'task:' + board
  const read = { domain: 'task', read_mode: 'detail', record_ref: '1' }
  const unique = handles()
  expect(unique.label(first)).toBe('Task 1')
  for (const record_ref of ['1', '[1]', 'Task 1'])
    expect(unique.resolve({ ...read, record_ref })).toEqual({ ...read, record_ref: first })
  expect(unique.resolve({ task_id: '1' })).toEqual({ task_id: '1' })
  const conflict = createRecordHandles(n => n === 1 ? second : undefined)
  conflict.label(first)
  expect(conflict.resolve(read)).toEqual(read)
  expect(conflict.resolve({ ...read, record_ref: 'Task 1' }).record_ref).toBe(first)
})
