import { describe, expect, it } from 'vitest'

import {
  ATOMIC_UNIT_PIPELINE_IDENTITY_SCHEMA,
  REGISTERED_ATOMIC_UNIT_SOURCE_FAMILIES,
  SEMANTIC_MEMORY_FAMILY_EFFECTIVE_STATE_SCHEMA,
  SEMANTIC_MEMORY_SOURCE_REQUESTS_SCHEMA,
  SEMANTIC_SOURCE_STATUS_SCHEMA,
  assertVersionedAtomicUnitPipelineIdentity,
  atomicUnitPipelineGenerationDigest,
  atomicUnitPipelineIdentityKey,
  atomicUnitPipelineIdentitySchema,
  semanticMemoryFamilyEffectiveStateSchema,
  semanticMemorySourceRequestsSchema,
  semanticSourceStatusSchema,
} from './AtomicUnitSemanticSourceContracts'

function pipelineIdentity(sourceVersion: number, sourceHash = 'source-hash-aaaaaaaa') {
  const components = {
    source_generation: {
      object_ref_id: 'object-ref-1',
      source_version: sourceVersion,
      source_hash: sourceHash,
    },
    extraction_revision: {
      source_family_registry: 'source-registry-v1',
      adapter: 'chat-adapter-v1',
      extractor: 'chat-extractor-v1',
      profile: 'balanced-v1',
      policy: 'source-policy-v1',
      preparation_lane_registry: 'preparation-lanes-v1',
      workload_catalog: 'workload-catalog-v1',
      runtime_profile: 'runtime-profile-v1',
    },
    representation_revision: null,
    embedding_revision: null,
    effective_route_revision: {
      requested_settings: 'settings-revision-1',
      capability: 'capability-revision-1',
      policy: 'route-policy-revision-1',
      rollout_decision: 'rollout-revision-1',
      component_revision_digest: 'component-digest-aaaaaaaa',
    },
  }
  return {
    schema: ATOMIC_UNIT_PIPELINE_IDENTITY_SCHEMA,
    lineage_state: 'versioned' as const,
    ...components,
    pipeline_generation_digest: atomicUnitPipelineGenerationDigest(components),
  }
}

