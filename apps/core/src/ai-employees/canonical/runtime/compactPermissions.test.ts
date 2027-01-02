// Load the two reader fixtures before running cases that change their shared grants.
import '../../../services/atomic-units/KnowledgeRetractionService'
import '../../../services/read-adapters/BackgroundWorkReadAdapter'
import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../../tests/recording-kysely'
import { compactTurnOriginals, readCompactionOriginals } from './chatCompactionLookup'
import { compactedTurnReader, type Original, type CompactScope } from './compactedTurns'
import { projectConversation, newCompact, type Conversation } from './compactConversation'
import { compactSearch } from './compactSearch'
import { writeCompactNote } from './compactNote'

const access = vi.hoisted(() => ({ open: true, finished: false }))
vi.mock('../../../services/atomic-units/KnowledgeRetractionService', () => ({
  KnowledgeRetractionService: class {
    async readReceiptUnits(_scope: unknown, ids: string[]) {
      return new Map(ids.map(id => [id, { source_state: access.open ? 'active' : 'withdrawn' }]))
    }
  },
}))
vi.mock('../../../services/read-adapters/BackgroundWorkReadAdapter', async actual => ({
  ...await actual<object>(),
  readOwnBackgroundBinding: async () => ({}),
  readBackgroundThoughts: async () => [{ n: 9, title: 'Topic', state: access.finished ? 'done' : 'open',
    last_progress_at: '2026-12-29T10:00:00Z' }],
  retainBackgroundThoughtSourceDisclosure: async (_db: unknown, _scope: unknown, rows: unknown[]) => access.open ? rows : [],
}))

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const scope: CompactScope = { tenantId: id(1), userId: id(2), conversationId: id(3), sessionId: id(4), branch: id(4), sourceEntityType: 'chat_thread' }
const question = id(5), runId = id(6), draft = id(7), contact = id(8)
const cases = [
  ['email_draft_create', { authoring_source: 'chat', saved: true, sent: false, draft_ref: 'outbound_draft:' + draft }],
  ['knowledge_remember', { entries: [{ unit_id: id(9) }] }],
  ['crm_contact_create', { status: 'created', where: 'contact:' + contact }],
  ['my_topics', { canonical_receipt: true, outcome: 'executed', topic: 'T9', open_topics: null }],
  ['execute', { error_code: 'EXAMPLE', content: 'Test failure body', record_ref: 'contact:' + contact }],
] as const

