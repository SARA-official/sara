import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  canonicalBoardFieldIdempotencyKey,
  executeCanonicalAgentBoardFieldTool,
} from './boardFieldTools'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const state = vi.hoisted(() => ({ execute: vi.fn(), observeVersion: vi.fn() }))

vi.mock('../../../../coreengine/coreEngine', () => ({
  coreEngine: { execute: state.execute },
}))
vi.mock('../../../../services/EntitySchemaService', () => ({
  entitySchemaService: { observeApprovalSchemaVersion: state.observeVersion },
}))

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const USER_ID = '20000000-0000-4000-8000-000000000001'
const AGENT_ID = '30000000-0000-4000-8000-000000000001'
const ENTITY_TYPE_ID = '40000000-0000-4000-8000-000000000001'
const FIELD_ID = '50000000-0000-4000-8000-000000000001'
const DEMO_BOARD_ID = 'c7443283-c9e9-448c-ba58-892ed7bf6e7a'
const DEMO_PRIMARY_ENTITY_TYPE_ID = 'a140f904-aa86-4677-b764-9d7251d28862'

function context(
  toolName: string,
  payload: Record<string, unknown>,
  options: {
    userId?: string | null
    stepId?: string
    toolCallId?: string | null
    chatTurnId?: string | null
    db?: any
  } = {}
): CanonicalAgentExecutorContext {
  const input: CanonicalAgentExecutorInput = {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    userId: options.userId === undefined ? USER_ID : options.userId,
    toolName: toolName as any,
    payload,
    runtime: {
      sessionId: 'session-1',
      runId: 'run-1',
      stepId: options.stepId ?? 'step-1',
      toolCallId: options.toolCallId === undefined ? 'tool-call-1' : options.toolCallId,
      chatThreadId: 'thread-1',
      chatTurnId: options.chatTurnId === undefined ? 'turn-1' : options.chatTurnId,
      activeHatId: null,
    },
  }
  return { input, db: options.db ?? ({} as any), parsed: { data: payload } }
}

function boardLookupDb(row?: {
  id: string
  tenant_id: string
  archived_at: Date | null
  primary_entity_type_id: string | null
}) {
  const tables: string[] = []
  const selected: unknown[] = []
  const filters: Array<[string, string, unknown]> = []
  const query: any = {}
  query.select = vi.fn((columns: unknown) => {
    selected.push(columns)
    return query
  })
  query.where = vi.fn((...filter: [string, string, unknown]) => {
    filters.push(filter)
    return query
  })
  query.executeTakeFirst = vi.fn(async () => {
    const matches = filters.every(([column, operator, value]) => {
      if (column === 'id') return row?.id === value
      if (column === 'tenant_id') return row?.tenant_id === value
      if (column === 'archived_at' && operator === 'is') return row?.archived_at === value
      return false
    })
    return matches ? row : undefined
  })
  const db = {
    selectFrom: vi.fn((table: string) => {
      tables.push(table)
      return query
    }),
  }
  return { db, filters, query, selected, tables }
}

function successFor(intent: string) {
  return {
    status: 'success',
    gate: 'confirm',
    action_log_id: 'action-log-1',
    execution: { status: 'executed', mutation_count: 1 },
    errors: [],
    data: [{ type: `${intent}.result`, entity_type: { schema_version: 4 } }],
  }
}

beforeEach(() => {
  state.execute.mockReset()
  state.execute.mockImplementation(async (command: any) => successFor(command.raw_intent.intent))
  state.observeVersion.mockReset()
  state.observeVersion.mockResolvedValue(3)
})

