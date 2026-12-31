import { describe, expect, it, vi } from 'vitest'

import type { AtomicUnitCandidateRecordFactoryInput } from './AtomicUnitCandidateRecordFactory'
import {
  ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_VERSION,
  ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
  AtomicUnitInitiativePilotService,
  type InitiativeCanonicalSnapshot,
} from './AtomicUnitInitiativePilotService'
import type { AtomicUnitEffectiveRollout } from './AtomicUnitRolloutService'
import { TENANT_WORKSPACE_KEY, type AtomicUnitCandidateRecord } from './AtomicUnitStore'
import type { AtomicEvidenceRefV1, AtomicUnitCandidateV1 } from './AtomicUnitTypes'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const INITIATIVE_ID = 'initiative-1'
const RUN_ID = 'run-1'
const TURN_ID = 'turn-1'
const ARTIFACT_ID = 'artifact-1'
const CREATED_AT = new Date('2026-07-12T10:05:00.000Z')

function rollout(enabled = true): AtomicUnitEffectiveRollout {
  return {
    schema: 'sara.atomic-unit-effective-rollout.v1',
    tenant_id: TENANT_ID,
    capability_id: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_ID,
    capability_version: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_VERSION,
    stage: enabled ? 'shadow' : 'disabled',
    enabled,
    shadow_evaluation_enabled: enabled,
    fixture_evaluation_enabled: false,
    materialization_enabled: false,
    consumer_read_enabled: false,
    fallback_allowed: false,
    emergency_disabled: false,
    decision_id: enabled ? 'decision-1' : null,
    decision_revision: enabled ? '1' : null,
    scorecard_id: null,
    scorecard_input_hash: null,
    state: enabled ? 'decision_applied' : 'decision_missing',
    reason: enabled ? 'Allowlisted shadow pilot.' : 'No governed decision.',
  }
}

function snapshot(
  overrides: Partial<InitiativeCanonicalSnapshot> = {}
): InitiativeCanonicalSnapshot {
  return {
    tenant_id: TENANT_ID,
    initiative_id: INITIATIVE_ID,
    name: 'Launch customer portal',
    status: 'active',
    owner: {
      tenant_id: TENANT_ID,
      object_type: 'contact',
      object_id: 'owner-1',
    },
    target_date: '2026-09-01',
    source_version: 'initiative-revision-7',
    source_hash: 'a'.repeat(64),
    observed_at: '2026-07-12T10:00:00.000Z',
    current: true,
    visible: true,
    deleted: false,
    no_ai_usage: false,
    ...overrides,
  }
}

function proposal(overrides: Partial<AtomicUnitCandidateV1> = {}): AtomicUnitCandidateV1 {
  const initiativeRef = {
    tenant_id: TENANT_ID,
    object_type: 'initiative' as const,
    object_id: INITIATIVE_ID,
  }
  const messageRef = {
    tenant_id: TENANT_ID,
    object_type: 'chat_message' as const,
    object_id: 'message-1',
  }
  const evidence: AtomicEvidenceRefV1 = {
    object: messageRef,
    source_version: 'message-v1',
    source_hash: 'b'.repeat(64),
    locator: { type: 'structured_field', field_path: ['content'] },
    role: 'supporting',
    observed_at: '2026-07-12T10:00:00.000Z',
    visibility_scope: 'scope',
    sensitivity: 'normal',
    trust_tier: 'first_party',
    allowed_use: ['candidate_generation', 'audit'],
  }
  const source: AtomicEvidenceRefV1 = { ...evidence, role: 'contextual' }
  return {
    id: '33333333-3333-4333-8333-333333333333',
    tenant_id: TENANT_ID,
    state: 'pending',
    meaning: {
      subject: initiativeRef,
      label: { key: 'initiative.proposed_target_date', version: 1 },
      unit_type: 'state',
      value: { type: 'date', value: '2026-10-01' },
      qualifiers: {
        schema_id: 'proposal.v1',
        schema_version: 1,
        fields: {
          proposer: {
            tenant_id: TENANT_ID,
            object_type: 'user',
            object_id: 'user-1',
          },
        },
      },
    },
    scopes: { primary: { class: 'object', ref: initiativeRef }, additional: [] },
    source_refs: [source],
    evidence_refs: [evidence],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'model_self_assessment', value: 0.9 },
    persistence_intent: 'object_scoped',
    origin: {
      kind: 'model',
      key: 'initiative.semantic.proposer',
      version: '1',
      model_provider: 'openai',
      model_name: 'test-model',
      prompt_version: 'initiative-pilot-v1',
    },
    origin_run: {
      tenant_id: TENANT_ID,
      object_type: 'chat_run',
      object_id: RUN_ID,
    },
    origin_turn: {
      tenant_id: TENANT_ID,
      object_type: 'chat_turn',
      object_id: TURN_ID,
    },
    terminal_artifact: {
      tenant_id: TENANT_ID,
      object_type: 'tool_artifact',
      object_id: ARTIFACT_ID,
    },
    semantic_fingerprint: 'c'.repeat(64),
    idempotency_key: 'initiative-proposal-1',
    reason_code: 'model_extraction',
    limitations: [],
    ...overrides,
  }
}

