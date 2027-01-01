import { expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {}, workerQueueGateValues: ['chat'], heartbeatLaneGateValues: ['chat'], preparedAdvanceWorkLaneGateValues: ['chat'] }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
import { expandWorkspaceReadCalls, regroupWorkspaceReadResults } from '../runtime/loopToolSupport'
import { openedReadGroup } from './readGroups'

const leaf = { domain: 'knowledge', read_mode: 'object', object_type: 'contact', name: 'chosen' }

it.each([1, 2, 3])('opens %i reads that were sent as text and groups their results under the original call', count => {
  const reads = Array.from({ length: count }, (_, index) => ({ domain: 'email', read_mode: 'detail',
    answer_contract: 'fact', status_message: 'Reading mail', record_ref: `email_message:22222222-2222-4222-8222-22222222222${index}` }))
  const raw = { id: 'outer', name: 'workspace_read', arguments: { reads: JSON.stringify(reads), status_message: 'Reading' } }
  const opened = openedReadGroup(raw)
  expect(raw.arguments.reads).toBe(JSON.stringify(reads))
  const batch = { ...opened, payload: opened.arguments }
  const expanded = expandWorkspaceReadCalls([batch])
  expect(expanded.map(item => item.payload)).toEqual(reads)
  const result = regroupWorkspaceReadResults([batch], expanded.map(item => ({
    tool_use_id: item.id, tool: item.name, payload: item.payload, result: '{}', status: 'success' as const })), 'chat')
  expect(result.map(item => item.tool_use_id)).toEqual(['outer'])
  expect(JSON.parse(result[0]!.result).reads.map((item: { payload: unknown }) => item.payload)).toEqual(reads)
})

it('leaves refusals, authority fields, broken groups and ordinary calls as they are', () => {
  const raw = { id: 'outer', name: 'workspace_read', arguments: { reads: JSON.stringify([leaf]) } }
  for (const original of [{ ...raw, validationError: { code: 'INVALID_JSON', message: 'unfinished' } },
    { ...raw, name: 'task_create' }, { ...raw, arguments: { ...raw.arguments, tenant_id: 'untrusted' } },
    ...[[], [leaf], '[', '[]', '[null]', '[{"reads":[]}]', '[{"domain":"email","tenant_id":"bad"}]',
      '[{"domain":"email","domain":"task"}]', JSON.stringify([leaf]).replace('}]', '},]')].map(reads =>
        ({ ...raw, arguments: { reads } }))]) expect(openedReadGroup(original as never)).toBe(original)
})

it('opens a group whose German quote was closed with a straight one, with every character unchanged', () => {
  const reads = [{ domain: 'email', read_mode: 'list', answer_contract: 'list', status_message: 'Ich lese „TEST Reihe" von 2028.' },
    { domain: 'email', read_mode: 'list', answer_contract: 'list', direction: 'inbound' }]
  const written = JSON.stringify(reads).replace('Reihe\\"', 'Reihe"')
  expect(() => JSON.parse(written)).toThrow()
  const opened = openedReadGroup({ id: 'outer', name: 'workspace_read', arguments: { reads: written } })
  expect(expandWorkspaceReadCalls([{ ...opened, payload: opened.arguments }]).map(call => call.payload)).toEqual(reads)
})

it('opens each knowledge detail as its own read and preserves conflicting selectors for refusal', () => {
  const read = { domain: 'knowledge', read_mode: 'detail', answer_contract: 'research' }
  const record_refs = ['Atomic unit 5', 'Atomic unit 6', 'Atomic unit 7']
  const raw = { id: 'outer', name: 'workspace_read', arguments: { ...read, record_refs } }
  const opened = openedReadGroup(raw)
  expect(opened.argumentSyntaxRepairs).toMatchObject([{ kind: 'knowledge_details' }])
  expect(expandWorkspaceReadCalls([{ ...opened, payload: opened.arguments }]).map(call => call.payload))
    .toEqual(record_refs.map(record_ref => ({ ...read, record_ref })))
  const conflict = { ...raw, arguments: { ...raw.arguments, record_ref: 'Atomic unit 8' } }
  expect(openedReadGroup(conflict)).toBe(conflict)
})
