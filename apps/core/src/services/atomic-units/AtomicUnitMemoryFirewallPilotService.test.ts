import { describe, expect, it, vi } from 'vitest'
import type { AtomicUnitCandidateRecordFactoryInput } from './AtomicUnitCandidateRecordFactory'
import {
  AtomicUnitMemoryFirewallPilotService,
  MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
  type AtomicUnitMemoryFirewallPilotInput,
  type AtomicUnitMemoryFirewallPostPrimaryInput,
  type ReviewedMemoryFirewallSemanticOutput,
} from './AtomicUnitMemoryFirewallPilotService'
import { TENANT_WORKSPACE_KEY, type AtomicUnitCandidateRecord } from './AtomicUnitStore'
import type { AtomicUnitCandidateV1 } from './AtomicUnitTypes'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const CANDIDATE_ID = '33333333-3333-4333-8333-333333333333'
const CAPABILITY_VERSION = '1.0.0'
const PROFILE_ID = 'reviewed-memory-v1'
const PROMOTION_IDEMPOTENCY_KEY = 'memory-review-1'
const NOW = new Date('2026-07-12T12:00:00.000Z')

function proposal(overrides: Partial<AtomicUnitCandidateV1> = {}): AtomicUnitCandidateV1 {
  const user = { tenant_id: TENANT_ID, object_type: 'user' as const, object_id: USER_ID }
  const evidenceObject = {
    tenant_id: TENANT_ID,
    object_type: 'chat_message' as const,
    object_id: 'message-1',
  }
  const evidence = {
    object: evidenceObject,
    source_version: 'message-v1',
    source_hash: 'a'.repeat(64),
    locator: { type: 'structured_field' as const, field_path: ['content'] },
    role: 'supporting' as const,
    observed_at: '2026-07-12T10:00:00.000Z',
    visibility_scope: 'tenant' as const,
    sensitivity: 'normal' as const,
    trust_tier: 'first_party' as const,
    allowed_use: ['candidate_generation' as const, 'memory' as const],
  }
  return {
    id: CANDIDATE_ID,
    tenant_id: TENANT_ID,
    state: 'pending',
    meaning: {
      subject: user,
      label: { key: 'user.communication_preference', version: 1 },
      unit_type: 'preference',
      value: {
        type: 'structured',
        schema_id: 'preference.v1',
        fields: { dimension: 'communication', preference: 'Use concise status updates' },
      },
      qualifiers: {
        schema_id: 'preference.v1',
        schema_version: 1,
        fields: { dimension: 'communication' },
      },
      observed_at: '2026-07-12T10:00:00.000Z',
    },
    scopes: { primary: { class: 'user', ref: user }, additional: [] },
    source_refs: [evidence],
    evidence_refs: [evidence],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'deterministic' },
    persistence_intent: 'cross_scope_candidate',
    origin: { kind: 'memory_firewall', key: 'reviewed-memory', version: '1' },
    semantic_fingerprint: 'b'.repeat(64),
    idempotency_key: PROMOTION_IDEMPOTENCY_KEY,
    reason_code: 'memory_firewall_promotion',
    limitations: [],
    ...overrides,
  }
}

function reviewedOutput(
  overrides: Partial<ReviewedMemoryFirewallSemanticOutput> = {}
): ReviewedMemoryFirewallSemanticOutput {
  return {
    tenant_id: TENANT_ID,
    lifecycle_state: 'accepted',
    reviewed_by: USER_ID,
    reviewed_at: new Date('2026-07-12T11:00:00.000Z'),
    expires_at: new Date('2026-07-19T11:00:00.000Z'),
    semantic_proposal: proposal(),
    provenance: {
      candidate_id: 'memory-candidate-1',
      promotion_idempotency_key: PROMOTION_IDEMPOTENCY_KEY,
      source_hash: 'c'.repeat(64),
      source_refs: ['object_ref:source-1'],
      evidence_refs: ['object_ref:evidence-1'],
      policy_state: 'accepted',
      review_required: true,
    },
    validation_context: {
      evidence: {},
      confirmation: 'unreviewed',
      policy_gate_satisfied: false,
    } as ReviewedMemoryFirewallSemanticOutput['validation_context'],
    ...overrides,
  }
}