function record(): AtomicUnitCandidateRecord {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    tenantId: TENANT_ID,
    workspaceKey: TENANT_WORKSPACE_KEY,
    schemaVersion: 1,
    status: 'pending',
    statusVersion: 0,
    producerIdempotencyKey: 'd'.repeat(64),
    semanticFingerprint: 'c'.repeat(64),
    canonicalMeaningHash: 'e'.repeat(64),
    subject: {
      objectRefId: '44444444-4444-4444-8444-444444444444',
      objectType: 'initiative',
      objectId: INITIATIVE_ID,
    },
    primaryScope: {
      objectRefId: '44444444-4444-4444-8444-444444444444',
      objectType: 'initiative',
      objectId: INITIATIVE_ID,
    },
    unitType: 'state',
    labelKey: 'initiative.proposed_target_date',
    labelSchemaVersion: 1,
    valueType: 'date',
    value: { type: 'date', value: '2026-10-01' },
    qualifierSchemaVersion: 1,
    qualifiers: {},
    extractorKind: 'model',
    extractorVersion: '1',
    supportProposal: 'supported',
    persistenceIntent: 'object_scoped',
    proposalReasonCode: 'model_extraction',
    limitations: {},
    sensitivity: 'internal',
    inheritedPolicy: {},
    trustTier: 'first_party',
    sourceSetHash: 'f'.repeat(64),
    evidenceSetHash: '0'.repeat(64),
    fingerprintContractVersion: 1,
    sources: [],
    evidence: [],
    originFence: {},
    expiresAt: new Date('2026-07-19T10:05:00.000Z'),
    createdAt: CREATED_AT,
    sealedAt: CREATED_AT,
  }
}

function recordContext(): Omit<
  AtomicUnitCandidateRecordFactoryInput,
  'candidate' | 'tenantId' | 'workspaceKey'
> {
  return {
    createdAt: CREATED_AT,
    expiresAt: new Date('2026-07-19T10:05:00.000Z'),
    inheritedPolicy: { schema: 'sara.atomic-unit-inherited-policy.v1' },
    validationContext: {
      origin_terminal_state: 'successful',
      subject_resolution: 'resolved',
      scope_resolution: 'resolved',
      coverage: 'complete',
      actor_competent: true,
      confirmation: 'user_confirmed',
    },
    resolveObjectRef: vi.fn(),
    resolveSourceContext: vi.fn(),
  }
}

function setup(enabled = true) {
  const effective = rollout(enabled)
  const rolloutService = {
    getEffectiveRollout: vi.fn().mockResolvedValue(effective),
  }
  const fingerprints = {
    semanticFingerprint: vi.fn().mockResolvedValue({ value: '1'.repeat(64) }),
    canonicalMeaningHash: vi.fn().mockResolvedValue({ value: '2'.repeat(64) }),
  }
  const candidateRecord = record()
  const candidateFactory = { create: vi.fn().mockResolvedValue(candidateRecord) }
  const candidateStore = { intakeCandidate: vi.fn().mockResolvedValue(candidateRecord) }
  return {
    service: new AtomicUnitInitiativePilotService(
      rolloutService,
      fingerprints,
      candidateFactory,
      candidateStore
    ),
    rolloutService,
    fingerprints,
    candidateFactory,
    candidateStore,
    effective,
  }
}

