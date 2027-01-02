import { describe, expect, it, vi } from 'vitest'
import type { NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import { ToolBrokerRunConstants } from '../../../toolbroker/ToolBrokerRunConstants'
import { defaultToolBrokerInternalCapabilityExecutors, WORKSPACE_READ_CAPABILITY_ID } from '../../../toolbroker/internal/InternalCapabilityExecutors'
import { createRecordingKysely } from '../../../tests/recording-kysely'
import { chatOriginals } from './compactConversation'
import { dispatchMainRequest } from './compactBoundary'
import { compactedTurnReader, type CompactHistory, type CompactScope, type Original } from './compactedTurns'
import * as live from '../start/liveInput'
import * as persistence from './loopPromptCompaction'
import { chatCompactPolicy, resolveContextBudgetPolicy } from './contextBudget'

vi.mock('./serverEnvelopeNeutralization', async original => ({
  ...await original<object>(),
  dispatchNeutralizedServerEnvelopes: async (ai: { chatCompletionWithTools(request: NativeToolTurnInput): unknown }, _state: unknown,
    _db: unknown, request: NativeToolTurnInput) => ai.chatCompletionWithTools(request),
}))

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const scope: CompactScope = { tenantId: id(1), userId: id(2), sessionId: id(3), conversationId: id(4), branch: id(3), sourceEntityType: 'chat_thread' }
const first = 'What did I ask first? Exact wording: ÄÖÜ.'
const body = '🙂'.repeat(24_999) + 'TAIL'
const part = (turn: number, position: number, kind: Original['kind'], content: string, extra: Partial<Original> = {}): Original =>
  ({ turn, position, kind, content, at: '2026-12-30T12:0' + position + ':00Z', runId: id(10 + turn), sourceRefs: [], ...extra })
const originals = [
  part(1, 1, 'user', first, { messageId: id(21) }),
  part(1, 2, 'tool_call', 'Read the file.', { stepId: id(40) }),
  part(1, 3, 'tool_result', body, { stepId: id(40) }),
  part(1, 4, 'assistant', 'A closed reply.', { messageId: id(31) }),
  part(2, 5, 'user', 'needle', { messageId: id(22) }),
  part(2, 6, 'assistant', 'Still in context.', { messageId: id(32) }),
  part(3, 7, 'user', 'After the boundary.', { messageId: id(23) }),
]
const history: CompactHistory = { scope, present: new Set([6]), generations: [
  { generation: 1, through: 4, originals: originals.slice(0, 4) },
  { generation: 2, through: 6, originals: originals.slice(3) },
] }

describe('One pre-compact reader on the main path', () => {
  it('uses the existing workspace reader across two generations, with one timed block per hit and byte-exact result pages', async () => {
    let statements: readonly { sql: string }[]
    const { db, queries } = createRecordingKysely(i => statements[i]!.sql.includes(' AS review')
      ? [21, 22, 32].map(n => ({ id: id(n), review: false }))
      : [1, 2].map(n => ({ run_id: id(10 + n), question: id(20 + n), answer: id(30 + n), question_open: true, active: true,
          private: true, event: false, id: n === 1 ? id(40) : null, tool_key: 'workspace_read', result_status: 'success',
          result_json: { tool_result: { records: [{ ref: 'chat_message:' + id(21) }] } } })))
    statements = queries
    try {
      const reader = compactedTurnReader(db, scope, history)!
      const executor = defaultToolBrokerInternalCapabilityExecutors(db).find(e => e.capability_id === WORKSPACE_READ_CAPABILITY_ID)!
      const read = async (record_ref: string) => {
        const response = await executor.execute({ tenantId: scope.tenantId, requestedBy: scope.userId, agentSessionRunId: id(100),
          chatThreadId: scope.conversationId, compactReader: reader, traceId: 'test', signal: new AbortController().signal,
          resultFits: result => Buffer.byteLength(JSON.stringify(result)) <= 32_000,
          intent: { operation: 'read', capability_id: WORKSPACE_READ_CAPABILITY_ID, entity: 'workspace', mode: 'read',
            coverage_goal: 'bounded', result_level: 'preview', workspace: { domain: 'knowledge', read_mode: 'object', answer_contract: 'fact', record_ref } } })
        return response.records[0] as { parts: { kind: string; at: string; text?: string; bytes?: number; next_page?: string; from_byte?: number }[]; next_turn?: string }
      }
      const block = await read('chat_read_result:before:first')
      expect(block.parts.map(p => p.kind)).toEqual(['user', 'tool_call', 'tool_result', 'assistant'])
      expect(block.parts[0]).toMatchObject({ text: first, at: originals[0]!.at })
      expect(block.parts[3]).toMatchObject({ closed: true })
      expect(JSON.stringify(block)).not.toContain('closed reply')
      let result = block.parts[2]!, recovered = ''
      expect(result.next_page).toBeTruthy()
      for (;;) {
        expect(result.bytes).toBe(100_000)
        expect(result.from_byte).toBe(Buffer.byteLength(recovered))
        recovered += result.text!
        if (!result.next_page) break
        const page = await read(result.next_page)
        expect(page.parts[0]).toMatchObject({ in_context: true })
        expect(page.parts[0]!.text).toBeUndefined()
        result = page.parts[2]!
      }
      expect(recovered).toBe(body)
      const second = await read(block.next_turn!)
      expect(second.parts[1]).toMatchObject({ in_context: true })
      expect(second.next_turn).toBeUndefined()
      expect(second.parts[0]!.text).toBe('needle')
      const repeated = await read('chat_read_result:before:time:2026-12-30T12:05:00Z')
      expect(repeated.parts[0]).toMatchObject({ in_context: true })
      expect(JSON.stringify(repeated)).not.toContain('needle')
      expect(await read('chat_read_result:before:find:NEEDLE')).toBeUndefined()
      for (const word of ['closed reply', 'Still in context', 'After the boundary'])
        expect(await read('chat_read_result:before:find:' + word)).toBeUndefined()
      for (const key of ['tenantId', 'userId', 'sessionId', 'branch', 'conversationId'])
        expect(compactedTurnReader(db, { ...scope, [key]: id(80) }, history)).toBeUndefined()
    } finally { await db.destroy() }
  })

  it('reopens the wake only in System B’s own conversation and checks again on every call', async () => {
    const b = { ...scope, conversationId: id(90), sessionId: id(91), branch: id(91) }
    const wake = part(1, 1, 'event', 'System B wake', { messageId: id(21) })
    let open = true
    const { db } = createRecordingKysely(() => [{ question: id(21), event: true, run_id: id(11),
      answer: null, private: true, question_open: open, active: true }])
    try {
      const reader = compactedTurnReader(db, b, { scope: b, present: new Set(),
        generations: [{ generation: 1, through: 1, originals: [wake] }] })!
      const read = (chatThreadId: string) => reader({ tenantId: b.tenantId, requestedBy: b.userId,
        chatThreadId, agentSessionRunId: id(100), traceId: 'test', signal: new AbortController().signal,
        intent: {} as never }, 'chat_read_result:before:first')
      expect(await read(scope.conversationId)).toBeNull()
      expect((await read(b.conversationId))?.records).toMatchObject([{ parts: [{ kind: 'event', text: wake.content }] }])
      open = false
      const closed = await read(b.conversationId)
      expect(closed?.records).toMatchObject([{ parts: [{ kind: 'event', closed: true }] }])
      expect(JSON.stringify(closed)).not.toContain(wake.content)
    } finally { await db.destroy() }
  })

  it('counts the native request before egress, replaces only whole live batches and resumes the accepted prefix', async () => {
    const runId = id(100), messageId = id(23)
    const key = { messageId, sessionId: scope.sessionId }
    const now = new Date('2026-12-30T12:06:00Z')
    const rows = ['old', 'recent'].map((value, i) => ({
      id: id(50 + i), run_id: runId, question: messageId, answer: null, private: true, active: true,
      question_open: true, event: false, tool_call_id: value, tool_key: 'get_my_capabilities', input_json: { query: value },
      result_status: 'success', result_json: { tool_result: JSON.stringify({ tools: { available: [value + '\n' + 'x '.repeat(35000)] } }) }, created_at: now,
    }))
    const saved = vi.spyOn(persistence, 'persistCompactionBlock').mockResolvedValue(undefined)
    const view = { profile: 'Stable profile\n', closed: new Set(), parts: { rows: [
      { role: 'user', at: now, content: first, id: id(21), open: true },
      { role: 'assistant', at: now, content: 'partial reply', partial: true, id: id(31), open: true },
    ], sourceDeleted: new Set(), lines: new Map() }, render: (s: string) => s }
    const start = vi.spyOn(live, 'currentStartForTurn').mockReturnValue({ key, prepared: { history: view } } as never)
    let statements: readonly { sql: string }[]
    const { db, queries } = createRecordingKysely(i => {
      const sql = statements[i]!.sql
      if (sql.includes(' AS review')) return [{ id: messageId, review: false }]
      if (sql.includes('agent_session_context_block')) return [{ metadata: saved.mock.calls[0]?.[0].metadata }]
      if (sql.includes('agent_session_step')) return rows
      return []
    })
    statements = queries
    try {
      const log: string[] = []
      const constants = new ToolBrokerRunConstants(scope.tenantId, runId)
      const request: NativeToolTurnInput = { systemPrompt: 'Stable', messages: [{ role: 'user', content: 'now' }],
        runtimeContext: { user_id: scope.userId } as never, beforeSend: async () => { log.push('rights') },
        tools: [{ name: 'workspace_read', description: 'Read.', inputSchema: {} }] }
      const sent: NativeToolTurnInput[] = []
      const ai = { chatCompletionWithTools: async (input: NativeToolTurnInput) => {
        await input.inspectMainInput?.({ request: { messages: input.messages, tools: input.tools } } as never)
        await input.beforeSend?.()
        if (input.runtimeContext?.metadata?.workload === 'chat.compact_note') {
          expect(input.tools).toEqual(request.tools)
          expect(input.messages.slice(0, -1)).toEqual(request.messages)
          log.push('note')
          return { content: 'unfinished note fragment', stopReason: 'length', toolCalls: [] }
        }
        sent.push(input)
        return { content: 'ok', stopReason: 'final', toolCalls: [] }
      } }
      const model = { ai, modelId: 'selected', compactPolicy: resolveContextBudgetPolicy({
        runtimeFlags: { context_budget: { context_window_tokens: 45_000 } } }) }
      const state = { run: { id: runId, tenant_id: scope.tenantId }, session: { id: scope.sessionId,
        compaction_generation: 0, source_entity_type: scope.sourceEntityType, source_entity_id: scope.conversationId } }
      const send = () => dispatchMainRequest(model as never, constants, state as never, db, request,
        { load: (bound, messages) => chatOriginals(db, bound, runId, { key, history: [] } as never, messages), projected: vi.fn() })
      await send()
      expect(sent[0]!.messages).toEqual(request.messages)
      expect(queries).toHaveLength(0)
      expect(constants.compactReader).toBeUndefined()
      for (const row of rows) {
        request.messages.push({ role: 'assistant', content: JSON.stringify({ type: 'tool_calls', tool_calls: [
          { tool_use_id: row.tool_call_id, tool: row.tool_key, payload: row.input_json }] }) },
        { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [
          { tool_use_id: row.tool_call_id, result: row.result_json.tool_result }] }) })
      }
      await send()
      expect(log.indexOf('note')).toBeGreaterThan(log.indexOf('rights'))
      expect(saved).toHaveBeenCalledOnce()
      expect(saved.mock.calls[0]![0]).toMatchObject({ generation: 1, expectedGeneration: 0,
        metadata: { context_budget_report: { note_status: 'unfinished' }, compacted_read_count: 1 } })
      // How to read again stands in the compacted history, right before the earlier steps, and nowhere else.
      expect(sent[1]!.tools).toEqual(request.tools)
      expect(sent[1]!.messages[0]!.content).toMatch(/## Earlier steps · \d+\n[^\n]*chat_read_result:before:search[^\n]*\n- /)
      expect(sent[1]!.messages[0]!.content).toContain(first)
      expect(sent[1]!.messages[0]!.content).toContain('partial reply')
      expect(sent[1]!.messages[0]!.content).not.toContain('unfinished note fragment')
      expect(sent[1]!.messages.slice(-3)).toEqual([request.messages[0], ...request.messages.slice(-2)])
      // No turn of the assistant closes the compacted history: the server speaks in the turn of the user alone.
      expect(sent[1]!.messages).toHaveLength(4)
      expect(constants.compactReader).toBeTypeOf('function')
      await send()
      expect(sent[2]!.messages).toEqual(sent[1]!.messages)
      expect(saved).toHaveBeenCalledOnce()
    } finally { start.mockRestore(); saved.mockRestore(); await db.destroy() }
  })
})