describe('receipt rights across the compact boundary', () => {
  it('checks drafts, units, contacts, topics and error bodies in sets for the text, note and reader', async () => {
    access.open = true
    const rows = cases.map(([tool, data], i) => ({ id: id(20 + i), run_id: runId, tool_call_id: 'call-' + i,
      question, answer: null, active: true, private: true, question_open: true, event: false,
      tool_key: tool, result_status: i === 4 ? 'error' : 'success', input_json: {},
      result_json: { tool_result: JSON.stringify(data) } }))
    const { db, queries } = createRecordingKysely(index => {
      const sql = queries[index]!.sql
      if (sql.includes('agent_session_step')) return rows
      if (sql.includes(' AS review')) return [{ id: question, review: false }]
      if (sql.includes('outbound_draft')) return access.open ? [{ id: draft, reply: null }] : []
      if (sql.includes('public.contact')) return access.open ? [{ ref: 'contact:' + contact, redacted: false, blocked: false }] : []
      return []
    })
    const load = () => compactTurnOriginals<Original>(db, scope, [question], runId, () =>
      rows.flatMap((row, i) => (['tool_call', 'tool_result'] as const).map((kind, j) => ({
        kind, stepId: row.id, messageId: question, runId, tool: row.tool_key, turn: 1, position: 2 * i + j + 1,
        content: 'needle-' + i + '-' + j, sourceRefs: [], at: '2026-12-30T12:00:00.123+00',
      }))))
    try {
      const granted = await load()
      expect(granted.filter(p => !p.closed)).toHaveLength(10)
      expect(queries.filter(query => query.sql.includes('public.contact'))).toHaveLength(1)
      expect(queries.filter(query => query.sql.includes('public.outbound_draft'))).toHaveLength(1)
      const chat: Conversation = { all: granted, tail: [], runId: 'live', profile: '', dropped: 0, groups: new Map(), verify: async () => {} }
      const cut = newCompact(scope, chat)
      cut.note = 'Old private note'
      expect(projectConversation(chat, cut).history[0]?.content).toContain('needle-4-1')
      const reader = compactedTurnReader(db, scope, { scope, present: new Set(),
        generations: [{ generation: 1, through: 10, originals: granted }] })!
      access.open = false
      expect(await readCompactionOriginals(db, scope, granted)).toEqual(Array(10).fill(null))
      const revoked = await load()
      expect(revoked.every(row => row.closed && !row.content)).toBe(true)
      expect(compactSearch('needle', revoked)).toEqual([])
      const projected = projectConversation({ ...chat, all: revoked }, cut)
      const text = projected.history[0]!.content
      expect(text).toContain('working note was removed')
      expect(text).not.toMatch(/needle|Old private note/)
      const response = await reader({ requestedBy: scope.userId, tenantId: scope.tenantId, chatThreadId: scope.conversationId,
        intent: { workspace: { question: 'needle' } }, signal: new AbortController().signal } as never, 'chat_read_result:before:search')
      expect(JSON.stringify(response)).not.toContain('needle-')
      let note = ''
      await writeCompactNote({ chatCompletionWithTools: async request => {
        note = JSON.stringify(request.messages)
        return { content: 'ok', stopReason: 'final', toolCalls: [] } as never
      } }, { systemPrompt: '', messages: projected.messages, tools: [] })
      expect(note).toContain('working note was removed')
      expect(note).not.toMatch(/needle|Old private note/)
    } finally { await db.destroy() }
  })
})

describe('historical tool bindings', () => {
  it('requires each original and its live object, including addresses on diagnostics and the read itself', async () => {
    const subject = 'contact:' + contact
    const tools = ['workspace_read', 'artifact_create', 'code.run', 'execute', 'email_draft_create',
      'routine_mark_delete', 'memory_commit', 'my_topics']
    const rows = tools.map((tool, i) => {
      const step = id(100 + i)
      const error = { error_code: 'TEST', record_ref: subject, content: 'TEST private' }
      const result = tool === 'workspace_read' ? {
        // As recordChangeReferences.ts stores it with every read, and a passage as a mail read returns it.
        records: [{ ref: subject, body_segments: [{ id: id(300), kind: 'own_text', text: 'Hello', start_char: 0, end_char: 5 }] }],
        record_change_references: { bindings: [
          { handle: 'record_contact_1', id: contact, kind: 'contact', canonical_ref: subject, paths: ['/records/0/ref'] },
          { handle: 'record_read_result_1', id: step, kind: 'read_result', canonical_ref: 'chat_read_result_step:' + step, paths: [''] }] },
      } : tool === 'memory_commit' ? { entries: [{ unit_id: id(9) }] }
        : tool === 'my_topics' ? { canonical_receipt: true, outcome: 'executed', topic: 'T9', open_topics: null }
        : tool === 'routine_mark_delete' ? { source_ref: subject } : error
      return { id: step, run_id: runId, tool_call_id: 'call-' + i, question, answer: null, active: true,
        private: true, question_open: true, event: false, tool_key: tool, result_status: result === error ? 'error' : 'success',
        input_json: {}, result_json: { tool_result: JSON.stringify(result) } }
    })
    const { db, queries } = createRecordingKysely(index => {
      const query = queries[index]!.sql
      if (query.includes('agent_session_step')) return rows
      if (query.includes(' AS review')) return [{ id: question, review: false }]
      if (query.includes('public.contact')) return access.open ? [{ ref: subject, redacted: false, blocked: false }] : []
      return []
    })
    const positions = rows.map(row => ({ stepId: row.id, kind: 'tool_result' as const, content: row.tool_key, sourceRefs: [] }))
    try {
      access.open = true
      expect(await readCompactionOriginals(db, scope, positions)).toEqual(tools)
      expect(queries.filter(query => query.sql.includes('public.contact'))).toHaveLength(1)
      access.open = false
      expect(await readCompactionOriginals(db, scope, positions)).toEqual(tools.map(() => null))
    } finally { access.open = true; await db.destroy() }
  })

  it('distinguishes a checked editable artifact card from an export and an unbound diagnostic from a body', async () => {
    let granted = true
    const revision = id(203)
    const rows = [
      { schema: 'sara.artifact-receipt.v1', receipt: { revision_ref: revision, artifact_ref: 'art_example' } },
      { schema: 'canonical_agent_tool_error.v1', error_code: 'SCHEMA_VALIDATION_FAILED', message: 'Wrong argument' },
      { schema: 'canonical_agent_tool_error.v1', error_code: 'SCHEMA_VALIDATION_FAILED', content: 'Hidden body' },
    ].map((data, i) => ({ id: id(200 + i), run_id: runId, tool_call_id: 'call-' + i, question, answer: null,
      active: true, private: true, question_open: true, event: false, tool_key: i ? 'workspace_read' : 'artifact_create',
      result_status: i ? 'error' : 'success', input_json: {}, result_json: { tool_result: JSON.stringify(data) } }))
    const { db, queries } = createRecordingKysely(index => {
      const query = queries[index]!.sql
      if (query.includes('agent_session_step')) return rows
      if (query.includes(' AS review')) return [{ id: question, review: false }]
      if (query.includes('r.causative_step_id=c.step') && granted) return [{ step: rows[0]!.id, revision }]
      return []
    })
    const positions = rows.map(row => ({ stepId: row.id, kind: 'tool_result' as const, content: row.tool_key, sourceRefs: [] }))
    try {
      expect(await readCompactionOriginals(db, scope, positions)).toEqual(['artifact_create', null, null])
      granted = false
      expect(await readCompactionOriginals(db, scope, positions)).toEqual([null, null, null])
    } finally { await db.destroy() }
  })
})

