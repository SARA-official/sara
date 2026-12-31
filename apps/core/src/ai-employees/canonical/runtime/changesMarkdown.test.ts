import { expect, it } from 'vitest'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages/messageConversion'
import { createCitationChoices } from '../session/knowledgeCitations'
import { changesMarkdown } from './changesMarkdown'
import { makeToolCallBatchMessage, makeToolResultBatchMessage, regroupWorkspaceReadResults } from './loopToolSupport'

const id = (n: number) => '70000000-0000-4000-8000-' + String(n).padStart(12, '0')
const task = 'task:' + id(1), unit = 'atomic_unit:' + id(2), thread = 'chat_thread:' + id(3)
const changes = { broker_run_id: id(8), capability: { id: 'workspace.read' }, result: { records: [
  { store: 'tasks', changed_at: '25.12.2026 01:01:57 Vienna', title: 'Send the invoice', read: { domain: 'task', read_mode: 'detail', record_ref: task } },
  { store: 'knowledge', changed_at: '2026-12-25T00:00:00.000Z', label: 'chat.source_fact', subject: thread, status: 'active', new_field: 'kept',
    value: { type: 'string', value: 'What changed?' }, read: { domain: 'knowledge', read_mode: 'detail', record_ref: unit } }],
  coverage: { returned_count: 2, total_count: 74, has_more: true, examined_count: 144, omitted_count: 142 },
  read_adapter_meta: { query_shape: 'current_state.changes', limitations: ['Deleted entries are not listed.'], coverage: {} }, provenance: { source_refs: [task, unit] } } }

function native(count: number) {
  const payload = { domain: 'current_state', read_mode: 'changes', stores: ['tasks', 'knowledge'] }
  const calls = [{ id: 'group', name: 'workspace_read', payload: { reads: Array.from({ length: count }, () => payload) } }]
  const rows = calls[0]!.payload.reads.map((_, i) => ({ tool_use_id: 'group/read/' + i, status: 'success' as const, payload,
    tool: 'workspace_read', result: JSON.stringify(changes) }))
  const choices = createCitationChoices()
  const source = { tool: 'workspace_read', purpose: 'result', title: 'Send the invoice', kind: 'task', entity_type: 'task', entity_id: task, evidence_ids: [task] } as never
  const batch = makeToolResultBatchMessage(regroupWorkspaceReadResults(calls, rows, 'chat'), 'chat', choices.headings([source]))
  const converted = fromCanonicalAgentMessages([makeToolCallBatchMessage(calls), batch], { toolReplayMode: 'native' })
  return { wrapper: JSON.parse(batch.content).tool_results[0], choices, text: converted.value.find(m => m.role === 'tool')!.content as string }
}

it('shows changes of several stores as text that opens every entry and keeps every field', () => {
  const { text, wrapper, choices } = native(1)
  expect(text).toContain('2 of 74 shown · more available')
  expect(text).toContain('On this page: tasks 1, knowledge 1. By day: 25.12.2026 1, 2026-12-25 1.')
  expect(text).toContain('- [1] · `Send the invoice` · tasks · changed 25.12.2026 01:01:57 Vienna · open with task detail')
  expect(text).toContain('- Atomic unit 1 · knowledge · changed 2026-12-25 01:00:00 Vienna · label chat.source_fact · subject Chat thread 1 · status active · new field kept · `What changed?`')
  expect(choices.resolve({ record_ref: 'Atomic unit 1' })).toEqual({ record_ref: unit })
  // The metadata block stays with the server. What was left out is said once, in words.
  expect(text.match(/142 entries of 144 examined are left out/g)).toHaveLength(1)
  expect(text).not.toMatch(/Read coverage|Read evidence|broker_run_id|capability|[0-9a-f]{8}-|"reads"/)
  expect(wrapper.read_coverage).toHaveLength(1)
  expect(wrapper.read_evidence).toMatchObject([{ domain: 'current_state', returned_records: 2 }])
})

it('says a note once for all reads of the turn', () => {
  expect(native(2).text.match(/Deleted entries are not listed\./g)).toHaveLength(1)
})

it('names every entry left out with its number and the way to it', () => {
  const note = "excluded_development_count covers the whole window; read those development units with stores ['development'] and the same date_range."
  const show = (stores: object, coverage: object) => {
    const page = structuredClone(changes.result) as any
    Object.assign(page.coverage, coverage)
    Object.assign(page.read_adapter_meta, { stores, limitations: ['Knowledge candidate_count includes candidates before source checks. Scratchpad notes are outside.', note] })
    return changesMarkdown(page)!
  }
  const knowledge = { status: 'available', returned_so_far: 7, done: true, candidate_count: 4849, excluded_development_count: 4405, not_admitted_count: 31 }
  const text = show({ knowledge, tasks: { status: 'available', returned_so_far: 18, done: false, total_count: 74 }, notes: { status: 'unavailable', reason_code: 'NOTES_DOWN' } },
    { has_more: false, omitted_count: 31, examined_count: 56 })
  expect(text).toContain('Read so far in the whole window: knowledge 7 of 444 · tasks 18 of 74, unfinished · notes not read (NOTES_DOWN).')
  expect(text).toContain('Not in these knowledge numbers: 4405 entries about development. Read them with stores ["development"] and the same date_range.')
  expect(text).toContain('31 entries of knowledge left out so far, because the source check did not release them.')
  expect(text).toContain('On this page 31 entries of 56 examined are left out of the list below.')
  expect(text).toContain('no further page · absence unverified')
  expect(text).toContain('Scratchpad notes are outside.')
  expect(text).not.toMatch(/_count/)
  expect(show({ knowledge, development: { status: 'available', returned_so_far: 21, done: false, candidate_count: 4405 } }, {}))
    .toContain('4405 entries about development. They belong to the store development of this read.')
})

it('leaves the times inside a quoted text as they were written', () => {
  const page = structuredClone(changes.result) as any
  page.records[1].value.value = 'Due 2026-12-25T00:00:00.000Z'
  expect(changesMarkdown(page)).toContain('`Due 2026-12-25T00:00:00.000Z`')
})

it('lists an entry that is no longer in force without an address to open', () => {
  const page = { ...changes.result, records: [changes.result.records[0], { store: 'knowledge', changed_at: '2026-12-25T00:00:00.000Z',
    label: 'person.biography_event', status: 'inactive', note: 'Content not shown, because this entry is no longer in force.' }] }
  expect(changesMarkdown(page)).toContain('- knowledge · changed 2026-12-25 01:00:00 Vienna · label person.biography_event · status inactive · ' +
    'note Content not shown, because this entry is no longer in force.')
})
