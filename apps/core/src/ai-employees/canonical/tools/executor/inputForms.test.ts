import { describe, expect, it, vi } from 'vitest'
import { normalizeToolArguments, normalizationRepairSnapshot } from '../../../../ai-runtime/tools/ToolCallNormalizer'
import { requireCodeModeSafetyArguments } from '../../sdk/sdkSurface'
import { dataQuerySchema, requestUserApprovalSchema, workspaceReadSingleSchema } from '../schemas'
import { createRecordHandles } from '../../session/recordHandles'
import { prepareWorkspaceDataQuery, workspaceDataQueryResult } from './dataQueryTools'
import { executeCanonicalAgentTool } from './index'
import type { CanonicalAgentExecutorInput, Db } from './shared'

describe('tool input forms at admission', () => {
  const mail = { domain: 'email', read_mode: 'list', answer_contract: 'list', include_latest_body: true }
  const task = 'task:12345678-0000-4000-8000-000000000001'
  it('records the exact read before and after each lossless correction', () => {
    const calendar = { domain: 'calendar', read_mode: 'range', answer_contract: 'list',
      time_range: { start: '2026-03-03T00:00:00Z', end: '2026-03-04T00:00:00Z' } }
    const detail = { domain: 'task', read_mode: 'detail', answer_contract: 'fact' }
    const help = { domain: 'product_help', read_mode: 'search', answer_contract: 'list', locale: 'en', question: 'Tasks' }
    const knowledge = { domain: 'knowledge', read_mode: 'search', answer_contract: 'fact' }
    const transcript = { domain: 'chat', read_mode: 'transcript', answer_contract: 'fact', record_ref: 'Chat 2026-03-03 14:30:01 Vienna' }
    for (const [before, after] of [
      [{ ...calendar, filters: { query: 'Ship', include_hidden: false } }, { ...calendar, query: 'Ship', filters: { include_hidden: false } }],
      [{ ...knowledge, query: 'Ship' }, { ...knowledge, question: 'Ship' }],
      [{ ...detail, record_ref: 'task:' + task }, { ...detail, record_ref: task }],
      [{ ...transcript, include_archived: true }, transcript],
      [help, { ...help, query: help.question }],
    ]) {
      const repairs: Array<{ kind: string; detail: string }> = []
      const result = normalizeToolArguments('workspace_read', before, workspaceReadSingleSchema, repairs)
      expect(result).toEqual(after)
      expect(normalizationRepairSnapshot(repairs[0]!)).toMatchObject({ before, after })
    }
    for (const input of [{ ...calendar, query: 'A', filters: { query: 'B' } }, { ...transcript, include_archived: false },
      { ...knowledge, query: 'A', question: 'B' }, { ...detail, record_ref: 'note:' + task }])
      expect(normalizeToolArguments('workspace_read', input, workspaceReadSingleSchema)).toEqual(input)
  })

  it('keeps sender lists, search disclosures, count and document projections and rejects unrelated fields in the SDK', () => {
    for (const selector of [{ ...mail, participants: [{ role: 'sender', name: 'Alex' }] },
      { ...mail, topic_terms: ['invoice'], answer_contract: 'research' }])
      expect(workspaceReadSingleSchema.safeParse(selector).success).toBe(true)
    const query = (args: object) => requireCodeModeSafetyArguments('data.query', args, true, ['workspace_read'])
    for (const input of [{ entity: 'task', select: 'count' }, { entity: 'document', select: ['title'] },
      { entity: 'task', select: ['title'] }, { entity: 'chat', filter: [{ field: 'conversation_id', comparison: 'eq', value: '[1]' }] }])
      expect(query(input)).toEqual(input)
    for (const input of [{ entity: 'document', select: ['private'] },
      ...['role', 'speaker', 'invented', 'message_at', 'created_at', 'updated_at'].map(field =>
        ({ entity: 'chat', filter: [{ field, comparison: 'text', value: 'x' }] }))]) {
      const result = dataQuerySchema.safeParse(input)
      if (result.success) throw new Error('Unsupported filter accepted')
      const example = result.error.issues[0]!.message.match(/\{"entity".*\}/)![0]
      expect(query(JSON.parse(example))).toEqual(JSON.parse(example))
      expect(() => query(input)).toThrow(expect.objectContaining({ correction: expect.stringContaining(example) }))
    }
  })

  it('applies titles before paging, names the actual text search, and keeps full rows outside documents', () => {
    const input = { operation: 'data.query', domain: 'chat', entity: 'chat', select: ['title'], filter: [
      { field: 'title', comparison: 'text', value: '100%' }, { field: 'first_message', comparison: 'text', value: 'start' },
      { field: 'updated_at', comparison: 'gte', value: '2026-03-01' }] }
    const prepared = prepareWorkspaceDataQuery(input, { tenantId: 'offline', userId: 'owner' })
    expect(prepared.workspace).toMatchObject({ read_mode: 'topic_search', question: 'start', title: '100%', date_range: { from: '2026-02-28T23:00:00.000Z' } })
    const records = [{ title: '100%', message_count: 7 }]
    const result = workspaceDataQueryResult(prepared, { records, read_adapter_meta: { coverage: {}, continuation: {}, limitations: [] } })
    expect(result.records).toEqual(records)
    expect(result.requested.filter).toEqual(input.filter)
    expect(result.applied).not.toHaveProperty('select')
    for (const note of ['first_message', 'updated_at', 'full authorized rows']) expect(result.limitations.join(' ')).toContain(note)
  })

  it('uses the same transcript reader for a complete chat ID, path or sign and never guesses a short identifier', () => {
    const id = '12345678-0000-4000-8000-000000000001', ref = 'chat_thread:' + id
    const records = createRecordHandles(n => n === 2 ? ref : undefined)
    const path = 'Chat 2026-03-03 14:30:01.000 Vienna'
    const open = (value: string) => prepareWorkspaceDataQuery(records.resolve({
      operation: 'data.query', domain: 'chat', entity: 'chat', filter: [{ field: 'conversation_id', comparison: 'eq', value }],
    }), { tenantId: 'offline', userId: 'owner' }).workspace
    for (const value of [id, ref, records.label(ref), '[2]', path]) expect(open(value)).toMatchObject({
      read_mode: 'transcript', record_ref: value === path || value === id ? value : ref })
    expect(() => open('abc9d00e')).toThrow(/"field":"title","comparison":"text"/)
    expect(() => open(id.slice(0, 8))).toThrow(/complete conversation sign or path/)
  })

  it('rejects invalid mail, unknown task headings and invalid approvals before application work and never edits the effect', async () => {
    const access = vi.fn(() => { throw new Error('unexpected database access') })
    const db = new Proxy({}, { get: access }) as Db
    const effect = { id: 'a', kind: 'task_title', subject: 'Must not be copied', after: 'New title',
      target_ref: '[2]', source_refs: ['[2]'], depends_on: [], retained_refs: [], reason: 'Rename' }
    const approval = { kind: 'prepared', effects: [effect] }
    expect(requestUserApprovalSchema.safeParse(approval).success).toBe(false)
    for (const [toolName, payload, expected] of [
      ['workspace_read', { ...mail, order_by: 'oldest_first' }, 'participants'],
      ['workspace_read', { domain: 'task', read_mode: 'detail', answer_contract: 'fact', record_ref: '[17]' }, 'task list'],
      ['request_user_approval', approval, 'effects[0].subject'],
    ] as const) {
      const before = structuredClone(payload)
      const input = { toolName, payload, tenantId: 'offline', userId: 'offline', runtime: { readSurface: 'chat' } } as unknown as CanonicalAgentExecutorInput
      expect(JSON.parse(await executeCanonicalAgentTool(input, db))).toMatchObject({
        error_code: 'SCHEMA_VALIDATION_FAILED', message: expect.stringContaining(expected),
      })
      expect(payload).toEqual(before)
    }
    expect(access).not.toHaveBeenCalled()
  })
})