function record(): AtomicUnitCandidateRecord {
  return {
    id: CANDIDATE_ID,
    tenantId: TENANT_ID,
    workspaceKey: TENANT_WORKSPACE_KEY,
  } as AtomicUnitCandidateRecord
}

function setup(options: { rolloutAllowed?: boolean; persisted?: AtomicUnitCandidateRecord } = {}) {
  const persisted = options.persisted ?? record()
  const rollout = { isExecutionAllowed: vi.fn().mockResolvedValue(options.rolloutAllowed ?? true) }
  const candidateFactory = { create: vi.fn().mockResolvedValue(record()) }
  const candidateStore = { intakeCandidate: vi.fn().mockResolvedValue(persisted) }
  const validateCandidate = vi.fn().mockReturnValue({
    ok: true,
    candidate: proposal(),
    label: {},
    authority: { decision: 'activate', head_action: 'historical_only' },
  })
  const observe = vi.fn()
  const service = new AtomicUnitMemoryFirewallPilotService({
    rollout,
    candidateFactory,
    candidateStore,
    validateCandidate,
    observe,
    clock: () => new Date(NOW),
    allowlist: [
      {
        capability_id: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
        capability_version: CAPABILITY_VERSION,
        profile_id: PROFILE_ID,
      },
    ],
  })
  return { service, rollout, candidateFactory, candidateStore, validateCandidate, observe }
}

function input<T>(
  primaryWrite: (value: unknown) => Promise<T>,
  overrides: Partial<AtomicUnitMemoryFirewallPilotInput<T>> = {}
): AtomicUnitMemoryFirewallPilotInput<T> {
  return {
    capability_id: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
    capability_version: CAPABILITY_VERSION,
    profile_id: PROFILE_ID,
    reviewed_output: reviewedOutput(),
    primary: { idempotency_key: PROMOTION_IDEMPOTENCY_KEY, write: primaryWrite },
    candidate_record: {
      workspaceKey: TENANT_WORKSPACE_KEY,
      createdAt: new Date('2026-07-12T11:00:00.000Z'),
      expiresAt: new Date('2026-07-19T11:00:00.000Z'),
      inheritedPolicy: { policy: 'memory-firewall-reviewed' },
      resolveObjectRef: vi.fn(),
      resolveSourceContext: vi.fn(),
    } satisfies Omit<
      AtomicUnitCandidateRecordFactoryInput,
      'candidate' | 'tenantId' | 'validationContext'
    >,
    ...overrides,
  }
}

function postPrimaryInput(): AtomicUnitMemoryFirewallPostPrimaryInput {
  const value = input(vi.fn())
  return {
    capability_id: value.capability_id,
    capability_version: value.capability_version,
    profile_id: value.profile_id,
    primary_idempotency_key: value.primary.idempotency_key,
    reviewed_output: value.reviewed_output,
    candidate_record: value.candidate_record,
  }
}

