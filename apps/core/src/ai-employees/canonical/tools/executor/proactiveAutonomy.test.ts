import { beforeEach, describe, expect, it, vi } from 'vitest'

const ports = vi.hoisted(() => ({
  bindings: vi.fn(), policy: vi.fn(), queue: vi.fn(), task: vi.fn(), approved: vi.fn(), judgment: vi.fn(),
  actionClass: vi.fn(), calendar: vi.fn(), connector: vi.fn(), proposal: vi.fn(), draft: vi.fn(),
  listConnections: vi.fn(), listResources: vi.fn(), getResourceActivation: vi.fn(),
}))
vi.mock('../registry', async original => {
  const registry = await original<typeof import('../registry')>()
  return {
    ...registry,
    findCanonicalAgentToolRegistryEntry: (name: Parameters<typeof registry.findCanonicalAgentToolRegistryEntry>[0]) => {
      const entry = registry.findCanonicalAgentToolRegistryEntry(name)
      const actionClass = name === 'task_create' ? ports.actionClass() : undefined
      return entry && actionClass ? { ...entry, metadata: { ...entry.metadata, action_class: actionClass } } : entry
    },
  }
})
vi.mock('../../../../services/ProactivePolicy', async original => ({
  ...(await original<typeof import('../../../../services/ProactivePolicy')>()),
  readProactiveOperationBindings: ports.bindings,
  proactiveOperationRefusal: async () => null,
}))
vi.mock('../../../../services/ProactiveAutonomy', async original => ({
  ...(await original<typeof import('../../../../services/ProactiveAutonomy')>()),
  readProactiveAutonomyPolicy: ports.policy,
}))
vi.mock('../../../../services/ActionApprovalService', async original => ({
  ...(await original<typeof import('../../../../services/ActionApprovalService')>()),
  ActionApprovalService: class { requestProactiveToolApproval = ports.queue },
  isApprovedProactiveCall: ports.approved,
}))
vi.mock('../../../../services/ProactiveFreshness', () => ({ proactiveFreshnessRefusal: async () => null }))
vi.mock('../../../../toolbroker/writes/BackgroundStopCapability', async original => ({
  ...(await original<typeof import('../../../../toolbroker/writes/BackgroundStopCapability')>()),
  proactiveTopicStopRefusal: async () => null,
}))
vi.mock('../../sources/chat/context', async original => ({
  ...(await original<typeof import('../../sources/chat/context')>()), loadChatCapabilities: async () => ({}),
}))
vi.mock('../surfaces/chat', async original => ({
  ...(await original<typeof import('../surfaces/chat')>()),
  getCanonicalAgentChatToolSurface: () => ({
    tools: ['task_create', 'calendar_event_create', 'calendar_event_update', 'calendar_event_cancel',
      'uconnector_connection_action', 'connected_change_propose'].map(name => ({ name })),
    gatedTools: [],
  }),
}))
vi.mock('./capabilityTools', async original => ({
  ...(await original<typeof import('./capabilityTools')>()),
  getCanonicalAgentToolDispatchRefusal: async () => null,
}))
vi.mock('../../../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class { evaluateNativeIntent = ports.judgment },
}))
vi.mock('./taskTools', () => ({ executeCanonicalAgentTaskTool: ports.task }))
vi.mock('./calendarWriteTools', async original => ({
  ...(await original<typeof import('./calendarWriteTools')>()),
  executeCanonicalAgentCalendarWriteTool: (ctx: CanonicalAgentExecutorContext) =>
    ctx.input.toolName.startsWith('calendar_event_') ? ports.calendar(ctx) : null,
}))
vi.mock('./uconnectorTools', async original => ({
  ...(await original<typeof import('./uconnectorTools')>()),
  executeCanonicalAgentUconnectorTool: (ctx: CanonicalAgentExecutorContext) =>
    ctx.input.toolName === 'uconnector_connection_action' ? ports.connector(ctx) : null,
}))
vi.mock('./toolBrokerWriteProposalTools', async original => ({
  ...(await original<typeof import('./toolBrokerWriteProposalTools')>()),
  executeCanonicalAgentToolBrokerWriteProposalTool: (ctx: CanonicalAgentExecutorContext) =>
    ctx.input.toolName === 'connected_change_propose' ? ports.proposal(ctx) : null,
}))
vi.mock('./emailDraftTools', async original => ({
  ...(await original<typeof import('./emailDraftTools')>()),
  executeCanonicalAgentEmailDraftTool: (ctx: CanonicalAgentExecutorContext) =>
    ctx.input.toolName === 'email_draft_create' ? ports.draft(ctx) : null,
  executeCanonicalAgentEmailDraftReviewCommentTool: (ctx: CanonicalAgentExecutorContext) =>
    ctx.input.toolName === 'email_draft_review_comment' ? ports.draft(ctx) : null,
}))
vi.mock('../../../../services/uconnector/UniversalConnectorService', async original => ({
  ...(await original<typeof import('../../../../services/uconnector/UniversalConnectorService')>()),
  UniversalConnectorService: class {
    listConnections = ports.listConnections
    listResources = ports.listResources
    getResourceActivation = ports.getResourceActivation
  },
}))
vi.mock('./toolArgumentRepairLog', () => ({
  ToolArgumentRepairLog: class {
    deterministic = async () => undefined
    finish = async () => undefined
    settle = async () => undefined
  },
}))
vi.mock('./principalMailExposure', () => ({
  principalMailRefusal: async () => null, recordForeignContentTaint: vi.fn(), recordPrincipalMailRead: vi.fn(),
  withPrincipalMailOutputAudit: async (_input: unknown, _db: unknown, run: () => Promise<unknown>) => run(),
}))
vi.mock('./agentContentProof', () => ({
  withContentProof: async (_input: unknown, _db: unknown, run: () => Promise<unknown>) => run(),
}))

