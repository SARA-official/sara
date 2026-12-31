import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorRuntime } from '../../ai-employees/canonical/tools/executor/shared'
import { admitChatExecutionCarrier, fixedChatToolSchemas } from '../../ai-employees/canonical/runtime/toolSchemaProjection'
import { getCanonicalAgentToolGatedReason } from '../../ai-employees/canonical/tools/contracts'
import { resolveCanonicalAgentToolSurface } from '../../ai-employees/canonical/tools/surfaces/resolver'
import { operationHandle, projectExecuteOnlyOperation } from '../../ai-employees/canonical/catalog/capabilityCatalog'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  executeRoutineMarkDelete, executeRoutinePrepareDraft, executeRoutineSetState, ROUTINE_MARK_DELETE, ROUTINE_PREPARE_DRAFT, ROUTINE_SET_STATE,
  routineMarkDeleteCapabilityEntry, routinePrepareDraftCapabilityEntry, routineSetStateCapabilityEntry,
} from './RoutineCapabilities'

const mocks = vi.hoisted(() => ({
  source: vi.fn(), judge: vi.fn(), apply: vi.fn(), proactive: vi.fn(), record: vi.fn(),
  markForDeletion: vi.fn(), approvalId: vi.fn(), autonomy: vi.fn(), turn: vi.fn(), step: vi.fn(),
  run: vi.fn(), transaction: vi.fn(), prepareDraft: vi.fn(),
}))

