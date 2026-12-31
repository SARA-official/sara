import { describe, expect, it, vi } from 'vitest'

import type { ChatAtomicUnitSemanticProposalV1 } from '../chat/ChatAtomicUnitShadowHookService'
import type { AtomicUnitCandidateRecordFactoryInput } from './AtomicUnitCandidateRecordFactory'
import {
  ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID,
  ATOMIC_UNIT_CHAT_TERMINAL_PROFILE_ID,
  AtomicUnitChatPilotService,
  type AtomicUnitChatPilotInput,
  type AtomicUnitChatPilotSourceReader,
  type AtomicUnitChatTerminalArtifactFence,
} from './AtomicUnitChatPilotService'
import type { AtomicUnitCandidateRecord } from './AtomicUnitStore'
import { evidenceRefAddress, objectRefAddress } from './AtomicUnitTypes'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const THREAD_ID = '33333333-3333-4333-8333-333333333333'
const USER_MESSAGE_ID = '44444444-4444-4444-8444-444444444444'
const ASSISTANT_MESSAGE_ID = '55555555-5555-4555-8555-555555555555'
const TURN_ID = '66666666-6666-4666-8666-666666666666'
const RUN_ID = '77777777-7777-4777-8777-777777777777'
const TURN_OBJECT_REF_ID = '88888888-8888-4888-8888-888888888888'
const COMPLETED_AT = Date.parse('2026-07-12T10:00:00.000Z')

function terminalFence(
  overrides: Partial<AtomicUnitChatTerminalArtifactFence> = {}
): AtomicUnitChatTerminalArtifactFence {
  return {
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
    ownership_epoch: COMPLETED_AT,
    context_inclusion: { enabled: true, toggled_at: null, toggled_by: null },
    ...overrides,
  }
}

function proposal(source: 'explicit' | 'terminal' = 'explicit'): ChatAtomicUnitSemanticProposalV1 {
  return {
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
      value: { type: 'string', value: 'Prepare the launch.' },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
    },
    proposed_support: 'supported',
    confidence: { kind: 'model_self_assessment', value: 0.9 },
    limitations: [],
  }
}

function input(source: 'explicit' | 'terminal' = 'explicit'): AtomicUnitChatPilotInput {
  return {
    tenant_id: TENANT_ID,
    thread_id: THREAD_ID,
    terminal_fence: terminalFence(),
    proposal: proposal(source),
  }
}