it('sends a request far above the threshold unchanged while the trigger is off, without a note, a statement or a word about a compact', async () => {
  const policy = chatCompactPolicy({ runtimeFlags: { context_budget: { enabled: false, context_window_tokens: 1000 } } })
  expect(policy).toMatchObject({ enabled: false, effectivePromptTriggerTokens: 800 })
  expect(chatCompactPolicy({ runtimeFlags: { context_budget: { context_window_tokens: 1000 } } }).enabled).toBe(true)
  const request: NativeToolTurnInput = { systemPrompt: 'Stable', messages: [{ role: 'user', content: 'a'.repeat(400_000) }],
    tools: [{ name: 'workspace_read', description: 'Read.', inputSchema: {} }], runtimeContext: { user_id: scope.userId } as never }
  const load = vi.fn(), sent: NativeToolTurnInput[] = []
  const ai = { chatCompletionWithTools: async (input: NativeToolTurnInput) => {
    await input.inspectMainInput?.({ request: { messages: input.messages } } as never)
    sent.push(input)
    return { content: 'ok', stopReason: 'final', toolCalls: [] }
  } }
  for (const compaction_generation of [0, 133]) {
    const { db, queries } = createRecordingKysely(() => [])
    const state = { run: { id: id(90), tenant_id: scope.tenantId }, session: { id: scope.sessionId, compaction_generation,
      source_entity_type: scope.sourceEntityType, source_entity_id: scope.conversationId } }
    sent.length = 0
    try {
      for (let round = 0; round < 3; round++) await dispatchMainRequest({ ai, modelId: 'selected', compactPolicy: policy } as never,
        new ToolBrokerRunConstants(scope.tenantId, id(90)), state as never, db, request, { load, projected: vi.fn() })
      expect(sent).toHaveLength(3)
      for (const input of sent) expect([input.systemPrompt, input.messages, input.tools]).toEqual([request.systemPrompt, request.messages, request.tools])
      // Only a chat with an older generation asks whether a compact stands there, once in the turn.
      expect(queries).toHaveLength(compaction_generation ? 1 : 0)
      expect(load).not.toHaveBeenCalled()
    } finally { await db.destroy() }
  }
})