vi.mock('../../ai-employees/canonical/runtime/dataChangeOwnerStatement', () => ({
  readCurrentOwnerStatement: mocks.source,
}))
vi.mock('../../services/workflow/RoutineService', () => ({ RoutineService: class {
  setStateFromOwnerChat = mocks.apply
  markForDeletion = mocks.markForDeletion
} }))
vi.mock('../../services/ActionApprovalService', () => ({ approvedProactiveActionId: mocks.approvalId }))
vi.mock('../../ai-employees/canonical/tools/executor/proactiveAutonomy', () => ({ proactiveAutonomyRefusal: mocks.autonomy }))
vi.mock('../../services/WorkCaptureService', () => ({ workCaptureService: { prepareRoutineDraft: mocks.prepareDraft } }))
vi.mock('../../services/ProactivePolicy', () => ({ readProactiveOperationBindings: mocks.proactive }))
vi.mock('../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { evaluateNativeIntent = mocks.judge } }))

const routineId = '11111111-1111-4111-8111-111111111111'
const command = { action: 'pause', routine_ref: `routine:${routineId}`, reason: 'The owner asked to pause this routine.' }
const target = { id: routineId, name: 'Pipedrive updates', is_enabled: true, origin: null }
const principal = { tenantId: 'owner-tenant', userId: 'owner', agentId: 'sara', runId: 'active-run',
  sessionId: 'session', threadId: 'thread', turnId: 'current-turn', leaseOwner: 'worker', leaseGeneration: 3 }

function context(overrides: Partial<CanonicalAgentExecutorRuntime> = {}) {
  const builder = (first: () => unknown) => {
    const query = {
      $if: () => query, innerJoin: () => query, leftJoin: () => query, select: () => query, where: () => query,
      forNoKeyUpdate: () => query, forShare: () => query, set: () => query, returning: () => query,
      executeTakeFirst: async () => first(),
    }
    return query
  }
  const database = {
    selectFrom: (table: string) => {
      if (table === 'agent_session_run as run') return builder(mocks.run)
      if (table === 'chat_turn as turn') return builder(mocks.turn)
      if (table === 'agent_session_step') return builder(mocks.step)
      if (table === 'agent_session_run' || table === 'user_roles') return builder(() => ({ id: 'step' }))
      throw new Error(`Unexpected test table: ${table}`)
    },
    updateTable: () => builder(mocks.record),
    transaction: () => ({ execute: (work: (db: unknown) => Promise<unknown>) => {
      mocks.transaction()
      return work(database)
    } }),
  }
  return {
    db: database,
    input: { tenantId: principal.tenantId, userId: principal.userId, agentId: principal.agentId, toolName: ROUTINE_SET_STATE,
      payload: command, runtime: { sessionId: principal.sessionId, runId: principal.runId, chatThreadId: principal.threadId,
        chatTurnId: principal.turnId, sourceMessageId: 'message', stepId: 'step', toolCallId: 'call', readSurface: 'chat',
        runLeaseOwner: principal.leaseOwner, runLeaseGeneration: principal.leaseGeneration, routineStateExecuteAdmitted: true, ...overrides } },
    parsed: { data: command },
  } as unknown as CanonicalAgentExecutorContext
}

async function execute(ctx = context()) {
  const result = await runWithDatabaseTenantContext({ tenantId: principal.tenantId, userId: principal.userId,
    canonicalAgentOperation: principal }, () => executeRoutineSetState(ctx))
  return JSON.parse(result!)
}

beforeEach(() => {
  vi.resetAllMocks()
  mocks.source.mockResolvedValue({ id: 'message', content: 'Pipedrive pausieren.', message_params: {} })
  mocks.run.mockReturnValue({ tool_scope_snapshot_json: {} })
  mocks.proactive.mockResolvedValue([])
  mocks.judge.mockResolvedValue({ status: 'completed', answers: { authority: { type: 'choice', choice: 'explicit' } } })
  mocks.apply.mockResolvedValue({ name: target.name, before: true, after: false })
  mocks.record.mockReturnValue({ id: 'step' })
  mocks.step.mockReturnValue({ id: 'step' })
  mocks.turn.mockReturnValue({ message_params: {} })
  mocks.markForDeletion.mockResolvedValue({ id: 'notification', name: target.name, before: true, created: true })
  mocks.autonomy.mockResolvedValue(null)
})

describe('routine draft class and daily limit contract', () => {
  it('allows metadata-only updates and rejects stored test classes and invalid limits', () => {
    const schema = routinePrepareDraftCapabilityEntry().schema
    const update = { action: 'update', routine_ref: `routine:${routineId}` }
    expect(schema.safeParse({ ...update, routine_class: 'waechter', routine_daily_limit: 2 }).success).toBe(true)
    expect(schema.safeParse({ ...update, routine_class: 'routine', routine_daily_limit: null }).success).toBe(true)
    expect(schema.safeParse({ ...update, routine_class: 'test' }).success).toBe(false)
    for (const routine_daily_limit of [0, -1, 1.5]) {
      expect(schema.safeParse({ ...update, routine_daily_limit }).success).toBe(false)
    }
  })
})

describe('routine_prepare_draft', () => {
  const command = { action: 'create', name: 'Weekly plan', text: 'Read the weekly plan.',
    cadence: { kind: 'weekly', time: '08:00', weekdays: [1] } }
  async function draft(overrides: Partial<CanonicalAgentExecutorRuntime> = {}, payload: unknown = command) {
    const ctx = context(overrides)
    ctx.input.toolName = ROUTINE_PREPARE_DRAFT
    ctx.parsed.data = payload
    const result = await runWithDatabaseTenantContext({ tenantId: principal.tenantId, userId: null,
      canonicalAgentOperation: principal }, () => executeRoutinePrepareDraft(ctx))
    return JSON.parse(result!)
  }

  it('requires the loaded execute contract and names the Box click in its catalog projection', () => {
    const entry = routinePrepareDraftCapabilityEntry()
    const auth = { authorizedTools: [entry.definition], loadedTools: [entry.name], executeOffered: true,
      catalogOperations: new Map() }
    const carrier = { id: 'call', name: 'execute', arguments: { operation: entry.name, arguments: command } }
    expect(admitChatExecutionCarrier(carrier, auth)).toMatchObject({ name: entry.name, arguments: command })
    expect(admitChatExecutionCarrier(carrier, { ...auth, loadedTools: [] }).validationError?.code)
      .toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    expect(admitChatExecutionCarrier({ ...carrier, name: entry.name }, auth).validationError?.code)
      .toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    expect(admitChatExecutionCarrier({ ...carrier, name: 'capability_use',
      arguments: { tool_name: entry.name, arguments: command } }, auth).validationError?.code)
      .toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    for (const sourceType of ['task', 'routine'] as const) {
      expect(getCanonicalAgentToolGatedReason(ROUTINE_PREPARE_DRAFT, {}, { consumer: sourceType })).toBeNull()
      expect(resolveCanonicalAgentToolSurface({ sourceType }).tools).toContainEqual(entry.definition)
    }
    expect(projectExecuteOnlyOperation(entry, true)).toMatchObject({ confirmation: 'owner_click',
      effect: 'write_internal', invocation: { tool: 'execute', operation: entry.name } })
    expect(entry.schema.safeParse({ ...command, owner_user_id: 'any-user' }).success).toBe(false)
  })

  it.each(['chat', 'task', 'routine', 'proactive'] as const)('prepares from an owned %s run without an owner statement', async source => {
    const chat = source === 'chat' || source === 'proactive'
    mocks.run.mockReturnValue({
      session_type: chat ? 'chat' : source, chat_turn_id: chat ? 'current-turn' : null,
      tool_scope_snapshot_json: chat ? {} : { run_principal: { user_id: principal.userId } },
      source_entity_type: chat ? 'chat_thread' : source === 'task' ? 'task' : 'automation_run',
      source_entity_id: chat ? 'thread' : 'source-entity',
      ...(source === 'routine' ? { automation_id: routineId } : {}),
    })
    mocks.turn.mockReturnValue(source === 'proactive'
      ? { role: 'system', message_key: 'chat.runtime.proactiveWake', message_params: { proactive_wake_id: 'wake' } }
      : { role: 'user', message_params: {} })
    mocks.prepareDraft.mockImplementation(async () => {
      expect(getDatabaseTenantContext()).toMatchObject({
        tenantId: principal.tenantId, userId: principal.userId, isPlatformAdmin: false,
      })
      return { id: 'capture', created: true, draft: { name: command.name, target: null } }
    })

    expect(await draft({ sourceMessageId: null, routineStateExecuteAdmitted: chat })).toMatchObject({
      outcome: 'executed', canonical_receipt: true, state_after: 'draft_saved',
      href: '/work#capture', source_ref: `agent_session_run:${principal.runId}`,
    })
    expect(mocks.prepareDraft).toHaveBeenCalledTimes(1)
    expect(mocks.prepareDraft).toHaveBeenCalledWith(expect.anything(), {
      tenantId: principal.tenantId, ownerUserId: principal.userId,
    }, expect.objectContaining({ requestId: 'step', source, provenance: {
      run_id: principal.runId,
      ...(chat ? { thread_id: 'thread' } : {}),
      ...(source === 'task' ? { task_id: 'source-entity' } : {}),
      ...(source === 'routine' ? { routine_id: routineId } : {}),
    }, fields: { name: command.name, text: command.text, cadence: command.cadence } }))
    expect(mocks.source).not.toHaveBeenCalled()
    expect(mocks.judge).not.toHaveBeenCalled()
    expect(mocks.apply).not.toHaveBeenCalled()
    expect(mocks.record).toHaveBeenCalledOnce()
  })

  it('uses the exact reader reference for an edit and optionally records the authenticated message id', async () => {
    mocks.run.mockReturnValue({ session_type: 'chat', chat_turn_id: 'current-turn', tool_scope_snapshot_json: {},
      source_entity_type: 'chat_thread', source_entity_id: 'thread' })
    mocks.turn.mockReturnValue({ id: 'message', role: 'user', ai_context_enabled: true, message_params: {} })
    mocks.prepareDraft.mockResolvedValue({ id: 'capture', created: true, draft: { name: target.name, target } })
    const payload = { action: 'update', routine_ref: `routine:${routineId}`, text: 'Read the new reports.',
      routine_class: 'waechter', routine_daily_limit: null }
    expect(await draft({}, payload)).toMatchObject({ draft_action: 'update', source_ref: 'chat_message:message' })
    expect(mocks.prepareDraft).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      targetId: routineId, fields: { text: payload.text, routine_class: 'waechter', routine_daily_limit: null }, provenance: {
        run_id: principal.runId, thread_id: 'thread', message_id: 'message',
      },
    }))
  })

  it('refuses a stale run, an unrelated task principal, a marked actor and a bypassed Chat carrier', async () => {
    mocks.run.mockReturnValueOnce(null)
    expect(await draft()).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    mocks.run.mockReturnValueOnce({ session_type: 'task', tool_scope_snapshot_json: { run_principal: { user_id: 'different-user' } } })
    expect(await draft()).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    mocks.run.mockReturnValue({ session_type: 'chat', chat_turn_id: 'current-turn', tool_scope_snapshot_json: {},
      source_entity_type: 'chat_thread', source_entity_id: 'thread' })
    mocks.turn.mockReturnValueOnce({ message_params: { test_actor: 'lane:kern-c' } })
    expect(await draft()).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    expect(await draft({ routineStateExecuteAdmitted: false })).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    expect(mocks.prepareDraft).not.toHaveBeenCalled()
  })

  it('replays the exact draft receipt already committed by the step', async () => {
    const receipt = { outcome: 'executed', id: 'prior-capture' }
    mocks.run.mockReturnValue({ session_type: 'task', tool_scope_snapshot_json: { run_principal: { user_id: principal.userId } } })
    mocks.step.mockReturnValue({ id: 'step', checkpoint_json: { routine_draft_receipt: receipt } })
    expect(await draft()).toEqual(receipt)
    expect(mocks.prepareDraft).not.toHaveBeenCalled()
  })

})