function reader(
  options: {
    terminal?: AtomicUnitChatTerminalArtifactFence | null
    terminalSequence?: readonly (AtomicUnitChatTerminalArtifactFence | null)[]
  } = {}
): AtomicUnitChatPilotSourceReader {
  const terminal = options.terminal === undefined ? terminalFence() : options.terminal
  const terminalRead = vi.fn()
  for (const value of options.terminalSequence ?? []) terminalRead.mockResolvedValueOnce(value)
  terminalRead.mockResolvedValue(terminal)
  return {
    getUserMessageFence: vi.fn().mockResolvedValue({
      tenant_id: TENANT_ID,
      thread_id: THREAD_ID,
      message_id: USER_MESSAGE_ID,
      role: 'user',
      persisted: true,
      current: true,
      deleted: false,
      invalidated: false,
      context_inclusion: { enabled: true, toggled_at: null, toggled_by: null },
    }),
    getTerminalArtifactFence: terminalRead,
    getCandidateValidationContext: vi.fn().mockImplementation(async ({ candidate }) => {
      const refs = [...candidate.source_refs, ...candidate.evidence_refs]
      const known = [
        candidate.meaning.subject,
        candidate.scopes.primary.ref,
        candidate.origin_run,
        candidate.origin_turn,
        candidate.terminal_artifact,
        ...refs.map((ref) => ref.object),
      ].filter(Boolean)
      return {
        subject_resolution: 'resolved' as const,
        scope_resolution: 'resolved' as const,
        known_refs: new Set(known.map((ref) => objectRefAddress(ref!))),
        coverage: 'complete' as const,
        confirmation: 'user_confirmed' as const,
        temporal_applicability: 'current' as const,
        actor_competent: true,
        policy_gate_satisfied: true,
        authority_tied: false,
        canonical_state_current: false,
        evidence: Object.fromEntries(
          refs.map((ref) => [
            evidenceRefAddress(ref),
            {
              source_class:
                candidate.reason_code === 'explicit_source_statement'
                  ? ('user_explicit' as const)
                  : ('model_inferred' as const),
              freshness: 'current' as const,
              source_lineage: ref.object.object_id,
              no_ai_usage: false,
              locator_valid: true,
            },
          ])
        ),
      }
    }),
    resolveObjectRef: vi.fn().mockImplementation(async (ref) => ({
      objectRefId: ref.object_type === 'chat_turn' ? TURN_OBJECT_REF_ID : ref.object_id,
      objectType: ref.object_type,
      objectId: ref.object_id,
    })),
    resolveSourceContext: vi.fn().mockImplementation(async (ref) => ({
      sourceVersion: 'source-v1',
      sourceHash: 'a'.repeat(64),
      observedAt: new Date('2026-07-12T09:59:00.000Z'),
      sourceRole: 'derivation',
      policyVersion: 1,
      policySnapshot: { object_id: ref.object.object_id },
      exists: true,
      visible: true,
      deleted: false,
      noAiUsage: false,
      sensitivity: 'internal',
      trustTier: 'first_party',
      visibilityScope: 'scope',
      allowedUse: ['candidate_generation', 'audit'],
    })),
  }
}

function setup(sourceReader = reader()) {
  const rollout = { isExecutionAllowed: vi.fn().mockResolvedValue(true) }
  const candidateFactory = {
    create: vi.fn().mockImplementation(
      async (factoryInput: AtomicUnitCandidateRecordFactoryInput) =>
        ({
          id: factoryInput.candidate.id,
          status: 'pending',
          producerIdempotencyKey: factoryInput.candidate.idempotency_key,
        }) as AtomicUnitCandidateRecord
    ),
  }
  const persisted = new Map<string, AtomicUnitCandidateRecord>()
  const store = {
    intakeCandidate: vi.fn().mockImplementation(async (record: AtomicUnitCandidateRecord) => {
      const key = record.producerIdempotencyKey
      const existing = persisted.get(key)
      if (existing) return existing
      persisted.set(key, record)
      return record
    }),
  }
  return {
    sourceReader,
    candidateFactory,
    store,
    persisted,
    service: new AtomicUnitChatPilotService(
      rollout as never,
      sourceReader,
      candidateFactory as never,
      store as never
    ),
  }
}

