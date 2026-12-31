import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDatabase } from '../../config/database'

type InsertedRows = Record<string, Array<Record<string, unknown>>>

const sourceThread = {
  id: '00000000-0000-4000-8000-000000000101',
  tenant_id: '00000000-0000-4000-8000-000000000001',
  owner_user_id: '00000000-0000-4000-8000-0000000000aa',
  visibility: 'private',
  context_type: 'none',
  context_id: null,
  detected_entities: [],
  hat_id: null,
  assigned_agent_id: null,
  agent_loop_version: 'canonical',
  last_agent_session_id: null,
  last_agent_run_id: null,
  last_processed_user_message_id: null,
  agent_status: 'idle',
  agent_status_updated_at: null,
  current_mode: 'standard',
  title: 'Source chat',
  is_archived: false,
  created_at: new Date('2026-07-09T09:00:00.000Z'),
  updated_at: new Date('2026-07-09T09:05:00.000Z'),
}

const sourceMessages = [
  {
    id: '00000000-0000-4000-8000-000000000201',
    thread_id: sourceThread.id,
    role: 'user',
    content: 'Enabled message',
    reasoning_content: null,
    used_snippets: [],
    sources: [],
    agent_session_id: null,
    agent_session_run_id: null,
    ai_context_enabled: true,
    ai_context_toggled_at: null,
    ai_context_toggled_by: null,
    created_at: new Date('2026-07-09T09:01:00.000Z'),
  },
  {
    id: '00000000-0000-4000-8000-000000000202',
    thread_id: sourceThread.id,
    role: 'assistant',
    content: 'Excluded assistant message',
    reasoning_content: null,
    used_snippets: [],
    sources: [],
    agent_session_id: '00000000-0000-4000-8000-000000000301',
    agent_session_run_id: '00000000-0000-4000-8000-000000000302',
    ai_context_enabled: false,
    ai_context_toggled_at: new Date('2026-07-09T09:02:00.000Z'),
    ai_context_toggled_by: '00000000-0000-4000-8000-0000000000aa',
    created_at: new Date('2026-07-09T09:02:00.000Z'),
  },
]

const sourceBrokerSessions = [
  {
    id: '00000000-0000-4000-8000-000000000401',
    tenant_id: sourceThread.tenant_id,
    agent_session_id: '00000000-0000-4000-8000-000000000301',
    chat_thread_id: sourceThread.id,
    origin_chat_turn_id: '00000000-0000-4000-8000-000000000402',
    capability_graph_snapshot_id: null,
    status: 'idle',
    goal: 'Read the latest invoices',
    capability_refs_json: [{ id: 'moco.invoice.semantic', version: '1.0.0', provider: 'moco' }],
    state_json: { record_refs: ['moco:invoice:42'] },
    summary_json: { status: 'success' },
    source_refs_json: [{ kind: 'uconnector_connection', entity_id: 'connection-1' }],
    last_broker_run_id: '00000000-0000-4000-8000-000000000403',
    expires_at: new Date('2030-07-09T09:05:00.000Z'),
    closed_at: null,
    created_at: new Date('2026-07-09T09:02:00.000Z'),
    updated_at: new Date('2026-07-09T09:03:00.000Z'),
  },
]

