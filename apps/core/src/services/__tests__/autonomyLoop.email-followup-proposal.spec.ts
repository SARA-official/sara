import { describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Kysely as KyselyType,
} from 'kysely'
import type { CoreEngineCommand, CoreEngineResult } from '../../coreengine'
import type { Database } from '../../config/database'
import {
  AutonomyEmailFollowupProposalAdapter,
  AutonomyLoopService,
  type AutonomyEmailFollowupProposalInput,
} from '../AutonomyLoopService'

vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../AutonomyRuntimeService', () => ({ autonomyRuntimeService: {} }))
vi.mock('../PreparedFeedService', () => ({ preparedFeedService: {} }))
vi.mock('../AgenticEngineService', () => ({ agenticEngineService: {} }))
vi.mock('../ProposalGovernanceService', () => ({ proposalGovernanceService: {} }))
vi.mock('../prepared-metadata/PreparedEmailIntelligenceService', () => ({
  preparedEmailIntelligenceService: { lookupMessage: vi.fn().mockResolvedValue(null) },
}))

const source = {
  tenantId: 'tenant-1',
  userId: 'user-1',
  hatId: 'hat-florence',
  sourceId: 'email-1',
  title: 'Renewal timing',
  summary: 'Confirm the renewal date with the sender.',
  preparedAt: new Date('2026-09-29T08:00:00.000Z'),
  suggestedActions: [
    {
      tool: 'task.create',
      intent: 'tasks.create',
      payload_preview: { title: 'Confirm renewal date' },
    },
  ],
}

const input: AutonomyEmailFollowupProposalInput = {
  ...source,
  agentId: 'agent-florence',
  interactionId: 'interaction-1',
  sourceTitle: source.title,
  sourceSummary: source.summary,
  sourceSuggestedActions: source.suggestedActions,
  sourcePreparedAt: source.preparedAt,
  title: `Follow up: ${source.title}`,
  summary: source.summary,
  actions: [
    {
      tool: 'task.create',
      intent: 'tasks.create',
      payload_preview: { title: 'Confirm renewal date' },
    },
  ],
  plan: { config_hash: 'configuration-1' },
}

type WhereClause = [column: string, operator: string, value: unknown]
type JoinRef = [left: string, operator: string, right: string]

function makeSourceDatabase(overrides: Record<string, unknown> = {}) {
  const fixture = {
    tenant_id: source.tenantId,
    user_id: source.userId,
    hat_id: source.hatId,
    source_type: 'email_message',
    source_id: source.sourceId,
    feed_state: 'ready',
    title: source.title,
    summary: source.summary,
    suggested_actions: source.suggestedActions,
    prepared_at: source.preparedAt,
    user_state: 'seen',
    message_id: source.sourceId,
    direction: 'inbound',
    deleted_at: null,
    ...overrides,
  }
  const clauses: WhereClause[] = []
  const joinRefs: JoinRef[] = []
  const joinBuilder = {
    onRef(left: string, operator: string, right: string) {
      joinRefs.push([left, operator, right])
      return joinBuilder
    },
  }
  const queryBuilder = {
    innerJoin(_table: string, callback: (join: typeof joinBuilder) => unknown) {
      callback(joinBuilder)
      return queryBuilder
    },
    select() {
      return queryBuilder
    },
    where(column: string, operator: string, value: unknown) {
      clauses.push([column, operator, value])
      return queryBuilder
    },
    async executeTakeFirst() {
      const expected: Record<string, unknown> = {
        'f.tenant_id': fixture.tenant_id,
        'f.user_id': fixture.user_id,
        'f.hat_id': fixture.hat_id,
        'f.source_type': fixture.source_type,
        'f.source_id': fixture.source_id,
        'f.state': fixture.feed_state,
        'm.tenant_id': fixture.tenant_id,
        'm.user_id': fixture.user_id,
        'm.id': fixture.message_id,
        'm.direction': fixture.direction,
        'm.deleted_at': fixture.deleted_at,
      }
      const matches = clauses.every(([column, operator, value]) => {
        if (!(column in expected)) return false
        if (operator === 'is') return expected[column] === value
        return expected[column] === value
      })
      return matches
        ? {
            id: fixture.message_id,
            title: fixture.title,
            summary: fixture.summary,
            suggested_actions: fixture.suggested_actions,
            prepared_at: fixture.prepared_at,
          }
        : undefined
    },
  }
  const db = {
    selectFrom(table: string) {
      expect(table).toBe('prepared_feed_item as f')
      clauses.length = 0
      joinRefs.length = 0
      return queryBuilder
    },
  } as unknown as KyselyType<Database>

  return { db, clauses, joinRefs }
}