it('continues an unchanged turn after a threshold read failed, telling SARA and preserving the send check', async () => {
  const { db } = createRecordingKysely(() => [])
  const request: NativeToolTurnInput = { systemPrompt: 'Stable', messages: [{ role: 'user', content: 'a'.repeat(4000) }],
    tools: [], runtimeContext: { user_id: scope.userId } as never, beforeSend: vi.fn(async () => {}) }
  const delivered: NativeToolTurnInput[] = []
  const ai = { chatCompletionWithTools: async (input: NativeToolTurnInput) => {
    await input.inspectMainInput?.({ request: { messages: input.messages } } as never)
    await input.beforeSend?.()
    delivered.push(input)
    return { content: 'ok', stopReason: 'final', toolCalls: [] }
  } }
  const model = { ai, modelId: 'selected', compactPolicy: resolveContextBudgetPolicy({
    runtimeFlags: { context_budget: { context_window_tokens: 1000 } } }) }
  const state = { run: { id: id(90), tenant_id: scope.tenantId }, session: { id: scope.sessionId, compaction_generation: 0,
    source_entity_type: scope.sourceEntityType, source_entity_id: scope.conversationId } }
  try {
    await dispatchMainRequest(model as never, new ToolBrokerRunConstants(scope.tenantId, id(90)), state as never, db,
      request, { load: async () => { throw new Error('timeout') }, projected: vi.fn() })
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.messages).toEqual(request.messages)
    expect(delivered[0]!.systemPrompt).toContain('compaction was skipped')
    expect(request.beforeSend).toHaveBeenCalledTimes(2)
  } finally { await db.destroy() }
})

