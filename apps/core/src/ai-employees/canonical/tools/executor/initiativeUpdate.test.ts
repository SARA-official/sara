import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ execute: vi.fn(), asked: vi.fn() }))
vi.mock('../../runtime/dataChangeOwnerStatement', () => ({ currentOwnerRequest: state.asked }))
vi.mock('../../../../coreengine', () => ({ coreEngine: { execute: state.execute } }))

import {
  canonicalInitiativeUpdateIdempotencyKey,
  executeCanonicalAgentInitiativeUpdateTool,
  initiativeUpdateSchema,
} from './initiativeUpdate'
import type { CanonicalAgentExecutorContext } from './shared'

const tenant = '11111111-1111-4111-8111-111111111111'
const user = '22222222-2222-4222-8222-222222222222'
const agent = '33333333-3333-4333-8333-333333333333'
const id = '55555555-5555-4555-8555-555555555555'
const updatedAt = '2026-11-06T22:00:01.000Z'

function context(fields: Record<string, unknown> = {}): CanonicalAgentExecutorContext {
  const payload = { initiative_id: id, ...fields }
  return {
    input: {
      tenantId: tenant,
      agentId: agent,
      userId: user,
      toolName: 'initiative_update',
      payload,
      runtime: { sessionId: 'session', runId: 'run', stepId: 'step' },
    },
    parsed: { data: payload },
    db: {},
  } as unknown as CanonicalAgentExecutorContext
}
function success(fields: Record<string, unknown> = {}) {
  return {
    status: 'success',
    execution: { status: 'executed', mutation_count: 1 },
    errors: [],
    data: [
      {
        type: 'initiative.update.result',
        initiative: {
          id,
          tenant_id: tenant,
          name: 'TEST 5.48',
          definition: null,
          status: 'active',
          start_date: null,
          target_date: null,
          end_date: null,
          notes: null,
          priority: null,
          risk_level: null,
          updated_at: updatedAt,
          ...fields,
        },
      },
    ],
  }
}
async function execute(ctx: CanonicalAgentExecutorContext) {
  return JSON.parse((await executeCanonicalAgentInitiativeUpdateTool(ctx))!)
}
beforeEach(() => {
  state.execute.mockReset().mockResolvedValue(success())
  state.asked.mockReset().mockResolvedValue(null)
})

