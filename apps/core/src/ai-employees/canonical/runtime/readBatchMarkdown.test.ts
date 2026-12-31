import { describe, expect, it } from 'vitest'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages/messageConversion'
import { createCitationChoices } from '../session/knowledgeCitations'
import { upgradeCanonicalAgentToolErrorForAgent } from '../tools/contracts/errors'
import { policyDeniedError, upstreamError, validationError } from '../tools/executor/errors'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'
import { projectChatToolResultsForProvider } from './chatWireCuts'
import { makeToolCallBatchMessage, makeToolResultBatchMessage, regroupWorkspaceReadResults } from './loopToolSupport'

const at = '2026-12-22T11:03:49.000Z'
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')

function knowledge(n: number, area: 'knowledge' | 'development', title: string, more: boolean) {
  const ref = 'atomic_unit:' + uuid(n)
  return { records: [{ ref, title, value: 'Original ' + n + '\nsecond "quoted" line', observed_at: at, recorded_at: at }],
    provenance: { source_refs: [ref] }, coverage: { has_more: more },
    read_adapter_meta: { source_refs: [ref], knowledge_view: { area, coverage: more ? 'partial' : 'complete' },
      limitations: ['Limit of read ' + n + '.'], continuation: { supported: true, token: more ? 'secret-position' : null } } }
}

const search = knowledge(1, 'knowledge', 'Knowledge entry · one', false)
const changes = knowledge(2, 'development', 'Development record · two', true)
const searchPayload = { domain: 'knowledge', read_mode: 'search', question: 'delivery', answer_contract: 'list' }
const changesPayload = { domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'list',
  date_range: { from: '2026-12-20T00:00:00Z', to: '2026-12-23T00:00:00Z' }, stores: ['development'] }
const denied = { status: 'error', error_code: 'SDK_SOURCE_NOT_AUTHORIZED' }
const invalid = { error_code: 'SCHEMA_VALIDATION_FAILED', message: 'Correct the date range.', corrective_action: 'Send both bounds.' }

type Entry = { payload: Record<string, unknown>; raw: unknown; status: 'success' | 'error' }

function send(entries: Entry[], dispatched = entries.length) {
  const calls = [{ id: 'group', name: 'workspace_read', payload: { reads: entries.map(entry => entry.payload) } }]
  const rows = entries.slice(0, dispatched).map(({ payload, raw, status }, i) => ({ tool_use_id: 'group/read/' + i,
    tool: 'workspace_read', status, payload, result: JSON.stringify(raw) }))
  const current = [search, changes].flatMap(result => workspaceReadRecordSources({ result }, 'Europe/Vienna'))
  const choices = createCitationChoices()
  const batch = makeToolResultBatchMessage(regroupWorkspaceReadResults(calls, rows, 'chat'), 'chat',
    choices.headings(current))
  const messages = fromCanonicalAgentMessages(
    [makeToolCallBatchMessage(calls), projectChatToolResultsForProvider(batch)], { toolReplayMode: 'native' })
  return { wire: String(messages.value.find(message => message.role === 'tool')!.content),
    view: JSON.parse(batch.content).tool_results[0].result as string, selections: choices.selections }
}