import { executeCanonicalAgentTool } from './index'
import { operationEffectFingerprint } from '../../../../services/uconnector/recordUtils'
import type { UconnectorOperationEffect, UconnectorResourceOperation } from '../../../../services/uconnector/types'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput, Db } from './shared'

const input: CanonicalAgentExecutorInput = {
  tenantId: '10000000-0000-4000-8000-000000000001',
  userId: '20000000-0000-4000-8000-000000000001',
  agentId: '30000000-0000-4000-8000-000000000001', toolName: 'task_create',
  payload: { title: 'TEST 9.9 task' },
  runtime: { sessionId: 'session', runId: 'run', stepId: 'step', toolCallId: 'call' },
}
const binding = { userId: input.userId, settings: { daily_limit_usd: null }, snapshot: {} }
const db = {} as Db
function value(mode: 'self' | 'ask' | 'never', ceiling?: 'self' | 'ask' | 'never') {
  ports.policy.mockResolvedValue({ tenantId: input.tenantId, userId: input.userId,
    toolKey: input.toolName, action_class: 'H5', autonomy_saved_at: '2026-11-16T12:00:00Z',
    autonomy: { H5: mode }, ...(ceiling ? { tenant_ceiling: { H5: ceiling } } : {}) })
}

describe('9.9 S5 canonical executor autonomy boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ports.approved.mockReturnValue(false)
    ports.bindings.mockResolvedValue([binding])
    ports.queue.mockResolvedValue({ id: 'approval-1', approval_state: 'pending' })
    ports.task.mockImplementation((ctx: CanonicalAgentExecutorContext) =>
      ctx.input.toolName === 'task_create' ? JSON.stringify({ status: 'success', task: { id: 'task-1' } }) : null)
  })

  it('ask stops task dispatch and returns the pending action identity with the exact saved call', async () => {
    value('ask')
    const receipt = JSON.parse(await executeCanonicalAgentTool({ ...input }, db))
    expect(receipt).toMatchObject({ status: 'queued_for_approval', outcome: 'queued_for_approval',
      executed: false, approval_id: 'approval-1', action_log_id: 'approval-1', action_class: 'H5' })
    expect(receipt.message).toMatch(/^I have asked you/)
    expect(ports.task).not.toHaveBeenCalled()
    expect(ports.queue).toHaveBeenCalledTimes(1)
    expect(ports.queue).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ userId: input.userId, payload: input.payload, runtime: input.runtime }),
    }))
  })

  it('never refuses with proactive_autonomy_off and dispatches no task or approval', async () => {
    value('never')
    const receipt = JSON.parse(await executeCanonicalAgentTool({ ...input }, db))
    expect(receipt).toMatchObject({ error_code: 'POLICY_DENIED', reason: 'proactive_autonomy_off', executed: false })
    expect(receipt.message).toBe("This kind of action is switched off in the user's settings: Tasks.")
    expect(ports.task).not.toHaveBeenCalled()
    expect(ports.queue).not.toHaveBeenCalled()
  })

  it('self reaches the existing task handler exactly once without an approval', async () => {
    value('self')
    await executeCanonicalAgentTool({ ...input }, db)
    expect(ports.task).toHaveBeenCalledTimes(1)
    expect(ports.queue).not.toHaveBeenCalled()
  })

  it('does not read or resolve matrix settings for ordinary Chat', async () => {
    ports.bindings.mockResolvedValue([])
    await executeCanonicalAgentTool({ ...input }, db)
    expect(ports.policy).not.toHaveBeenCalled()
    expect(ports.queue).not.toHaveBeenCalled()
    expect(ports.task).toHaveBeenCalledTimes(1)
  })

  it('a tenant ceiling still refuses a user self value', async () => {
    value('self', 'never')
    const receipt = JSON.parse(await executeCanonicalAgentTool({ ...input }, db))
    expect(receipt).toMatchObject({ reason: 'proactive_autonomy_off', source: 'tenant_ceiling' })
    expect(ports.task).not.toHaveBeenCalled()
  })

  it('cannot inherit a different background owner as its execution principal', async () => {
    ports.bindings.mockResolvedValue([{ ...binding, userId: 'another-user' }])
    await expect(executeCanonicalAgentTool({ ...input }, db)).rejects.toThrow('PROACTIVE_AUTONOMY_PRINCIPAL_MISMATCH')
    expect(ports.policy).not.toHaveBeenCalled()
    expect(ports.task).not.toHaveBeenCalled()
  })

  it('a replay after a choice reports the resolved approval without pretending it is pending', async () => {
    value('ask')
    ports.queue.mockResolvedValueOnce({ id: 'approval-1', approval_state: 'rejected' })
    const receipt = JSON.parse(await executeCanonicalAgentTool({ ...input }, db))
    expect(receipt).toMatchObject({ status: 'approval_already_resolved', approval_state: 'rejected', executed: false })
    expect(ports.task).not.toHaveBeenCalled()
  })

  it('a failed pending write never falls through into task execution', async () => {
    value('ask')
    ports.queue.mockRejectedValueOnce(new Error('pending write failed'))
    await expect(executeCanonicalAgentTool({ ...input }, db)).rejects.toThrow('pending write failed')
    expect(ports.task).not.toHaveBeenCalled()
  })
})