describe('historical disclosure of stored pages', () => {
  it('keeps an owned finished topic with its completion date until a source closes', async () => {
    const row = { id: id(310), run_id: runId, tool_call_id: 'topic', question, answer: null,
      active: true, private: true, question_open: true, event: false, tool_key: 'my_topics', result_status: 'success',
      input_json: {}, result_json: { tool_result: { canonical_receipt: true, outcome: 'executed', topic: 'T9', open_topics: null } } }
    const { db, queries } = createRecordingKysely(i => queries[i]!.sql.includes('agent_session_step') ? [row]
      : queries[i]!.sql.includes(' AS review') ? [{ id: question, review: false }] : [])
    try {
      access.finished = true
      const original = await compactTurnOriginals(db, scope, [question], runId, () => [{
        kind: 'tool_result' as const, stepId: row.id, content: 'Original topic', sourceRefs: [],
      }])
      expect(original[0]?.content).toContain('finished on 2026-12-29')
      expect(original[0]?.content).toContain('Original topic')
      expect(await readCompactionOriginals(db, scope, original)).toEqual([original[0]?.content])
      access.open = false
      expect(await readCompactionOriginals(db, scope, original)).toEqual([null])
    } finally { access.finished = false; access.open = true; await db.destroy() }
  })

  it('exposes nine bound records, never the lost tenth or its summary, and notices a second withdrawal', async () => {
    const records = Array.from({ length: 10 }, (_, n) => ({ ref: 'chat_message:' + id(410 + n), text: 'line-' + n }))
    const row = { id: id(409), run_id: runId, tool_call_id: 'page', question, answer: null,
      active: true, private: true, question_open: true, event: false, tool_key: 'workspace_read', result_status: 'success',
      input_json: {}, result_json: { tool_result: { records, summary: 'hidden summary' } } }
    let count = 9
    const { db, queries } = createRecordingKysely(i => queries[i]!.sql.includes('agent_session_step') ? [row]
      : queries[i]!.sql.includes(' AS review') ? [question, ...records.slice(0, count).map(r => r.ref.slice(13))]
        .map(id => ({ id, review: false })) : [])
    try {
      const pair = await compactTurnOriginals(db, scope, [question], runId, () =>
        (['tool_call','tool_result'] as const).map(kind => ({ kind, stepId: row.id, content: 'hidden summary', sourceRefs: [] })))
      expect(pair[1]!.content).toContain('1 entry not available. 9 shown.')
      for (let i = 0; i < count; i++) expect(pair[1]!.content).toContain('line-' + i)
      expect(JSON.stringify(pair.map(p => p.content))).not.toMatch(/line-9|hidden summary/)
      expect(pair[1]!.sourceRefs).not.toContain(records[9]!.ref)
      expect(await readCompactionOriginals(db, scope, pair)).toEqual(pair.map(p => p.content))
      count--
      expect(await readCompactionOriginals(db, scope, pair)).toEqual([null, null])
    } finally { await db.destroy() }
  })
})