describe('routine_set_state', () => {
  it('only admits execute with its exact loaded grant and projects the blocked Task contract', () => {
    const entry = routineSetStateCapabilityEntry()
    const auth = { authorizedTools: [entry.definition], loadedTools: [entry.name], executeOffered: true,
      catalogOperations: new Map() }
    const carrier = { id: 'call', name: 'execute', arguments: { operation: entry.name, arguments: command } }
    expect(admitChatExecutionCarrier(carrier, auth)).toMatchObject({ name: entry.name, arguments: command })
    for (const [call, authority] of [
      [carrier, { ...auth, executeOffered: false }],
      [carrier, { ...auth, authorizedTools: [] }],
      [carrier, { ...auth, loadedTools: [] }],
      [{ ...carrier, name: 'capability_use', arguments: { tool_name: entry.name, arguments: command } }, auth],
      [{ ...carrier, name: entry.name, arguments: command }, auth],
    ] as const) {
      expect(admitChatExecutionCarrier(call, authority).validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    }
    const handle = operationHandle(`tool:${entry.name}`)
    expect(admitChatExecutionCarrier({ ...carrier, arguments: { ...carrier.arguments, operation: handle } },
      { ...auth, catalogOperations: new Map([[handle, { toolName: entry.name, defaults: {}, refusal: null }]]) }))
      .toMatchObject({ name: entry.name, arguments: command })
    expect(entry.schema.safeParse({ ...command, tenant_id: 'other-tenant' }).success).toBe(false)
    expect(getCanonicalAgentToolGatedReason(entry.name, {}, { consumer: 'task' })?.message).toMatch(/direct chat/)
    expect(projectExecuteOnlyOperation(entry, false)).toMatchObject({ effect: 'write_internal', reversible: true,
      confirmation: 'none', invocation: null, input_schema: entry.inputSchema })
    for (const surface of ['classic', 'two_rail'] as const) {
      expect(fixedChatToolSchemas({ surface }).map(tool => tool.name)).not.toContain(entry.name)
    }
  })

  it.each(['Pausiere die Firmennews', 'ja, pausier sie'])('accepts the reader reference for %s and records the reason and source', async content => {
    mocks.source.mockResolvedValue({ id: 'message', content, message_params: {} })
    mocks.apply.mockResolvedValue({ name: 'Firmen-News', before: true, after: false })
    expect(await execute()).toMatchObject({ outcome: 'executed', canonical_receipt: true,
      state_after: 'paused', is_enabled_before: true, is_enabled_after: false,
      name: 'Firmen-News', reason: command.reason, reverse_action: 'resume', source_ref: 'chat_message:message' })
    expect(mocks.judge).not.toHaveBeenCalled()
    expect(mocks.source).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), 'lock_direct_owner')
    expect(mocks.apply).toHaveBeenCalledTimes(1)
    expect(mocks.apply).toHaveBeenCalledWith(expect.anything(), {
      tenantId: principal.tenantId, userId: principal.userId, routineId, enabled: false,
    })
    expect(mocks.record).toHaveBeenCalledOnce()
  })

  it('applies separate calls from the same owner message to both routines', async () => {
    const secondId = '22222222-2222-4222-8222-222222222222'
    mocks.source.mockResolvedValue({ id: 'message', content: 'beide', message_params: {} })
    const second = context({ stepId: 'second-step', toolCallId: 'second-call' })
    second.parsed.data = { ...command, routine_ref: `routine:${secondId}` }
    expect(await execute()).toMatchObject({ id: routineId, outcome: 'executed', state_after: 'paused' })
    expect(await execute(second)).toMatchObject({ id: secondId, outcome: 'executed', state_after: 'paused' })
    expect(mocks.apply).toHaveBeenNthCalledWith(2, expect.anything(), expect.objectContaining({ routineId: secondId }))
    expect(mocks.record).toHaveBeenCalledTimes(2)
  })

  it('requires the current direct owner message and rechecks it under lock', async () => {
    mocks.source.mockResolvedValueOnce(null)
    expect(await execute()).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    mocks.source.mockResolvedValueOnce({ id: 'message', content: 'Pipedrive pausieren.', message_params: {} })
      .mockResolvedValueOnce({ id: 'message', content: 'Pipedrive fortsetzen.', message_params: {} })
    expect(await execute()).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    expect(mocks.apply).not.toHaveBeenCalled()
  })

  it('rejects bypassed execute, Task, stale lease, test actors, B, and foreign execution principals', async () => {
    expect(await execute(context({ routineStateExecuteAdmitted: false }))).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    expect(await execute(context({ readSurface: 'task' }))).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    mocks.run.mockReturnValueOnce(null).mockReturnValueOnce({ tool_scope_snapshot_json: { test_actor: 'lane:kern-d' } })
    expect(await execute()).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    expect(await execute()).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    mocks.proactive.mockResolvedValueOnce([{}])
    expect(await execute()).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    for (const foreign of [{ tenantId: 'foreign-tenant' }, { userId: 'foreign-owner' }]) {
      const ctx = context()
      Object.assign(ctx.input, foreign)
      expect(await execute(ctx)).toMatchObject({ error_code: 'PERMISSION_DENIED' })
    }
    expect(mocks.apply).not.toHaveBeenCalled()
  })

  it('replays the exact step receipt and reports the result of a repeated state request', async () => {
    const receipt = { outcome: 'executed', id: routineId, is_enabled_after: false }
    mocks.step.mockReturnValueOnce({ id: 'step', checkpoint_json: { routine_state_receipt: receipt } })
    expect(await execute()).toEqual(receipt)
    expect(mocks.apply).not.toHaveBeenCalled()
    expect(mocks.record).not.toHaveBeenCalled()
    mocks.apply.mockResolvedValueOnce({ name: target.name, before: false, after: false })
    expect(await execute()).toMatchObject({ outcome: 'executed_no_effect', canonical_receipt: true })
  })

  it('does not claim an effect for a target the routine writer rejects', async () => {
    mocks.apply.mockResolvedValueOnce(null)
    expect(await execute()).toMatchObject({ error_code: 'PERMISSION_DENIED', canonical_receipt: false })
    expect(mocks.record).not.toHaveBeenCalled()
  })
})


