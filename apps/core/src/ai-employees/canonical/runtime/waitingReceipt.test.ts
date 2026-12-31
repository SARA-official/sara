// An action that only asks for the approval of the user is no change. Its receipt must not call it done.
import { expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { createCitationChoices } from '../session/knowledgeCitations'
import { chatRecordsMarkdown } from '../start/chatRecords'
import { chatToolModelView } from './chatToolModelView'

const id = '11111111-1111-4111-8111-111111111111', event = '22222222-2222-4222-8222-222222222222'
const show = (operation: string, args: object, result: object) => {
  const text = chatToolModelView('execute', { operation, arguments: args }, JSON.stringify(result), true, undefined, createCitationChoices().headings([]))
  console.info('=== ' + operation + '\n' + text)
  return text
}
// As calendarWriteTools.ts answers, and as request_user_approval does.
const queued = { status: 'queued_for_approval', approval_id: id, count: 1, state: 'pending', executed: false, provider_write_succeeded: false }

it('does not call a change done that waits for the approval of the user', () => {
  for (const [operation, result] of [['calendar_event_update', queued], ['calendar_event_cancel', queued], ['request_user_approval', { status: 'success', approval_id: id, count: 1, state: 'pending', executed: false }]] as const) {
    const heading = show(operation, { event_id: event, title: 'TEST' }, result).split('\n')[0]!
    expect(heading, operation).not.toMatch(/ done\b/)
    expect(heading).toContain('waits for the approval of the user')
  }
  expect(show('request_user_approval', {}, { status: 'success', approval_id: id, count: 1, state: 'withdrawn', executed: false }).split('\n')[0]).not.toContain('waits')
  expect(show('task_update', {}, { status: 'updated', task_id: id, record_ref: 'task:' + id }).split('\n')[0]).toContain('`task_update` done')
})

it('does not list a change of an appointment that only waits', () => {
  const records = chatRecordsMarkdown([{ operation: 'calendar_event_update', receipt: JSON.stringify(queued), input: { event_id: event, title: 'TEST' }, at: new Date() }], [], new Map([['calendar_event:' + event, undefined]]))
  expect(records.markdown).toBe('')
})
