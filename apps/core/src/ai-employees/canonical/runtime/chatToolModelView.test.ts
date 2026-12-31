import { describe, expect, it } from 'vitest'
import { chatToolModelView, chatReadEvidence, chatReadResultHandle } from './chatToolModelView'
import { createCitationChoices } from '../session/knowledgeCitations'
import { readCoverageModelFact } from '../../../toolbroker/ReadCoverageModelView'
import { RECORD_CHANGE_REFERENCES_SCHEMA } from '../tools/executor/recordChangeReferences'
import { projectChatTurnModelMessages, type LoopState } from './loopPromptCompaction'
import { calendarCoverageReadsForFinalization, makeToolCallBatchMessage, makeToolResultBatchMessage } from './loopToolSupport'
import { createModelReferenceEgress, resolveModelReferences } from '../../../toolbroker/ModelReferenceBroker'
import { projectChatToolResultsForProvider } from './chatWireCuts'

it('keeps the current Broker read intact and catalogs the earlier read behind its stored handle', () => {
  const tool = 'workspace_read'
  const toolUseId = 'knowledge-search'
  const stepId = '00000000-0000-4000-8000-000000000057'
  const payload = { domain: 'knowledge', read_mode: 'search', query: 'TEST shelf label' }
  const coverage = { complete_for_request: true, has_more: false, negative_claims_allowed: false }
  const record = { ref: 'atomic_unit:00000000-0000-4000-8000-000000000042', content: 'TEST shelf label 7139' }
  const original = JSON.stringify({
    broker_run_id: 'broker-read',
    result: { status: 'success', records: [record], read_adapter_meta: { coverage }, coverage },
    paging_facts: { pages_read: 1, more_available: false, source_scope_incomplete: false },
    delivery_scope: { full_items: 1, short_only_items: 0, full_content_delivered: true },
    fresh_reexecution: { stored_result_reused: false },
    record_change_references: { schema: RECORD_CHANGE_REFERENCES_SCHEMA, bindings: [{
      id: stepId, canonical_ref: `chat_read_result_step:${stepId}`, kind: 'read_result', handle: 'record_read_result_1', paths: [''],
    }], omitted: 0 },
  })
  const handle = chatReadResultHandle(stepId, original)
  const issued = JSON.parse(chatToolModelView(tool, payload, original, true, { readHandle: handle }))
  expect(issued.projection).toMatchObject({ full_content_available: true, reopen: {
    tool, arguments: { domain: 'knowledge', read_mode: 'object', record_ref: 'record_read_result_1' },
  } })
  expect(issued.records).toEqual([record])

  const call = makeToolCallBatchMessage([{ id: toolUseId, name: tool, payload }])
  const result = makeToolResultBatchMessage([{ tool_use_id: toolUseId, tool, payload, result: original, status: 'success' }])
  const messages = [call, result]
  const state = {
    sourceType: 'chat', context: {}, run: { id: 'read-run' }, messages,
    messageCompactionMetadata: new WeakMap([
      [call, { provenance: 'structured_tool_call', source_run_ref: 'agent_session_run:read-run' }],
      [result, { provenance: 'structured_tool_result', source_run_ref: 'agent_session_run:read-run' }],
    ]),
  } as LoopState
  const handles = new Map([[toolUseId, { handle, result: original }]])
  const current = projectChatTurnModelMessages(state, handles)
  expect(current.map(message => message.content)).toEqual(projectChatTurnModelMessages(state, new Map()).map(message => message.content))
  expect(JSON.parse(current[1]!.content).tool_results[0].result).toBe(JSON.parse(result.content).tool_results[0].result)

  const earlier = projectChatTurnModelMessages({ ...state, run: { ...state.run, id: 'follow-up-run' } }, handles)
  expect(earlier.map(message => JSON.parse(message.content))).toMatchObject([
    { type: 'previous_read_catalog', reads: [{ record_count: 1, scope: { domain: 'knowledge', read_mode: 'search' },
      read_handle: handle, projection: { full_content_available: true, previous_turn_read: true } }] },
    { type: 'previous_read_catalog', reopen: { tool, arguments: { domain: 'knowledge', read_mode: 'object', record_ref: '<exact read_handle>' } } },
  ])
})

it('delivers the open-thread decoding header, source units and ordering through an issued read handle', () => {
  const payload = { domain: 'email', read_mode: 'list', answer_contract: 'list', participants: [{ name: 'TEST person', role: 'any' }] }
  const meta = {
    query_shape: 'email.participant_open_threads',
    predicate_facts: { executed: { unit: '12 threads from 45 examined messages',
      source_examined: 45, source_total: 45, stored_population_complete: true,
      record_columns: ['from_name', 'direction', 'open_is_open', 'open_kind', 'open_reason'],
      record_dictionaries: { from_name: ['TEST sender'], direction: ['inbound'],
        open_kind: ['invitation'], open_reason: ['Invitation without acceptance or decline'] },
      rank_group_legend: { 2: 'invitation' } } },
    limitations: ['Answer from the ranked list and state threads from examined messages.'],
    coverage: { complete_for_request: true, has_more: false, negative_claims_allowed: false },
    answerability: { negative_claims_allowed: false },
  }
  const records = [{ ref: 'email_message:test', subject: 'TEST invitation', rank_group: 2, values: [0, 0, true, 0, 0] }]
  const original = JSON.stringify({ status: 'success', records, read_adapter_meta: meta })
  const readHandle = chatReadResultHandle('00000000-0000-4000-8000-000000000001', original)
  const actual = JSON.parse(chatToolModelView('workspace_read', payload, original, true, { readHandle }))
  expect(actual.read_adapter_meta).toEqual(meta)
  expect(actual.records[0]).toMatchObject(records[0])
  expect(actual.coverage.negative_claims_allowed).toBe(false)
  expect(actual.projection.reopen.arguments.record_ref).toBe(readHandle)
  expect(original).toBe(JSON.stringify({ status: 'success', records, read_adapter_meta: meta }))
})

it('uses glossary keys for projected coverage counts without changing the receipt', () => {
  const payload = { domain: 'calendar', read_mode: 'range' }
  const body = { status: 'success', records: [], read_adapter_meta: { coverage: {
    complete_for_request: false, has_more: true, examined_count: 12, returned_count: 0, omitted_count: 12,
  } } }
  const original = JSON.stringify(body)
  const readHandle = chatReadResultHandle('00000000-0000-4000-8000-000000000001', original)
  const view = JSON.parse(chatToolModelView('workspace_read', payload, original, true, { readHandle }))
  expect(view.coverage).toMatchObject({ examined: 12, returned: 0, omitted: 12, has_more: true })
  expect(view.coverage).not.toHaveProperty('examined_count')
  expect(view.coverage).not.toHaveProperty('returned_count')
  expect(view.coverage).not.toHaveProperty('omitted_count')
  expect(view.coverage.guidance).toContain('weitere Seiten')
  expect(calendarCoverageReadsForFinalization({ anchor: { turn_id: 'turn', source_message_id: 'message' }, open: [], notified: [],
    coverage_reads: [{ identity: 'read', tool: 'workspace_read', request: payload, source: { domain: 'calendar' },
      coverage: view.coverage, answerability: null, read_adapter_meta: null }] })).toHaveLength(1)
  expect(JSON.stringify(body)).toBe(original)
})

it('projects data.query through the read view without changing its durable receipt', () => {
  const payload = { operation: 'data.query', entity: 'task' }
  const source = { status: 'partial', applied: { workspace: { domain: 'task', read_mode: 'recent_activity' } },
    records: [{ title: 'Real task' }, { title: 'TEST example' }],
    read_adapter_meta: { coverage: { examined_count: 2, returned_count: 2, omitted_count: 0, has_more: true } },
    coverage: { examined: 2, returned: 0, omitted: 0, has_more: true }, limitations: ['Partial page'], limitations_ref: 'limitations' }
  const original = JSON.stringify(source)
  const view = JSON.parse(chatToolModelView('execute', payload, original))
  expect(view.records).toEqual([{ title: 'Real task' }])
  expect(view.test_data.collapsed_count).toBe(1)
  expect(view.coverage).toMatchObject({ examined: 2, returned: 0, omitted: 0, has_more: true })
  expect(view).not.toHaveProperty('read_adapter_meta')
  expect(JSON.stringify(view)).not.toMatch(/examined_count|returned_count|omitted_count/)
  expect(JSON.stringify(source)).toBe(original)
  const fact = readCoverageModelFact({ tool: 'execute', request: payload, result: original, success: true })
  expect(fact.what_was_read.counts_and_pages.some(count => count.returned === 0)).toBe(true)
})

