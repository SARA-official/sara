import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ execute: vi.fn() }))

vi.mock('../../../../coreengine', () => ({
  coreEngine: { execute: state.execute },
}))

import {
  canonicalBoardCreateIdempotencyKey,
  executeCanonicalAgentBoardCreateTool,
} from './boardCreate'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const HAT_ID = '44444444-4444-4444-8444-444444444444'
const BOARD_ID = '55555555-5555-4555-8555-555555555555'

function input(overrides: Partial<CanonicalAgentExecutorInput> = {}): CanonicalAgentExecutorInput {
  return {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    userId: USER_ID,
    toolName: 'board_create',
    payload: {},
    runtime: { sessionId: 'session-1', runId: 'run-1', stepId: 'step-1', activeHatId: HAT_ID },
    ...overrides,
  }
}

function context(
  overrides: Partial<CanonicalAgentExecutorInput> = {},
  payload: Record<string, unknown> = {
    name: 'Partner follow-up',
    description: 'Track partner work.',
  }
): CanonicalAgentExecutorContext {
  return {
    input: input({ payload, ...overrides }),
    db: {} as CanonicalAgentExecutorContext['db'],
    parsed: { data: payload },
  }
}

describe('executeCanonicalAgentBoardCreateTool', () => {
  beforeEach(() => {
    state.execute.mockReset().mockResolvedValue({
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [{ type: 'boards.create.result', board: { id: BOARD_ID, name: 'Partner follow-up' } }],
    })
  })

  it('creates a board through CoreEngine with server-owned tenant, actor, and durable identity', async () => {
    const result = await executeCanonicalAgentBoardCreateTool(context())

    expect(state.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'chat',
        lane: 'execution',
        tenant_id: TENANT_ID,
        actor: { type: 'agent', id: AGENT_ID },
        principal_type: 'agent',
        principal_id: AGENT_ID,
        active_hat_id: HAT_ID,
        idempotency_key: expect.any(String),
        raw_intent: {
          intent: 'boards.create',
          payload: { name: 'Partner follow-up', description: 'Track partner work.' },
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
      board_id: BOARD_ID,
      record_ref: `board:${BOARD_ID}`,
    })
  })

  it('does not pass model-supplied authority fields to CoreEngine', async () => {
    await executeCanonicalAgentBoardCreateTool(
      context(
        {},
        {
          name: 'Partner follow-up',
          tenant_id: 'attacker-tenant',
          actor_id: 'attacker-actor',
          description: null,
        }
      )
    )

    expect(state.execute.mock.calls[0]?.[0].tenant_id).toBe(TENANT_ID)
    expect(state.execute.mock.calls[0]?.[0].actor).toEqual({ type: 'agent', id: AGENT_ID })
    expect(state.execute.mock.calls[0]?.[0].raw_intent.payload).toEqual({
      name: 'Partner follow-up',
      description: null,
    })
  })

  it('requires an authenticated user and durable session/run/step identity', async () => {
    const noUser = await executeCanonicalAgentBoardCreateTool(context({ userId: null }))
    const noStep = await executeCanonicalAgentBoardCreateTool(
      context({ runtime: { sessionId: 'session-1', runId: 'run-1' } })
    )

    expect(JSON.parse(noUser as string)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(JSON.parse(noStep as string)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('returns a typed failure instead of claiming an unreturned board was created', async () => {
    state.execute.mockResolvedValueOnce({
      status: 'error',
      execution: { status: 'error' },
      errors: [{ message: 'Policy denied.' }],
      data: [],
    })
    const failed = await executeCanonicalAgentBoardCreateTool(context())

    state.execute.mockResolvedValueOnce({
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [],
    })
    const missing = await executeCanonicalAgentBoardCreateTool(context())

    expect(JSON.parse(failed as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'Policy denied.',
    })
    expect(JSON.parse(missing as string)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'Board creation completed without returning the created Board ID.',
    })
  })

  it('deduplicates one step retry but keeps a separate run distinct', () => {
    const payload = { name: 'Same board', description: null }
    const first = input()
    const sameStepRetry = input({ runtime: { ...first.runtime! } })
    const separateRun = input({ runtime: { ...first.runtime!, runId: 'run-2' } })

    expect(canonicalBoardCreateIdempotencyKey(first, payload)).toBe(
      canonicalBoardCreateIdempotencyKey(sameStepRetry, payload)
    )
    expect(canonicalBoardCreateIdempotencyKey(first, payload)).not.toBe(
      canonicalBoardCreateIdempotencyKey(separateRun, payload)
    )
  })
})
