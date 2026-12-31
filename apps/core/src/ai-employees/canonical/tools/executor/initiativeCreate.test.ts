import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  execute: vi.fn(),
  getOrCreateUnassignedHatId: vi.fn(),
}))

vi.mock('../../../../coreengine', () => ({
  coreEngine: { execute: state.execute },
}))

vi.mock('../../../../services/hat-context', () => ({
  getOrCreateUnassignedHatId: state.getOrCreateUnassignedHatId,
}))

import {
  canonicalInitiativeCreateIdempotencyKey,
  executeCanonicalAgentInitiativeCreateTool,
} from './initiativeCreate'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const HAT_ID = '44444444-4444-4444-8444-444444444444'
const INITIATIVE_ID = '55555555-5555-4555-8555-555555555555'

function input(overrides: Partial<CanonicalAgentExecutorInput> = {}): CanonicalAgentExecutorInput {
  return {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    userId: USER_ID,
    toolName: 'initiative_create',
    payload: {},
    runtime: { sessionId: 'session-1', runId: 'run-1', stepId: 'step-1' },
    ...overrides,
  }
}

function context(
  overrides: Partial<CanonicalAgentExecutorInput> = {}
): CanonicalAgentExecutorContext {
  const payload = { name: 'ASMÖ onboarding', definition: 'Coordinate onboarding.' }
  return {
    input: input({ payload, ...overrides }),
    db: {} as CanonicalAgentExecutorContext['db'],
    parsed: { data: payload },
  }
}

describe('executeCanonicalAgentInitiativeCreateTool', () => {
  beforeEach(() => {
    state.execute.mockReset()
    state.getOrCreateUnassignedHatId.mockReset().mockResolvedValue(HAT_ID)
    state.execute.mockResolvedValue({
      action_log_id: 'action-log-1',
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [
        {
          type: 'initiative.create.result',
          initiative: { id: INITIATIVE_ID, hat_id: HAT_ID, name: 'ASMÖ onboarding', status: 'active', updated_at: '2026-11-06T21:00:00.000Z' },
        },
      ],
    })
  })

  it('creates one initiative through CoreEngine with server-owned tenant, actor, and hat', async () => {
    const result = await executeCanonicalAgentInitiativeCreateTool(context())

    expect(state.getOrCreateUnassignedHatId).toHaveBeenCalledWith(expect.anything(), TENANT_ID)
    expect(state.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'chat',
        lane: 'execution',
        tenant_id: TENANT_ID,
        actor: { type: 'agent', id: AGENT_ID },
        principal_type: 'agent',
        principal_id: AGENT_ID,
        idempotency_key: expect.any(String),
        raw_intent: {
          intent: 'initiative.create',
          payload: {
            hat_id: HAT_ID,
            name: 'ASMÖ onboarding',
            definition: 'Coordinate onboarding.',
          },
        },
      }),
      expect.objectContaining({
        authenticatedTenantId: TENANT_ID,
        actorContext: expect.objectContaining({
          actorType: 'ai_employee',
          actorId: AGENT_ID,
          tenantId: TENANT_ID,
        }),
      })
    )
    expect(JSON.parse(result as string)).toEqual({
      status: 'created',
      initiative_id: INITIATIVE_ID,
      record_ref: `initiative:${INITIATIVE_ID}`,
      display_labels: { de: { name: 'ASMÖ onboarding' }, en: { name: 'ASMÖ onboarding' } },
      state_after: {status: 'active', updated_at: '2026-11-06T21:00:00.000Z', hat_id: HAT_ID},
    })
  })

  it('uses only the server-owned active hat when one is already resolved', async () => {
    await executeCanonicalAgentInitiativeCreateTool(
      context({
        runtime: { sessionId: 'session-1', runId: 'run-1', stepId: 'step-1', activeHatId: HAT_ID },
      })
    )

    expect(state.getOrCreateUnassignedHatId).not.toHaveBeenCalled()
    expect(state.execute.mock.calls[0][0].raw_intent.payload.hat_id).toBe(HAT_ID)
  })

  it('refuses missing user or durable step authority without creating anything', async () => {
    const noUser = await executeCanonicalAgentInitiativeCreateTool(context({ userId: null }))
    const noStep = await executeCanonicalAgentInitiativeCreateTool(
      context({ runtime: { sessionId: 'session-1', runId: 'run-1' } })
    )

    expect(JSON.parse(noUser as string)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(JSON.parse(noStep as string)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(state.execute).not.toHaveBeenCalled()
    expect(state.getOrCreateUnassignedHatId).not.toHaveBeenCalled()
  })

  it('returns a typed failure rather than inventing a created Initiative', async () => {
    state.execute.mockResolvedValueOnce({
      status: 'error',
      execution: { status: 'error' },
      errors: [{ message: 'Policy denied.' }],
      data: [],
    })

    const result = await executeCanonicalAgentInitiativeCreateTool(context())

    expect(JSON.parse(result as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'Policy denied.',
    })
  })

  it('does not report creation when CoreEngine returns no created entity', async () => {
    state.execute.mockResolvedValueOnce({
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [],
    })

    const result = await executeCanonicalAgentInitiativeCreateTool(context())

    expect(JSON.parse(result as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'Initiative creation completed without returning the created Initiative ID.',
    })
  })

  it('deduplicates a retry of one step but not a separate explicit turn with identical text', () => {
    const payload = { name: 'Same initiative', definition: null }
    const first = input()
    const sameStepRetry = input({ runtime: { ...first.runtime! } })
    const separateTurn = input({ runtime: { ...first.runtime!, runId: 'run-2' } })

    expect(canonicalInitiativeCreateIdempotencyKey(first, payload, HAT_ID)).toBe(
      canonicalInitiativeCreateIdempotencyKey(sameStepRetry, payload, HAT_ID)
    )
    expect(canonicalInitiativeCreateIdempotencyKey(first, payload, HAT_ID)).not.toBe(
      canonicalInitiativeCreateIdempotencyKey(separateTurn, payload, HAT_ID)
    )
  })
})
