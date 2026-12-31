// What SARA reads after a data.change: the receipt of one and of two actions, a half saved change, refusals, and the contract.
import { expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { createCitationChoices } from '../session/knowledgeCitations'
import { chatToolModelView } from './chatToolModelView'
import { DATA_CHANGE_CHAT_CONTRACT, DATA_CHANGE_EXECUTE_DESCRIPTION } from '../tools/surfaces/chat'
import { occError } from '../tools/executor/errors'

const id = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222', step = '33333333-3333-4333-8333-333333333333'
const update = JSON.stringify({ status: 'updated', task_id: id, record_ref: 'task:' + id, display_labels: { de: { name: 'Neuer Titel' } }, what: 'task', where: 'task:' + id, id, outcome: 'executed',
  state_after: { title: 'Neuer Titel', updated_at: '2026-12-28T14:00:00.123Z' }, transition: 'updated', record_change_references: { schema: 'sara.record-change-references.v1', bindings: [], omitted: 0 } })
const move = JSON.stringify({ status: 'success', task_ids: [id], tasks: [{ id, title: 'Neuer Titel', status: 'review', updated_at: '2026-12-28T14:00:01.123Z' }] })
const change = { operation: 'data.change', arguments: { entity: 'task', reference: '[1]', fields: { title: 'Neuer Titel', status: 'review' } } }
const conflict = occError('This task was changed after this chat last showed it. Nothing was changed. Read the record first, then change it.')
const show = (payload: Record<string, unknown>, result: unknown, success: boolean) =>
  chatToolModelView('execute', payload, typeof result === 'string' ? result : JSON.stringify(result), success, undefined, createCitationChoices().headings([]))
const serverWords = /11111111|22222222|33333333|Record 1|\b(?:what|where|transition|outcome|display labels|record ref)\b|\{"/

it('shows two actions of one change as two receipts of the same record', () => {
  const text = show(change, { operation: 'data.change', status: 'success', saved: ['task_update', 'task_status_move'], not_saved: [], results: [{ command: 'task_update', result: update }, { command: 'task_status_move', result: move }] }, true)
  for (const part of ['## `data.change` done in 2 steps', '## `task_update` done · Task 1 `Neuer Titel`', '## `task_status_move` done', 'status review']) expect(text).toContain(part)
  expect(text.replace(/where its reference or ID/g, '')).not.toMatch(serverWords)
  expect(text.match(/To open or change it use/g)).toHaveLength(1)
})

it('says which part of a change is saved and why the other is not', () => {
  const text = show(change, { operation: 'data.change', status: 'error', error_code: 'DATA_CHANGE_PARTIALLY_SAVED', saved: ['task_update'], not_saved: ['task_status_move'],
    results: [{ command: 'task_update', result: update }, { command: 'task_status_move', result: conflict }] }, false)
  for (const part of ['only partly saved · saved `task_update` · not saved `task_status_move`', '## `task_update` done · Task 1', '## `task_status_move` failed', 'was changed after this chat last showed it']) expect(text).toContain(part)
  const none = show(change, { operation: 'data.change', status: 'error', error_code: 'DATA_CHANGE_PARTIALLY_SAVED', saved: [], not_saved: ['task_update', 'task_status_move'], results: [{ command: 'task_update', result: conflict }] }, false)
  expect(none).toContain('## `data.change` failed · nothing was saved')
})

it('shows a receipt of one action with the old and the new value', () => {
  expect(show(change, { ...JSON.parse(update), changed_fields: [{ record: 'Alter Titel', field: 'title', from: 'Alter Titel', to: 'Neuer Titel' }] }, true)).toContain('Changed\n- title: Alter Titel → Neuer Titel')
  const project = show({ operation: 'data.change', arguments: { entity: 'initiative', reference: '[1]', fields: { notes: 'neu' } } }, { status: 'updated', initiative_id: other, record_ref: 'initiative:' + other, what: 'initiative', where: 'initiative:' + other, id: other,
    state_after: { hat_id: step, name: 'TEST Projekt', definition: null, status: 'active', notes: 'neu', updated_at: '2026-12-28T14:00:00.123Z' }, transition: 'updated', provenance: { source: 'chat', executor: { type: 'ai_employee', id: step }, session_id: step, run_id: step, step_id: step } }, true)
  expect(project).toContain('done · Initiative 1 `TEST Projekt`\nstatus active · notes neu')
  expect(project).not.toMatch(/11111111|22222222|33333333/)
})

it('ends a refusal with what to do, without empty fields and without repeating its heading', () => {
  const text = show(change, { status: 'rejected', error_code: 'DATA_CHANGE_READ_REQUIRED', message: 'This chat has not shown that record. Nothing was changed. Read it first, then change it.', executed: false,
    outcome: 'rejected', code: 'DATA_CHANGE_READ_REQUIRED', what: 'data.change', where: null, id: null, state_after: null, transition: null }, false)
  expect(text).toBe('## `data.change` did not run · DATA CHANGE READ REQUIRED\nThis chat has not shown that record. Nothing was changed. Read it first, then change it.')
})

it('asks in the chat only for the reads a change needs', () => {
  expect(DATA_CHANGE_EXECUTE_DESCRIPTION).toContain("Fetch a task's current version before a change")
  expect(DATA_CHANGE_CHAT_CONTRACT).not.toMatch(/Fetch a task|issued handle|expected_/)
  expect(DATA_CHANGE_CHAT_CONTRACT).toContain('holds the read version; every field ending in _id and source_ref take such a number too. Read a source and a custom_entity_record first in this turn, any other record when this chat has not shown it.')
})
