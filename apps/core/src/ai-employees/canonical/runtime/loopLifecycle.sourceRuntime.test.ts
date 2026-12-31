import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'

import type { AgentLoopRunInput } from '../../types'
import type { getDatabase } from '../../../config/database'
import {
  assertChatRunCommitLease,
  createChatReplyStreamLegacyLookup,
  createZeroProviderChatReceiptRunRecord,
  disabledAssistantRunIdsFromChatContext,
  emitChatWorkingStateEvent,
  emitChatReasoningDelta,
  emitChatReplyDelta,
  emitChatReplyStreamInterrupted,
  flushChatReplyStreamBuffers,
  hashText,
  resolveSourceRuntime,
} from './loopLifecycle'
import { runtimeEventDedupId } from './emitRuntimeEvent'
import { isAgentRuntimeDurabilityReady } from './schemaReadiness'

it('persists requested and confirmed sources in the working-state params consumed by live and refetch', async () => {
  const rows: Array<Record<string, any>> = []
  const wakes: CompiledQuery[] = []
  const db = {
    selectFrom: () => {
      const query: any = { select: () => query, where: () => query,
        executeTakeFirst: async () => undefined }
      return query
    },
    insertInto: () => ({ values: (row: Record<string, any>) => ({
      returning: (expression: { toOperationNode(): any }) => {
        wakes.push(new PostgresQueryCompiler().compileQuery(expression.toOperationNode()))
        return { execute: async () => { rows.push(row) } }
      },
    }) }),
  }
  for (const phase of ['requested', 'confirmed'] as const) {
    await emitChatWorkingStateEvent({ db: db as any, tenantId: 'tenant', sessionId: 'session',
      runId: 'run', threadId: 'thread', stepIndex: 1, toolName: 'connected_system_read',
      presentationScope: 'primary', phase: phase === 'requested' ? 'started' : 'completed',
      status: phase === 'requested' ? 'running' : 'complete', source: {
        provider: 'sevdesk', capability_id: 'sevdesk.invoice.semantic',
        capability_version: '1.0.0', connection_id: 'sevdesk-account', phase,
      } })
  }
  expect(wakes).toHaveLength(2)
  for (const wake of wakes) {
    expect(wake.sql).toContain('pg_notify(')
    expect(wake.parameters[0]).toBe('sara_chat_message_persisted')
    expect(JSON.parse(String(wake.parameters[1]))).toEqual({ event_type: 'chat.progress',
      tenant_id: 'tenant', thread_id: 'thread', session_id: 'session', run_id: 'run' })
  }
  expect(rows.map((row) => row.event_payload.params)).toEqual(
    ['requested', 'confirmed'].map((phase) => ({ source_provider: 'sevdesk',
      source_capability_id: 'sevdesk.invoice.semantic', source_capability_version: '1.0.0',
      source_connection_id: 'sevdesk-account', source_phase: phase }))
  )
})

describe('chat run context exclusion', () => {
  const understanding = {
    role: 'assistant',
    semantic_type: 'understanding',
    ai_context_enabled: false,
    agent_session_run_id: 'run-1',
  }

  it('keeps the run available when only its understanding row is context-disabled', () => {
    expect(disabledAssistantRunIdsFromChatContext({ messages: [understanding] })).toEqual(new Set())
    expect(
      disabledAssistantRunIdsFromChatContext({
        messages: [
          understanding,
          { ...understanding, semantic_type: 'plain', ai_context_enabled: true },
        ],
      })
    ).toEqual(new Set())
  })

  it.each([false, true])(
    'preserves an explicitly disabled final in either row order (%s)',
    (reverse) => {
      const messages = [understanding, { ...understanding, semantic_type: 'plain' }]
      expect(
        disabledAssistantRunIdsFromChatContext({
          messages: reverse ? messages.reverse() : messages,
        })
      ).toEqual(new Set(['run-1']))
    }
  )

  it('retains legacy final-message exclusions without a semantic type', () => {
    expect(
      disabledAssistantRunIdsFromChatContext({
        messages: [
          { ...understanding, semantic_type: null },
          { ...understanding, semantic_type: undefined, agent_session_run_id: 'run-2' },
          {
            ...understanding,
            role: 'user',
            semantic_type: 'plain',
            agent_session_run_id: 'user-run',
          },
        ],
      })
    ).toEqual(new Set(['run-1', 'run-2']))
  })
})