describe('Canonical Proactive send boundary', () => {
  const objectId = '40000000-0000-4000-8000-000000000001'
  const eventRef = `calendar_event:${objectId}`
  const wakeRuntime = { ...input.runtime!, sessionId: 'wake-session', runId: 'wake-run' }
  const childRuntime = { ...wakeRuntime, sessionId: 'child-session', runId: 'child-run' }
  const chatRuntime = { ...input.runtime!, chatThreadId: 'owner-thread', chatTurnId: 'owner-turn' }
  const denial = { error_code: 'POLICY_DENIED', reason: 'proactive_never_sends', executed: false }
  const directPayload = { action: 'execute_read_operation', connection_id: objectId,
    resource_key: 'records', operation_id: 'chosen' }
  const proposalPayload = { intent: 'TEST 8.49 connector change', connection: { connection_name: 'TEST 8.49' },
    resource: { resource_name: 'TEST records' }, operation: { role: 'update' },
    target: { external_id: 'test-849' } }
  const eventCreatePayload = { title: 'TEST 8.49 invitation', start_time: '2026-12-01T14:00:00+01:00',
    end_time: '2026-12-01T15:00:00+01:00', attendees: [{ email: 'test849@example.invalid' }] }
  const attempts = [
    { path: 'H9 mail', tool: 'task_create', payload: input.payload, staticClass: 'H9' },
    { path: 'H10 invitation', tool: 'calendar_event_create', payload: eventCreatePayload },
    { path: 'H10 Microsoft update', tool: 'calendar_event_update', payload: { event_ref: eventRef, title: 'TEST 8.49' } },
    { path: 'H11 connector change with a send effect', tool: 'uconnector_connection_action', payload: directPayload },
    { path: 'H12 irreversible action', tool: 'task_create', payload: input.payload, staticClass: 'H12' },
    { path: 'H13 Microsoft cancellation', tool: 'calendar_event_cancel', payload: { event_ref: eventRef } },
    { path: 'broker proposal with a send effect', tool: 'connected_change_propose', payload: proposalPayload },
  ] as const

  function assessedOperation(effects: UconnectorOperationEffect[], method: string, operationId: string): UconnectorResourceOperation {
    const operation = { method, path: `/test-records/${operationId}`, operation_id: operationId }
    return { ...operation, effect_assessment: {
      schema: 'sara.uconnector.operation_effect.v1', id: objectId, effects,
      operation_fingerprint: operationEffectFingerprint(operation), explanation: 'TEST 8.49',
      evidence_quotes: [], source_url: null, source_retrieved_at: null,
      classified_at: '2026-12-01T11:00:00Z', provider: 'test', model: 'test',
      authorization: { enabled: false, revision: 0, enabled_by: null, enabled_at: null },
    } }
  }

  function resources(...operations: UconnectorResourceOperation[]) {
    ports.listResources.mockResolvedValue([{ resource_key: 'records', display_name: 'TEST records',
      operations_json: operations }])
  }

  async function execute(
    toolName: CanonicalAgentExecutorInput['toolName'], payload: unknown,
    runtime = wakeRuntime, event: { source_provider: string; has_attendees: boolean } | null = {
      source_provider: 'microsoft', has_attendees: true,
    },
  ) {
    const query = { select: () => query, where: () => query,
      executeTakeFirst: async () => event }
    const memberQuery = { ...query, select: () => memberQuery, where: () => memberQuery,
      executeTakeFirst: async () => ({ user_id: input.userId }) }
    const testDb = { selectFrom: (table: string) => {
      if (table === 'user_roles') return memberQuery
      if (table === 'calendar_event as event') return query
      throw new Error(`Unexpected TEST table ${table}`)
    } } as unknown as Db
    return JSON.parse(await executeCanonicalAgentTool({ ...input, toolName, payload, runtime }, testDb))
  }

  beforeEach(() => {
    vi.clearAllMocks()
    ports.actionClass.mockReset()
    ports.approved.mockReturnValue(false)
    ports.bindings.mockImplementation(async (_db: Db, call: CanonicalAgentExecutorInput) =>
      call.runtime?.sessionId === wakeRuntime.sessionId || call.runtime?.sessionId === childRuntime.sessionId
        ? [{ ...binding, sessionId: wakeRuntime.sessionId, runId: wakeRuntime.runId }] : [])
    ports.policy.mockImplementation(async (_db: Db, scope: Record<string, unknown>) => ({
      ...scope, autonomy_saved_at: '2026-11-16T12:00:00Z',
      autonomy: { H1: 'self', H3: 'self', H4: 'self', H5: 'self', H9: 'self',
        H10: 'self', H11: 'self', H12: 'self', H13: 'self' },
    }))
    ports.task.mockImplementation((ctx: CanonicalAgentExecutorContext) =>
      ctx.input.toolName === 'task_create' ? JSON.stringify({ status: 'success' }) : null)
    for (const dispatch of [ports.calendar, ports.connector, ports.proposal, ports.draft])
      dispatch.mockResolvedValue(JSON.stringify({ status: 'success' }))
    ports.listConnections.mockResolvedValue([{ id: objectId, display_name: 'TEST 8.49' }])
    ports.getResourceActivation.mockResolvedValue({ operation_bindings: [
      { operation_role: 'update', method: 'PATCH', path_template: '/test-records/bound' },
    ] })
    resources(
      assessedOperation(['change', 'send_to_third_parties'], 'GET', 'chosen'),
      assessedOperation(['send_to_third_parties'], 'PATCH', 'bound'),
      assessedOperation(['change'], 'PATCH', 'unbound'),
    )
  })

  it.each(attempts)('denies $path for wakes, delegated runs and accepted replays', async attempt => {
    if ('staticClass' in attempt) ports.actionClass.mockReturnValue(attempt.staticClass)
    expect(await execute(attempt.tool, attempt.payload)).toMatchObject(denial)
    expect(await execute(attempt.tool, attempt.payload, childRuntime)).toMatchObject(denial)
    ports.approved.mockReturnValue(true)
    expect(await execute(attempt.tool, attempt.payload)).toMatchObject(denial)
    expect(ports.policy).not.toHaveBeenCalled()
    for (const dispatch of [ports.task, ports.calendar, ports.connector, ports.proposal, ports.draft, ports.queue])
      expect(dispatch).not.toHaveBeenCalled()

    ports.approved.mockReturnValue(false)
    expect(await execute(attempt.tool, attempt.payload, chatRuntime)).toMatchObject({ status: 'success' })
    expect(ports.policy).not.toHaveBeenCalled()
    expect(ports.queue).not.toHaveBeenCalled()
  })

  it.each(['irreversible', 'unknown'] as const)('denies %s operations on both connector paths', async effect => {
    resources(assessedOperation([effect], 'GET', 'chosen'), assessedOperation([effect], 'PATCH', 'bound'))
    expect(await execute('uconnector_connection_action', directPayload)).toMatchObject(denial)
    expect(await execute('connected_change_propose', proposalPayload)).toMatchObject(denial)
    expect(ports.connector).not.toHaveBeenCalled()
    expect(ports.proposal).not.toHaveBeenCalled()
    expect(ports.queue).not.toHaveBeenCalled()
  })

  it('refuses ambiguous, stale and unresolved operation evidence', async () => {
    const chosen = assessedOperation(['read'], 'GET', 'chosen')
    const bound = assessedOperation(['change'], 'PATCH', 'bound')
    resources(chosen, chosen, bound, bound)
    expect(await execute('uconnector_connection_action', directPayload)).toMatchObject(denial)
    expect(await execute('connected_change_propose', proposalPayload)).toMatchObject(denial)
    resources({ ...chosen, summary: 'changed since assessment' }, { ...bound, effect_assessment: undefined })
    expect(await execute('uconnector_connection_action', directPayload)).toMatchObject(denial)
    expect(await execute('connected_change_propose', proposalPayload)).toMatchObject(denial)
    resources()
    expect(await execute('uconnector_connection_action', directPayload)).toMatchObject(denial)
    expect(await execute('connected_change_propose', proposalPayload)).toMatchObject(denial)
    expect(ports.connector).not.toHaveBeenCalled()
    expect(ports.proposal).not.toHaveBeenCalled()
    expect(ports.queue).not.toHaveBeenCalled()
  })

  it('preserves non-sending connector operations, calendar changes and draft tools', async () => {
    resources(assessedOperation(['read'], 'GET', 'chosen'), assessedOperation(['change'], 'PATCH', 'bound'))
    expect(await execute('uconnector_connection_action', directPayload)).toMatchObject({ status: 'success' })
    expect(await execute('connected_change_propose', proposalPayload)).toMatchObject({ status: 'success' })
    expect(await execute('calendar_event_cancel', { event_ref: eventRef }, wakeRuntime,
      { source_provider: 'google', has_attendees: true })).toMatchObject({ status: 'success' })
    expect(await execute('calendar_event_update', { event_ref: eventRef, title: 'TEST 8.49' }, wakeRuntime,
      { source_provider: 'microsoft', has_attendees: false })).toMatchObject({ status: 'success' })
    expect(await execute('calendar_event_create', { ...eventCreatePayload, attendees: [] })).toMatchObject({ status: 'success' })
    expect(await execute('email_draft_create', { body_text: 'TEST 8.49 draft' })).toMatchObject({ status: 'success' })
    expect(await execute('email_draft_review_comment', { draft_id: objectId, comment: 'TEST 8.49 review' })).toMatchObject({ status: 'success' })
    expect(ports.draft).toHaveBeenCalledTimes(2)
    expect(ports.queue).not.toHaveBeenCalled()
  })

  it('fails closed for missing calendar evidence or an unreadable origin', async () => {
    expect(await execute('calendar_event_cancel', { event_ref: eventRef }, wakeRuntime, null)).toMatchObject(denial)
    ports.bindings.mockRejectedValueOnce(new Error('TEST ancestry read unavailable'))
    expect(await execute('calendar_event_cancel', { event_ref: eventRef })).toMatchObject(denial)
    expect(ports.calendar).not.toHaveBeenCalled()
    expect(ports.queue).not.toHaveBeenCalled()
  })
})


