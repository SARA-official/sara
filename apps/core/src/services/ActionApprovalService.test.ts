import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('./workflow/WorkflowRuntimeService', () => ({
  workflowRuntimeService: { resumeBlockedRunFromApproval: vi.fn() },
}))
vi.mock('./AgenticEngineService', () => ({
  agenticEngineService: { publishEvent: vi.fn() },
}))
vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: vi.fn() },
}))
vi.mock('kysely', () => ({
  sql: vi.fn(() => {
    const fragment: any = {
      as: vi.fn(() => fragment),
      execute: vi.fn(async () => ({ rows: [{ present: 1 }] })),
    }
    return fragment
  }),
}))

import type { Database } from '../config/database'
import type { Kysely } from 'kysely'
import { ActionApprovalService } from './ActionApprovalService'
import { createBoardSchemaApprovalBinding } from '../coreengine/policy/boardSchemaApproval'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const APPROVAL = '33333333-3333-4333-8333-333333333333'

function database(rows: Array<Record<string, unknown>>) {
  const predicates: Array<[unknown, unknown, unknown]> = []
  const limits: number[] = []
  // Kysely's fluent test double refers to itself; keep the mock shape local to this helper.
  const query: any = {
    selectAll: vi.fn(() => query),
    select: vi.fn(() => query),
    where: vi.fn((column: unknown, operator: unknown, value: unknown) => {
      predicates.push([column, operator, value])
      return query
    }),
    orderBy: vi.fn(() => query),
    limit: vi.fn((value: number) => {
      limits.push(value)
      return query
    }),
    execute: vi.fn(async () =>
      rows.filter((row) =>
        predicates.every(
          ([column, operator, value]) => operator !== '=' || row[String(column)] === value
        )
      )
    ),
  }
  const db = {
    selectFrom: vi.fn(() => query),
    executeQuery: vi.fn(async () => ({ rows: [{ present: 1 }] })),
  } as unknown as Kysely<Database>
  return { db, predicates, limits }
}

function actionLog(
  id: string,
  tenantId: string,
  approvalState: 'pending' | 'approved' = 'pending'
) {
  return {
    id,
    tenant_id: tenantId,
    approval_state: approvalState,
    status: 'queued',
    source: 'ui',
    actor_type: 'user',
    actor_id: '55555555-5555-4555-8555-555555555555',
    hat_id: null,
    approval_revision_token: '2026-10-08 09:30:00.123456+00',
    intent_json: { intent: 'email.send', payload: {} },
  }
}