it('does not release a question notification without a subject', async () => {
  const { openOriginalSources } = await import('./chatCompactionLookup')
  const { db, queries } = createRecordingKysely(i => queries[i]!.sql.includes('user_notification')
    ? [{ id: id(501), metadata: { question_key: 'question' } },
      { id: id(502), metadata: { question_key: 'question', source_ref: 'chat_message:' + question } }]
    : queries[i]!.sql.includes(' AS review') ? [{ id: question, review: false }] : [])
  try {
    const refs = [501, 502].map(n => 'notification:' + id(n))
    const open = await openOriginalSources(db, scope, new Set(refs), true)
    expect(refs.filter(ref => open.has(ref))).toEqual([refs[1]])
  } finally { await db.destroy() }
})

it('binds typed and bare addresses and never takes an argument for proof of an error or unknown output', async () => {
  const { compactedStepSources } = await import('../../../services/chat/ChatCompactedToolResultAuthority')
  const rows: [string, unknown, unknown?, string?][] = [
    ['crm_contact_lookup_one', { id: contact, first_name: 'Example' }],
    ['project_work_read', { content: '/tasks?board=' + id(30) + '&task=' + id(31) }],
    ['task_delete', { task_id: id(32) }],
    ['web_browse', 'Page', { url: 'https://example.org/' }],
    ['workspace_read', { records: [{ id: contact }] }, { domain: 'contacts' }],
    ['note_create', { error_code: 'FAILED', message: 'quoted note' }, { record_ref: 'note:' + id(33) }, 'error'],
    ['unknown', { id: contact }, { record_ref: 'contact:' + contact }],
    ['workspace_read', { records: [] }],
    ['get_my_capabilities', { tools: [] }],
    ['chat_message_create', null],
    ['web_browse', 'Page'],
    ['workspace_read', { records: [{ id: contact }] }],
  ]
  const { db } = createRecordingKysely(() => [])
  try {
    const { sources, verified } = await compactedStepSources(db, { ...scope, threadId: scope.conversationId },
      rows.map(([tool_key, tool_result, input_json, result_status = 'success'], i) => ({
        id: String(i), tool_key, input_json, result_status, result_json: { tool_result }, answer: id(34),
      })), new Map(), true)
    expect([...sources].map(([key, refs]) => [key, ...refs])).toEqual([
      ['0', 'contact:' + contact], ['1', 'task_board:' + id(30), 'task:' + id(31)], ['2', 'task:' + id(32)],
      ['3', 'https://example.org/'], ['4', 'contact:' + contact], ['7'], ['8'], ['9', 'chat_message:' + id(34)],
      ['11', 'unconfirmed_record'],
    ])
    expect([...verified]).toEqual(['7', '8', '9'])
  } finally { await db.destroy() }
})