describe('routine_mark_delete', () => {
  const args = { routine_ref: `routine:${routineId}`, reason: 'The other schedule already covers this check.' }

  async function mark(overrides: Partial<CanonicalAgentExecutorRuntime> = {}) {
    const ctx = context(overrides)
    ctx.input.toolName = ROUTINE_MARK_DELETE
    ctx.input.payload = args
    ctx.parsed.data = args
    const result = await runWithDatabaseTenantContext({ tenantId: principal.tenantId, userId: principal.userId,
      canonicalAgentOperation: principal }, () => executeRoutineMarkDelete(ctx))
    return JSON.parse(result!)
  }

  it('uses the loaded Chat carrier and has a native definition for task and routine', () => {
    const entry = routineMarkDeleteCapabilityEntry()
    const auth = { authorizedTools: [entry.definition], loadedTools: [entry.name], executeOffered: true,
      catalogOperations: new Map() }
    const carrier = { id: 'call', name: 'execute', arguments: { operation: entry.name, arguments: args } }
    expect(admitChatExecutionCarrier(carrier, auth)).toMatchObject({ name: entry.name, arguments: args })
    expect(admitChatExecutionCarrier(carrier, { ...auth, loadedTools: [] }).validationError).toBeDefined()
    expect(entry.scopes).toEqual(['chat', 'task', 'routine'])
    expect(entry.metadata.confirmation).toBe('owner_click')
  })

  it.each(['chat', 'task', 'routine', 'proactive'])('marks from an owned %s run without reading or judging a statement', async source => {
    const chat = source === 'chat' || source === 'proactive'
    mocks.run.mockReturnValue({
      session_type: chat ? 'chat' : source, chat_turn_id: chat ? 'turn' : null,
      tool_scope_snapshot_json: chat ? (source === 'proactive' ? { proactive: {} } : {}) : {
        run_principal: { user_id: principal.userId },
      },
    })
    expect(await mark({ sourceMessageId: null })).toMatchObject({
      outcome: 'executed', canonical_receipt: true, notification_id: 'notification',
      state_after: 'paused', is_enabled_before: true, is_enabled_after: false,
    })
    expect(mocks.markForDeletion).toHaveBeenCalledWith(expect.anything(), {
      tenantId: principal.tenantId, userId: principal.userId, routineId, runId: principal.runId, reason: args.reason,
    }, expect.any(Function))
    expect(mocks.source).not.toHaveBeenCalled()
    expect(mocks.judge).not.toHaveBeenCalled()
  })

  it('refuses a marked source and a task with another principal before any domain write or approval', async () => {
    for (const snapshot of [{ test_actor: 'lane:kern-e', run_principal: { user_id: principal.userId } },
      { run_principal: { user_id: 'different-user' } }]) {
      mocks.run.mockReturnValue({ session_type: 'task', tool_scope_snapshot_json: snapshot })
      expect(await mark()).toMatchObject({ error_code: 'PERMISSION_DENIED', executed: false })
    }
    expect(mocks.markForDeletion).not.toHaveBeenCalled()
    expect(mocks.autonomy).not.toHaveBeenCalled()
  })

  it('replays the exact durable step receipt and keeps the original bell ID', async () => {
    mocks.run.mockReturnValue({ session_type: 'task', tool_scope_snapshot_json: { run_principal: { user_id: principal.userId } } })
    mocks.step.mockReturnValue({ id: 'step', checkpoint_json: {
      routine_delete_receipt: { outcome: 'executed', notification_id: 'existing-bell' },
    } })
    expect(await mark()).toEqual({ outcome: 'executed', notification_id: 'existing-bell' })
    expect(mocks.markForDeletion).not.toHaveBeenCalled()
  })

  it('honors existing H6 ask and uses its authenticated grant after the source lease ends', async () => {
    mocks.run.mockReturnValue({ session_type: 'chat', chat_turn_id: 'turn', tool_scope_snapshot_json: { proactive: {} } })
    mocks.markForDeletion.mockImplementationOnce(async (_trx, _input, authorize) => ({ refusal: await authorize() }))
    mocks.autonomy.mockResolvedValueOnce('{"status":"queued_for_approval"}')
    expect(await mark()).toEqual({ status: 'queued_for_approval' })
    expect(mocks.record).not.toHaveBeenCalled()
    mocks.approvalId.mockReturnValue('existing-approval')
    expect(await mark({ runLeaseOwner: null, runLeaseGeneration: null })).toMatchObject({
      status: 'success', approval_id: 'existing-approval', notification_id: 'notification',
    })
  })
})