describe('forms used in chat calls', () => {
  it('keeps the original times and selectors and discloses a list without a body', () => {
    const start = '2026-03-01T10:00:00+01:00', end = '2026-03-02T00:00:00+01:00'
    const mail = { domain: 'email', read_mode: 'list', answer_contract: 'list' }
    const repairs: Array<{ kind: string; detail: string }> = []
    const normalize = (value: object) => normalizeToolArguments('workspace_read', value, workspaceReadSingleSchema, repairs, [], { readOnly: true })
    expect(normalize({ ...mail, include_latest_body: true, time_range: JSON.stringify({ start, end }),
      maxItems: 5, sort: JSON.stringify({ semantic_field: 'date', direction: 'desc' }) })).toEqual({
      ...mail, date_range: { from: start, to: end }, count: 5, order_by: 'newest_first',
    })
    expect(repairs.some(r => r.detail.includes('without bodies'))).toBe(true)
    const detail = { domain: 'email', read_mode: 'detail', record_refs: ['[3]'], answer_contract: 'fact' }
    expect(normalize({ ...detail, include_latest_body: true })).toEqual(detail)
    const cal = { domain: 'calendar', read_mode: 'range', answer_contract: 'fact' }
    expect(normalize({ ...cal, time_range: JSON.stringify({ start, end }) })).toEqual({ ...cal, time_range: { start, end } })
    const conflict = { ...mail, date_range: { from: end }, time_range: { start, end } }
    expect(normalize(conflict)).toEqual(conflict)
  })

  it('uses only one matching pinned connection and preserves every invoice filter', async () => {
    const { toolBrokerReadInternalSchema } = await import('../schemas')
    const connection = '12345678-0000-4000-8000-000000000001'
    const read = { id: 'dolibarr.invoice.semantic', version: '1.0.0', entities: ['invoice'], modes: ['search'], connection, provider: 'dolibarr' }
    const args = { entity: 'invoice', mode: 'search', coverage_goal: 'bounded', capability_id: connection, filters: '{"status":"unpaid"}' }
    const run = (pinnedReads: typeof read[]) => normalizeToolArguments('connected_system_read', args, toolBrokerReadInternalSchema, [], [],
      { readOnly: true, pinnedReads })
    expect(run([read])).toEqual({ ...args, filters: { status: 'unpaid' }, connection_id: connection, capability_id: read.id, capability_version: read.version })
    for (const choices of [[], [read, { ...read, id: 'moco.invoice.semantic' }], [{ ...read, entities: ['contact'] }],
      [{ ...read, connection: '12345678-0000-4000-8000-000000000002' }]])
      expect(run(choices)).toMatchObject({ capability_id: connection })
  })

  it('never classifies a reason for updating a thought as its importance', async () => {
    const { thoughtCapabilityEntry } = await import('../../../../toolbroker/writes/ThoughtCapability')
    const schema = thoughtCapabilityEntry().schema!
    const supplied = { topic: 'T1', reasoning_content: 'private', topic2: 'T1', progress_note: 'Reviewed' }
    expect(normalizeToolArguments('my_topics', supplied, schema)).toEqual({ topic: 'T1', progress_note: 'Reviewed' })
    for (const extra of [{ reason: 'new evidence' }, { topic2: 'T2' }, { progress: 'Previous work' }]) {
      const conflict = { ...supplied, ...extra }
      expect(normalizeToolArguments('my_topics', conflict, schema)).toEqual(conflict)
      expect(schema.safeParse(conflict).success).toBe(false)
    }
  })

  it('preserves every approval field and renders a valid date and source list verbatim', async () => {
    const { operationFailure } = await import('../../runtime/resultMarkdown')
    const { approvalArgumentError, dataChangeSchema } = await import('../schemas')
    const a = { kind: 'prepared', effects: [{ id: 'a', kind: 'task_title', target_ref: '[1]', after: 'New title',
      source_refs: ['[1]'], depends_on: [], retained_refs: [], reason: 'Rename' }] }
    expect(requestUserApprovalSchema.safeParse(a).success).toBe(true)
    const printed = approvalArgumentError({ kind: 'prepared', effects: [] }).match(/\{.*\}/)![0]
    expect(requestUserApprovalSchema.parse(JSON.parse(printed))).toMatchObject(a)
    const bad = { ...a, effects: [{ ...a.effects[0], target_ref: undefined }] }
    expect(approvalArgumentError(bad)).not.toMatch(/Invalid input|undefined|uuid|record\b/)
    const due_date = '2026-03-01T00:00:00Z'
    const range = { domain: 'calendar', answer_contract: 'list', read_mode: 'range',
      time_range: { start: '2026-03-01T00:00:00+01:00', end: '2026-03-02T00:00:00+01:00' } }
    expect(workspaceReadSingleSchema.parse(range)).toMatchObject(range)
    const example = { entity: 'task', fields: { title: 'Read', due_date } }
    expect(dataChangeSchema.safeParse(example).success).toBe(true)
    const { readFailure } = await import('../../runtime/readErrorMarkdown')
    const { knowledgeRememberExecutionSchema } = await import('../schemas')
    const statement = 'The office opens at eight.'
    expect(knowledgeRememberExecutionSchema.safeParse({ statement, quote: statement, category: 'source_fact', label_key: 'chat.source_fact' }).success).toBe(true)
    for (const value of [example, range, a]) {
      const message = 'Use ' + JSON.stringify(value) + '.'
      expect(readFailure({ error_code: 'SCHEMA_VALIDATION_FAILED', message })).toContain(message)
      expect(operationFailure('execute', { error_code: 'SCHEMA_VALIDATION_FAILED', message })).toContain(message)
    }
  })
})