describe('AtomicUnitMemoryFirewallPilotService', () => {
  it('writes the authoritative record first, then validates and idempotently intakes the shadow candidate', async () => {
    const order: string[] = []
    const primaryWrite = vi.fn(async () => {
      order.push('primary')
      return { knowledge_record_id: 'knowledge-1' }
    })
    const fixture = setup()
    fixture.validateCandidate.mockImplementation((candidate) => {
      order.push('validate')
      return { ok: true, candidate, label: {}, authority: null } as never
    })
    fixture.candidateFactory.create.mockImplementation(async () => {
      order.push('factory')
      return record()
    })
    fixture.candidateStore.intakeCandidate.mockImplementation(async (candidate) => {
      order.push('persist')
      return candidate
    })

    const result = await fixture.service.dualWrite(input(primaryWrite))

    expect(result).toMatchObject({
      status: 'primary_succeeded',
      primary: { knowledge_record_id: 'knowledge-1' },
      shadow: { status: 'persisted', candidate: { id: CANDIDATE_ID } },
    })
    expect(order).toEqual(['primary', 'validate', 'factory', 'persist'])
    expect(primaryWrite).toHaveBeenCalledTimes(1)
    expect(fixture.rollout.isExecutionAllowed).toHaveBeenCalledWith(
      {
        tenant_id: TENANT_ID,
        capability_id: MEMORY_FIREWALL_ATOMIC_UNIT_PILOT_CAPABILITY,
        capability_version: CAPABILITY_VERSION,
      },
      'shadow'
    )
    expect(fixture.validateCandidate).toHaveBeenCalledWith(
      expect.objectContaining({ origin: expect.objectContaining({ kind: 'memory_firewall' }) }),
      expect.objectContaining({
        expected_tenant_id: TENANT_ID,
        mode: 'activation',
        confirmation: 'user_confirmed',
        policy_gate_satisfied: true,
      })
    )
    expect(fixture.candidateFactory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        inheritedPolicy: expect.objectContaining({
          memory_firewall: expect.objectContaining({
            candidate_id: 'memory-candidate-1',
            promotion_idempotency_key: PROMOTION_IDEMPOTENCY_KEY,
            source_hash: 'c'.repeat(64),
            reviewed_by: USER_ID,
          }),
        }),
      })
    )
  })

  it('returns a persistence failure without retrying or rolling back the primary write', async () => {
    const primaryWrite = vi.fn().mockResolvedValue({ knowledge_record_id: 'knowledge-1' })
    const fixture = setup()
    const persistenceError = new Error('shadow database unavailable')
    fixture.candidateStore.intakeCandidate.mockRejectedValue(persistenceError)

    const result = await fixture.service.dualWrite(input(primaryWrite))

    expect(result).toMatchObject({
      status: 'primary_succeeded',
      shadow: { status: 'failed', phase: 'persistence', error: persistenceError },
    })
    expect(primaryWrite).toHaveBeenCalledTimes(1)
    expect(fixture.candidateStore.intakeCandidate).toHaveBeenCalledTimes(1)
    expect(fixture.observe).toHaveBeenCalledWith(
      expect.objectContaining({ primary_succeeded: true, shadow_status: 'failed' })
    )
  })

  it.each(['rollout', 'validation'] as const)(
    'isolates an unexpected %s exception after the authoritative write',
    async (phase) => {
      const primaryWrite = vi.fn().mockResolvedValue({ knowledge_record_id: 'knowledge-1' })
      const fixture = setup()
      const shadowError = new Error(`${phase} unavailable`)
      if (phase === 'rollout') fixture.rollout.isExecutionAllowed.mockRejectedValue(shadowError)
      else
        fixture.validateCandidate.mockImplementation(() => {
          throw shadowError
        })

      const result = await fixture.service.dualWrite(input(primaryWrite))

      expect(result).toMatchObject({
        status: 'primary_succeeded',
        primary: { knowledge_record_id: 'knowledge-1' },
        shadow: { status: 'failed', phase, error: shadowError },
      })
      expect(primaryWrite).toHaveBeenCalledTimes(1)
      expect(fixture.candidateStore.intakeCandidate).not.toHaveBeenCalled()
    }
  )

  it('never attempts a shadow write when the authoritative write fails', async () => {
    const fixture = setup()
    const primaryError = new Error('legacy write failed')

    const result = await fixture.service.dualWrite(input(vi.fn().mockRejectedValue(primaryError)))

    expect(result).toEqual({ status: 'primary_failed', error: primaryError })
    expect(fixture.rollout.isExecutionAllowed).not.toHaveBeenCalled()
    expect(fixture.candidateFactory.create).not.toHaveBeenCalled()
    expect(fixture.candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })

  it.each([
    ['pending', {}],
    ['rejected', {}],
    ['expired', {}],
    ['superseded', { superseded_at: new Date('2026-07-12T11:30:00.000Z') }],
    ['invalidated', { invalidated_at: new Date('2026-07-12T11:30:00.000Z') }],
  ] as const)('blocks %s Memory Firewall output before either write', async (state, metadata) => {
    const fixture = setup()
    const primaryWrite = vi.fn()

    const result = await fixture.service.dualWrite(
      input(primaryWrite, {
        reviewed_output: reviewedOutput({ lifecycle_state: state, ...metadata }),
      })
    )

    expect(result).toEqual({ status: 'blocked', reason: 'ineligible_review_state' })
    expect(primaryWrite).not.toHaveBeenCalled()
    expect(fixture.candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })

  it('blocks unreviewed and time-expired output before either write', async () => {
    const fixture = setup()
    const primaryWrite = vi.fn()
    const unreviewed = await fixture.service.dualWrite(
      input(primaryWrite, { reviewed_output: reviewedOutput({ reviewed_by: null }) })
    )
    const expired = await fixture.service.dualWrite(
      input(primaryWrite, {
        reviewed_output: reviewedOutput({ expires_at: new Date('2026-07-12T12:00:00.000Z') }),
      })
    )
    const policyNotAccepted = await fixture.service.dualWrite(
      input(primaryWrite, {
        reviewed_output: reviewedOutput({
          provenance: {
            ...reviewedOutput().provenance,
            policy_state: 'review_required' as never,
          },
        }),
      })
    )

    expect(unreviewed).toEqual({ status: 'blocked', reason: 'ineligible_review_state' })
    expect(expired).toEqual({ status: 'blocked', reason: 'ineligible_review_state' })
    expect(policyNotAccepted).toEqual({
      status: 'blocked',
      reason: 'ineligible_review_state',
    })
    expect(primaryWrite).not.toHaveBeenCalled()
  })

  it('keeps the primary write authoritative when rollout or profile allowlisting disables shadow', async () => {
    const primaryWrite = vi.fn().mockResolvedValue('legacy-ok')
    const rolloutOff = setup({ rolloutAllowed: false })
    const disabled = await rolloutOff.service.dualWrite(input(primaryWrite))
    expect(disabled).toMatchObject({
      status: 'primary_succeeded',
      shadow: { status: 'skipped', reason: 'rollout_not_shadow' },
    })

    const wrongProfile = setup()
    const notAllowlisted = await wrongProfile.service.dualWrite(
      input(primaryWrite, { profile_id: 'unapproved-profile' })
    )
    expect(notAllowlisted).toMatchObject({
      status: 'primary_succeeded',
      shadow: { status: 'skipped', reason: 'not_allowlisted' },
    })
    expect(wrongProfile.rollout.isExecutionAllowed).not.toHaveBeenCalled()
    expect(primaryWrite).toHaveBeenCalledTimes(2)
  })

  it('uses the materializer gate and fails visibly before persistence when it is disabled', async () => {
    const enabled = setup()
    const persisted = await enabled.service.materializeReviewed(postPrimaryInput())
    expect(persisted).toMatchObject({ status: 'persisted', candidate: { id: CANDIDATE_ID } })
    expect(enabled.rollout.isExecutionAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ tenant_id: TENANT_ID }),
      'materializer'
    )

    const disabled = setup({ rolloutAllowed: false })
    const blocked = await disabled.service.materializeReviewed(postPrimaryInput())
    expect(blocked).toMatchObject({ status: 'failed', phase: 'rollout' })
    expect(disabled.candidateFactory.create).not.toHaveBeenCalled()
    expect(disabled.candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })

  it('blocks non-pending, wrong-tenant, and non-firewall proposals after the primary write', async () => {
    const primaryWrite = vi.fn().mockResolvedValue('legacy-ok')
    for (const semanticProposal of [
      proposal({ state: 'rejected' }),
      proposal({ tenant_id: '44444444-4444-4444-8444-444444444444' }),
      proposal({
        origin: {
          kind: 'model',
          key: 'memory-model',
          version: '1',
          model_provider: 'openai',
          model_name: 'model',
          prompt_version: '1',
        },
      }),
    ]) {
      const fixture = setup()
      const result = await fixture.service.dualWrite(
        input(primaryWrite, {
          reviewed_output: reviewedOutput({ semantic_proposal: semanticProposal }),
        })
      )
      expect(result).toMatchObject({
        status: 'primary_succeeded',
        shadow: { status: 'blocked', reason: 'invalid_semantic_proposal' },
      })
      expect(fixture.validateCandidate).not.toHaveBeenCalled()
      expect(fixture.candidateStore.intakeCandidate).not.toHaveBeenCalled()
    }
    expect(primaryWrite).toHaveBeenCalledTimes(3)
  })

  it('binds both writes to one promotion key and resolves an exact retry to one shadow record', async () => {
    const primaryResult = { knowledge_record_id: 'knowledge-1' }
    const primaryWrite = vi.fn().mockResolvedValue(primaryResult)
    const fixture = setup()
    const persisted = record()
    fixture.candidateStore.intakeCandidate.mockResolvedValue(persisted)
    const retryInput = input(primaryWrite)

    const first = await fixture.service.dualWrite(retryInput)
    const retry = await fixture.service.dualWrite(retryInput)

    expect(first).toEqual(retry)
    expect(first).toMatchObject({
      status: 'primary_succeeded',
      primary: primaryResult,
      shadow: { status: 'persisted', candidate: { id: CANDIDATE_ID } },
    })
    expect(primaryWrite).toHaveBeenCalledTimes(2)
    expect(primaryWrite).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ idempotency_key: PROMOTION_IDEMPOTENCY_KEY })
    )
    expect(primaryWrite).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ idempotency_key: PROMOTION_IDEMPOTENCY_KEY })
    )
    expect(fixture.candidateStore.intakeCandidate).toHaveBeenCalledTimes(2)
    expect(fixture.candidateStore.intakeCandidate.mock.calls[0]?.[0]).toBe(
      fixture.candidateStore.intakeCandidate.mock.calls[1]?.[0]
    )
  })

  it('fails the shadow closed when a retry changes the shared promotion key', async () => {
    const primaryWrite = vi.fn().mockResolvedValue({ knowledge_record_id: 'knowledge-1' })
    const fixture = setup()

    const result = await fixture.service.dualWrite(
      input(primaryWrite, {
        primary: { idempotency_key: 'different-promotion-key', write: primaryWrite },
      })
    )

    expect(result).toMatchObject({
      status: 'primary_succeeded',
      shadow: { status: 'blocked', reason: 'invalid_semantic_proposal' },
    })
    expect(primaryWrite).toHaveBeenCalledTimes(1)
    expect(fixture.validateCandidate).not.toHaveBeenCalled()
    expect(fixture.candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })

  it('returns authority, freshness, or provenance validation failures without persisting', async () => {
    const fixture = setup()
    fixture.validateCandidate.mockReturnValue({
      ok: false,
      disposition: 'rejected',
      reasons: ['evidence_stale'],
      issues: ['Current source evidence is required'],
      candidate: proposal(),
    })

    const result = await fixture.service.dualWrite(input(vi.fn().mockResolvedValue('legacy-ok')))

    expect(result).toMatchObject({
      status: 'primary_succeeded',
      shadow: {
        status: 'blocked',
        reason: 'invalid_semantic_proposal',
        validation: { reasons: ['evidence_stale'] },
      },
    })
    expect(fixture.candidateFactory.create).not.toHaveBeenCalled()
    expect(fixture.candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })

  it('honors cancellation before primary and after primary without persisting shadow state', async () => {
    const before = new AbortController()
    before.abort()
    const beforeFixture = setup()
    const beforePrimary = vi.fn()
    await expect(
      beforeFixture.service.dualWrite(input(beforePrimary, { signal: before.signal }))
    ).resolves.toEqual({ status: 'blocked', reason: 'cancelled' })
    expect(beforePrimary).not.toHaveBeenCalled()

    const after = new AbortController()
    const afterFixture = setup()
    const afterPrimary = vi.fn(async () => {
      after.abort()
      return 'legacy-ok'
    })
    const result = await afterFixture.service.dualWrite(
      input(afterPrimary, { signal: after.signal })
    )
    expect(result).toMatchObject({
      status: 'primary_succeeded',
      shadow: { status: 'skipped', reason: 'cancelled' },
    })
    expect(afterFixture.candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })
})
