import { describe, expect, it, vi } from 'vitest'

import type { AtomicUnitChatPilotResult } from '../atomic-units/AtomicUnitChatPilotService'
import type { AtomicUnitCandidateRecord } from '../atomic-units/AtomicUnitStore'
import {
  ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID,
  ATOMIC_UNIT_CHAT_TERMINAL_PROFILE_ID,
} from '../atomic-units/AtomicUnitChatPilotService'
import {
  CHAT_ATOMIC_UNIT_SEMANTIC_PROPOSAL_BATCH_SCHEMA,
  ChatAtomicUnitSemanticProposalBatchV1Schema,
  ChatAtomicUnitShadowHookService,
  type ChatAtomicUnitPilotPort,
  type ChatAtomicUnitSemanticProposalBatchV1,
  type ChatAtomicUnitShadowDelivery,
} from './ChatAtomicUnitShadowHookService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const THREAD_ID = '33333333-3333-4333-8333-333333333333'
const USER_MESSAGE_ID = '55555555-5555-4555-8555-555555555555'
const ASSISTANT_MESSAGE_ID = '66666666-6666-4666-8666-666666666666'
const TURN_ID = '77777777-7777-4777-8777-777777777777'
const RUN_ID = '88888888-8888-4888-8888-888888888888'

function delivery(
  overrides: Partial<ChatAtomicUnitShadowDelivery['fence']> = {}
): ChatAtomicUnitShadowDelivery {
  return {
    kind: 'terminal_artifact_committed',
    fence: {
      tenant_id: TENANT_ID,
      thread_id: THREAD_ID,
      message_id: ASSISTANT_MESSAGE_ID,
      turn_id: TURN_ID,
      run_id: RUN_ID,
      terminal_artifact_id: TURN_ID,
      state: 'completed',
      exactly_once: true,
      current: true,
      superseded: false,
      invalidated: false,
      terminal_sequence: 1,
      cancellation_version: 0,
      ownership_epoch: Date.parse('2026-07-12T12:01:00.000Z'),
      context_inclusion: { enabled: true, toggled_at: null, toggled_by: null },
      ...overrides,
    },
    eligible_user_message_ids: [USER_MESSAGE_ID],
  }
}

function batch(
  source: 'explicit' | 'terminal' = 'explicit'
): ChatAtomicUnitSemanticProposalBatchV1 {
  return {
    schema: CHAT_ATOMIC_UNIT_SEMANTIC_PROPOSAL_BATCH_SCHEMA,
    proposals: [
      {
        profile_id:
          source === 'explicit'
            ? ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID
            : ATOMIC_UNIT_CHAT_TERMINAL_PROFILE_ID,
        category: 'goal',
        producer: {
          kind: 'model',
          key: 'chat.semantic.extractor',
          version: '1',
          model_provider: 'test-provider',
          model_name: 'test-model',
          prompt_version: 'chat-shadow-v1',
        },
        source:
          source === 'explicit'
            ? { kind: 'explicit_user_message', message_id: USER_MESSAGE_ID }
            : { kind: 'assistant_terminal_artifact' },
        meaning: {
          label: { key: 'chat.current_goal', version: 1 },
          unit_type: 'state',
          value: { type: 'string', value: 'Ship the AU2 pilot.' },
          qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
        },
        proposed_support: 'supported',
        confidence: { kind: 'model_self_assessment', value: 0.8 },
        limitations: [],
      },
    ],
  }
}

function accepted(): AtomicUnitChatPilotResult {
  return {
    ok: true,
    disposition: 'shadow_candidate',
    candidate: { id: '99999999-9999-4999-8999-999999999999' } as AtomicUnitCandidateRecord,
  }
}

function setup(
  pilot: ChatAtomicUnitPilotPort = { propose: vi.fn().mockResolvedValue(accepted()) }
) {
  const rollout = { isExecutionAllowed: vi.fn().mockResolvedValue(true) }
  return { pilot, service: new ChatAtomicUnitShadowHookService(rollout as never, pilot) }
}

describe('ChatAtomicUnitShadowHookService', () => {
  it('exposes only the compact semantic proposal contract to models', () => {
    expect(ChatAtomicUnitSemanticProposalBatchV1Schema.safeParse(batch()).success).toBe(true)
    const prohibited = {
      ...batch(),
      tenant_id: TENANT_ID,
      thread_id: THREAD_ID,
      delivery_id: `terminal:${TURN_ID}`,
    }
    expect(ChatAtomicUnitSemanticProposalBatchV1Schema.safeParse(prohibited).success).toBe(false)
    expect(
      ChatAtomicUnitSemanticProposalBatchV1Schema.safeParse({
        ...batch(),
        proposals: [{ ...batch().proposals[0], candidate: { tenant_id: TENANT_ID } }],
      }).success
    ).toBe(false)
  })

  it('passes explicit source choice together with the server terminal fence', async () => {
    const fixture = setup()
    await expect(
      fixture.service.dispatch({ delivery: delivery(), payload: batch() })
    ).resolves.toMatchObject({ status: 'completed', accepted: 1 })
    expect(fixture.pilot.propose).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: TENANT_ID,
        thread_id: THREAD_ID,
        terminal_fence: expect.objectContaining({ run_id: RUN_ID, terminal_artifact_id: TURN_ID }),
        proposal: expect.objectContaining({
          source: { kind: 'explicit_user_message', message_id: USER_MESSAGE_ID },
        }),
      })
    )
  })

  it.each([
    { state: 'cancelled' as const },
    { state: 'stale' as const },
    { current: false },
    { cancellation_version: 1 },
  ])('rejects cancelled and stale terminal deliveries: %j', async (override) => {
    const fixture = setup()
    await expect(
      fixture.service.dispatch({ delivery: delivery(override), payload: batch() })
    ).resolves.toMatchObject({ status: 'ineligible_delivery', processed: 0 })
    expect(fixture.pilot.propose).not.toHaveBeenCalled()
  })

  it('fails closed for malformed payloads and server-field injection', async () => {
    const fixture = setup()
    await expect(
      fixture.service.dispatch({ delivery: delivery(), payload: 'Remember this goal.' })
    ).resolves.toMatchObject({ status: 'invalid_payload', processed: 0 })
    await expect(
      fixture.service.dispatch({
        delivery: delivery(),
        payload: {
          ...batch(),
          proposals: [{ ...batch().proposals[0], created_at: new Date().toISOString() }],
        },
      })
    ).resolves.toMatchObject({ status: 'invalid_payload', processed: 0 })
    expect(fixture.pilot.propose).not.toHaveBeenCalled()
  })

  it('isolates pilot failure after the primary reply boundary', async () => {
    const fixture = setup({ propose: vi.fn().mockRejectedValue(new Error('shadow unavailable')) })
    await expect(
      fixture.service.dispatch({ delivery: delivery(), payload: batch('terminal') })
    ).resolves.toMatchObject({ status: 'isolated_failure', processed: 0, rejected: 1 })
  })
})