it('lets a closed step say its tool, outcome, number of entries and the way back, and none of its words', async () => {
  const { stepPair } = await import('./chatStepViews')
  const { withheldStep } = await import('./compactedTurns')
  const secret = 'SECRETNAME'
  const told = (tool_key: string, result: unknown, input_json: object = {}, status = 'success', closed = false) => {
    const pair = stepPair({ id: id(600), run_id: runId, tool_call_id: 'x', tool_key, question, answer: null, result_status: status, input_json,
      created_at: new Date(0), completed_at: null, result_json: { tool_result: result } } as never, new Map(), new Map(), 1, closed)
    const text = withheldStep({ ...pair[1]!, closed: true, content: '' })
    expect(text ?? '').not.toContain(secret)
    return text
  }
  const rows = [{ title: secret }, { title: secret }]
  expect(told('workspace_read', JSON.stringify({ result: { records: rows } }), { domain: 'chat', question: secret }))
    .toBe('This call succeeded. 2 entries are not shown here, because a source could not be confirmed again. That says nothing about what the person may see. Do not guess. Read the present state again with workspace_read (domain=chat).')
  expect(told('workspace_read', { read_adapter_meta: { query_shape: 'current_state.open_and_new' }, records: [{ tasks: { records: rows }, mails: { records: rows.slice(1) } }] }, { domain: secret }))
    .toBe('This call succeeded. 3 entries are not shown here, because a source could not be confirmed again. That says nothing about what the person may see. Do not guess. Read the present state again with workspace_read.')
  expect(told('web_browse', secret, { url: secret })).toContain('Read the present state again with web_browse.')
  expect(told('connected_system_read', { error_code: 'NOT_FOUND', message: secret }, {}, 'error'))
    .toBe('This call failed (NOT_FOUND). The requested authorized record could not be found. Its details are not shown here. Do not guess. Read the present state again with connected_system_read.')
  expect(told('task_update', { title: secret })).toBe('This call succeeded. Its content is not shown here, because a source could not be confirmed again. That says nothing about what the person may see. Do not guess. Check the present state with workspace_read. Do not repeat a write.')
  expect(told('code.run', { result: secret })).toContain('a new program. Do not repeat a write.')
  expect(told('workspace_read', { records: rows }, { domain: 'chat' }, 'error', true)).toBeUndefined()
})

it('says why a call failed only in sentences of the product, and never repeats a text that can quote something', async () => {
  const [{ readFileSync }, { join }] = await Promise.all([import('node:fs'), import('node:path')])
  const { OWN_FAILURE_SENTENCES, ownFailureReason } = await import('./ownFailureReason')
  const { stepPair } = await import('./chatStepViews')
  const { withheldStep } = await import('./compactedTurns')
  // Each sentence stands whole and without a variable part in the file it is attributed to.
  for (const [file, sentences] of Object.entries(OWN_FAILURE_SENTENCES)) {
    const source = readFileSync(join(__dirname, '../../../', file), 'utf8')
    for (const text of sentences) expect(['\'' + text.replaceAll('\'', '\\\'') + '\'', '"' + text + '"'].some(literal => source.includes(literal)), text).toBe(true)
  }
  const secret = 'SECRETNAME', own = OWN_FAILURE_SENTENCES['services/read-adapters/ChatReadAdapter.ts']![0]!
  const envelope = (error_code: string, message: string, more: object = {}) => ({ schema: 'canonical_agent_tool_error.v1', error_code, message, what_went_wrong: message, corrective_action: message, ...more })
  const told = (tool_key: string, result: unknown, input_json: object = {}) => {
    const pair = stepPair({ id: id(700), run_id: runId, tool_call_id: 'x', tool_key, question, answer: null, result_status: 'error', input_json,
      created_at: new Date(0), completed_at: null, result_json: { tool_result: JSON.stringify(result) } } as never, new Map(), new Map(), 1)
    const text = withheldStep({ ...pair[1]!, closed: true, content: '' })!
    expect(text).not.toContain(secret)
    return text
  }
  expect(told('workspace_read', envelope('NOT_FOUND', own))).toContain('This call failed (NOT_FOUND). ' + own)
  expect(told('workspace_read', envelope('NOT_FOUND', own + ' ' + secret))).toContain('The requested authorized record could not be found.')
  expect(told('connected_system_read', envelope('UPSTREAM_ERROR', 'HTTP 404 ' + secret))).toContain('A required upstream service failed')
  expect(told('web_browse', { ...envelope('RUNNER_UNAVAILABLE', 'Browser runner exited ' + secret), requested_url: 'https://' + secret })).toMatch(/failed \(RUNNER_UNAVAILABLE\)\. [A-Z]/)
  expect(told('workspace_read', envelope('SCHEMA_VALIDATION_FAILED', 'board_id: received string; expected valid uuid.; filters.name: received array; expected ' + secret),
    { domain: 'board', board_id: secret, filters: { name: [secret] } })).toContain('Refused arguments: board_id (received string), filters.name (received array).')
  // A name that SARA did not send can come from anywhere.
  expect(told('workspace_read', envelope('SCHEMA_VALIDATION_FAILED', secret + ': received string; expected ' + secret), { domain: 'chat' }))
    .toContain('The arguments did not satisfy the current tool schema.')
  expect(told('execute', { error_code: 'DATA_CHANGE_FIELD_NOT_ALLOWED', message: '[{"keys":["assignee"],"message":"Unrecognized key: \\"assignee\\""},{"message":"Unrecognized key: \\"' + secret + '\\""}]' },
    { arguments: { fields: { assignee: secret } } })).toContain('Refused arguments: assignee (not a declared field).')
  expect(told('code.run', { error_code: 'wall_time_limit', message: secret, result: { result: secret } })).toContain('The program reached its time limit.')
  expect(told('web_browse', { status: 'rejected', error_code: 'TOOL_NOT_OFFERED', message: secret })).toContain('The tool was not offered in that run.')
  expect(told('memory_commit', { pass: { failure_code: null, failed_reason: 'TIMEOUT' }, entries: [{ value: secret }] })).toContain('This call failed (TIMEOUT).')
  expect(told('memory_commit', { pass: { failure_code: secret + ' said' } })).toContain('This call failed. ')
  expect(told('unheard_of', { error_code: 'SOMETHING_ELSE', message: secret })).toBe('This call failed (SOMETHING_ELSE). Its details are not shown here. Do not guess. Check the present state with workspace_read. Do not repeat a write.')
  expect(ownFailureReason('workspace_read', {}, undefined)).toBeUndefined()
})