vi.mock('./schemaReadiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./schemaReadiness')>()),
  isAgentRuntimeDurabilityReady: vi.fn().mockResolvedValue(true),
}))

function input(overrides: Partial<AgentLoopRunInput>): AgentLoopRunInput {
  return {
    tenantId: 'tenant-1',
    agentId: 'agent-1',
    versionId: 'canonical',
    source: 'heartbeat',
    requestedByUserId: null,
    triggerId: 'session-1',
    reason: 'scheduled_recheck',
    overrideVersionId: 'canonical',
    ...overrides,
  }
}

describe('resolveSourceRuntime research mapping', () => {
  it('preserves an explicit persisted research tuple', () => {
    expect(
      resolveSourceRuntime(
        input({
          sourceType: 'research',
          sessionType: 'research',
          sourceEntityType: 'agent_subprocess_dispatch',
          sourceEntityId: 'dispatch-1',
          taskId: null,
        })
      )
    ).toEqual({
      sourceType: 'research',
      sessionType: 'research',
      sourceEntityType: 'agent_subprocess_dispatch',
      sourceEntityId: 'dispatch-1',
    })
  })

  it('derives the research runtime tuple from the source type fallback', () => {
    expect(
      resolveSourceRuntime(
        input({
          sourceType: 'research',
          sourceEntityId: 'dispatch-1',
        })
      )
    ).toEqual({
      sourceType: 'research',
      sessionType: 'research',
      sourceEntityType: 'agent_subprocess_dispatch',
      sourceEntityId: 'dispatch-1',
    })
  })

  it('derives research from the dispatch entity without falling back to task', () => {
    expect(
      resolveSourceRuntime(
        input({
          sourceEntityType: 'agent_subprocess_dispatch',
          sourceEntityId: 'dispatch-1',
        })
      )
    ).toEqual({
      sourceType: 'research',
      sessionType: 'research',
      sourceEntityType: 'agent_subprocess_dispatch',
      sourceEntityId: 'dispatch-1',
    })
  })

  it('rejects contradictory persisted source discriminators', () => {
    expect(() =>
      resolveSourceRuntime(
        input({
          sessionType: 'research',
          sourceEntityType: 'task',
          sourceEntityId: 'dispatch-1',
        })
      )
    ).toThrow('AI_EMPLOYEE_SOURCE_TUPLE_INVALID')
  })
})