describe('issued chat transcript page continuation', () => {
  it.each(['v1.opaque-page-token.signature', '', null])('keeps further-page facts and hides the signed next-page value %s', token => {
    const payload = { domain: 'chat', read_mode: 'transcript', record_ref: 'chat_thread:test' }
    const body = { status: 'success', records: [{ ref: 'chat_message:test', content: 'Original text' }],
      read_adapter_meta: { coverage: { has_more: Boolean(token), complete_for_request: !token },
        continuation: { supported: Boolean(token), token } } }
    const original = JSON.stringify(body)
    const readHandle = chatReadResultHandle('00000000-0000-4000-8000-000000000001', original)
    const actual = JSON.parse(chatToolModelView('workspace_read', payload, original, true, { readHandle }))
    expect(actual.projection.shortened).toBe(true)
    expect(actual.projection.reopen.arguments.record_ref).toBe(readHandle)
    expect(actual.records[0].content).toBe('Original text')
    expect(actual.coverage.has_more).toBe(Boolean(token))
    if (token) expect(actual.continuation).toEqual({ supported: true })
    else expect(actual).not.toHaveProperty('continuation')
    expect(JSON.stringify(body)).toBe(original)
  })
})

describe('Chat tool model view step 1', () => {
  it('keeps business values, text, coverage and exact continuation while removing receipt duplication', () => {
    const payload = { capability_id: 'crm.deal.read', query: 'Muehlhof', filter: { name: 'Jörg', amount: '48372.19' } }
    const body = {
      records: [{ ref: 'pipedrive:deal:136', deal_id: 136, company_id: 700000042,
        invoice_number: 'AR-2026-0431', number: '00110', version: 2, hash: 'business-hash',
        text: 'Full source content: company_id 700000042, done=false; #M5 is literally quoted.',
        result: '{"trace_id":"source-field","value":17}', trace_id: 'business-trace' }],
      coverage: { complete_for_request: false, negative_claims_allowed: false, has_more: true },
      continuation: { token: 'exact-cursor', request: { after: 136 }, remaining: 19 },
      text_range: { start: 1, end: 12000, total: 447588 },
    }
    const original = JSON.stringify({ status: 'success', broker_run_id: 'broker-lookup',
      agent_session_id: 'session', agent_session_run_id: 'run', trace_id: 'transport-trace',
      runtime_timings: { await_ms: 100 }, request: payload, result: JSON.stringify(body) }, null, 2)
    const actual = JSON.parse(chatToolModelView('connected_system_read', payload, original))
    // The page position in the echoed request stays with the server, like the token.
    expect(actual.result).toEqual({ ...body, continuation: { request: {}, remaining: 19 } })
    expect(actual.request).toEqual({ same_as_tool_input: true })
    expect(actual.broker_run_id).toBe('broker-lookup')
    expect(actual).not.toHaveProperty('runtime_timings')
    expect(actual).not.toHaveProperty('trace_id')
    expect(Buffer.byteLength(JSON.stringify(JSON.stringify(actual)))).toBeLessThan(Buffer.byteLength(JSON.stringify(original)))
    expect(JSON.parse(original).result).toBe(JSON.stringify(body))
  })

  it('never projects machinery-looking fields of a bare business record or changes user/source strings', () => {
    const body = { status: 'success', result: '{"amount":123}', request: { name: 'Nora' }, trace_id: 'invoice-trace', runtime_timings: 'a field named by the user',
      records: [{ status: 'success', result: '{"amount":123}', request: { name: 'Nora' } }],
      content: 'A source says: negative_claims_allowed=false. https://rfc-editor.org/rfc/rfc9110#status.404' }
    expect(JSON.parse(chatToolModelView('workspace_read', { name: 'Nora' }, JSON.stringify(body, null, 2)))).toEqual(body)
  })

  it('keeps coverage-derived facts identical across nested result decoding', () => {
    const request = { domain: 'email', read_mode: 'list', query: 'Jörg', filters: { folder: 'inbox' } }
    const inner = { result: { records: [{ title: 'First' }],
      read_adapter_meta: { coverage: { complete_for_request: false, status: 'partial',
        negative_claims_allowed: false, returned_count: 1, total_count: 3, has_more: true, provider_page: 2,
        reason: 'more pages remain' } }, limitations: ['one page only'] } }
    const original = JSON.stringify({ status: 'success', provider: 'mail', result: JSON.stringify(inner),
      runtime_timings: { ms: 12 }, request }, null, 2)
    const make = (result: string) => readCoverageModelFact({ tool: 'workspace_read', request, result, success: true })
    expect(make(chatToolModelView('workspace_read', request, original))).toEqual(make(original))
  })

  it('requires the exact request before replacing an echo and keeps every differing selector', () => {
    const request = { query: 'Jörg', count: 20, scope: { mailbox: 'mine' } }
    const echo = { query: 'Jörg', count: 20, scope: { mailbox: 'someone-else' } }
    const original = JSON.stringify({ status: 'partial', request: echo, result: { rows: [], cursor: 'continue' } }, null, 2)
    expect(JSON.parse(chatToolModelView('workspace_read', request, original)).request).toEqual(echo)
  })

  it('preserves batch order and names each read by its own request', () => {
    const one = { domain: 'email', read_mode: 'list', query: 'Jörg' }
    const two = { domain: 'document', read_mode: 'list', query: 'Linz' }
    const unrelated = { domain: 'contact', name: 'Nora' }
    const leaves = [
      { status: 'success', payload: two, result: JSON.stringify({ records: ['doc-1', 'doc-2'], next_cursor: 'page2' }) },
      { status: 'error', payload: unrelated, result: 'not JSON', trace_id: 'unknown-leaf' },
      { status: 'success', payload: one, result: JSON.stringify({ records: ['mail-1'], negative_claims_allowed: false }) },
    ]
    const text = chatToolModelView('workspace_read', { reads: [one, two] }, JSON.stringify({ reads: leaves }, null, 2))
    // The order of the reads, each under its own request. What is no page of a reader stays as delivered.
    expect(text.match(/^# Read .*$/gm)).toEqual(['# Read 1 of 3 · document · list · `Linz`', '# Read 2 of 3 · contact · failed', '# Read 3 of 3 · email · list · `Jörg`'])
    for (const [index, part] of text.split(/^# Read /m).slice(1).entries())
      expect(part).toContain(['- doc-1\n\n- doc-2', 'not JSON', '- mail-1'][index])
  })

  it('preserves unsafe numeric literals verbatim rather than round them through JSON.parse', () => {
    for (const original of ['{ "deal_id":9007199254740993 }', '{"amount":0.123456789012345678901}', '{"value":1e1000}', '{"value":-0}']) {
      expect(chatToolModelView('workspace_read', {}, original)).toBe(original)
    }
    const original = JSON.stringify({ status: 'success', result: '{"deal_id":9007199254740993}' }, null, 2)
    expect(JSON.parse(chatToolModelView('workspace_read', {}, original)).result).toBe('{"deal_id":9007199254740993}')
  })

  it('does not change scalar source results or non-read business receipts', () => {
    const body = { status: 'success', trace_id: 'write-receipt', request: { content: 'written' }, result: '{"written":true}' }
    expect(JSON.parse(chatToolModelView('chat_message_create', { content: 'written' }, JSON.stringify(body, null, 2)))).toEqual(body)
    const source = { status: 'success', result: 'The full source paragraph.', request: {} }
    expect(JSON.parse(chatToolModelView('workspace_read', {}, JSON.stringify(source)))).toEqual(source)
  })

  it('retains special JSON property names without assigning object prototypes', () => {
    const original = '{ "status": "success", "broker_run_id": "receipt", "result": {}, "__proto__": {"source_fact": 17} }'
    const actual = JSON.parse(chatToolModelView('connected_system_read', {}, original))
    expect(Object.hasOwn(actual, '__proto__')).toBe(true)
    expect(actual['__proto__']).toEqual({ source_fact: 17 })
  })

  it('returns malformed and already-small carriers unchanged, never a content prefix', () => {
    for (const original of ['not JSON: all of the original text', '{"unfinished":', '{"value":1}', '"literal"']) {
      expect(chatToolModelView('workspace_read', {}, original)).toBe(original)
    }
    const content = 'x'.repeat(250000) + 'LAST SENTENCE'
    expect(JSON.parse(chatToolModelView('web_browse', {}, JSON.stringify({ content }, null, 2))).content).toBe(content)
  })

  it('uses the same read-only projection for an already-selected capability_use carrier', () => {
    const request = { capability_id: 'crm.deal.read' }
    const original = JSON.stringify({ status: 'success', capability_id: 'crm.deal.read', request, result: '{"records":[],"has_more":true}' }, null, 2)
    expect(JSON.parse(chatToolModelView('capability_use', { tool_name: 'connected_system_read', arguments: request }, original)).result)
      .toEqual({ records: [], has_more: true })
  })
})


describe('opaque authority-carrier byte preservation', () => {
  it.each(['get_my_capabilities', 'capability_use', 'task_create'])('does not compact the %s authority/result carrier', tool => {
    const original = JSON.stringify({ status: 'success', schema: 'authority', payload: { key: 'value' }, runtime_timings: { ms: 1 } }, null, 2)
    expect(chatToolModelView(tool, {}, original)).toBe(original)
  })
  it('does not alter a schema/error carrier or any reader result marked failed by the canonical executor', () => {
    const original = JSON.stringify({ error_code: 'SCHEMA_VALIDATION_FAILED', message: 'Correct fields' }, null, 2)
    expect(chatToolModelView('task_create', {}, original)).toBe(original)
    // A failed read is said in words. Nothing it carries is dropped, and it never looks like evidence.
    expect(chatToolModelView('workspace_read', {}, original)).toMatch(/^## Read failed · invalid arguments\nCorrect fields\nNext: [^\n]+\n\nFailed reads delivered no evidence\./)
    expect(chatToolModelView('workspace_read', {}, JSON.stringify({ unknown_failure: true }, null, 2), false)).toMatch(/^## Read failed · unknown reason\nunknown failure yes\n/)
  })
})


it('retains all original bytes when JSON object parsing would silently discard duplicate source keys', () => {
  const raw = "{\"status\": \"success\", \"broker_run_id\": \"read\", \"result\": \"{\\\"amount\\\":1,\\\"amount\\\":2}\"}"
  const actual = JSON.parse(chatToolModelView('connected_system_read', {}, raw))
  expect(actual.result).toBe('{"amount":1,"amount":2}')
})

describe('Vienna timestamps in workspace reads', () => {
  const winter = '2026-12-09T22:39:10Z'
  const summer = '2026-07-09T22:39:10.123456+00:00'
  const winterVienna = '09.12.2026 23:39:10 Vienna'
  const summerVienna = '10.07.2026 00:39:10.123456 Vienna'

  it('formats timestamps in a nested Chat transcript and preserves source text and non-instants', () => {
    const request = { domain: 'chat', read_mode: 'transcript' }
    const messages = [
      { created_at: winter, content: `The source says ${winter}.`, date: '2026-12-09', ref: 'chat_message:fixture' },
      { created_at: summer, content: winter, local_time: '2026-07-10T00:39:10+02:00' },
      { created_at: '2026-12-09T22:39Z', observed_at: '2026-02-30T00:00:00Z' },
    ]
    const body = { status: 'success', records: [{ messages }] }
    const original = JSON.stringify({ status: 'success', broker_run_id: 'read', result: body })
    const projected = chatToolModelView('workspace_read', request, original, true, { readHandle: 'no stored step' })
    expect(JSON.parse(projected).result.records[0].messages).toEqual([
      { ...messages[0], created_at: winterVienna },
      { ...messages[1], created_at: summerVienna },
      { ...messages[2], created_at: '09.12.2026 23:39 Vienna' },
    ])
    const text = chatToolModelView('workspace_read', request, original)
    for (const value of ['Wednesday 2026-12-09 23:39 Vienna', 'Friday 2026-07-10 00:39 Vienna', `The source says ${winter}.`, '2026-02-30T00:00:00Z']) expect(text).toContain(value)
  })

  it('puts the instants of every domain in a batch on one clock', () => {
    const background = { domain: 'my_background_work', read_mode: 'topics' }
    const state = { domain: 'current_state', read_mode: 'changes' }
    const knowledge = { domain: 'knowledge', read_mode: 'search' }
    const calendar = { domain: 'calendar', read_mode: 'list' }
    const payload = { reads: [calendar, knowledge, state, background] }
    const coverage = { complete_for_request: true, has_more: false }
    const assertion = { observed_at: winter, qualifiers: { fields: { occurred_at: summer } },
      statement: `Source mentioned ${winter}.` }
    const knowledgeResult = { status: 'success', records: [{ fetched_at: summer, assertion_json: JSON.stringify(assertion) }],
      read_adapter_meta: { coverage } }
    const reads = [
      { read_id: 'background', status: 'success', payload: background,
        result: JSON.stringify({ records: [{ last_seen_at: winter, reported_at: summer, history: [{ at: winter }] }] }) },
      { read_id: 'state', status: 'success', payload: state,
        result: { records: [{ created_at: winter, last_progress_at: summer }] } },
      { read_id: 'knowledge', status: 'success', payload: knowledge, result: knowledgeResult },
      { read_id: 'calendar', status: 'success', payload: calendar, result: { records: [{ start_at: winter }] } },
      { read_id: 'failed', status: 'error', payload: state, result: { at: winter } },
    ]
    const original = JSON.stringify({ reads })
    const leafBytes = JSON.stringify(reads[2])
    const stepId = '00000000-0000-4000-8000-000000000057'
    const handle = chatReadResultHandle(stepId, leafBytes)
    const text = chatToolModelView('workspace_read', payload, original, true, { readHandles: { knowledge: handle } })
    expect(text.match(/^# Read .*$/gm)).toHaveLength(5)
    // Every instant of every domain is on the one clock. The words of a source keep theirs.
    expect(text.match(/Wednesday 2026-12-09 23:39 Vienna/g)!.length).toBeGreaterThanOrEqual(5)
    expect(text).toContain('Friday 2026-07-10 00:39 Vienna')
    expect(text).toContain(`Source mentioned ${winter}.`)
    expect(text.replace(`Source mentioned ${winter}.`, '')).not.toMatch(/T\d\d:39:10/)
    expect(JSON.stringify(reads[2])).toBe(leafBytes)
    expect(JSON.parse(original).reads[2].result).toEqual(knowledgeResult)
  })
})

describe('mechanical read evidence', () => {
  const now = new Date('2026-10-25T12:00:00Z')
  it('keeps active separate from in-progress and never promotes page counts to totals', () => {
    const rows = Array.from({ length: 16 }, (_, index) => ({ status: index ? 'todo' : 'backlog', control_state: 'active' }))
    const result = JSON.stringify({ result: { records: rows } })
    const [fact] = chatReadEvidence('workspace_read', { domain: 'board', read_mode: 'query_page' }, result, true, now)
    expect(fact.status_counts).toEqual({ in_progress: 0, backlog: 1, todo: 15 })
    expect(fact.control_state_counts).toEqual({ active: 16 })
    expect(fact.status_counts_are_total).toBe(false)
    expect(JSON.parse(result).result.records).toEqual(rows)
  })
  it('puts original knowledge citations beside their specific record and marks literal past dates without inferring status', () => {
    const result = JSON.stringify({ result: { records: [{ ref: 'unit:one', source_index: [7],
      body_text: 'Vorstandssitzung 23.09.2026 | Deadline 30.09.2026; ungültig 31.02.2026' }],
      read_adapter_meta: { knowledge_citations: { sources: [
        { index: 7, source_ref: 'email_message:original', label: 'E-Mail · Planung · 11. September 2026' },
      ] } } } })
    const [fact] = chatReadEvidence('workspace_read', { domain: 'knowledge' }, result, true, now)
    expect(fact.records).toEqual([{ record_index: 0, ref: 'unit:one',
      source_citations: [{ ref: 'email_message:original', label: 'E-Mail · Planung · 11. September 2026' }],
      dated_evidence: ['2026-09-23', '2026-09-30'].map(date => ({ date,
        relation_to_today: 'vergangen', establishes_work_status: false })) }])
    expect(fact.today_vienna).toBe('2026-10-25')
    expect(chatReadEvidence('workspace_read', { domain: 'note' }, result, false, now)).toEqual([])
  })
  it('resolves Atomic window pointers to each claim’s original mail without borrowing neighbouring sources', () => {
    const body = { records: [
      { ref: 'atomic_unit:phone', assertion_json: '{"value":"0660 000 11 22"}', source_refs: ['S27', 'S27', 'missing'] },
      { ref: 'atomic_unit:question', assertion_json: '{"unit_type":"open_question"}', source_refs: ['S28'] },
      { ref: 'atomic_unit:uncited', source_refs: ['missing'] },
    ], read_adapter_meta: { atomic_window: { sources: {
      S27: { source_ref: 'email_message:signature', domain: 'email', subject: 'Domain HP', sent_at: '2026-10-25T23:30:00Z' },
      S28: { source_ref: 'chat_message:old-question', domain: 'chat', title: 'Mail-Tool-Frage' },
      S29: { source_ref: 'email_message:neighbour', domain: 'email', subject: 'Andere Aussage' },
    } } } }
    const result = JSON.stringify({ result: body })
    const [fact] = chatReadEvidence('workspace_read', { domain: 'knowledge' }, result, true, now)
    expect((fact.records as any[])[0].source_citations).toEqual([
      { ref: 'email_message:signature', label: expect.stringMatching(/^E-Mail · Domain HP · 26\. Oktober 2026.*00:30$/u) },
    ])
    expect((fact.records as any[])[1].source_citations).toEqual([
      { ref: 'chat_message:old-question', label: 'Chat · Mail-Tool-Frage' },
    ])
    expect((fact.records as any[])[2].source_citations).toEqual([])
    expect(JSON.parse(result).result).toEqual(body)
    const [otherDomain] = chatReadEvidence('workspace_read', { domain: 'note' }, result, true, now)
    expect((otherDomain.records as any[])[0].source_citations).toEqual([])
  })
})

describe('read evidence ambiguity and Vienna day', () => {
  it('does not assert zero in-progress when status is missing, and converts timestamp days to Vienna', () => {
    const [fact] = chatReadEvidence('workspace_read', { domain: 'task' }, JSON.stringify({ result: { records: [
      { due_date: '2026-10-24T23:30:00Z' },
    ] } }), true, new Date('2026-10-25T12:00:00Z'))
    expect(fact.status_counts).toEqual({})
    expect(fact.unknown_status_records).toBe(1)
    expect(fact.records).toEqual([{ record_index: 0, source_citations: [],
      dated_evidence: [{ date: '2026-10-25', relation_to_today: 'heute', establishes_work_status: false }] }])
  })
})

describe('canonical collapsed test tasks', () => {
  it('retains normal business values and existing cursor while excluding explicit test names from model records and evidence', () => {
    const payload = { domain: 'task', read_mode: 'open_enumeration' }
    const raw = JSON.stringify({ broker_run_id: 'native-broker', result: { status: 'partial',
      records: [{ ref: 'task:qa', title: 'Ver. D smoke: summarize latest emails', is_test:true, test_marker_reason:'reviewed registry candidate', status: 'review' },
        { ref: 'task:qa2', title: 'QA-WORK-1', is_test:true, test_marker_reason:'reviewed registry candidate', status: 'todo' },
        { ref: 'task:real', title: 'Smoke detector installation', status: 'todo', amount: '48372.19' }],
      read_adapter_meta: { coverage: { has_more: true }, continuation: { supported: true, token: 'exact-original-cursor' } },
    } })
    const text = chatToolModelView('workspace_read', payload, raw)
    for (const value of ['`Smoke detector installation`', 'amount 48372.19', 'status todo', 'more available, repeat the same read with page next', '2 test entries are not listed']) expect(text).toContain(value)
    expect(text).not.toMatch(/Ver\. D smoke|QA-WORK-1|exact-original-cursor/)
    const fact = JSON.stringify(chatReadEvidence('workspace_read', payload, raw))
    expect(fact).not.toContain('Ver. D smoke')
    expect(fact).not.toContain('QA-WORK-1')
    expect(fact).toContain('Smoke detector installation')
    expect(JSON.parse(raw).result.records).toHaveLength(3)
  })
})

describe('source-adjacent stored profile first view', () => {
  const request = { domain: 'knowledge', read_mode: 'object', object_type: 'contact', name: 'Person' }
  const claim = (ref: string, statement: string, source_index: number[]) => ({
    ref, section: 'current', statement, support_state: 'supported', source_index, unit_index: [0],
    observed_at: '2026-10-26T12:00:00Z',
  })
  function page(records: unknown[], supporting_records: unknown[] = []) {
    return { records, read_adapter_meta: {
      stored_profile: { projection: { projection_id: 'stored-profile', head_version: 3 }, state: 'current',
        summary: { statement: 'Gespeicherte Zusammenfassung ohne eigene Satzquellen.', unit_ids: ['u1'], supporting_records } },
      knowledge_citations: { sources: [
        { index: 7, source_ref: 'email_message:first', label: 'E-Mail · Erstes Projekt · 15. September 2026 18:01' },
        { index: 8, source_ref: 'chat_message:second', label: 'Chat · Zweites Projekt · 16. September 2026 09:20' },
      ], units: [{ index: 0, unit_id: 'u1' }] },
      continuation: { supported: true, token: 'original-authenticated-cursor' },
      coverage: { has_more: true, negative_claims_allowed: false },
    } }
  }
  const raw = (body: Record<string, unknown>) => JSON.stringify({ status: 'success', broker_run_id: 'original-receipt', result: body })
  // The structured form, as an earlier read keeps it.
  const view = (body: Record<string, unknown>, payload = request) => JSON.parse(chatToolModelView(
    'workspace_read', payload, raw(body), true, { readHandle: 'no stored step' })).result
  it('shows the summary, open work first and each claim with its own source as text', () => {
    const done = { ...claim('wiki_item:done', 'Delivered work.', [7]), work_state: 'completed', observed_at: '2026-11-06' }
    const open = { ...claim('wiki_item:open', 'Pending work.', [8]), work_state: 'pending', observed_at: '2026-11-01', contested: true, limitations: ['A caveat.'] }
    const body = page([done, open, claim('wiki_item:alone', 'Claim without a source.', [999])], [done])
    ;(body.read_adapter_meta as any).work_order = 'work_state_newest_first.v1'
    const text = chatToolModelView('workspace_read', request, raw(body), true, undefined, createCitationChoices().headings([]))
    const at = ['Gespeicherte Zusammenfassung', 'Pending work.', 'Delivered work.'].map(part => text.indexOf(part))
    expect(at.every(position => position >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(text.split('Delivered work.')).toHaveLength(2)
    const block = (title: string) => text.slice(text.indexOf(title)).split('\n\n')[0]
    expect(block('Pending work.')).toMatch(/contested yes[^]*A caveat\.[^]*Zweites Projekt/)
    expect(block('Delivered work.')).toContain('Erstes Projekt')
    expect(block('Claim without a source.')).not.toContain('Projekt')
    expect(text).not.toMatch(/original-authenticated-cursor|wiki_item:|"\w+":/)
  })

  it('5.62 keeps open-work rows newest first ahead of completed context and the recoverable summary', () => {
    const completed = { ...claim('wiki_item:completed', 'Delivered work.', [7]), work_state: 'completed', observed_at: '2026-11-06' }
    const pendingOld = { ...claim('wiki_item:old', 'Older pending work.', [8]), work_state: 'pending', observed_at: '2026-11-01' }
    const pendingNew = { ...claim('wiki_item:new', 'Newer pending work.', [7]), work_state: 'pending', observed_at: '2026-11-05' }
    const mixed = { ...claim('wiki_item:mixed', 'Delivery with separate recipient feedback.', [8]), work_state: 'mixed', observed_at: '2026-11-03' }
    const body = page([completed, pendingOld, mixed, pendingNew], [completed, pendingOld])
    ;(body.read_adapter_meta as any).work_order = 'work_state_newest_first.v1'
    const actual = view(body)
    const text = actual.profile_first.text
    expect(text.indexOf(pendingNew.statement)).toBeLessThan(text.indexOf(mixed.statement))
    expect(text.indexOf(mixed.statement)).toBeLessThan(text.indexOf(pendingOld.statement))
    expect(text.indexOf(pendingOld.statement)).toBeLessThan(text.indexOf(completed.statement))
    expect(text.indexOf(completed.statement)).toBeLessThan(text.indexOf(body.read_adapter_meta.stored_profile.summary.statement))
    expect(actual.records).toEqual(body.records)
    body.read_adapter_meta.stored_profile.summary.statement = 'S'.repeat(9_000) + 'SUMMARY END'
    const bounded = view(body)
    expect(bounded.profile_first.summary_included).toBe(false)
    expect(bounded.profile_first.remainder).toContain('vollständige gespeicherte Zusammenfassung')
    expect(bounded.read_adapter_meta.stored_profile.summary.statement).toBe(body.read_adapter_meta.stored_profile.summary.statement)
    delete (body.read_adapter_meta as any).work_order
    expect(view(body).profile_first.text.indexOf(body.records[0].statement)).toBeLessThan(view(body).profile_first.text.indexOf(pendingNew.statement))
  })

  // Only the observation time changes, from UTC to the user's zone.
  const inVienna = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll('2026-10-26T12:00:00Z', '26.10.2026 13:00:00 Vienna'))

  it('puts the exact summary and source-adjacent claims first without lending a neighbour’s citation', () => {
    const first = { ...claim('wiki_item:first', 'Erste belegte Aussage.', [7]), work_state: 'completed' }
    const second = { ...claim('wiki_item:second', 'Zweite belegte Aussage.', [8]), work_state: 'pending' }
    const unresolved = claim('wiki_item:unresolved', 'Aussage ohne aufgelöste Quelle.', [999])
    const body = page([first, second, unresolved], [first])
    const actual = view(body)
    expect(Object.keys(actual)[0]).toBe('profile_first')
    const prefix = actual.profile_first
    expect(prefix.text).toContain(body.read_adapter_meta.stored_profile.summary.statement)
    expect(prefix.text).toContain('Erste belegte Aussage.\nwork_state: completed\nQuelle: E-Mail · Erstes Projekt · 15. September 2026 18:01')
    expect(prefix.text).toContain('Zweite belegte Aussage.\nwork_state: pending\nQuelle: Chat · Zweites Projekt · 16. September 2026 09:20')
    expect(prefix.text.match(/Erste belegte Aussage\./gu)).toHaveLength(1)
    expect(prefix.text).not.toContain('Aussage ohne aufgelöste Quelle.')
    expect(prefix.text).not.toContain('26. Oktober 2026') // observed_at is not a source date
    expect(prefix).toMatchObject({ included_claims: 2, available_sourced_claims: 2, unresolved_source_claims: 1 })
    expect(prefix.summary_provenance).toContain('keine aufgelösten Satzquellen')
    expect(actual.records).toEqual(inVienna(body.records))
    expect(actual.read_adapter_meta).toEqual({ ...inVienna(body.read_adapter_meta), continuation: { supported: true } })
  })

  it('bounds only the complete first view and leaves oversized claims, caveats and the true continuation untouched', () => {
    const first = claim('wiki_item:small', 'Eine kurze belegte Aussage.', [7])
    const large = { ...claim('wiki_item:large', 'Ü'.repeat(9000) + 'VOLLSTÄNDIGES ENDE', [8]),
      limitations: ['Die vollständige Einschränkung bleibt erhalten.'], contested: true }
    const last = claim('wiki_item:last', 'Auch die letzte Zeile bleibt erreichbar.', [7])
    const body = page([first, large, last], [first, large])
    const actual = view(body)
    expect(JSON.stringify(actual.profile_first).length).toBeLessThanOrEqual(8000)
    expect(actual.profile_first).toMatchObject({ included_claims: 1, remaining_sourced_claims: 2 })
    expect(actual.profile_first.remainder).toContain('2 belegte Profilzeilen stehen außerhalb')
    expect(actual.profile_first.remainder).toContain('weiteren Quellseiten')
    expect(actual.records).toEqual(inVienna(body.records))
    expect(actual.read_adapter_meta).toEqual({ ...inVienna(body.read_adapter_meta), continuation: { supported: true } })
    expect(actual.read_adapter_meta.continuation).not.toHaveProperty('token')
    expect(JSON.stringify(actual)).toContain('VOLLSTÄNDIGES ENDE')
    expect(JSON.stringify(actual)).toContain('Auch die letzte Zeile bleibt erreichbar.')
  })

  it('retains an oversized summary intact and passes unsupported projections and fragment-only pages through', () => {
    const body = page([claim('wiki_item:first', 'Erste Aussage.', [7])])
    body.read_adapter_meta.stored_profile.summary.statement = 'Z'.repeat(10000) + 'ZUSAMMENFASSUNGSENDE'
    const actual = view(body)
    expect(JSON.stringify(actual.profile_first).length).toBeLessThanOrEqual(8000)
    expect(actual.profile_first.summary_included).toBe(false)
    expect(actual.profile_first.remainder).toContain('vollständige gespeicherte Zusammenfassung')
    expect(actual.read_adapter_meta).toEqual({ ...body.read_adapter_meta, continuation: { supported: true } })
    for (const unsupported of [
      { ...body, read_adapter_meta: { ...body.read_adapter_meta, stored_profile: { projection: null, summary: body.read_adapter_meta.stored_profile.summary } } },
      { ...body, read_adapter_meta: { ...body.read_adapter_meta, stored_profile: { projection: {}, summary_in: 'Original fragment cursor' } } },
      { records: [{ content_fragment: { text: 'Original content fragment' } }], read_adapter_meta: {} },
    ]) {
      const unchanged = view(unsupported)
      expect(unchanged).not.toHaveProperty('profile_first')
      expect(unchanged).toEqual({ ...unsupported, records: inVienna(unsupported.records), read_adapter_meta: { ...unsupported.read_adapter_meta, ...('continuation' in unsupported.read_adapter_meta ? { continuation: { supported: true } } : {}) } })
    }
  })
})

describe('asset text segment page pairing', () => {
  const request = { capability_id: 'sara.asset.text.read', entity: 'asset', mode: 'read' }
  const envelope = (text: string, access: Record<string, unknown>) => ({
    broker_run_id: 'read-run', capability: { id: 'sara.asset.text.read', version: '1.0.0' },
    runtime_timings: { elapsed_ms: 17 }, request,
    result: { status: 'partial', records: [{ ref: 'asset_version:fixture',
      text_exact: text, text_excerpt: text, access }],
      complete_for_request: false, limitations: ['More source text remains.'], source_refs: ['asset:fixture'] },
  })

  it('pairs clipped source text with its actual pages without changing exact text or continuation', () => {
    const page8 = 'Position 17: 0.00 EUR.\n'
    const page9 = 'Management is included. Valid for 14 days.'
    const text = page8 + page9
    const access = { range_start: 100, range_end: 100 + text.length, has_more: true,
      next_cursor: 'exact-cursor', content_hash: 'unchanged-source-hash', source_segments: [
        { char_start: 80, char_end: 100 + page8.length, page_number: 8 },
        { char_start: 100 + page8.length, char_end: 140 + text.length, page_number: 9 },
      ] }
    const source = JSON.stringify(envelope(text, access))
    const view = JSON.parse(chatToolModelView('connected_system_read', request, source))
    expect(view.result.records[0]).toEqual({ ref: 'asset_version:fixture', text_exact: text,
      text_excerpt: '[Page 8]\n' + page8 + '\n[Page 9]\n' + page9, access: { range_start: access.range_start, range_end: access.range_end, has_more: true, source_segments: access.source_segments } })
    expect(view.result.complete_for_request).toBe(false)
    expect(view.result.limitations).toEqual(['More source text remains.'])
    expect(view).not.toHaveProperty('runtime_timings')
    expect(JSON.parse(source).result.records[0].text_excerpt).toBe(text)
    expect(chatToolModelView('connected_system_read', request, JSON.stringify(view))).toBe(JSON.stringify(view))
  })

  it('keeps unmapped text explicitly unknown and never invents a page', () => {
    const access = { range_start: 0, range_end: 6, source_segments: [
      { char_start: 2, char_end: 4, page_number: 9 },
      { char_start: 4, char_end: 6, page_number: null },
    ] }
    const view = JSON.parse(chatToolModelView('connected_system_read', request, JSON.stringify(envelope('abcdef', access))))
    expect(view.result.records[0].text_excerpt).toBe('[Page unknown]\nab\n[Page 9]\ncd\n[Page unknown]\nef')
    expect(view.result.records[0].text_exact).toBe('abcdef')
    for (const segments of [[], [{ char_start: 0, char_end: 6, page_number: 1 },
      { char_start: 3, char_end: 6, page_number: 2 }]]) {
      const unknown = JSON.parse(chatToolModelView('connected_system_read', request,
        JSON.stringify(envelope('abcdef', { ...access, source_segments: segments }))))
      expect(unknown.result.records[0].text_excerpt).toBe('[Page unknown]\nabcdef')
    }
  })

  it('does not label a different capability or an unbound source object', () => {
    const value = envelope('source text', { range_start: 0, range_end: 11,
      source_segments: [{ char_start: 0, char_end: 11, page_number: 9 }] })
    const other = { ...value, capability: { id: 'other.asset.read', version: '1.0.0' } }
    const result = JSON.parse(chatToolModelView('connected_system_read', request, JSON.stringify(other)))
    expect(result.result.records[0].text_excerpt).toBe('source text')
    expect(chatToolModelView('workspace_read', request, JSON.stringify(value.result))).not.toContain('[Page 9]')
  })
})

describe('native document segment page pairing', () => {
  const request = { domain: 'document', read_mode: 'detail', record_ref: 'asset:fixture' }
  const native = (text: string, range: Record<string, unknown>, segments?: unknown[]) => ({
    status: 'success', records: [{ ref: 'asset:fixture', model_ref: 'datei_1', title: 'Example PDF',
      mime: 'application/pdf', extracted_text: text, extracted_text_version_id: 'version-pin',
      extracted_text_content_hash: 'source-hash', extracted_text_coverage_status: 'complete',
      extracted_text_range: range, ...(segments ? { source_segments: segments } : {}) }],
    read_adapter_meta: { coverage: { status: 'partial', complete_for_request: false, has_more: true },
      continuation: { supported: true, model_cursor: 'dateiseite_2' } },
  })

  it('converts only the native one-based start and pairs clipped text with the authoritative map', () => {
    const page8 = 'Position 17: 0.00 EUR.\n'
    const page9 = 'Management is included. Valid for 14 days.'
    const text = page8 + page9
    const range = { start: 101, end: 100 + text.length, total_characters: 1000, has_more: true }
    const body = native(text, range, [
      { char_start: 80, char_end: 100 + page8.length, page_number: 8 },
      { char_start: 100 + page8.length, char_end: 140 + text.length, page_number: 9 },
    ])
    const source = JSON.stringify(body)
    const shown = chatToolModelView('workspace_read', request, source)
    for (const value of ['`Example PDF`', 'datei_1', '> [Page 8]\n> Position 17: 0.00 EUR.', '> [Page 9]\n> ' + page9, 'repeat the same read with page next']) expect(shown).toContain(value)
    expect(shown).not.toMatch(/dateiseite_2|version-pin|source-hash/)
    expect(JSON.parse(source).records[0]).toMatchObject({ extracted_text: text,
      extracted_text_range: range, extracted_text_version_id: 'version-pin', extracted_text_content_hash: 'source-hash' })
    expect(chatToolModelView('workspace_read', request, shown)).toBe(shown)
  })

  it('speaks of no pages for a table or a text document, which has none', () => {
    const body = native('Frist 11. Juni 2027', { start: 1, end: 19, total_characters: 19, has_more: false })
    const row = { ...body.records[0], title: 'Protokoll.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      page_fact_index: { shown: 1, of: 1, range_start: 0, range_end: 19, pages: [{ page_number: null, amounts: [], dates: ['11. Juni 2027'], positions: [] }] } }
    const shown = chatToolModelView('workspace_read', request, JSON.stringify({ ...body, records: [row] }))
    expect(shown).toContain('> Frist 11. Juni 2027')
    expect(shown).not.toMatch(/Page unknown|Page fact index|Name the page/)
  })

  it('marks a missing native map unknown without changing enumeration or source text', () => {
    const body = native('Complete source text', { start: 1, end: 20, total_characters: 20, has_more: false })
    const source = JSON.stringify(body)
    expect(chatToolModelView('workspace_read', request, source)).toContain('> [Page unknown]\n> Complete source text')
    expect(chatToolModelView('workspace_read', { ...request, read_mode: 'enumeration' }, source)).toContain('Text\n> Complete source text')
    expect(body.records[0].extracted_text).toBe('Complete source text')
  })
})

describe('page fact index model display', () => {
  const text = '69.600 EUR; 83.520 EUR; 29.08.2026; Position 17.'
  const index = {
    scope: 'returned_text_range', range_start: 100, range_end: 100 + text.length,
    formats: 'Currency-marked amounts, numeric dates and numbered positions only.',
    shown: 4, of: 5, truncated: true,
    notice: 'shown 4 of 5 unique literal/type/page facts; full literals remain in the returned text.',
    pages: [
      { page_number: 9, amounts: ['69.600 EUR'], dates: ['29.08.2026'], positions: ['17'] },
      { page_number: null, amounts: ['83.520 EUR'], dates: [], positions: [] },
    ],
  }
  const display = { ...index,
    notice: index.notice + ' ' + "Cite the supplying page for every amount, including rates in headings, and for every input in a calculation. Label derived numbers as calculated from the actual supplying pages, in the reply language. Use this index for recognized facts and the page-labelled source text for other inputs.",
    pages: [
      { Page: 'Page 9', Amounts: ['69.600 EUR'], Dates: ['29.08.2026'], Positions: ['17'] },
      { Page: 'Page unknown', Amounts: ['83.520 EUR'], Dates: [], Positions: [] },
    ] }
  const segments = [{ char_start: 100, char_end: 100 + text.length, page_number: 9 }]

  it('shows the asset index beside the excerpt without changing source facts, access or receipts', () => {
    const request = { capability_id: 'sara.asset.text.read', entity: 'asset', mode: 'read' }
    const access = { range_start: 100, range_end: 100 + text.length, has_more: true,
      next_cursor: 'exact-cursor', content_hash: 'source-hash', source_segments: segments,
      page_fact_index: index }
    const source = { broker_run_id: 'read-run', capability: { id: 'sara.asset.text.read', version: '1.0.0' },
      runtime_timings: { elapsed_ms: 7 }, request,
      result: { status: 'partial', complete_for_request: false, limitations: ['More source text remains.'],
        records: [{ ref: 'asset_version:fixture', text_exact: text, text_excerpt: text, access }] } }
    const original = JSON.stringify(source)
    const wire = chatToolModelView('connected_system_read', request, original)
    const view = JSON.parse(wire), row = view.result.records[0]
    expect(row['Page fact index']).toEqual(display)
    expect(Object.keys(row).indexOf('Page fact index') + 1).toBe(Object.keys(row).indexOf('text_excerpt'))
    expect(row.text_excerpt).toBe('[Page 9]\n' + text)
    expect(row.text_exact).toBe(text)
    const { next_cursor: _privateCursor, content_hash: _privateHash, ...publicAccess } = access
    expect(row.access).toEqual(publicAccess)
    expect(view.result.complete_for_request).toBe(false)
    expect(view.result.limitations).toEqual(source.result.limitations)
    expect(view).not.toHaveProperty('runtime_timings')
    expect(JSON.stringify(source)).toBe(original)
    expect(chatToolModelView('connected_system_read', request, wire)).toBe(wire)
    const noIndex = JSON.parse(original)
    delete noIndex.result.records[0].access.page_fact_index
    expect(JSON.parse(chatToolModelView('connected_system_read', request, JSON.stringify(noIndex)))
      .result.records[0]).not.toHaveProperty('Page fact index')
  })

  it('shows the native exact-detail index before full content and preserves coverage and continuation', () => {
    const request = { domain: 'document', read_mode: 'detail', record_ref: 'asset:fixture' }
    const source = { status: 'success', records: [{ ref: 'asset:fixture', model_ref: 'datei_1', title: 'Example PDF',
      mime: 'application/pdf', extracted_text: text, extracted_text_version_id: 'version-pin',
      extracted_text_content_hash: 'source-hash', extracted_text_coverage_status: 'complete',
      extracted_text_range: { start: 101, end: 100 + text.length, total_characters: 1000, has_more: true },
      source_segments: segments, page_fact_index: index }],
      read_adapter_meta: { coverage: { status: 'partial', complete_for_request: false, has_more: true },
        continuation: { supported: true, model_cursor: 'dateiseite_2' } } }
    const original = JSON.stringify(source)
    const wire = chatToolModelView('workspace_read', request, original)
    for (const value of ['Page fact index: 4 of 5 amounts, dates and numbered positions', 'more exist in the text', '- Page 9 · Amounts 69.600 EUR', '- Page unknown · Amounts 83.520 EUR', '> [Page 9]\n> ' + text, 'The text goes on,',
      'repeat the same read with page next']) expect(wire).toContain(value)
    expect(wire.indexOf('Page fact index')).toBeLessThan(wire.indexOf('> [Page 9]'))
    expect(wire).not.toContain('dateiseite_2')
    expect(JSON.stringify(source)).toBe(original)
    const list = chatToolModelView('workspace_read', { ...request, read_mode: 'enumeration' }, original)
    expect(list).not.toContain('Page fact index')
    expect(list).toContain('> ' + text)
  })
})


it('issues document reply links with handles so the model never transcribes a UUID destination', () => {
  const asset = '7549139b-3e0d-4266-91ba-d63d94e42ba1'
  const source = { status: 'success', records: [{ ref: `asset:${asset}`, model_ref: 'datei_4',
    model_href: `/dam?asset=${asset}`, title: 'File.pdf', mime: 'application/pdf' }],
    read_adapter_meta: { coverage: { complete_for_request: true, has_more: false } } }
  const text = chatToolModelView('workspace_read', { domain: 'document', read_mode: 'list' }, JSON.stringify(source))
  expect(text).toContain('Link for the answer: [File.pdf](datei_4)')
  expect(text).not.toContain(asset)
  expect(source.records[0].model_href).toBe(`/dam?asset=${asset}`)
})


it('uses handles in the measured data.query fragment carrier while preserving exact source bytes', () => {
  const asset = '7549139b-3e0d-4266-91ba-d63d94e42ba1'
  const sourceText = '{"source": "unchanged original UUID text"}'
  const row = { ref: `asset:${asset}`, model_ref: 'datei_4', model_href: `/dam?asset=${asset}` }
  const body = { status: 'unknown', requested: { entity: 'document' }, records: [],
    fragments: [{ source_context: { records: [row] }, content_fragment: { text: sourceText },
      model_documents: [{ ...row, title: 'File.pdf' }] }], coverage: { has_more: true } }
  const original = JSON.stringify(body)
  const choices = createCitationChoices()
  const view = chatToolModelView('workspace_read', { domain: 'document', operation: 'data.query' }, original, true, undefined, choices.headings([]))
  expect(view).toContain('content fragment (text `' + sourceText + '`)')
  expect(view).toContain('- Asset 1 · title File.pdf')
  expect(choices.resolve({ domain: 'document', record_ref: 'Asset 1' })).toEqual({ domain: 'document', record_ref: row.ref })
  expect(view).toContain('more available, repeat the same read with page next')
  expect(view).not.toContain('/dam?asset=')
  expect(view).not.toContain(asset)
  expect(JSON.stringify(body)).toBe(original)
})

it('keeps limited-mail numeric scope through the issued projection instead of the old absence flag', () => {
  const request = { domain: 'email', entity: 'email', filter: [{ field: 'text', comparison: 'text', value: 'Schallmoser' }] }
  const body = { status: 'complete', records: [], read_adapter_meta: { query_shape: 'email.text_search',
    coverage: { status: 'complete', complete_for_request: true, predicate_exhausted: true,
      has_more: false, examined_count: 42, returned_count: 0, negative_claims_allowed: true },
    predicate_facts: { executed: { text_search: { examined_count: 42, matched_count: 0, import_window: [
      { provider: 'imap', from: '2026-04-26T23:56:32.000Z', to: '2026-11-09T17:04:58.000Z', count: 42 },
    ] } } },
  } }
  const original = JSON.stringify(body), readHandle = chatReadResultHandle('00000000-0000-4000-8000-000000000001', original)
  // A data.query is never replaced later, so its first view is the one that has to name the period.
  const query = { ...request, operation: 'data.query' }
  expect(chatToolModelView('workspace_read', query, original)).toContain('Searched 42 imported mails: imap 2026-04-26 to 2026-11-09 (42).')
  expect(JSON.parse(chatToolModelView('workspace_read', query, original, true, { readHandle }))).not.toHaveProperty('projection')
  const projected = JSON.parse(chatToolModelView('workspace_read', request, original, true, { readHandle }))
  expect(projected.coverage.negative_claims_allowed).toBe(false)
  expect(projected.coverage.mail_index).toMatchObject({ matched_count: 0, examined: 42, global_absence_proven: false })
  expect(projected.coverage.guidance).toContain('2026-04-26')
  expect(projected.coverage.guidance).toContain('Servergesamtzahlen wurden nicht mitgeliefert')
  expect(projected.projection.reopen.arguments.record_ref).toBe(readHandle)
  expect(JSON.stringify(body)).toBe(original)
})

it('augments legacy zero-mail envelopes without dropping their extra receipt or business fields', () => {
  const payload = { domain: 'email', entity: 'email', filter: [{ field: 'text', comparison: 'text', value: 'Schallmoser' }] }
  const body = { status: 'complete', records: [], omitted_count: 42, requested: { count: 25 },
    receipt: { original_business_receipt: 'unchanged' }, limitations: ['original scope note'],
    coverage: { status: 'complete', complete_for_request: true, has_more: false, negative_claims_allowed: true, absence_proven: true },
    read_adapter_meta: { query_shape: 'email.text_search', coverage: { complete_for_request: true,
      predicate_exhausted: true, has_more: false, examined_count: 42, returned_count: 0, negative_claims_allowed: true },
      predicate_facts: { executed: { text_search: { examined_count: 42, matched_count: 0,
        import_window: [{ provider: 'imap', count: 42, from: '2026-04-26T23:56:32.000Z', to: '2026-11-09T17:04:58.000Z' }] } } },
    } }
  const before = JSON.stringify(body), handle = chatReadResultHandle('00000000-0000-4000-8000-000000000001', before)
  const view = JSON.parse(chatToolModelView('workspace_read', payload, before, true, { readHandle: handle }))
  expect(view.receipt).toEqual(body.receipt)
  expect(view.requested).toEqual(body.requested)
  expect(view.limitations).toEqual(body.limitations)
  expect(view.coverage).toMatchObject({ negative_claims_allowed: false, absence_proven: false,
    mail_index: { matched_count: 0, examined: 42 } })
  expect(view.read_adapter_meta.coverage.negative_claims_allowed).toBe(false)
  expect(view.coverage.guidance).toContain('Servergesamtzahlen wurden nicht mitgeliefert')
  expect(JSON.stringify(body)).toBe(before)
})


describe('exact registry test carriers',()=>{
  it('collapses a marked board descriptor without hiding a same-named ordinary board',()=>{
    const source={broker_run_id:'registry-case',result:{status:'success',records:[{ref:'board:marked',title:'Angebot',is_test:true,test_marker_reason:'review'},
      {ref:'board:ordinary',title:'Angebot',is_test:false}],read_adapter_meta:{coverage:{has_more:false}}}}
    const text=chatToolModelView('workspace_read',{domain:'board',read_mode:'list'},JSON.stringify(source))
    expect(text.match(/^### /gm)).toHaveLength(1)
    expect(text).toContain('1 test entries are not listed: board:marked.')
    expect(source.result.records).toHaveLength(2)
  })
  it('groups an ordinary-named registry document but permits its exact detail read',()=>{
    const source={broker_run_id:'registry-case',result:{status:'success',records:[{ref:'asset:marked',model_ref:'datei_1',title:'Angebot',is_test:true,test_marker_reason:'review'},
      {ref:'asset:ordinary',model_ref:'datei_2',title:'Angebot',is_test:false}],read_adapter_meta:{coverage:{has_more:false,complete_for_request:true}}}}
    const text=chatToolModelView('workspace_read',{domain:'document',read_mode:'list'},JSON.stringify(source))
    expect(text.match(/^### /gm)).toHaveLength(1)
    expect(text).toContain('1 test files are not listed: datei_1.')
    const detail=chatToolModelView('workspace_read',{domain:'document',read_mode:'detail',record_ref:'asset:marked'},JSON.stringify({...source,result:{...source.result,records:[source.result.records[0]]}}))
    expect(detail.match(/^### /gm)).toHaveLength(1)
  })
})


describe('provider result receipts', () => {
  const carrier = (result: unknown) => ({
    role: 'user' as const,
    content: JSON.stringify({ type: 'tool_result', tool: 'connected_system_read',
      tool_use_id: 'read-one', status: 'success', result: JSON.stringify(result) }),
    __sara_server_envelope_view: { provenance: 'structured_tool_result', view_hash: 'test-receipt' },
  })

  it('displays the capability and source names while keeping the existing broker follow-up selectors', () => {
    const sessionId = '00000000-0000-4000-8000-000000000057'
    const ref = 'email_message:00000000-0000-4000-8000-000000000042'
    const hash = 'a'.repeat(64)
    const source = { ref, title: 'TEST 5.73 correspondence', evidence_note: 'customer evidence' }
    const original = {
      broker_run_id: '00000000-0000-4000-8000-000000000101',
      trace_id: 'internal trace',
      tool_broker_session_id: sessionId,
      capability: { id: 'sara.email.retrieval', version: '2', adapter_id: 'adapter-internal', adapter_version: '1' },
      result: { records: [source], coverage: { has_more: true }, repeated: {
        type: 'wire_field_reference', same_as: { tool_use_id: 'read-before', path: '$.records' },
        content_hash: hash, full_text_retained: true,
      } },
    }
    const message = carrier(original)
    const scope = { tenantId: 'tenant', actorId: 'owner', sessionId: 'chat', runId: 'run', turnId: 'turn' }
    const state = {}
    const wire = createModelReferenceEgress(state, scope).text(projectChatToolResultsForProvider(message).content)
    const result = JSON.parse(JSON.parse(wire).result)
    expect(result.capability).toEqual({ name: 'sara.email.retrieval', version: '2' })
    expect(result.result.records[0]).toMatchObject({ title: source.title, evidence_note: source.evidence_note })
    expect(result.result.coverage.has_more).toBe(true)
    expect(result.result.repeated).toMatchObject({ type: 'wire_field_reference',
      same_as: { path: '$.records' }, full_text_retained: true })
    expect(result.result.repeated).not.toHaveProperty('content_hash')
    expect(result).not.toHaveProperty('trace_id')
    expect(wire).not.toContain('adapter-internal')
    expect(wire).not.toContain(hash)
    expect(resolveModelReferences({ session_id: result.tool_broker_session_id, record_ref: result.result.records[0].ref },
      state, scope)).toEqual({ session_id: sessionId, record_ref: ref })
    expect(JSON.parse(JSON.parse(message.content).result)).toEqual(original)
    const untrusted = { role: message.role, content: message.content }
    expect(projectChatToolResultsForProvider(untrusted)).toBe(untrusted)
  })

  it('retains the bytes, fields omitted and retry guidance from an existing partial result', () => {
    const original = { schema: 'canonical_agent_tool_result_partial.v1', status: 'partial',
      coverage: { has_more: true }, guidance: 'Continue the same read',
      truncation: { reason: 'max_result_bytes_exceeded', original_result_bytes: 90_000,
        original_result_sha256: 'b'.repeat(64), top_level_fields: ['records', 'coverage'] } }
    const message = carrier(original)
    const wire = projectChatToolResultsForProvider(message)
    expect(JSON.parse(JSON.parse(wire.content).result)).toEqual({ ...original, truncation: {
      reason: original.truncation.reason, original_result_bytes: 90_000, top_level_fields: ['records', 'coverage'],
    } })
    expect(JSON.parse(JSON.parse(message.content).result)).toEqual(original)
  })
})

it('retains each selected contract when the two-rail directory refreshes, only in its own run', () => {
  const kinds = ['capability_schemas', 'selected_tool_contract', 'selected_tool_contract', 'capability_schemas']
  const messages = kinds.map((kind, index) => ({
    role: 'user' as const,
    content: `[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=${kind}; not a human message]\n${index}`,
  }))
  const state = {
    sourceType: 'chat', context: {}, run: { id: 'selection' }, messages,
    messageCompactionMetadata: new WeakMap(messages.map((message, index) => [message, {
      provenance: 'runtime_context', source_origin: 'runtime_transcript',
      source_run_ref: 'agent_session_run:selection', source_identity: 'chat_turn_context:selection:' + kinds[index],
    }] as const)),
  } as LoopState
  expect(projectChatTurnModelMessages(state, new Map())).toEqual(messages.slice(1).map(message => ({
    ...message,
    __sara_server_envelope_view: expect.objectContaining({
      provenance: 'runtime_context', replacements: [], source_fingerprint: expect.any(String), view_hash: expect.any(String),
    }),
  })))
  expect(projectChatTurnModelMessages({ ...state, run: { ...state.run, id: 'later' } }, new Map())).toEqual([])
})

it('projects the curated current_state.changes_digest metadata with its records', () => {
  const payload = { domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'list',
    date_range: { from: '2026-12-14T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z' },
    stores: ['knowledge', 'development'], count: 3 }
  const meta = {
    query_shape: 'current_state.changes_digest',
    limitations: ['Ledger noise stays out of product/knowledge changes.'],
    continue: { domain: 'current_state', read_mode: 'changes_digest', page: 'next' },
    stores: { knowledge: { candidate_count: 4576 }, development: { candidate_count: 4221 } },
    digest: { view: 'whats_new', totals: { candidates: 8797, noise: 4 }, noise: { stoerung: 1 },
      raw_stream: { domain: 'current_state', read_mode: 'changes' } },
    coverage: { complete_for_request: false, has_more: true, examined_count: 8, returned_count: 1,
      negative_claims_allowed: false },
    continuation: { supported: true, token: 'v1.digest' },
  }
  const records = [{ store: 'knowledge', category: 'knowledge', category_group: 'product_knowledge',
    source: { status: 'linked', read: { domain: 'knowledge', read_mode: 'detail', record_ref: 'atomic_unit:one' } },
    read: { domain: 'knowledge', read_mode: 'detail', record_ref: 'atomic_unit:one', answer_contract: 'fact' } }]
  const original = JSON.stringify({ status: 'success', records, read_adapter_meta: meta })
  const readHandle = chatReadResultHandle('00000000-0000-4000-8000-000000000001', original)
  const view = JSON.parse(chatToolModelView('workspace_read', payload, original, true, { readHandle }))
  expect(view.digest).toEqual(meta.digest)
  expect(view.stores).toEqual(meta.stores)
  expect(view.continue).toEqual(meta.continue)
  expect(view.limitations).toEqual(meta.limitations)
  expect(view.records).toEqual(records)
  expect(original).toBe(JSON.stringify({ status: 'success', records, read_adapter_meta: meta }))
})