describe('canonical Board field schema writes', () => {
  it.each([
    ['board_field_create', { key: 'test_partner', name_singular: 'TEST 10.80 Partner', name_plural: 'TEST 10.80 Partners' }, 'boards.entity_types.create'],
    ['board_field_update', { entity_type_id: ENTITY_TYPE_ID, name_singular: 'TEST 10.80 Partner changed' }, 'boards.entity_types.update'],
    ['board_field_archive', { entity_type_id: ENTITY_TYPE_ID }, 'boards.entity_types.archive'],
    ['board_field_options_replace', { field_id: FIELD_ID, options: [{key:'neu',label:'Neu'},{key:'verworfen',label:'Verworfen',color:'gray',sort_order:6,is_default:false}] }, 'boards.field_options.replace'],
  ] as const)('prepares %s schema proposals with zero mutations and a real approval link', async (name, payload, intent) => {
    const version = intent === 'boards.entity_types.create' ? 0 : 3
    state.observeVersion.mockResolvedValue(version)
    state.execute.mockResolvedValue({ status: 'needs_input', gate: 'confirm', action_log_id: 'approval-1',
      execution: { status: 'noop', mutation_count: 0 }, data: [] })
    const output = JSON.parse((await executeCanonicalAgentBoardFieldTool(context(name, payload)))!)
    expect(output).toMatchObject({ status: 'awaiting_confirmation', approval_id: 'approval-1',
      approval_href: '/approvals?approval=approval-1', human_confirmation_required: true, mutation_count: 0, intent })
    expect(state.execute).toHaveBeenCalledWith(expect.objectContaining({ source: 'chat', lane: 'execution',
      execution_mode: 'dry_run', dry_run_approval_requested: true,
      raw_intent: { intent, payload: expect.objectContaining({ ...payload, confirmed: true, expected_schema_version: version }) },
    }), expect.objectContaining({ authenticatedUserId: USER_ID, authenticatedChatTurnId: 'turn-1' }))
    expect(output).not.toHaveProperty('result')
  })

  it.each([
    ['board_field_create', {key:'test_partner',name_singular:'TEST 10.80 Partner',name_plural:'Partners'}, 'boards.entity_types.create'],
    ['board_field_options_replace', {field_id:FIELD_ID,options:[{key:'verworfen',label:'Verworfen'}]}, 'boards.field_options.replace'],
  ] as const)('never reports %s as pending when the engine actually mutated or refused it', async (name,payload,intent) => {
    const ctx = context(name, payload)
    state.execute.mockResolvedValue(successFor(intent))
    expect(JSON.parse((await executeCanonicalAgentBoardFieldTool(ctx))!).status).not.toBe('awaiting_confirmation')
    state.execute.mockResolvedValue({ status: 'error', gate: 'blocked', errors: [{ message: 'Only administrators may author types' }] })
    expect(JSON.parse((await executeCanonicalAgentBoardFieldTool(ctx))!).status).not.toBe('awaiting_confirmation')
  })
  it('resolves the first Chat create payload from the active tenant Board before keying or schema lookup', async () => {
    const lookup = boardLookupDb({
      id: DEMO_BOARD_ID,
      tenant_id: TENANT_ID,
      archived_at: null,
      primary_entity_type_id: DEMO_PRIMARY_ENTITY_TYPE_ID,
    })
    const sourcePayload = {
      entity_type_id: DEMO_BOARD_ID,
      board_id: DEMO_BOARD_ID,
      key: 'priority',
      name: 'Priority',
      field_type: 'select',
      scope: 'object',
      options: [
        { key: 'low', label: 'Low' },
        { key: 'high', label: 'High' },
      ],
    }
    const ctx = context('board_field_create', sourcePayload, { db: lookup.db })

    const response = await executeCanonicalAgentBoardFieldTool(ctx)

    expect(lookup.tables).toEqual(['task_board'])
    expect(lookup.selected).toEqual([['primary_entity_type_id']])
    expect(lookup.filters).toEqual([
      ['id', '=', DEMO_BOARD_ID],
      ['tenant_id', '=', TENANT_ID],
      ['archived_at', 'is', null],
    ])
    expect(state.observeVersion).toHaveBeenCalledWith(
      TENANT_ID,
      'boards.fields.create',
      expect.objectContaining({
        board_id: DEMO_BOARD_ID,
        entity_type_id: DEMO_PRIMARY_ENTITY_TYPE_ID,
        confirmed: true,
      })
    )
    const [command] = state.execute.mock.calls[0]!
    expect(state.execute).toHaveBeenCalledTimes(1)
    expect(command.raw_intent.payload).toMatchObject({
      board_id: DEMO_BOARD_ID,
      entity_type_id: DEMO_PRIMARY_ENTITY_TYPE_ID,
      expected_schema_version: 3,
      confirmed: true,
    })
    expect(command.idempotency_key).toBe(
      canonicalBoardFieldIdempotencyKey(ctx.input, 'board_field_create', {
        ...sourcePayload,
        entity_type_id: DEMO_PRIMARY_ENTITY_TYPE_ID,
        confirmed: true,
      })
    )
    expect(JSON.parse(response!)).toMatchObject({ status: 'success' })
  })

  it.each([
    [
      'a Board owned by another tenant',
      { id: DEMO_BOARD_ID, tenant_id: 'foreign-tenant', archived_at: null },
    ],
    ['an archived Board', { id: DEMO_BOARD_ID, tenant_id: TENANT_ID, archived_at: new Date() }],
  ] as Array<[string, { id: string; tenant_id: string; archived_at: Date | null }]>)(
    'fails closed for %s before schema lookup or CoreEngine',
    async (_label, row) => {
      const lookup = boardLookupDb({
        id: row.id,
        tenant_id: row.tenant_id,
        archived_at: row.archived_at ?? null,
        primary_entity_type_id: DEMO_PRIMARY_ENTITY_TYPE_ID,
      })

      const response = await executeCanonicalAgentBoardFieldTool(
        context(
          'board_field_create',
          { board_id: DEMO_BOARD_ID, entity_type_id: DEMO_BOARD_ID, key: 'priority' },
          { db: lookup.db }
        )
      )

      expect(JSON.parse(response!)).toMatchObject({ error_code: 'NOT_FOUND' })
      expect(state.observeVersion).not.toHaveBeenCalled()
      expect(state.execute).not.toHaveBeenCalled()
    }
  )

  it('fails closed when an active tenant Board has no primary entity type', async () => {
    const lookup = boardLookupDb({
      id: DEMO_BOARD_ID,
      tenant_id: TENANT_ID,
      archived_at: null,
      primary_entity_type_id: null,
    })

    const response = await executeCanonicalAgentBoardFieldTool(
      context(
        'board_field_create',
        { board_id: DEMO_BOARD_ID, entity_type_id: DEMO_BOARD_ID, key: 'priority' },
        { db: lookup.db }
      )
    )

    expect(JSON.parse(response!)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'Board has no primary entity type and cannot accept fields.',
    })
    expect(state.observeVersion).not.toHaveBeenCalled()
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('preserves an explicitly supplied entity type that differs from the Board id', async () => {
    const lookup = boardLookupDb({
      id: DEMO_BOARD_ID,
      tenant_id: TENANT_ID,
      archived_at: null,
      primary_entity_type_id: DEMO_PRIMARY_ENTITY_TYPE_ID,
    })

    await executeCanonicalAgentBoardFieldTool(
      context(
        'board_field_create',
        { board_id: DEMO_BOARD_ID, entity_type_id: ENTITY_TYPE_ID, key: 'priority' },
        { db: lookup.db }
      )
    )

    expect(lookup.db.selectFrom).not.toHaveBeenCalled()
    expect(state.observeVersion).toHaveBeenCalledWith(
      TENANT_ID,
      'boards.fields.create',
      expect.objectContaining({ entity_type_id: ENTITY_TYPE_ID })
    )
    expect(state.execute.mock.calls[0]![0].raw_intent.payload.entity_type_id).toBe(ENTITY_TYPE_ID)
  })

  it('uses the authenticated human principal, exact version, server confirmation, and SARA audit context', async () => {
    const payload = {
      entity_type_id: ENTITY_TYPE_ID,
      expected_schema_version: 3,
      key: 'priority',
      name: 'Priority',
      field_type: 'select',
      scope: 'object',
      options: [{ key: 'high', label: 'High' }],
      // These are not tool inputs; even a malformed parsed payload cannot choose them.
      confirmed: false,
      tenant_id: 'foreign-tenant',
      principal_id: 'foreign-user',
      actor: { type: 'agent', id: 'model-supplied-agent' },
    }

    const response = await executeCanonicalAgentBoardFieldTool(
      context('board_field_create', payload)
    )
    const [command, requestContext] = state.execute.mock.calls[0]!

    expect(command).toMatchObject({
      source: 'chat',
      lane: 'execution',
      tenant_id: TENANT_ID,
      actor: { type: 'user', id: USER_ID },
      principal_type: 'human',
      principal_id: USER_ID,
      raw_intent: {
        intent: 'boards.fields.create',
        payload: {
          entity_type_id: ENTITY_TYPE_ID,
          expected_schema_version: 3,
          confirmed: true,
        },
      },
      idempotency_key: expect.any(String),
    })
    expect(command.raw_intent.payload).not.toHaveProperty('tenant_id')
    expect(command.raw_intent.payload).not.toHaveProperty('principal_id')
    expect(command.raw_intent.payload).not.toHaveProperty('actor')
    expect(requestContext).toMatchObject({
      authenticatedTenantId: TENANT_ID,
      authenticatedUserId: USER_ID,
      authenticatedChatTurnId: 'turn-1',
      actorContext: {
        source: 'canonical-agent',
        actorType: 'ai_employee',
        actorId: AGENT_ID,
        tenantId: TENANT_ID,
      },
    })
    expect(JSON.parse(response!)).toMatchObject({
      status: 'success',
      gate: 'confirm',
      result: { type: 'boards.fields.create.result' },
    })
  })

  it.each([
    ['board_field_update', 'boards.fields.update', { field_id: FIELD_ID, name: 'Urgency' }],
    ['board_field_archive', 'boards.fields.archive', { field_id: FIELD_ID }],
    [
      'board_field_options_replace',
      'boards.field_options.replace',
      { field_id: FIELD_ID, options: [{ key: 'low', label: 'Low' }] },
    ],
  ])('routes %s to its existing CoreEngine operation', async (toolName, intent, change) => {
    await executeCanonicalAgentBoardFieldTool(
      context(toolName, { ...change, expected_schema_version: 7 })
    )

    expect(state.execute.mock.calls[0]![0].raw_intent).toMatchObject({
      intent,
      payload: { expected_schema_version: 7, confirmed: true },
    })
    const command=state.execute.mock.calls[0]![0]
    if(toolName==='board_field_options_replace')expect(command).toMatchObject({execution_mode:'dry_run',dry_run_approval_requested:true})
    else expect(command.execution_mode).toBeUndefined()
  })

  it('refuses missing user, current Chat turn, or durable step authority before CoreEngine', async () => {
    const base = { field_id: FIELD_ID, expected_schema_version: 3 }
    const noUser = await executeCanonicalAgentBoardFieldTool(
      context('board_field_archive', base, { userId: null })
    )
    const threadOnlyWake = await executeCanonicalAgentBoardFieldTool(
      context('board_field_archive', base, { chatTurnId: null })
    )
    const threadWithoutTurn = await executeCanonicalAgentBoardFieldTool(
      context('board_field_archive', base, { chatTurnId: '' })
    )
    const noStep = await executeCanonicalAgentBoardFieldTool(
      context('board_field_archive', base, { stepId: '', toolCallId: null })
    )

    expect(noUser).toContain('authenticated requesting owner')
    expect(threadOnlyWake).toContain('explicit current Chat turn')
    expect(threadWithoutTurn).toContain('explicit current Chat turn')
    expect(noStep).toContain('durable session, run, and step identity')
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('derives the exact schema version from the server when the model cannot provide it', async () => {
    const response = await executeCanonicalAgentBoardFieldTool(
      context('board_field_archive', { field_id: FIELD_ID })
    )

    expect(state.observeVersion).toHaveBeenCalledWith(
      TENANT_ID,
      'boards.fields.archive',
      expect.objectContaining({ field_id: FIELD_ID, confirmed: true })
    )
    expect(state.execute.mock.calls[0]![0].raw_intent.payload).toMatchObject({
      field_id: FIELD_ID,
      expected_schema_version: 3,
      confirmed: true,
    })
    expect(JSON.parse(response!)).toMatchObject({ status: 'success' })
  })

  it('surfaces a stale-version conflict from the schema service instead of retrying with a new version', async () => {
    state.execute.mockResolvedValueOnce({
      status: 'failed',
      gate: 'confirm',
      execution: { status: 'error', mutation_count: 0 },
      errors: [{ code: 'CONFLICT', message: 'The entity type schema version changed.' }],
      data: [],
    })

    const response = await executeCanonicalAgentBoardFieldTool(
      context('board_field_update', {
        field_id: FIELD_ID,
        name: 'Urgency',
        expected_schema_version: 2,
      })
    )

    expect(state.execute.mock.calls[0]![0].raw_intent.payload.expected_schema_version).toBe(2)
    expect(JSON.parse(response!)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'The entity type schema version changed.',
    })
  })

  it('keys retries by the exact Board schema version and durable step', () => {
    const payload = { field_id: FIELD_ID, expected_schema_version: 4 }
    const input = context('board_field_update', payload).input
    const first = canonicalBoardFieldIdempotencyKey(input, 'board_field_update', payload)
    const sameRetry = canonicalBoardFieldIdempotencyKey(input, 'board_field_update', payload)
    const nextVersion = canonicalBoardFieldIdempotencyKey(input, 'board_field_update', {
      ...payload,
      expected_schema_version: 5,
    })

    expect(first).toBe(sameRetry)
    expect(first).not.toBe(nextVersion)
  })

  it('keeps one idempotency key when a recovered model step observes a newer schema version', async () => {
    const payload = { field_id: FIELD_ID, name: 'Urgency' }
    await executeCanonicalAgentBoardFieldTool(context('board_field_update', payload))
    state.observeVersion.mockResolvedValue(4)
    await executeCanonicalAgentBoardFieldTool(context('board_field_update', payload))

    const [first, retry] = state.execute.mock.calls.map(([command]) => command)
    expect(first.idempotency_key).toBe(retry.idempotency_key)
    expect(first.raw_intent.payload.expected_schema_version).toBe(3)
    expect(retry.raw_intent.payload.expected_schema_version).toBe(4)
  })
})