describe('parallel native reads at the provider boundary', () => {
  it('sends each verified block once as Markdown beside every failure', () => {
    const { wire, view, selections } = send([
      { payload: searchPayload, raw: { broker_run_id: uuid(9), result: search }, status: 'success' },
      { payload: changesPayload, raw: { broker_run_id: uuid(8), result: changes }, status: 'success' },
      { payload: { domain: 'knowledge', read_mode: 'object', record_ref: 'atomic_unit:' + uuid(7) }, raw: denied, status: 'error' },
      { payload: { domain: 'current_state', read_mode: 'changes' }, raw: invalid, status: 'error' },
      { payload: { domain: 'chat', read_mode: 'thread_recency' }, raw: {}, status: 'success' },
    ], 4)

    expect(view.startsWith('# Read 1 of 5 · knowledge · search')).toBe(true)
    // The provider message carries the document itself, not a JSON-encoded copy of it.
    expect(wire).toContain(view)
    expect(wire.split('### [1] Knowledge entry · one')).toHaveLength(2)
    expect(wire).not.toMatch(/atomic_unit:|00000000-|secret-position|group\/read\/|"reads"/)
    for (const text of ['### [1] Knowledge entry · one', '### [2] Development record · two',
      '> Original 1\n> second "quoted" line', '> Original 2', 'Limit of read 1.', 'Limit of read 2.']) {
      expect(view.split(text)).toHaveLength(2)
    }
    for (const text of ['Requested window read.', 'Partial coverage.', 'More available with page next.',
      'Absence is unverified.', '2026-12-20T00:00:00Z', 'stores development', 'source not authorized', 'do not retry',
      'invalid arguments', 'Correct the date range.', 'Send both bounds.', 'Read 5 of 5',
      'not dispatched', 'No result or absence was established']) expect(view).toContain(text)
    expect(view).not.toMatch(/atomic_unit:|00000000-|secret-position|broker_|group\/read\/|\\n|\\"|"reads"/)
    expect(selections.map(source => source?.entity_id)).toEqual([search.records[0]!.ref, changes.records[0]!.ref])
  })

  it('states each validated failure briefly, without the diagnostic envelope', () => {
    const bounds = 'date_range: received object; expected Changes require date_range.from and date_range.to; ' +
      'for page: next pass the same date_range as on the first page..'
    const envelope = (raw: string) => JSON.parse(upgradeCanonicalAgentToolErrorForAgent(raw))
    const argumentsError = envelope(validationError(bounds + '; count: received string; expected number.'))
    expect(Object.keys(argumentsError)).toHaveLength(9)
    const { wire, view } = send([
      { payload: searchPayload, raw: { result: search }, status: 'success' },
      { payload: changesPayload, raw: argumentsError, status: 'error' },
      { payload: { domain: 'document', read_mode: 'detail',
        selectors: [{ selector_type: 'filename_or_title', text: 'Offer ' + uuid(6) }] },
        raw: envelope(policyDeniedError('This file is not available to you.')), status: 'error' },
      { payload: { domain: 'task', read_mode: 'list' },
        raw: envelope(upstreamError('The database query failed.', { code: '57014', table: 'private_table' })), status: 'error' },
    ])

    for (const text of ['Read 2 of 4', 'both bounds are required', '`date_range.from` and `date_range.to`',
      'same values as on the first page', '`count`: received `string`; expected `number`.', 'send only this read again',
      'Read 3 of 4', 'requested title `Offer [reference]`', 'Read denied', 'Do not retry this request',
      'Read 4 of 4', 'The database query failed.', 'may be requested again', 'Limit of read 1.']) expect(view).toContain(text)
    expect(view.split('This establishes no empty result or absence.')).toHaveLength(2)
    expect(view).not.toMatch(/SCHEMA_VALIDATION|POLICY_DENIED|UPSTREAM_|57014|private_table|recovery|SYSTEM DIAGNOSTIC|```|00000000-/)
    expect(wire).toContain(view)
    expect(wire).not.toMatch(/what_went_wrong|source_error_shape|canonical_agent_tool_error|retryable|"error_code"/)
  })

  it('names an unfamiliar failure in words, with every field it cannot place and exactly one next step', () => {
    const raw = { ...JSON.parse(upgradeCanonicalAgentToolErrorForAgent(validationError('Bad input.'))),
      future_hint: 'kept value' }
    const { view } = send([
      { payload: searchPayload, raw: { result: search }, status: 'success' },
      { payload: changesPayload, raw, status: 'error' },
      { payload: { domain: 'email', read_mode: 'list' }, status: 'error', raw: { error_code: 'UPSTREAM_ERROR', schema: 'canonical_agent_tool_error.v1',
        message: '[PROVIDER_REQUEST_FAILED] The read exceeded its time budget before results were ready.', runtime_retryable: false, retryable_by_agent: true,
        corrective_action: 'If automatic recovery was already attempted, do not repeat it; use another suitable authorized read.',
        detected: { tool_broker_error: { error_class: 'READ_TIME_BUDGET_EXCEEDED' } }, recovery: { strategy: 'use_an_available_semantic_capability_or_inform_the_human' } } },
    ])
    for (const text of ['Read failed · invalid arguments', 'Bad input.', 'future hint kept value', 'Read failed · time limit reached',
      'The read exceeded its time budget before results were ready.', 'Next: send this read once more, narrower: one exact name or term']) expect(view).toContain(text)
    expect(view.match(/^Next: /gm)).toHaveLength(2)
    expect(view).not.toMatch(/automatic recovery|PROVIDER_REQUEST|use_an_available|"error_code"/)
  })

  it('writes a page without a view of its own as text, with every value, and leaves its neighbours alone', () => {
    const company = { ref: 'company:' + uuid(5), name: 'Acme', linked_contact_count: 7, website: null, notes: 'First line\nsecond line',
      updated_at: '2026-12-24T23:30:00Z', updated_at_local: '2026-12-25 00:30 (Europe/Vienna)', view_hash: 'a'.repeat(64) }
    const { view, wire } = send([
      { payload: searchPayload, raw: { broker_run_id: uuid(9), result: search }, status: 'success' },
      { payload: { domain: 'company', read_mode: 'list' }, status: 'success', raw: { broker_run_id: uuid(8), record_change_references: { bindings: [uuid(4)] },
        result: { records: [company], provenance: { source_refs: [company.ref] }, coverage: { returned_count: 1, has_more: true },
          read_adapter_meta: { query_shape: 'company.list', limitations: ['Names only.'], future_count: 3 } } } },
      { payload: { domain: 'task', read_mode: 'list' }, raw: 'plain words', status: 'success' },
    ])
    for (const text of ['### [1] Knowledge entry · one', '# Read 2 of 3 · company · list', '1 shown · more available, repeat the same read with page next · absence unverified',
      'Names only.', '`Acme`', 'linked contact count 7', '> First line\n> second line', 'updated at Friday 2026-12-25 00:30 Vienna', 'future count 3', 'plain words']) expect(view).toContain(text)
    expect(view.split('2026-12-25 00:30')).toHaveLength(2)
    expect(wire).not.toMatch(/00000000-|"reads"|"records"|view.hash|aaaa|bindings|2026-12-24T/)
  })
})