it('corrects only a unique read operation without an explicit connection or provider', async () => {
  const { toolBrokerReadInternalSchema } = await import('../schemas')
  const call = (extra: object) => normalizeToolArguments('connected_system_read', {
    entity: 'customer', mode: 'search', capability_id: 'call_old', capability_version: '1.0.0',
    coverage_goal: 'sufficient', result_level: 'preview', count: 10, ...extra,
  }, toolBrokerReadInternalSchema, [], [], { readOnly: true })
  expect(call({})).toMatchObject({ capability_id: 'dolibarr.customer.semantic' })
  for (const extra of [{ entity: 'invoice' }, { providers: ['moco'] }, { capability_version: '2.0.0' },
    { connection_id: '12345678-0000-4000-8000-000000000001' }]) expect(call(extra)).toMatchObject({ capability_id: 'call_old' })
})

it('names the actual order and reports a digest without question and a task list without coverage_goal', () => {
  for (const [entity, order] of [['note', 'most recently edited note first'], ['chat', 'most recently changed conversation first']]) {
    const result = prepareWorkspaceDataQuery({ operation: 'data.query', domain: entity, entity, order_by: { field: 'created_at', direction: 'desc' } },
      { tenantId: 'offline', userId: 'owner' })
    expect(result.limitations.join(' ')).toContain(order)
  }
  for (const [before, kind] of [
    [{ domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'research', stores: ['development'],
      date_range: { from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z' }, question: 'News?' }, 'digest_without_question'],
    [{ domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list', coverage_goal: 'sufficient' }, 'task_list_coverage'],
  ] as const) {
    const repairs: Array<{ kind: string; detail: string }> = []
    const result = normalizeToolArguments('workspace_read', before, workspaceReadSingleSchema, repairs, [], { readOnly: true })
    expect(workspaceReadSingleSchema.safeParse(result).success).toBe(true)
    expect(repairs).toMatchObject([{ kind }])
  }
})