describe('AtomicUnitInitiativePilotService', () => {
  it('projects canonical Initiative fields as virtual units without persistence', async () => {
    const { service, fingerprints, candidateFactory, candidateStore } = setup()

    const result = await service.virtualUnits(snapshot())

    expect(result.status).toBe('shadowed')
    if (result.status !== 'shadowed') throw new Error('Expected shadow result')
    expect(result.units.map((unit) => unit.meaning.label.key)).toEqual([
      'initiative.name',
      'initiative.current_status',
      'initiative.owner',
      'initiative.target_date',
    ])
    expect(result.units.every((unit) => unit.storage_kind === 'virtual')).toBe(true)
    expect(result.units[3]?.source_ref.locator).toEqual({
      type: 'structured_field',
      field_path: ['target_date'],
    })
    expect(fingerprints.semanticFingerprint).toHaveBeenCalledTimes(4)
    expect(candidateFactory.create).not.toHaveBeenCalled()
    expect(candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })

  it('fails closed for blocked canonical sources and disabled rollout decisions', async () => {
    const enabled = setup()
    await expect(
      enabled.service.virtualUnits(snapshot({ no_ai_usage: true }))
    ).resolves.toMatchObject({ status: 'source_ineligible', units: [] })

    const disabled = setup(false)
    await expect(disabled.service.virtualUnits(snapshot())).resolves.toMatchObject({
      status: 'disabled',
      units: [],
    })
  })

  it('omits an unregistered archived status rather than inventing a semantic mapping', async () => {
    const { service } = setup()
    const result = await service.virtualUnits(snapshot({ status: 'archived' }))

    expect(result).toMatchObject({
      status: 'shadowed',
      limitations: ['ARCHIVED_STATUS_LABEL_NOT_REGISTERED'],
    })
    if (result.status !== 'shadowed') throw new Error('Expected shadow result')
    expect(
      result.units.some((unit) => unit.meaning.label.key === 'initiative.current_status')
    ).toBe(false)
  })

  it('persists only structured model proposals through the candidate boundary', async () => {
    const { service, rolloutService, candidateFactory, candidateStore } = setup()
    const candidate = proposal()
    const context = recordContext()

    const result = await service.persistProposal({
      tenant_id: TENANT_ID,
      initiative_id: INITIATIVE_ID,
      profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
      candidate,
      record_context: context,
    })

    expect(result.status).toBe('persisted')
    expect(rolloutService.getEffectiveRollout).toHaveBeenCalledWith({
      tenant_id: TENANT_ID,
      capability_id: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_ID,
      capability_version: ATOMIC_UNIT_INITIATIVE_PILOT_CAPABILITY_VERSION,
    })
    expect(candidateFactory.create).toHaveBeenCalledWith({
      ...context,
      candidate,
      tenantId: TENANT_ID,
      workspaceKey: TENANT_WORKSPACE_KEY,
    })
    expect(candidateStore.intakeCandidate).toHaveBeenCalledTimes(1)
  })

  it('rejects canonical-field persistence and non-model proposal origins', async () => {
    const { service, candidateFactory, candidateStore } = setup()
    const canonical = proposal({
      meaning: {
        ...proposal().meaning,
        label: { key: 'initiative.target_date', version: 1 },
        qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      },
      persistence_intent: 'ephemeral',
    })
    await expect(
      service.persistProposal({
        tenant_id: TENANT_ID,
        initiative_id: INITIATIVE_ID,
        profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
        candidate: canonical,
        record_context: recordContext(),
      })
    ).resolves.toMatchObject({ status: 'rejected' })

    const userOrigin = proposal({
      origin: { kind: 'user', key: 'chat.user.statement', version: '1' },
    })
    await expect(
      service.persistProposal({
        tenant_id: TENANT_ID,
        initiative_id: INITIATIVE_ID,
        profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
        candidate: userOrigin,
        record_context: recordContext(),
      })
    ).resolves.toMatchObject({ status: 'rejected' })
    expect(candidateFactory.create).not.toHaveBeenCalled()
    expect(candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })

  it('observes cancellation after validation and before durable intake', async () => {
    const controller = new AbortController()
    const fixture = setup()
    fixture.candidateFactory.create.mockImplementation(async () => {
      controller.abort()
      return record()
    })

    const result = await fixture.service.persistProposal({
      tenant_id: TENANT_ID,
      initiative_id: INITIATIVE_ID,
      profile_id: ATOMIC_UNIT_INITIATIVE_PILOT_PROFILE_ID,
      candidate: proposal(),
      record_context: recordContext(),
      signal: controller.signal,
    })

    expect(result.status).toBe('cancelled')
    expect(fixture.candidateStore.intakeCandidate).not.toHaveBeenCalled()
  })
})