it('does not send a compaction that would not be smaller: the request stays, no note, no generation and one receipt', async () => {
  const saved = vi.spyOn(persistence, 'persistCompactionBlock').mockResolvedValue(undefined)
  const { db } = createRecordingKysely(() => [])
  const request: NativeToolTurnInput = { systemPrompt: 'Stable', messages: [{ role: 'user', content: 'a'.repeat(4000) }],
    tools: [], runtimeContext: { user_id: scope.userId } as never }
  const delivered: NativeToolTurnInput[] = []
  const ai = { chatCompletionWithTools: async (input: NativeToolTurnInput) => {
    await input.inspectMainInput?.({ request: { messages: input.messages } } as never)
    delivered.push(input)
    return { content: 'ok', stopReason: 'final', toolCalls: [] }
  } }
  const model = { ai, modelId: 'selected', compactPolicy: resolveContextBudgetPolicy({ runtimeFlags: { context_budget: { context_window_tokens: 1000 } } }) }
  const state = { run: { id: id(90), tenant_id: scope.tenantId }, session: { id: scope.sessionId, compaction_generation: 0,
    source_entity_type: scope.sourceEntityType, source_entity_id: scope.conversationId } }
  const rows = [part(1, 1, 'user', 'w'.repeat(6000), { messageId: id(21) }), part(1, 2, 'tool_result', 'old', { stepId: id(40) }),
    part(1, 3, 'tool_result', 'new', { stepId: id(41) })]
  const projected = vi.fn()
  const host = { load: async () => ({ all: rows.map(row => ({ ...row })), profile: '', tail: [], groups: new Map(), runId: 'live',
    dropped: 0, verify: async () => {} }), projected }
  const constants = new ToolBrokerRunConstants(scope.tenantId, id(90))
  try {
    for (let round = 0; round < 2; round++) await dispatchMainRequest(model as never, constants, state as never, db, request, host)
    expect(delivered.map(input => input.messages)).toEqual([request.messages, request.messages])
    expect(projected).not.toHaveBeenCalled()
    expect(constants.compactReader).toBeUndefined()
    expect(state.session.compaction_generation).toBe(0)
    expect(saved).toHaveBeenCalledOnce()
    expect(saved.mock.calls[0]![0]).toMatchObject({ generation: 0, receiptOnly: true, metadata: { context_budget_report: { outcome: 'not_sent' } } })
  } finally { saved.mockRestore(); await db.destroy() }
})