describe('internal initiative update adapter', () => {
  it('archives only alone and only with words of a current message', async () => {
    const quote = { replace_quote: 'archiviere es' }
    expect(await execute(context({ status: 'archived', name: 'Neu', ...quote }))).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    // The words stand in no current message of the person.
    for (const fields of [{ status: 'archived' }, { status: 'archived', ...quote }])
      expect(await execute(context(fields))).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(state.execute).not.toHaveBeenCalled()
    await execute(context({ name: 'Neu', ...quote }))
    expect(state.execute.mock.calls[0]![0].raw_intent).toEqual({ intent: 'initiative.update', payload: { initiative_id: id, name: 'Neu' } })
  })

  it('reads the confirmed Hat display name only inside the authenticated tenant', async () => {
    const hat = '44444444-4444-4444-8444-444444444444'
    const ctx = context({ hat_id: hat })
    state.execute.mockResolvedValue(success({ hat_id: hat }))
    const query = { select: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ name: 'Authoritative TEST Hat' }) }
    ctx.db = { selectFrom: vi.fn().mockReturnValue(query) } as any
    const result = await execute(ctx)
    expect(ctx.db.selectFrom).toHaveBeenCalledWith('hats')
    expect(query.where.mock.calls).toEqual([['id', '=', hat], ['tenant_id', '=', tenant]])
    expect(result.display_labels).toEqual({
      de: { name: 'TEST 5.48', hat_name: 'Authoritative TEST Hat' },
      en: { name: 'TEST 5.48', hat_name: 'Authoritative TEST Hat' },
    })
    expect(result.state_after.hat_id).toBe(hat)
    expect(state.execute).toHaveBeenCalledOnce()
  })

  it.each([
    { target_date: '2026-12-31', status: 'paused' },
    { notes: 'TEST notes' },
    { hat_id: '44444444-4444-4444-8444-444444444444', notes: 'TEST moved' },
    { definition: 'TEST definition' },
    {
      name: 'TEST name',
      start_date: '2026-11-06',
      end_date: null,
      priority: 2,
      risk_level: 'high',
    },
    { definition: null, notes: null, target_date: null, priority: null, risk_level: null },
  ])('routes supported changes through the audited CoreEngine action: %j', async (fields) => {
    state.execute.mockResolvedValue(success(fields))
    const result = await execute(context(fields))
    expect(state.execute).toHaveBeenCalledOnce()
    expect(state.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenant,
        actor: { type: 'agent', id: agent },
        principal_type: 'agent',
        principal_id: agent,
        idempotency_key: expect.stringMatching(/^[a-f0-9]{64}$/),
        raw_intent: { intent: 'initiative.update', payload: { initiative_id: id, ...fields } },
      }),
      expect.objectContaining({
        authenticatedTenantId: tenant,
        actorContext: expect.objectContaining({
          actorType: 'ai_employee',
          actorId: agent,
          tenantId: tenant,
          principalUserId: user,
        }),
      })
    )
    expect(result).toMatchObject({
      status: 'updated',
      initiative_id: id,
      what: 'initiative',
      where: `initiative:${id}`,
      id,
      transition: 'updated',
      state_after: { ...fields, updated_at: updatedAt },
      provenance: {
        source: 'chat',
        executed_at: updatedAt,
        executor: { type: 'ai_employee', id: agent },
        principal_user_id: user,
        session_id: 'session',
        run_id: 'run',
        step_id: 'step',
      },
    })
  })
  it.each([
    {},
    { send: true },
    { to: 'test@example.invalid' },
    { recipient: 'someone' },
    { mail: {} },
    { invite: {} },
    { connector: 'external' },
    { owner_person_id: user },
    { lead_agent_id: agent },
    { budget_planned: 5 },
    { tenant_id: tenant },
    { actor_id: user },
    { operation: 'mail.send' },
    { priority: 'high' },
    { status: 'deleted' },
    { target_date: 'tomorrow' },
    { hat_id: 'invalid' },
    { hat_id: null },
    { name: '  ' },
  ])('rejects unsupported, send-like, or invalid fields before any effect: %j', async (fields) => {
    const result = await execute(
      context(Object.keys(fields).length ? { notes: 'TEST', ...fields } : {})
    )
    expect(result.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(state.execute).not.toHaveBeenCalled()
  })
  it.each(['userId', 'tenantId', 'agentId'] as const)('requires server-owned %s', async (key) => {
    const ctx = context({ notes: 'TEST' })
    ;(ctx.input as any)[key] = null
    expect((await execute(ctx)).error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('requires durable execution identity', async () => {
    const ctx = context({ notes: 'TEST' })
    ctx.input.runtime = undefined
    expect((await execute(ctx)).error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('normalizes payload order and whitespace before assigning a stable per-step key', async () => {
    await execute(context({ notes: ' TEST ', definition: 'definition' }))
    const first = state.execute.mock.calls[0][0].idempotency_key
    await execute(context({ definition: 'definition', notes: 'TEST' }))
    expect(state.execute.mock.calls[1][0].idempotency_key).toBe(first)
    const ctx = context({ notes: 'TEST', definition: 'definition' })
    ctx.input.runtime!.stepId = 'other-step'
    expect(
      canonicalInitiativeUpdateIdempotencyKey(
        ctx.input,
        initiativeUpdateSchema.parse(ctx.parsed.data)
      )
    ).not.toBe(first)
  })
  it.each([
    { status: 'error', errors: [{ message: 'Conflict' }] },
    { status: 'success', execution: { status: 'error' } },
    { status: 'success', data: [] },
    success({ id: user }),
    success({ tenant_id: user }),
    success({ updated_at: null }),
  ])('never reports success for failed or unverified writes: %j', async (reply) => {
    state.execute.mockResolvedValue(reply)
    const result = await execute(context({ notes: 'TEST' }))
    expect(result.error_code).toBe('EXECUTION_ERROR')
    expect(result.status).toBeUndefined()
  })
  it('labels a verified no-effect result without claiming an update', async () => {
    const reply = success()
    reply.execution = { status: 'noop', mutation_count: 0 }
    state.execute.mockResolvedValue(reply)
    expect(await execute(context({ notes: 'TEST' }))).toMatchObject({
      status: 'executed_no_effect',
      transition: 'none',
      id,
    })
  })
  it('keeps target-hat validation in the existing tenant-bound service and reports its refusal', async () => {
    state.execute.mockResolvedValue({status:'error',errors:[{message:'Invalid hat_id for tenant'}]})
    const result = await execute(context({hat_id:user}))
    expect(result.error_code).toBe('EXECUTION_ERROR')
    expect(result.status).toBeUndefined()
    expect(state.execute.mock.calls[0][0]).toMatchObject({tenant_id:tenant,raw_intent:{intent:'initiative.update',payload:{initiative_id:id,hat_id:user}}})
    expect(state.execute.mock.calls[0][1].actorContext.tenantId).toBe(tenant)
  })
  it('archives for the person through the command of the app, and a refusal of the service stays one', async () => {
    const ctx = context({ status: 'archived', replace_quote: 'archiviere es' })
    Object.assign(ctx.input.runtime!, { chatThreadId: 'thread', chatTurnId: 'turn' })
    const query = { select: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(), executeTakeFirst: vi.fn().mockResolvedValue({ updated_at: new Date(updatedAt) }) }
    ctx.db = { selectFrom: vi.fn().mockReturnValue(query) } as any
    state.asked.mockResolvedValue({ content: 'Bitte archiviere es.' })
    state.execute.mockResolvedValue({ ...success(), data: [{ type: 'initiative.archive.result', initiative: { ...success().data[0]!.initiative, status: 'archived' } }] })
    expect(await execute(ctx)).toMatchObject({ status: 'updated', state_after: { status: 'archived' } })
    expect(state.asked).toHaveBeenCalledWith(ctx.input, ctx.db, 'archiviere es')
    expect(state.execute.mock.calls[0]).toMatchObject([
      { source: 'chat', lane: 'execution', actor: { type: 'user', id: user }, principal_type: 'human', principal_id: user, thread_id: 'thread',
        raw_intent: { intent: 'initiative.archive', payload: { initiative_id: id, confirmed: true, expected_updated_at: updatedAt } } },
      { authenticatedUserId: user, authenticatedChatTurnId: 'turn', actorContext: { actorType: 'ai_employee', actorId: agent } },
    ])
    state.execute.mockResolvedValue({ status: 'error', errors: [{ message: 'Initiative is already archived.' }] })
    expect((await execute(ctx)).error_code).toBe('EXECUTION_ERROR')
  })
  it('ignores other tools', async () => {
    const ctx = context({ notes: 'TEST' })
    ctx.input.toolName = 'initiative_create'
    expect(await executeCanonicalAgentInitiativeUpdateTool(ctx)).toBeNull()
    expect(state.execute).not.toHaveBeenCalled()
  })
})