describe('AtomicUnitChatPilotService', () => {
  it('keeps generic source facts out of the legacy shadow pilot', async () => {
    const fixture = setup()
    const base = proposal()
    await expect(
      fixture.service.propose({
        ...input(),
        proposal: {
          ...base,
          category: 'source_fact',
          meaning: {
            ...base.meaning,
            label: { key: 'chat.source_fact', version: 1 },
            unit_type: 'observation',
            value: {
              type: 'structured',
              schema_id: 'source_literal.v1',
              fields: { quote: 'A complete explicit fact.' },
            },
          },
        },
      })
    ).resolves.toMatchObject({ ok: false, code: 'category_label_mismatch' })
    expect(fixture.candidateFactory.create).not.toHaveBeenCalled()
  })

  it('compiles explicit extraction with exact message evidence and terminal provenance', async () => {
    const fixture = setup()
    await expect(fixture.service.propose(input())).resolves.toMatchObject({ ok: true })

    const compiled = fixture.candidateFactory.create.mock.calls[0][0]
    expect(compiled.candidate).toMatchObject({
      tenant_id: TENANT_ID,
      meaning: { subject: { object_type: 'chat_thread', object_id: THREAD_ID } },
      scopes: { primary: { class: 'thread' }, additional: [] },
      origin_run: { object_type: 'chat_run', object_id: RUN_ID },
      origin_turn: { object_type: 'chat_turn', object_id: TURN_ID },
      terminal_artifact: { object_type: 'chat_turn', object_id: TURN_ID },
      reason_code: 'explicit_source_statement',
    })
    expect(compiled.candidate.source_refs[0].object).toMatchObject({
      object_type: 'chat_message',
      object_id: USER_MESSAGE_ID,
    })
    expect(compiled.originFence).toEqual({
      originRunId: RUN_ID,
      terminalArtifactId: TURN_OBJECT_REF_ID,
      terminalSequence: 1,
      cancellationVersion: 0,
      ownershipEpoch: COMPLETED_AT,
    })
  })

  it.each([
    terminalFence({ state: 'cancelled' }),
    terminalFence({ state: 'stale' }),
    terminalFence({ current: false }),
    terminalFence({ cancellation_version: 1 }),
  ])('rejects an ineligible authorizing terminal fence', async (fence) => {
    const fixture = setup(reader({ terminal: fence }))
    await expect(
      fixture.service.propose({ ...input(), terminal_fence: fence })
    ).resolves.toMatchObject({ ok: false, code: 'terminal_artifact_ineligible' })
    expect(fixture.candidateFactory.create).not.toHaveBeenCalled()
  })

  it('deduplicates an exact retry from deterministic server idempotency input', async () => {
    const fixture = setup()
    const first = await fixture.service.propose(input())
    const retry = await fixture.service.propose(input())
    expect(first).toMatchObject({ ok: true })
    expect(retry).toMatchObject({ ok: true })
    expect(fixture.persisted.size).toBe(1)
    const [firstInput, retryInput] = fixture.candidateFactory.create.mock.calls.map(
      (call) => call[0]
    )
    expect(firstInput.candidate.id).toBe(retryInput.candidate.id)
    expect(firstInput.candidate.idempotency_key).toBe(retryInput.candidate.idempotency_key)
  })

  it('assigns distinct stable identities to same-category proposals with different meaning', async () => {
    const fixture = setup()
    await fixture.service.propose(input())
    await fixture.service.propose({
      ...input(),
      proposal: {
        ...proposal(),
        meaning: {
          ...proposal().meaning,
          value: { type: 'string', value: 'Prepare a different launch.' },
        },
      },
    })
    const [firstInput, secondInput] = fixture.candidateFactory.create.mock.calls.map(
      (call) => call[0]
    )
    expect(firstInput.candidate.id).not.toBe(secondInput.candidate.id)
    expect(firstInput.candidate.idempotency_key).not.toBe(secondInput.candidate.idempotency_key)
    expect(fixture.persisted.size).toBe(2)
  })

  it('server-stamps terminal source from the current fence before policy evaluation', async () => {
    const fixture = setup()
    const result = await fixture.service.propose(input('terminal'))
    expect(result).toMatchObject({ ok: false, code: 'candidate_policy_blocked' })
    expect(fixture.sourceReader.resolveSourceContext).toHaveBeenCalledWith(
      expect.objectContaining({
        object: {
          tenant_id: TENANT_ID,
          object_type: 'chat_message',
          object_id: ASSISTANT_MESSAGE_ID,
        },
      }),
      'source'
    )
  })

  it('rejects when the terminal fence becomes stale before intake', async () => {
    const stale = terminalFence({ current: false })
    const fixture = setup(reader({ terminalSequence: [terminalFence(), stale] }))
    await expect(fixture.service.propose(input())).resolves.toMatchObject({
      ok: false,
      code: 'stale_source_fence',
    })
    expect(fixture.store.intakeCandidate).not.toHaveBeenCalled()
  })
})
