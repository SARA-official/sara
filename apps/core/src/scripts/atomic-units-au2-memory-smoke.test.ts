import { describe, expect, it } from 'vitest'

import {
  MEMORY_SMOKE_RESIDUAL_COUNT_KEYS,
  buildMemorySmokeAggregate,
  memorySmokeCleanupVerified,
  requireExplicitMemoryCanaryActor,
} from './atomic-units-au2-memory-smoke'

const actorUserId = '11111111-1111-4111-8111-111111111111'

describe('AU2 Memory smoke safety boundary', () => {
  it('requires an explicit valid canary actor without reflecting rejected input', () => {
    expect(() => requireExplicitMemoryCanaryActor(undefined)).toThrow(
      'SARA_AU2_MEMORY_CANARY_ACTOR_USER_ID is required'
    )
    expect(() => requireExplicitMemoryCanaryActor('private-actor-label')).toThrow(
      'SARA_AU2_MEMORY_CANARY_ACTOR_USER_ID must be a UUID'
    )
    expect(() => requireExplicitMemoryCanaryActor('private-actor-label')).not.toThrow(
      'private-actor-label'
    )
    expect(requireExplicitMemoryCanaryActor(actorUserId)).toBe(actorUserId)
  })

  it('publishes only redacted aggregate canary fields including zero relation writes', () => {
    const aggregate = buildMemorySmokeAggregate({
      rolloutStage: 'shadow',
      primaryRecordCount: 1,
      primaryReusedOnRetry: true,
      shadowCandidateCount: 1,
      canonicalUnitCount: 1,
      canonicalRelationshipCount: 0,
      promotionJobAttempts: 2,
    })

    expect(aggregate).toEqual({
      schema: 'sara.atomic-units.au2-memory-smoke.v1',
      passed: true,
      rollout_stage: 'shadow',
      primary_record_count: 1,
      primary_reused_on_retry: true,
      shadow_candidate_count: 1,
      canonical_unit_count: 1,
      canonical_relationship_count: 0,
      promotion_job_attempts: 2,
      primary_write_preceded_shadow: true,
      model_calls: 0,
      provider_calls: 0,
      consumer_reads_enabled: false,
    })
    expect(JSON.stringify(aggregate)).not.toContain(actorUserId)
    expect(JSON.stringify(aggregate)).not.toContain('Use concise status updates')
  })

  it('requires every touched table family to be empty after cleanup', () => {
    expect(MEMORY_SMOKE_RESIDUAL_COUNT_KEYS).toEqual(
      expect.arrayContaining([
        'tenant_count',
        'object_ref_count',
        'memory_candidate_count',
        'review_event_count',
        'memory_job_count',
        'rollout_decision_count',
        'knowledge_record_count',
        'knowledge_link_count',
        'knowledge_evidence_count',
        'atomic_candidate_count',
        'atomic_candidate_source_count',
        'atomic_candidate_evidence_count',
        'atomic_fingerprint_key_count',
        'atomic_candidate_key_count',
        'memory_promotion_link_count',
        'atomic_derivation_source_count',
        'atomic_evidence_count',
        'atomic_assessment_count',
        'atomic_transition_count',
        'materialization_operation_count',
        'atomic_outbox_count',
        'atomic_unit_count',
        'atomic_head_count',
        'object_relationship_count',
      ])
    )

    const emptyResidual = Object.fromEntries(
      MEMORY_SMOKE_RESIDUAL_COUNT_KEYS.map((key) => [key, '0'])
    )
    expect(memorySmokeCleanupVerified(emptyResidual)).toBe(true)

    for (const key of MEMORY_SMOKE_RESIDUAL_COUNT_KEYS) {
      expect(memorySmokeCleanupVerified({ ...emptyResidual, [key]: '1' })).toBe(false)
    }
    expect(memorySmokeCleanupVerified({})).toBe(false)
  })
})