describe('zero-provider Chat result receipt run owner', () => {
  beforeEach(() => {
    vi.mocked(isAgentRuntimeDurabilityReady).mockResolvedValue(true)
  })

  function database(visibleRun: { id: string } | undefined = { id: 'receipt-run' }) {
    const writes: Record<string, unknown>[] = []
    const predicates: unknown[][] = []
    const query = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn(),
      forNoKeyUpdate: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue(visibleRun),
    }
    query.where.mockImplementation((...args: unknown[]) => {
      predicates.push(args)
      return query
    })
    const db = {
      insertInto: vi.fn(() => ({
        values(value: Record<string, unknown>) {
          writes.push(value)
          return this
        },
        returningAll() {
          return this
        },
        async executeTakeFirstOrThrow() {
          return writes.at(-1)
        },
      })),
      updateTable: vi.fn(),
      selectFrom: vi.fn(() => query),
    }
    return {
      db: db as unknown as ReturnType<typeof getDatabase>,
      writes,
      predicates,
      query,
      raw: db,
    }
  }

  const receiptInput = {
    runId: 'receipt-run',
    tenantId: 'tenant-1',
    sessionId: 'session-1',
    decisionStateBefore: 'done_candidate',
    now: new Date('2026-10-07T06:00:00Z'),
    deliveryReceipt: { dispatch_id: 'dispatch-1', result_id: 'result-1' },
  }

  it('creates its own durable lease with no model, prompt, policy, tools, usage or session write', async () => {
    const fixture = database()
    const run = await createZeroProviderChatReceiptRunRecord(fixture.db, receiptInput)

    expect(fixture.raw.insertInto).toHaveBeenCalledWith('agent_session_run')
    expect(fixture.writes).toHaveLength(1)
    expect(run).toMatchObject({
      id: receiptInput.runId,
      tenant_id: receiptInput.tenantId,
      session_id: receiptInput.sessionId,
      run_type: 'chat',
      execution_mode: 'native',
      agent_loop_version: 'canonical',
      prompt_hash: null,
      policy_id: null,
      model_id: null,
      chat_turn_id: null,
      tool_scope_hash: hashText(JSON.stringify([])),
      tool_scope_snapshot_json: {
        schema: 'canonical_agent_tool_scope_snapshot.v1',
        source_type: 'chat',
        tools: [],
        delivery_receipt: receiptInput.deliveryReceipt,
        read_history: { schema: 'sara.chat-run.read-history.v1',
          sources: 'tool_broker_run', knowledge: 'tool_broker_run' },
      },
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      error_json: null,
      finished_at: null,
      lease_owner: expect.any(String),
      lease_generation: 1,
      lease_expires_at: new Date(receiptInput.now.getTime() + 60_000),
    })
    expect(fixture.writes[0]?.lease_owner).toBe(run.lease_owner)
    expect(fixture.raw.updateTable).not.toHaveBeenCalled()
  })

  it('does not create an unfenced delivery run when durable leases are unavailable', async () => {
    vi.mocked(isAgentRuntimeDurabilityReady).mockResolvedValue(false)
    const fixture = database()
    await expect(
      createZeroProviderChatReceiptRunRecord(fixture.db, receiptInput)
    ).rejects.toMatchObject({ code: 'RUN_LEASE_LOST' })
    expect(fixture.raw.insertInto).not.toHaveBeenCalled()
    expect(fixture.raw.updateTable).not.toHaveBeenCalled()
  })

  it('fences the exact unfinished tenant/session/run and lease at DB statement time', async () => {
    const fixture = database()
    await assertChatRunCommitLease(fixture.db, {
      tenantId: 'tenant-1',
      sessionId: 'session-1',
      runId: 'receipt-run',
      leaseOwner: 'owner-1',
      leaseGeneration: 3,
    })
    expect(fixture.raw.selectFrom).toHaveBeenCalledWith('agent_session_run')
    expect(fixture.predicates.slice(0, 6)).toEqual([
      ['tenant_id', '=', 'tenant-1'],
      ['session_id', '=', 'session-1'],
      ['id', '=', 'receipt-run'],
      ['finished_at', 'is', null],
      ['lease_owner', '=', 'owner-1'],
      ['lease_generation', '=', 3],
    ])
    const time = fixture.predicates[6]
    expect(time?.slice(0, 2)).toEqual(['lease_expires_at', '>'])
    expect(
      (time?.[2] as { toOperationNode(): { sqlFragments: readonly string[] } }).toOperationNode()
        .sqlFragments
    ).toEqual(['statement_timestamp()'])
    expect(fixture.query.forNoKeyUpdate).toHaveBeenCalledOnce()
  })

  it('refuses a stale, expired, foreign or already-terminal run rather than writing', async () => {
    const fixture = database(undefined)
    fixture.query.executeTakeFirst.mockResolvedValue(undefined)
    await expect(
      assertChatRunCommitLease(fixture.db, {
        tenantId: 'tenant-1',
        sessionId: 'session-1',
        runId: 'receipt-run',
        leaseOwner: 'stale-owner',
        leaseGeneration: 1,
      })
    ).rejects.toMatchObject({ code: 'RUN_LEASE_LOST' })
    expect(fixture.raw.insertInto).not.toHaveBeenCalled()
    expect(fixture.raw.updateTable).not.toHaveBeenCalled()
  })
})