describe('ActionApprovalService approval reads', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('qualifies an ID read by tenant and pending state without changing the list owner', async () => {
    const row = actionLog(APPROVAL, TENANT)
    const { db, predicates, limits } = database([row])

    const approvals = await new ActionApprovalService(db).listApprovals({
      tenantId: TENANT,
      actionLogId: APPROVAL,
      status: 'pending',
      limit: 100,
    })

    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({
      ...row,
      approval_source_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(predicates).toEqual([
      ['tenant_id', '=', TENANT],
      ['approval_state', '=', 'pending'],
      [expect.objectContaining({ execute: expect.any(Function) }), undefined, undefined],
      ['id', '=', APPROVAL],
    ])
    expect(limits).toEqual([100, 1])
  })

  it.each([
    ['foreign tenant', [actionLog(APPROVAL, OTHER_TENANT)], TENANT],
    ['completed state', [actionLog(APPROVAL, TENANT, 'approved')], TENANT],
    ['deleted row', [], TENANT],
    ['inaccessible row', [], OTHER_TENANT],
  ])('returns no target for %s', async (_caseName, rows, tenantId) => {
    const { db } = database(rows)

    const approvals = await new ActionApprovalService(db).listApprovals({
      tenantId,
      actionLogId: APPROVAL,
      status: 'pending',
      limit: 1,
    })

    expect(approvals).toEqual([])
  })
})


describe.each(['type', 'options'] as const)('Board %s approval source and exact payload binding', (kind) => {
  const userId = '55555555-5555-4555-8555-555555555555'
  function proposal(source: 'ui' | 'chat') {
    const intent = kind === 'type' ? 'boards.entity_types.create' : 'boards.field_options.replace'
    const payload: Record<string, unknown> = kind === 'type'
      ? { key: 'test_partner', name_singular: 'TEST 10.80 Partner', name_plural: 'Partners', confirmed: true, expected_schema_version: 0 }
      : { field_id: '66666666-6666-4666-8666-666666666666', options: [{key:'neu',label:'Neu'},{key:'verworfen',label:'Verworfen',color:'gray',sort_order:6,is_default:false}], confirmed:true, expected_schema_version:0 }
    return { ...actionLog(APPROVAL, TENANT), source,
      intent_json: { intent, payload },
      plan_json: { board_schema_approval: createBoardSchemaApprovalBinding({
        tenantId: TENANT, principalId: userId, intent, payload,
        observedSchemaVersion: 0, source,
      }) },
    }
  }
  async function validate(row: ReturnType<typeof proposal>, modifiedPayload?: Record<string, unknown>) {
    const service = new ActionApprovalService({} as any)
    vi.spyOn(service as any, 'claimApprovalChoice').mockImplementation(async (input: any) => {
      input.validate(row)
      throw new Error('VALID_BINDING_REACHED_CLAIM')
    })
    return service.approveAction({ tenantId: TENANT, userId, actionLogId: APPROVAL, modifiedPayload })
  }
  it.each(['ui', 'chat'] as const)('retains the exact %s origin before a real human claim', async (source) => {
    await expect(validate(proposal(source))).rejects.toThrow('VALID_BINDING_REACHED_CLAIM')
  })
  it.each(['source', 'actor', 'tenant', 'hash', 'expired', 'version'])('refuses changed %s before claiming or executing', async (what) => {
    const row = proposal('chat')
    if (what === 'source') row.source = 'ui'
    if (what === 'actor') row.actor_id = 'someone-else'
    if (what === 'tenant') row.plan_json.board_schema_approval = { ...row.plan_json.board_schema_approval, tenant_id: OTHER_TENANT }
    if (what === 'hash') row.intent_json.payload = {...row.intent_json.payload, ...(kind === 'type' ? {name_singular:'Different type'} : {options:[{key:'verworfen',label:'Different option'}]})}
    if (what === 'expired') row.plan_json.board_schema_approval = { ...row.plan_json.board_schema_approval, expires_at: '2000-01-01T00:00:00Z' }
    if (what === 'version') row.intent_json.payload.expected_schema_version = 1
    await expect(validate(row)).rejects.toThrow('Board schema approval binding is invalid')
  })
  it('refuses an edited payload instead of silently approving another schema change', async () => {
    const row = proposal('chat')
    await expect(validate(row, { ...row.intent_json.payload, ...(kind === 'type' ? {name_singular:'Different type'} : {options:[{key:'verworfen',label:'Different option'}]}) })).rejects.toThrow('Board schema approval binding is invalid')
  })
})

describe('9.9 S5 private background approval claims', () => {
  const owner = '55555555-5555-4555-8555-555555555555'
  function pending() {
    return { ...actionLog(APPROVAL, TENANT), source: 'agent',
      intent_json: { intent: 'canonical.tool.call', payload: { tool_name: 'task_create', arguments: { title: 'TEST 9.9' } } },
      plan_json: { proactive_tool_call: { schema: 'sara.proactive.tool-approval.v1', tenant_id: TENANT, user_id: owner } },
    }
  }
  function claimDb(row: ReturnType<typeof pending>) {
    let filters: Array<[unknown, unknown, unknown]> = []
    const writes = vi.fn()
    const query: any = {
      selectAll: () => query, select: () => query, forUpdate: () => query, forNoKeyUpdate: () => query,
      where: (key: unknown, op: unknown, value: unknown) => { filters.push([key, op, value]); return query },
      executeTakeFirst: async () => filters.every(([key, op, value]) =>
        typeof key !== 'string' || op !== '=' || (row as Record<string, unknown>)[key] === value) ? row : undefined,
    }
    const db: any = {
      selectFrom: () => { filters = []; return query },
      updateTable: writes,
      transaction: () => ({ execute: (run: (trx: unknown) => unknown) => run(db) }),
    }
    return { db: db as Kysely<Database>, writes }
  }

  it.each(['approve', 'reject'] as const)('another user cannot %s the private B call', async choice => {
    const { db, writes } = claimDb(pending())
    const service = new ActionApprovalService(db)
    const input = { tenantId: TENANT, userId: 'someone-else', actionLogId: APPROVAL }
    await expect(choice === 'approve' ? service.approveAction(input) : service.rejectAction(input))
      .rejects.toThrow('This background approval belongs to another user.')
    expect(writes).not.toHaveBeenCalled()
  })

  it('a foreign tenant cannot claim the pending row', async () => {
    const { db, writes } = claimDb(pending())
    await expect(new ActionApprovalService(db).rejectAction({ tenantId: OTHER_TENANT, userId: owner, actionLogId: APPROVAL }))
      .rejects.toThrow('Approval is no longer pending.')
    expect(writes).not.toHaveBeenCalled()
  })

  it('an unsupported replay stays pending instead of consuming the choice', async () => {
    const row = pending(), { db, writes } = claimDb(row)
    await expect(new ActionApprovalService(db).approveAction({ tenantId: TENANT, userId: owner, actionLogId: APPROVAL }))
      .rejects.toThrow('The request remains pending.')
    expect(writes).not.toHaveBeenCalled()
    expect(row.approval_state).toBe('pending')
  })
})