function buildFakeDb(inserted: InsertedRows) {
  class SelectQuery {
    private filters: Array<{ column: string; op: string; value: unknown }> = []

    constructor(private readonly table: string) {}

    selectAll() {
      return this
    }

    where(column: unknown, op?: string, value?: unknown) {
      // A raw SQL predicate (the anchor bound) is not evaluated by this fake.
      if (typeof column === 'string') this.filters.push({ column: column.split('.').pop() ?? column, op: op!, value })
      return this
    }

    select() {
      return this
    }

    $if(condition: boolean, then: (query: this) => this) {
      return condition ? then(this) : this
    }

    async executeTakeFirst() {
      return (await this.execute())[0]
    }

    orderBy() {
      return this
    }

    limit() {
      return this
    }

    async execute() {
      const rows =
        this.table === 'chat_messages'
          ? sourceMessages
          : this.table === 'chat_message_attachments'
            ? []
            : this.table === 'tool_broker_session'
              ? sourceBrokerSessions
              : []

      return rows.filter((row) =>
        this.filters.every((filter) => {
          const actual = (row as any)[filter.column]
          if (filter.op === '=') return actual === filter.value
          if (filter.op === 'in' && Array.isArray(filter.value))
            return filter.value.includes(actual)
          return true
        })
      )
    }
  }

  const selectFrom = vi.fn((table: string) => new SelectQuery(table.split(' ')[0]!))

  const insertInto = vi.fn((table: string) => ({
    values: (row: Record<string, unknown>) => {
      inserted[table] = inserted[table] ?? []
      inserted[table].push(row)
      return {
        returningAll: () => ({
          executeTakeFirstOrThrow: async () => ({
            ...row,
            updated_at: row.updated_at ?? new Date('2026-07-09T09:06:00.000Z'),
          }),
        }),
        execute: async () => undefined,
      }
    },
  }))

  return {
    selectFrom,
    insertInto,
    transaction: () => ({
      execute: async (callback: (trx: unknown) => Promise<unknown>) =>
        callback({ selectFrom, insertInto }),
    }),
  }
}

vi.mock('../../config/database', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: vi.fn(() => buildFakeDb({})),
}))

vi.mock('../../toolbroker/runtime', () => ({
  getToolBrokerHarnessReadiness: vi.fn().mockResolvedValue({ schema_ready: true }),
  getCaseResearchReadiness: vi.fn().mockResolvedValue({
    feature_enabled: false,
    schema_ready: false,
    ready: false,
    unavailable_reason: 'Disabled in unit test.',
  }),
  getMemoryFirewallReadiness: vi.fn().mockResolvedValue({
    feature_enabled: false,
    worker_enabled: false,
    schema_ready: false,
    ready: false,
    unavailable_reason: 'Disabled in unit test.',
  }),
  getToolBrokerBriefReadiness: vi.fn().mockResolvedValue({
    feature_enabled: false,
    worker_queue_enabled: false,
    broker_schema_ready: false,
    workplanner_schema_ready: false,
    schema_ready: false,
    ready: false,
    unavailable_reason: 'Disabled in unit test.',
  }),
}))

import { ChatService } from '../ChatService'

function buildThreadLookupDb() {
  const whereCalls: unknown[][] = []
  const query = {
    selectAll: vi.fn(),
    where: vi.fn(),
    forNoKeyUpdate: vi.fn(),
    executeTakeFirst: vi.fn(),
  }

  query.selectAll.mockReturnValue(query)
  query.where.mockImplementation((...args: unknown[]) => {
    whereCalls.push(args)
    return query
  })
  query.forNoKeyUpdate.mockReturnValue(query)
  query.executeTakeFirst.mockResolvedValue(sourceThread)

  const selectFrom = vi.fn(() => query)

  return {
    db: { selectFrom } as unknown as ReturnType<typeof getDatabase>,
    selectFrom,
    query,
    whereCalls,
  }
}

function expectExactThreadVisibility(
  lookup: ReturnType<typeof buildThreadLookupDb>,
  threadId: string,
  tenantId: string,
  requesterId: string
) {
  expect(lookup.whereCalls.slice(0, 2)).toEqual([
    ['id', '=', threadId],
    ['tenant_id', '=', tenantId],
  ])

  const visibilityWhere = lookup.whereCalls.find(([condition]) => typeof condition === 'function')
  expect(visibilityWhere).toBeDefined()

  const expressionBuilder = Object.assign(
    (column: string, operator: string, value: unknown) => ({ column, operator, value }),
    { or: (expressions: unknown[]) => ({ or: expressions }) }
  )
  const predicate = (visibilityWhere?.[0] as (eb: typeof expressionBuilder) => unknown)(
    expressionBuilder
  )

  expect(predicate).toEqual({
    or: [
      { column: 'owner_user_id', operator: '=', value: requesterId },
      { column: 'visibility', operator: '=', value: 'tenant' },
    ],
  })
}

