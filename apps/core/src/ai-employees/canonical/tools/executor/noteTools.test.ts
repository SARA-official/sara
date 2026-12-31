import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  execute: vi.fn(),
}))

vi.mock('../../../../coreengine', () => ({
  coreEngine: { execute: state.execute },
}))

import {
  canonicalNoteAppendIdempotencyKey,
  canonicalNoteCreateIdempotencyKey,
  executeCanonicalAgentNoteTool,
} from './noteTools'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const NOTE_ID = '44444444-4444-4444-8444-444444444444'

function input(overrides: Partial<CanonicalAgentExecutorInput> = {}): CanonicalAgentExecutorInput {
  return {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    userId: USER_ID,
    toolName: 'note_create',
    payload: {},
    runtime: {
      sessionId: 'session-1',
      runId: 'run-1',
      stepId: 'step-1',
    },
    ...overrides,
  }
}

function context(
  overrides: Partial<CanonicalAgentExecutorInput> = {}
): CanonicalAgentExecutorContext {
  const payload = {
    title: 'Workspace note',
    initial_markdown: 'Remember this.',
    note_folder_id: null,
  }
  return {
    input: input({ payload, ...overrides }),
    db: {} as CanonicalAgentExecutorContext['db'],
    parsed: { data: payload },
  }
}

describe('executeCanonicalAgentNoteTool', () => {
  beforeEach(() => {
    state.execute.mockReset()
    state.execute.mockResolvedValue({
      action_log_id: 'action-log-1',
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [{ type: 'note.create.result', note: { id: NOTE_ID, title: 'Workspace note' } }],
    })
  })

  it('uses the authenticated requesting user as Note owner while retaining the AI actor', async () => {
    const result = await executeCanonicalAgentNoteTool(context())

    expect(result).not.toBeNull()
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
          intent: 'notes.create',
          payload: {
            owner_id: USER_ID,
            title: 'Workspace note',
            initial_markdown: 'Remember this.',
            note_folder_id: null,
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
    expect(JSON.parse(result as string)).toMatchObject({
      status: 'success',
      note: { id: NOTE_ID },
    })
  })

  it('fails closed before CoreEngine when no authenticated requesting user is available', async () => {
    const result = await executeCanonicalAgentNoteTool(context({ userId: null }))

    expect(JSON.parse(result as string)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      runtime_retryable: false,
    })
    expect(state.execute).not.toHaveBeenCalled()
  })

  it('derives a stable per-step idempotency key', () => {
    const payload = {
      title: 'Workspace note',
      initial_markdown: 'Remember this.',
      note_folder_id: null,
    }
    const first = canonicalNoteCreateIdempotencyKey(input(), payload)
    const replay = canonicalNoteCreateIdempotencyKey(input(), payload)
    const nextStep = canonicalNoteCreateIdempotencyKey(
      input({ runtime: { sessionId: 'session-1', runId: 'run-1', stepId: 'step-2' } }),
      payload
    )

    expect(first).toMatch(/^[a-f0-9]{64}$/)
    expect(replay).toBe(first)
    expect(nextStep).not.toBe(first)
  })

  it('maps an exact Workspace Note append to CoreEngine with the authenticated user', async () => {
    const payload = {
      record_ref: `note:${NOTE_ID}`,
      markdown: 'Add this section.',
    }
    state.execute.mockResolvedValue({
      action_log_id: 'action-log-update',
      status: 'success',
      execution: { status: 'executed' },
      errors: [],
      data: [{ type: 'note.append_content.result', note: { id: NOTE_ID } }],
    })

    const result = await executeCanonicalAgentNoteTool({
      input: input({ toolName: 'note_append', payload }),
      db: {} as CanonicalAgentExecutorContext['db'],
      parsed: { data: payload },
    })

    expect(state.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        raw_intent: {
          intent: 'notes.append_content',
          payload: {
            requested_by_user_id: USER_ID,
            note_id: NOTE_ID,
            markdown: 'Add this section.',
          },
        },
        idempotency_key: expect.any(String),
      }),
      expect.objectContaining({ authenticatedTenantId: TENANT_ID })
    )
    expect(JSON.parse(result as string)).toMatchObject({
      status: 'success',
      note: { id: NOTE_ID },
    })
  })

  it('derives stable append identity from the durable step and exact requested change', () => {
    const payload = {
      record_ref: `note:${NOTE_ID}`,
      markdown: 'Append this.',
    }
    const first = canonicalNoteAppendIdempotencyKey(input({ toolName: 'note_append' }), payload)
    const replay = canonicalNoteAppendIdempotencyKey(input({ toolName: 'note_append' }), payload)
    const changed = canonicalNoteAppendIdempotencyKey(input({ toolName: 'note_append' }), {
      ...payload,
      markdown: 'Different addition.',
    })

    expect(first).toMatch(/^[a-f0-9]{64}$/)
    expect(replay).toBe(first)
    expect(changed).not.toBe(first)
  })
})