function successfulProposal(proposalId: string): CoreEngineResult {
  return {
    status: 'success',
    action_log_id: null,
    result_json: { proposal_id: proposalId },
    error_json: null,
    assistant_text: '',
    gate: 'proposal_required',
    proposal_id: proposalId,
    anchors: { last_entity_refs: [] },
    schema_version: '1',
    schema_hash: 'test-schema',
    execution: { status: 'executed', mutation_count: 1 },
    system_actions: [],
    links: [],
    errors: [],
    trace_id: 'trace-1',
  }
}

function proposalPayload(command: CoreEngineCommand) {
  const rawIntent = command.raw_intent as {
    intent: string
    payload: Record<string, unknown>
  }
  return { rawIntent: rawIntent.intent, payload: rawIntent.payload }
}

describe('AutonomyEmailFollowupProposalAdapter', () => {
  it('revalidates exact source, gates mail scope, and retries with one stable reviewed proposal key', async () => {
    const { db, clauses, joinRefs } = makeSourceDatabase()
    const engineCalls: CoreEngineCommand[] = []
    const proposalByIdempotencyKey = new Map<string, CoreEngineResult>()
    const engine = {
      async execute(command: CoreEngineCommand) {
        engineCalls.push(command)
        const key = String(command.idempotency_key)
        const prior = proposalByIdempotencyKey.get(key)
        if (prior) return prior
        const created = successfulProposal('proposal-1')
        proposalByIdempotencyKey.set(key, created)
        return created
      },
    }
    const governanceCalls: Array<Record<string, unknown>> = []
    const governance = {
      async assertCanCreate(args: Record<string, unknown>) {
        governanceCalls.push(args)
      },
    }
    const adapter = new AutonomyEmailFollowupProposalAdapter(
      db,
      engine as never,
      governance as never
    )

    const firstProposalId = await adapter.create(input)
    const secondProposalId = await adapter.create({
      ...input,
      interactionId: 'interaction-2',
    })

    expect(firstProposalId).toBe('proposal-1')
    expect(secondProposalId).toBe('proposal-1')
    expect(engineCalls).toHaveLength(2)
    expect(proposalByIdempotencyKey.size).toBe(1)
    expect(engineCalls[0].idempotency_key).toBe(engineCalls[1].idempotency_key)
    expect(engineCalls[0].idempotency_key).not.toContain(input.interactionId)
    expect(governanceCalls).toEqual([
      {
        tenantId: input.tenantId,
        userId: input.userId,
        agentId: input.agentId,
        proposalType: 'next_action',
        sourceFeature: 'mails',
        sourceRoute: '/feed',
        sourceEntityType: 'email_message',
        sourceEntityId: input.sourceId,
      },
      {
        tenantId: input.tenantId,
        userId: input.userId,
        agentId: input.agentId,
        proposalType: 'next_action',
        sourceFeature: 'mails',
        sourceRoute: '/feed',
        sourceEntityType: 'email_message',
        sourceEntityId: input.sourceId,
      },
    ])
    expect(joinRefs).toEqual([
      ['m.tenant_id', '=', 'f.tenant_id'],
      ['m.user_id', '=', 'f.user_id'],
      ['m.id', '=', 'f.source_id'],
    ])
    expect(clauses).toEqual([
      ['f.tenant_id', '=', input.tenantId],
      ['f.user_id', '=', input.userId],
      ['f.hat_id', '=', input.hatId],
      ['f.source_type', '=', 'email_message'],
      ['f.source_id', '=', input.sourceId],
      ['f.state', '=', 'ready'],
      ['m.tenant_id', '=', input.tenantId],
      ['m.user_id', '=', input.userId],
      ['m.id', '=', input.sourceId],
      ['m.direction', '=', 'inbound'],
      ['m.deleted_at', 'is', null],
    ])

    const { rawIntent, payload } = proposalPayload(engineCalls[0])
    expect(rawIntent).toBe('proposals.create')
    expect(payload).toMatchObject({
      interaction_id: input.interactionId,
      agent_id: input.agentId,
      type: 'next_action',
      source_feature: 'mails',
      source_route: '/feed',
      source_entity_type: 'email_message',
      source_entity_id: input.sourceId,
      actions: [
        {
          tool: 'task.create',
          intent: 'tasks.create',
          requires_approval: true,
        },
      ],
      plan: {
        source: {
          source_feature: 'mails',
          source_entity_type: 'email_message',
          source_entity_id: input.sourceId,
        },
        review: { status: 'proposed', auto_execute: false },
      },
    })
    expect(engineCalls[0].actor).toEqual({ type: 'user', id: input.userId })
    expect(engineCalls[0].tenant_id).toBe(input.tenantId)
    expect(clauses.some(([column]) => column.startsWith('s.'))).toBe(false)
  })

  it.each([
    ['cross-tenant feed item', { tenant_id: 'tenant-other' }],
    ['cross-user feed item', { user_id: 'user-other' }],
    ['different source row', { source_id: 'email-other', message_id: 'email-other' }],
    ['deleted email', { deleted_at: new Date() }],
    ['outbound email', { direction: 'outbound' }],
    ['feed item no longer ready', { feed_state: 'stale' }],
    [
      'changed suggested action',
      {
        suggested_actions: [
          {
            tool: 'task.create',
            intent: 'tasks.create',
            payload_preview: { title: 'Different follow-up' },
          },
        ],
      },
    ],
  ])('does not propose for a %s', async (_caseName, overrides) => {
    const { db } = makeSourceDatabase(overrides)
    const engine = { execute: vi.fn() }
    const governance = { assertCanCreate: vi.fn() }
    const adapter = new AutonomyEmailFollowupProposalAdapter(
      db,
      engine as never,
      governance as never
    )

    await expect(adapter.create(input)).resolves.toBeNull()
    expect(governance.assertCanCreate).not.toHaveBeenCalled()
    expect(engine.execute).not.toHaveBeenCalled()
  })

  it('does not call CoreEngine when the exact agent/mail scope is denied', async () => {
    const { db } = makeSourceDatabase()
    const engine = { execute: vi.fn() }
    const governance = {
      assertCanCreate: vi.fn(async (args: Record<string, unknown>) => {
        if (args.agentId !== 'agent-florence') throw new Error('Agent is not allowed for mails')
      }),
    }
    const adapter = new AutonomyEmailFollowupProposalAdapter(
      db,
      engine as never,
      governance as never
    )

    await expect(adapter.create({ ...input, agentId: 'agent-other' })).rejects.toThrow(
      'Agent is not allowed for mails'
    )
    expect(governance.assertCanCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: input.tenantId,
        userId: input.userId,
        agentId: 'agent-other',
        sourceFeature: 'mails',
        sourceEntityType: 'email_message',
        sourceEntityId: input.sourceId,
      })
    )
    expect(engine.execute).not.toHaveBeenCalled()
  })

  it('does not propose a follow-up after a confirmed exact reply in the same mailbox scope', async () => {
    const { db } = makeSourceDatabase()
    const engine = { execute: vi.fn() }
    const governance = { assertCanCreate: vi.fn() }
    const replyState = {
      lookupMessage: vi.fn().mockResolvedValue({
        message_id: input.sourceId,
        policy: { status: 'allowed' },
        signals: [
          {
            signal_key: 'email.reply_state',
            status: 'active',
            confidence_kind: 'deterministic',
            value: { state: 'replied_after_confirmed' },
            source_refs: [`email_message:${input.sourceId}`, 'email_message:outbound-reply'],
          },
        ],
      }),
    }
    const adapter = new AutonomyEmailFollowupProposalAdapter(
      db,
      engine as never,
      governance as never,
      replyState as never
    )

    await expect(adapter.create(input)).resolves.toBeNull()
    expect(replyState.lookupMessage).toHaveBeenCalledWith({
      tenantId: input.tenantId,
      messageId: input.sourceId,
      mailboxOwnerUserId: input.userId,
    })
    expect(governance.assertCanCreate).not.toHaveBeenCalled()
    expect(engine.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['unknown coverage', 'partial', 'unknown_insufficient_coverage', input.sourceId],
    ['possible cross-account reply', 'active', 'reply_outside_thread_possible', input.sourceId],
    ['different source', 'active', 'replied_after_confirmed', 'email-other'],
  ])('keeps %s reviewable', async (_label, status, state, messageId) => {
    const { db } = makeSourceDatabase()
    const engine = { execute: vi.fn().mockResolvedValue(successfulProposal('proposal-1')) }
    const governance = { assertCanCreate: vi.fn() }
    const replyState = {
      lookupMessage: vi.fn().mockResolvedValue({
        message_id: messageId,
        policy: { status: 'allowed' },
        signals: [
          {
            signal_key: 'email.reply_state',
            status,
            confidence_kind: 'deterministic',
            value: { state },
            source_refs: [`email_message:${messageId}`],
          },
        ],
      }),
    }
    const adapter = new AutonomyEmailFollowupProposalAdapter(
      db,
      engine as never,
      governance as never,
      replyState as never
    )

    await expect(adapter.create(input)).resolves.toBe('proposal-1')
    expect(governance.assertCanCreate).toHaveBeenCalledOnce()
    expect(engine.execute).toHaveBeenCalledOnce()
  })

  it('treats terminal email proposals as handled while preserving generic active-only lookup', async () => {
    const whereCalls: unknown[][] = []
    const queryBuilder = {
      select() {
        return queryBuilder
      },
      where(...args: unknown[]) {
        whereCalls.push(args)
        return queryBuilder
      },
      orderBy() {
        return queryBuilder
      },
      limit() {
        return queryBuilder
      },
      async executeTakeFirst() {
        return { id: 'proposal-executed' }
      },
    }
    const db = {
      selectFrom() {
        whereCalls.length = 0
        return queryBuilder
      },
    }
    const service = new AutonomyLoopService(db as never)
    const serviceWithPrivateRead = service as unknown as {
      hasActiveAutonomyProposal(input: {
        tenantId: string
        hatId: string
        sourceType: string
        sourceId: string
      }): Promise<boolean>
    }

    await expect(
      serviceWithPrivateRead.hasActiveAutonomyProposal({
        tenantId: input.tenantId,
        hatId: input.hatId,
        sourceType: 'email_message',
        sourceId: input.sourceId,
      })
    ).resolves.toBe(true)
    expect(whereCalls.some(([column]) => column === 'status')).toBe(false)

    await serviceWithPrivateRead.hasActiveAutonomyProposal({
      tenantId: input.tenantId,
      hatId: input.hatId,
      sourceType: 'task',
      sourceId: 'task-1',
    })
    expect(whereCalls).toContainEqual(['status', 'in', ['proposed', 'accepted']])
  })

  it('keeps both provenance alternatives inside the tenant and hat SQL scope', async () => {
    const compilerDb = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    let compiledQuery: { sql: string; parameters: readonly unknown[] } | undefined
    const wrapBuilder = (builder: object): object =>
      new Proxy(builder, {
        get(target, property) {
          if (property === 'executeTakeFirst') {
            return async () => {
              compiledQuery = (target as { compile(): typeof compiledQuery }).compile()
              return compiledQuery?.parameters[0] === source.tenantId &&
                compiledQuery?.parameters[1] === source.hatId
                ? { id: 'proposal-1' }
                : undefined
            }
          }
          const method = Reflect.get(target, property)
          if (typeof method !== 'function') return method
          return (...args: unknown[]) => wrapBuilder(method.apply(target, args))
        },
      })
    const db = {
      selectFrom(table: string) {
        expect(table).toBe('ai_proposal')
        return wrapBuilder(compilerDb.selectFrom('ai_proposal'))
      },
    }
    const service = new AutonomyLoopService(db as never)
    const serviceWithPrivateRead = service as unknown as {
      hasActiveAutonomyProposal(input: {
        tenantId: string
        hatId: string
        sourceType: string
        sourceId: string
      }): Promise<boolean>
    }

    await expect(
      serviceWithPrivateRead.hasActiveAutonomyProposal({
        tenantId: input.tenantId,
        hatId: input.hatId,
        sourceType: 'email_message',
        sourceId: input.sourceId,
      })
    ).resolves.toBe(true)

    expect(compiledQuery?.sql).toMatch(/where "tenant_id" = \$1 and "hat_id" = \$2 and\s*\(\s*\(/i)
    expect(compiledQuery?.sql).toMatch(/\)\s*\)\s+order by/i)
    expect(compiledQuery?.parameters).toContain(input.tenantId)
    expect(compiledQuery?.parameters).toContain(input.hatId)
    expect(compiledQuery?.parameters).toContain(input.sourceId)

    await expect(
      serviceWithPrivateRead.hasActiveAutonomyProposal({
        tenantId: 'tenant-other',
        hatId: input.hatId,
        sourceType: 'email_message',
        sourceId: input.sourceId,
      })
    ).resolves.toBe(false)
    expect(compiledQuery?.parameters[0]).toBe('tenant-other')
  })
})