it('journals safe reply deltas as replayable UI output with commit-atomic notify and idempotent offsets', async () => {
  const queries: CompiledQuery[] = [], ids = new Set<string>()
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  vi.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async query => {
    queries.push(query)
    if (query.sql.includes('from "agent_session_pending_event"')) return { rows: [] }
    const id = String(query.parameters[0])
    if (ids.has(id)) return { rows: [] }
    ids.add(id)
    return { rows: [{ wake: '' }] }
  })
  const scope = { db, tenantId: 'tenant', threadId: 'thread', userMessageId: 'message', turnId: 'turn',
    sessionId: 'session', runId: 'run', streamId: 'reply-tool', offset: 0,
    legacyReplyStreamIds: createChatReplyStreamLegacyLookup({ db, tenantId: 'tenant', sessionId: 'session' }) }
  expect(await emitChatReplyDelta({ ...scope, content: 'A🙂' })).toBe(true)
  expect(await emitChatReplyDelta({ ...scope, content: 'A🙂' })).toBe(false)
  expect(await emitChatReplyStreamInterrupted({ ...scope, offset: 2 })).toBe(true)
  const reasoningScope = { ...scope, streamId: 'run:reasoning' }
  expect(await emitChatReasoningDelta({ ...reasoningScope, content: 'A🙂' })).toBe(true)
  expect(await emitChatReasoningDelta({ ...reasoningScope, content: 'A🙂' })).toBe(false)
  await expect(emitChatReplyDelta({ ...scope, offset: -1, content: 'invalid' })).rejects.toThrow()
  // Answer parts stay buffered until a section border; the turn end stores the open section.
  await flushChatReplyStreamBuffers({ tenantId: 'tenant', runId: 'run', turnId: 'turn' })
  const legacyReads = queries.filter(query => query.sql.includes('from "agent_session_pending_event"'))
  const inserts = queries.filter(query => query.sql.includes('on conflict ("id") do nothing'))
  // One session guard read answers every answer part of the turn, not one read per part.
  expect(legacyReads).toHaveLength(1)
  expect(legacyReads[0]!.sql).toContain('"dedupe_key" like')
  expect(legacyReads[0]!.parameters).toEqual(['tenant', 'session', 'chat.reply.stream:%'])
  // One section, one statement: answer plus interruption marker in one multi-row insert, the
  // thinking section in another, instead of one statement per part.
  expect(inserts).toHaveLength(2)
  const q = inserts[0]!
  expect(q.sql).toContain('on conflict ("id") do nothing')
  expect(q.sql).toContain('returning pg_notify(')
  const answerRows = q.parameters.filter(value => value && typeof value === 'object' && 'kind' in value) as any[]
  expect(answerRows).toHaveLength(2)
  expect(answerRows[0]).toMatchObject({ kind: 'reply_delta', tenant_id: 'tenant', thread_id: 'thread',
    user_message_id: 'message', chat_turn_id: 'turn', session_id: 'session', run_id: 'run',
    stream_id: 'reply-tool', offset: 0, content: 'A🙂' })
  // created_at and processed_at are both supplied with the same instant: never pending model input.
  const dates = q.parameters.filter(value => value instanceof Date)
  expect(dates).toHaveLength(4)
  expect(dates[0]).toBe(dates[1])
  expect(dates[2]).toBe(dates[3])
  const interrupted = answerRows[1]
  expect(interrupted).toMatchObject({ kind: 'reply_stream_interrupted', offset: 2, stream_partial: true })
  expect(interrupted).not.toHaveProperty('content')
  // Thinking uses its own stream id and a monotonic offset; the same fragment is written once.
  const reasoningInsert = inserts[1]!
  const reasoning = reasoningInsert.parameters.find(value => value && typeof value === 'object' && 'kind' in value) as any
  expect(reasoning).toMatchObject({ kind: 'reasoning_delta', stream_id: 'run:reasoning',
    offset: 0, content: 'A🙂' })
  await db.destroy()
})

it('skips the reply insert for a pre-cutover legacy row and keeps the guard at one read per turn', async () => {
  const legacyId = runtimeEventDedupId('chat.reply.stream', 'tenant', 'turn-legacy', 'run', 'reply-tool', '0', 'reply_delta')
  const queries: CompiledQuery[] = []
  const db = new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  vi.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async query => {
    queries.push(query)
    if (query.sql.includes('from "agent_session_pending_event"')) return { rows: [{ id: legacyId }] }
    return { rows: [{ wake: '' }] }
  })
  const scope = { db, tenantId: 'tenant', threadId: 'thread', userMessageId: 'message', turnId: 'turn-legacy',
    sessionId: 'session', runId: 'run', streamId: 'reply-tool', offset: 0,
    legacyReplyStreamIds: createChatReplyStreamLegacyLookup({ db, tenantId: 'tenant', sessionId: 'session' }) }
  expect(await emitChatReplyDelta({ ...scope, content: 'A' })).toBe(false)
  expect(await emitChatReplyDelta({ ...scope, offset: 1, content: 'B' })).toBe(true)
  await flushChatReplyStreamBuffers({ tenantId: 'tenant', runId: 'run', turnId: 'turn-legacy' })
  expect(queries.filter(query => query.sql.includes('from "agent_session_pending_event"'))).toHaveLength(1)
  expect(queries.filter(query => query.sql.includes('on conflict ("id") do nothing'))).toHaveLength(1)
  await db.destroy()
})