describe('9.9 S7 exact approved arguments on the existing replay path', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ports.bindings.mockResolvedValue([binding])
    ports.task.mockResolvedValue(JSON.stringify({ status: 'success', task: { id: 'task-1' } }))
    value('self')
  })
  async function replay(payload: unknown) {
    const saved = JSON.stringify(payload)
    ports.approved.mockImplementation((call: CanonicalAgentExecutorInput) => JSON.stringify(call.payload) === saved)
    const query: any = { select: () => query, where: () => query,
      executeTakeFirst: async () => ({ user_id: input.userId }) }
    return JSON.parse(await executeCanonicalAgentTool({ ...input, payload }, { selectFrom: () => query } as unknown as Db))
  }
  it('keeps an unchanged approved call executable', async () => {
    const result = await replay({ title: 'TEST 9.9 task' })
    expect(result.status).toBe('success')
    expect(ports.task).toHaveBeenCalledTimes(1)
    expect(ports.judgment).not.toHaveBeenCalled()
    expect(ports.queue).not.toHaveBeenCalled()
  })
  it('does not execute a normalized call that differs from the approved arguments, even when current autonomy is self', async () => {
    const result = await replay({ title: '  TEST 9.9 task  ' })
    expect(result).toMatchObject({ error_code: 'APPROVAL_ARGUMENTS_CHANGED', executed: false })
    expect(ports.task).not.toHaveBeenCalled()
    expect(ports.queue).not.toHaveBeenCalled()
  })
  it('does not ask a model to repair an approved call that no longer satisfies its schema', async () => {
    const result = await replay({})
    expect(result).toMatchObject({ error_code: 'APPROVAL_ARGUMENTS_CHANGED', executed: false })
    expect(ports.judgment).not.toHaveBeenCalled()
    expect(ports.task).not.toHaveBeenCalled()
    expect(ports.queue).not.toHaveBeenCalled()
  })
})