describe('Atomic Unit semantic source contracts', () => {
  it('accepts registered email families without activating processing', () => {
    expect(REGISTERED_ATOMIC_UNIT_SOURCE_FAMILIES).toEqual([
      'chat',
      'task',
      'note',
      'initiative',
      'email_message',
      'email_thread',
      'email_attachment',
    ])

    for (const family of ['email_message', 'email_thread', 'email_attachment'] as const) {
      expect(
        semanticMemorySourceRequestsSchema.parse({
          schema: SEMANTIC_MEMORY_SOURCE_REQUESTS_SCHEMA,
          families: {
            [family]: {
              processing_enabled: false,
              retrieval_enabled: false,
              processing_mode: 'manual',
              extraction_profile_key: 'reserved-disabled-v1',
              reprocess_on_profile_change: false,
              reprocess_on_model_change: false,
            },
          },
        })
      ).toMatchObject({
        families: { [family]: { processing_enabled: false, retrieval_enabled: false } },
      })
    }
  })

  it('accepts only the revisioned aggregate source request contract', () => {
    expect(
      semanticMemorySourceRequestsSchema.parse({
        schema: SEMANTIC_MEMORY_SOURCE_REQUESTS_SCHEMA,
        families: {
          chat: {
            processing_enabled: true,
            retrieval_enabled: false,
            processing_mode: 'on_change',
            extraction_profile_key: 'balanced-v1',
            reprocess_on_profile_change: false,
            reprocess_on_model_change: false,
          },
        },
      })
    ).toMatchObject({ families: { chat: { processing_enabled: true } } })

    expect(() =>
      semanticMemorySourceRequestsSchema.parse({
        schema: SEMANTIC_MEMORY_SOURCE_REQUESTS_SCHEMA,
        families: {
          email: {
            processing_enabled: true,
            retrieval_enabled: true,
            processing_mode: 'on_change',
            extraction_profile_key: 'unregistered',
            reprocess_on_profile_change: true,
            reprocess_on_model_change: true,
          },
        },
      })
    ).toThrow()
  })

  it('does not allow requested state to masquerade as effective active state', () => {
    const blocked = semanticMemoryFamilyEffectiveStateSchema.parse({
      schema: SEMANTIC_MEMORY_FAMILY_EFFECTIVE_STATE_SCHEMA,
      family: 'chat',
      requested: {
        processing_enabled: true,
        retrieval_enabled: true,
        processing_mode: 'on_change',
        extraction_profile_key: 'balanced-v1',
      },
      processing: {
        capability_available: false,
        policy_allowed: true,
        effective_state: 'unavailable',
        effective_reasons: [{ code: 'ROLLOUT_NOT_ENABLED', owner: 'rollout' }],
      },
      retrieval: {
        capability_available: false,
        policy_allowed: true,
        effective_state: 'unavailable',
        effective_reasons: [{ code: 'ROLLOUT_NOT_ENABLED', owner: 'rollout' }],
      },
      effective_revision: 'effective-revision-aaaaaaaa',
    })

    expect(blocked.requested.processing_enabled).toBe(true)
    expect(blocked.processing.effective_state).toBe('unavailable')
    expect(() =>
      semanticMemoryFamilyEffectiveStateSchema.parse({
        ...blocked,
        processing: {
          ...blocked.processing,
          effective_state: 'active_on_change',
        },
      })
    ).toThrow(/ACTIVE reason/)
  })

  it('keeps A-to-B-to-A lifecycle identities distinct by monotonic source version', () => {
    const firstA = pipelineIdentity(1)
    const middleB = pipelineIdentity(2, 'source-hash-bbbbbbbb')
    const thirdA = pipelineIdentity(3)

    expect(atomicUnitPipelineIdentityKey(firstA)).not.toBe(atomicUnitPipelineIdentityKey(middleB))
    expect(atomicUnitPipelineIdentityKey(firstA)).not.toBe(atomicUnitPipelineIdentityKey(thirdA))
    expect(firstA.source_generation.source_hash).toBe(thirdA.source_generation.source_hash)
    expect(() =>
      atomicUnitPipelineIdentitySchema.parse({
        ...thirdA,
        source_generation: { ...thirdA.source_generation, source_version: 4 },
      })
    ).toThrow(/digest must match/)
  })

  it('keeps legacy rows explicitly unversioned and ineligible for completeness proof', () => {
    const legacy = atomicUnitPipelineIdentitySchema.parse({
      schema: ATOMIC_UNIT_PIPELINE_IDENTITY_SCHEMA,
      lineage_state: 'legacy_unversioned',
      source_hash: 'legacy-source-hash',
      missing_identity: ['source_version', 'extraction_revision'],
    })

    expect(legacy.lineage_state).toBe('legacy_unversioned')
    expect(() => assertVersionedAtomicUnitPipelineIdentity(legacy)).toThrow(
      /cannot prove the current semantic source complete/
    )
  })

  it('allows zero-proposal completion only when exact work and artifacts are current', () => {
    const effective = semanticMemoryFamilyEffectiveStateSchema.parse({
      schema: SEMANTIC_MEMORY_FAMILY_EFFECTIVE_STATE_SCHEMA,
      family: 'chat',
      requested: {
        processing_enabled: true,
        retrieval_enabled: true,
        processing_mode: 'on_change',
        extraction_profile_key: 'balanced-v1',
      },
      processing: {
        capability_available: true,
        policy_allowed: true,
        effective_state: 'active_on_change',
        effective_reasons: [{ code: 'ACTIVE', owner: 'rollout' }],
      },
      retrieval: {
        capability_available: true,
        policy_allowed: true,
        effective_state: 'active',
        effective_reasons: [{ code: 'ACTIVE', owner: 'rollout' }],
      },
      effective_revision: 'effective-revision-aaaaaaaa',
    })
    const complete = {
      schema: SEMANTIC_SOURCE_STATUS_SCHEMA,
      source: {
        object_ref_id: 'object-ref-1',
        family: 'chat',
        object_id: 'thread-1',
        source_version: 3,
      },
      effective,
      processing: {
        processing_revision: 'processing-revision-v1',
        state: 'complete',
        reason_codes: ['EXACT_REQUIREMENTS_COMPLETE'],
        segments: { planned: 1, completed: 1, failed: 0 },
        proposals: { pending: 0, accepted: 0, rejected: 0, failed: 0 },
        units: { active: 0, historical: 0, contested: 0 },
        representations: { required: 0, current: 0, failed: 0 },
        embeddings: { required: 0, current: 0, failed: 0 },
        indexes: { required: 0, current: 0, failed: 0 },
        retryable_work: 0,
        last_started_at: '2026-07-24T08:00:00.000Z',
        last_completed_at: '2026-07-24T08:01:00.000Z',
      },
    }

    expect(semanticSourceStatusSchema.parse(complete)).toMatchObject({
      processing: { state: 'complete', proposals: { accepted: 0 } },
    })
    expect(() =>
      semanticSourceStatusSchema.parse({
        ...complete,
        processing: {
          ...complete.processing,
          embeddings: { required: 1, current: 0, failed: 0 },
        },
      })
    ).toThrow(/Complete requires exact terminal work/)
  })
})