it('shows a failed call again only where its words are the product’s and no right is in it', async () => {
  const { failureInOwnWords } = await import('./ownFailureReason')
  const refusal = { error_code: 'SCHEMA_VALIDATION_FAILED', message: 'coverage_goal: received string; expected a declared field.', detected: { argument_refusal: true } }
  expect(failureInOwnWords({ domain: 'note' }, refusal)).toBe(true)
  expect(failureInOwnWords({}, { error_code: 'TOOL_NOT_OFFERED' })).toBe(true)
  expect(failureInOwnWords({ operation: 'data.query' }, refusal)).toBe(false)
  expect(failureInOwnWords({}, { ...refusal, detected: { argument_refusal: true, model_visible_identifier_candidates: ['task:x'] } })).toBe(false)
  // A code alone says nothing about who wrote the words beside it.
  expect(failureInOwnWords({}, { error_code: 'SCHEMA_VALIDATION_FAILED', message: 'Quoted from a record: Quince' })).toBe(false)
  for (const error_code of ['NOT_FOUND', 'SDK_SOURCE_NOT_AUTHORIZED', 'POLICY_DENIED', 'UPSTREAM_ERROR', 'STALE_CONTEXT'])
    expect(failureInOwnWords({}, { ...refusal, error_code }), error_code).toBe(false)
})

it('decides about a failed program by the receipt of what it had read, as about a finished one', async () => {
  const { compactedStepSources } = await import('../../../services/chat/ChatCompactedToolResultAuthority')
  const step = { id: id(9), tool_key: 'code.run', input_json: {}, result_status: 'error',
    result_json: { tool_result: JSON.stringify({ error_code: 'incomplete_read', message: 'Quince' }) } }
  const read = 'task:' + id(8)
  const proven = await compactedStepSources({} as never, { ...scope, threadId: scope.conversationId }, [step], new Map([[id(9), { sourceRefs: [read] }]]), true)
  expect([...proven.sources.get(id(9))!]).toEqual([read])
  const unproven = await compactedStepSources({} as never, { ...scope, threadId: scope.conversationId }, [step], new Map(), true)
  expect(unproven.sources.has(id(9))).toBe(false)
})