describe('ChatService getThreadById locking', () => {
  it('uses an injected transaction and preserves tenant/requester predicates when locked', async () => {
    const lookup = buildThreadLookupDb()
    vi.mocked(getDatabase).mockClear()
    const service = new ChatService(lookup.db)

    await service.getThreadById(
      sourceThread.id,
      sourceThread.tenant_id,
      sourceThread.owner_user_id,
      { lock: 'no_key_update' }
    )

    expect(getDatabase).not.toHaveBeenCalled()
    expect(lookup.selectFrom).toHaveBeenCalledWith('chat_threads')
    expectExactThreadVisibility(
      lookup,
      sourceThread.id,
      sourceThread.tenant_id,
      sourceThread.owner_user_id
    )
    expect(lookup.query.forNoKeyUpdate).toHaveBeenCalledTimes(1)
  })

  it('keeps the default database path and does not lock by default', async () => {
    const lookup = buildThreadLookupDb()
    vi.mocked(getDatabase).mockClear()
    vi.mocked(getDatabase).mockImplementationOnce(() => lookup.db)
    const service = new ChatService()

    await service.getThreadById(sourceThread.id, sourceThread.tenant_id, sourceThread.owner_user_id)

    expect(getDatabase).toHaveBeenCalledTimes(1)
    expect(lookup.selectFrom).toHaveBeenCalledWith('chat_threads')
    expectExactThreadVisibility(
      lookup,
      sourceThread.id,
      sourceThread.tenant_id,
      sourceThread.owner_user_id
    )
    expect(lookup.query.forNoKeyUpdate).not.toHaveBeenCalled()
  })
})

/** What a jsonb value handed to the driver says. */
const stored = (value: unknown) => JSON.parse((value as any).toOperationNode().parameters[0].value)

describe('ChatService context exclusion behavior', () => {
  let inserted: InsertedRows
  let service: ChatService

  beforeEach(() => {
    inserted = {}
    service = new ChatService()
    ;(service as any).db = buildFakeDb(inserted)
    vi.spyOn(service, 'getThreadById').mockResolvedValue(sourceThread as any)
    vi.spyOn(service as any, 'assertOrdinaryThreadMutation').mockResolvedValue(undefined)
  })

  it('preserves ai_context_enabled state and audit fields when forking a thread', async () => {
    await service.branchThread(
      sourceThread.id,
      sourceThread.tenant_id,
      { until_message_id: sourceMessages[1].id },
      sourceThread.owner_user_id
    )

    expect(inserted.chat_messages).toHaveLength(2)
    expect(inserted.chat_messages[0]).toMatchObject({
      content: 'Enabled message',
      ai_context_enabled: true,
      ai_context_toggled_at: null,
      ai_context_toggled_by: null,
    })
    expect(inserted.chat_messages[1]).toMatchObject({
      content: 'Excluded assistant message',
      ai_context_enabled: false,
      ai_context_toggled_at: sourceMessages[1].ai_context_toggled_at,
      ai_context_toggled_by: sourceMessages[1].ai_context_toggled_by,
    })
    expect(inserted.tool_broker_session).toEqual([
      expect.objectContaining({
        tenant_id: sourceThread.tenant_id,
        agent_session_id: null,
        origin_chat_turn_id: null,
        status: 'idle',
        last_broker_run_id: null,
      }),
    ])
    expect(stored(inserted.tool_broker_session![0]!.state_json)).toEqual({ record_refs: ['moco:invoice:42'] })
    expect(stored(inserted.tool_broker_session![0]!.source_refs_json)).toEqual(sourceBrokerSessions[0]!.source_refs_json)
    expect(inserted.tool_broker_session_event).toEqual([
      expect.objectContaining({
        event_type: 'session.forked',
      }),
    ])
    expect(stored(inserted.tool_broker_session_event![0]!.safe_payload_json)).toMatchObject({
      source_session_id: sourceBrokerSessions[0].id,
      context_state_copied: true,
    })
  })
})