it('does not ask for a working note again after one ran out of time on the same model for a request no larger', async () => {
  const saved = vi.spyOn(persistence, 'persistCompactionBlock').mockResolvedValue(undefined)
  const { db } = createRecordingKysely(() => [{ metadata: saved.mock.calls.at(-1)?.[0].metadata }])
  const request: NativeToolTurnInput = { systemPrompt: 'Stable', messages: [{ role: 'user', content: 'a'.repeat(30_000) }],
    tools: [], runtimeContext: { user_id: scope.userId } as never }
  let notes = 0
  const ai = { chatCompletionWithTools: async (input: NativeToolTurnInput) => {
    await input.inspectMainInput?.({ request: { messages: input.messages } } as never)
    if (input.runtimeContext?.metadata?.workload === 'chat.compact_note') {
      notes++
      throw Object.assign(new Error('deadline'), { code: 'PROVIDER_TIMEOUT' })
    }
    return { content: 'ok', stopReason: 'final', toolCalls: [] }
  } }
  const model = { ai, modelId: 'selected', compactPolicy: resolveContextBudgetPolicy({ runtimeFlags: { context_budget: { context_window_tokens: 1000 } } }) }
  const state = { run: { id: id(90), tenant_id: scope.tenantId }, session: { id: scope.sessionId, compaction_generation: 0,
    source_entity_type: scope.sourceEntityType, source_entity_id: scope.conversationId } }
  const rows = [part(1, 1, 'user', 'hi', { messageId: id(21) })]
  const grow = (n: number) => rows.push(part(1, n, 'tool_result', 'r'.repeat(20_000), { stepId: id(40 + n) }))
  const host = { load: async () => ({ all: rows.map(row => ({ ...row })), profile: '', tail: [], groups: new Map(), runId: 'live',
    dropped: 0, verify: async () => {} }), projected: vi.fn() }
  const send = () => dispatchMainRequest(model as never, new ToolBrokerRunConstants(scope.tenantId, id(90)), state as never, db, request, host)
  try {
    grow(2); grow(3)
    await send()
    expect(notes).toBe(1)
    expect(saved.mock.calls[0]![0].metadata).toMatchObject({ note_timeout: { model: 'selected' }, context_budget_report: { note_status: 'failed' } })
    grow(4)
    await send()
    expect(notes).toBe(1)
    expect(saved.mock.calls[1]![0].metadata).toMatchObject({ note_timeout: saved.mock.calls[0]![0].metadata.note_timeout,
      context_budget_report: { note_status: 'not_asked' } })
  } finally { saved.mockRestore(); await db.destroy() }
})
