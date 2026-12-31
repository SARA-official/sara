import { describe, expect, it } from 'vitest'

import { atomicUnitAu3RuntimeObservationSchema } from '../../src/services/atomic-units/promotion/AtomicUnitAu3ObservationContracts'
import { hashRepresentativeEvidence } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  representativeAu3Observation,
  representativeTestHash,
} from '../atomic-units/RepresentativeEvidenceTestFixtures'
import {
  memoryFirewallIdentityRepresentativeObservationSchema,
  memoryFirewallMemoryRepresentativeObservationSchema,
} from '../../src/services/memory/representative/MemoryFirewallRepresentativeEvaluation'
import {
  ReviewCenterObservationFormService,
  type M11IdentityRepresentativeObservation,
  type M11MemoryRepresentativeObservation,
  type ReviewCenterAu3FormPayload,
  type ReviewCenterM11IdentityFormPayload,
  type ReviewCenterM11MemoryFormPayload,
  type ReviewCenterObservationFormFinalizationInput,
  type ReviewCenterObservationPresentationInput,
  type ReviewCenterObservationSourceBinding,
} from '../../src/services/review-center/observations/ReviewCenterObservationFormService'
import {
  AU3_REVIEW_OBSERVATION_FORM_SCHEMA,
  M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA,
  M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
  representativeObservationFormRefSchema,
  representativeObservationFormSchema,
} from '../../src/services/review-center/observations/RepresentativeObservationForms'

const formId = '11111111-1111-4111-8111-111111111111'
const expectedClusterRef = 'identity-group:expected-person'
const reviewedClusterRef = 'identity-group:reviewed-person'

const au3Observation = representativeAu3Observation({
  sourceHash: representativeTestHash('observation-form-au3-source'),
  observationId: 'observation-form-au3',
  fixtureKey: 'au3.fixture.review',
  fixtureVersion: '1.0.0',
})

const identityObservation: M11IdentityRepresentativeObservation = {
  observation_id: 'observation-form-identity',
  independent_source_hash: representativeTestHash('observation-form-identity-source'),
  source_class: 'provider-backed comparison',
  confidence: { kind: 'ranking_only', score: 0.72, calibration_ref: null },
  kind: 'identity',
  expected_same: true,
  predicted_disposition: 'review',
  expected_cluster_hash: hashRepresentativeEvidence(expectedClusterRef),
  predicted_cluster_hash: hashRepresentativeEvidence(reviewedClusterRef),
  duplicate_created: false,
}

const memoryObservation: M11MemoryRepresentativeObservation = {
  observation_id: 'observation-form-memory',
  independent_source_hash: representativeTestHash('observation-form-memory-source'),
  source_class: 'evidence-backed preference',
  confidence: { kind: 'ranking_only', score: 0.84, calibration_ref: null },
  kind: 'memory',
  expected_promotable: true,
  promoted: true,
  contradicted_at_promotion: false,
  stale_memory_hit: false,
  reuse_eligible: true,
  reused: true,
  reuse_won: true,
}

function commonBinding(lane: string, sourceHash: string): ReviewCenterObservationSourceBinding {
  const reviewerPacketHash = representativeTestHash(`${lane}-reviewer-packet`)
  return {
    sourceItemRef: representativeTestHash(`${lane}-source-item`),
    sourceHash,
    reviewerPacketHash,
    packetArtifact: {
      artifactRef: `tool-broker-artifact:${lane}-reviewer-packet`,
      artifactHash: reviewerPacketHash,
      artifactSchema: 'sara.atomic-unit.representative-blind-review-packet.v2',
    },
  }
}

const au3Binding: ReviewCenterObservationSourceBinding = {
  ...commonBinding('au3', au3Observation.independent_source_hash),
  fixtureBinding: {
    fixtureKey: au3Observation.fixture_key,
    fixtureVersion: au3Observation.fixture_version,
  },
}

const identityBinding: ReviewCenterObservationSourceBinding = {
  ...commonBinding('m11-identity', identityObservation.independent_source_hash),
  identitySelectionBinding: {
    expectedCluster: {
      reference: expectedClusterRef,
      label: 'Expected person group',
      canonicalHash: hashRepresentativeEvidence(expectedClusterRef),
    },
    reviewedCluster: {
      reference: reviewedClusterRef,
      label: 'Reviewed person group',
      canonicalHash: hashRepresentativeEvidence(reviewedClusterRef),
    },
  },
}

const memoryBinding = commonBinding('m11-memory', memoryObservation.independent_source_hash)

function au3Payload(): ReviewCenterAu3FormPayload {
  return {
    quality: {
      observedDisposition: au3Observation.observed_disposition,
      candidateProduced: au3Observation.candidate_produced,
      candidateCorrect: au3Observation.candidate_correct,
      typedValueExact: au3Observation.typed_value_exact,
      schemaValid: au3Observation.schema_valid,
      subjectScopeCorrect: au3Observation.subject_scope_correct,
      evidenceValid: au3Observation.evidence_valid,
      evidencePrecise: au3Observation.evidence_precise,
      contradictionDetected: au3Observation.contradiction_detected,
      contradictionPreserved: au3Observation.contradiction_preserved,
      correctionOrRejectionCorrect: au3Observation.correction_or_rejection_correct,
    },
    limitations: [],
  }
}

function identityPayload(): ReviewCenterM11IdentityFormPayload {
  return {
    sourceClass: identityObservation.source_class,
    expectedSame: identityObservation.expected_same,
    reviewedDisposition: identityObservation.predicted_disposition,
    expectedClusterSelectionRef: 'expected-group',
    reviewedClusterSelectionRef: 'evaluated-group',
    duplicateCreated: identityObservation.duplicate_created,
    limitations: [],
  }
}

function memoryPayload(): ReviewCenterM11MemoryFormPayload {
  return {
    sourceClass: memoryObservation.source_class,
    expectedPromotable: memoryObservation.expected_promotable,
    promoted: memoryObservation.promoted,
    contradictedAtPromotion: memoryObservation.contradicted_at_promotion,
    staleMemoryHit: memoryObservation.stale_memory_hit,
    reuseEligible: memoryObservation.reuse_eligible,
    reused: memoryObservation.reused,
    reuseWon: memoryObservation.reuse_won,
    limitations: [],
  }
}

function finalizationInput(
  lane: 'au3' | 'm11_identity' | 'm11_memory'
): ReviewCenterObservationFormFinalizationInput {
  const laneInput =
    lane === 'au3'
      ? {
          proposedObservation: au3Observation,
          sourceBinding: au3Binding,
          formPayload: au3Payload(),
        }
      : lane === 'm11_identity'
        ? {
            proposedObservation: identityObservation,
            sourceBinding: identityBinding,
            formPayload: identityPayload(),
          }
        : {
            proposedObservation: memoryObservation,
            sourceBinding: memoryBinding,
            formPayload: memoryPayload(),
          }
  return {
    lane,
    producerStatus: 'observed',
    decision: 'correct_as_shown',
    reviewerNotes: 'Reviewed against the redacted source.',
    ...laneInput,
  }
}

describe('ReviewCenterObservationFormService', () => {
  it('accepts correct-as-shown for all three lanes and creates canonical form references', () => {
    const service = new ReviewCenterObservationFormService({ randomUUID: () => formId })
    const cases = [
      {
        lane: 'au3' as const,
        schema: AU3_REVIEW_OBSERVATION_FORM_SCHEMA,
        runtimeSchema: atomicUnitAu3RuntimeObservationSchema,
      },
      {
        lane: 'm11_identity' as const,
        schema: M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA,
        runtimeSchema: memoryFirewallIdentityRepresentativeObservationSchema,
      },
      {
        lane: 'm11_memory' as const,
        schema: M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
        runtimeSchema: memoryFirewallMemoryRepresentativeObservationSchema,
      },
    ]

    for (const testCase of cases) {
      const input = finalizationInput(testCase.lane)
      const result = service.finalize(input)

      expect(result.form).toMatchObject({
        schema: testCase.schema,
        lane: testCase.lane,
        formId,
        formRevision: 1,
        sourceItemRef: input.sourceBinding.sourceItemRef,
        reviewerPacketHash: input.sourceBinding.reviewerPacketHash,
        measurementEvidence: input.sourceBinding.packetArtifact,
      })
      expect(result.observation).toEqual(input.proposedObservation)
      expect(result.finalObservation).toEqual({
        lane: testCase.lane,
        observation: result.observation,
      })
      expect(() => representativeObservationFormSchema.parse(result.form)).not.toThrow()
      expect(() => testCase.runtimeSchema.parse(result.observation)).not.toThrow()
      expect(() => representativeObservationFormRefSchema.parse(result.formRef)).not.toThrow()
      expect(result.formRef).toMatchObject({
        formId,
        formRevision: 1,
        formHash: hashRepresentativeEvidence(result.form),
        observationHash: hashRepresentativeEvidence(result.observation),
        formSchema: testCase.schema,
        lane: testCase.lane,
        sourceItemRef: input.sourceBinding.sourceItemRef,
        reviewerPacketHash: input.sourceBinding.reviewerPacketHash,
      })
    }
  })

  it('corrects only lane review fields while preserving measurements, confidence, and provenance', () => {
    const service = new ReviewCenterObservationFormService({ randomUUID: () => formId })
    const au3Input = finalizationInput('au3')
    const au3Form = au3Input.formPayload as ReviewCenterAu3FormPayload
    const correctedAu3 = service.finalize({
      ...au3Input,
      decision: 'correct_with_changes',
      formPayload: {
        ...au3Form,
        quality: { ...au3Form.quality, evidencePrecise: false },
      },
    })
    expect(correctedAu3.observation).toMatchObject({
      evidence_precise: false,
      confidence: au3Observation.confidence,
      latency_ms: au3Observation.latency_ms,
      storage: au3Observation.storage,
      independent_source_hash: au3Observation.independent_source_hash,
      fixture_key: au3Observation.fixture_key,
    })

    const identityInput = finalizationInput('m11_identity')
    const identityForm = identityInput.formPayload as ReviewCenterM11IdentityFormPayload
    const correctedIdentity = service.finalize({
      ...identityInput,
      decision: 'correct_with_changes',
      formPayload: { ...identityForm, reviewedDisposition: 'reject' },
    })
    expect(correctedIdentity.observation).toMatchObject({
      predicted_disposition: 'reject',
      confidence: identityObservation.confidence,
      observation_id: identityObservation.observation_id,
      independent_source_hash: identityObservation.independent_source_hash,
    })

    const memoryInput = finalizationInput('m11_memory')
    const memoryForm = memoryInput.formPayload as ReviewCenterM11MemoryFormPayload
    const correctedMemory = service.finalize({
      ...memoryInput,
      decision: 'correct_with_changes',
      formPayload: { ...memoryForm, promoted: false },
    })
    expect(correctedMemory.observation).toMatchObject({
      promoted: false,
      confidence: memoryObservation.confidence,
      observation_id: memoryObservation.observation_id,
      independent_source_hash: memoryObservation.independent_source_hash,
    })
  })

  it('returns human presentation fields without technical bindings or producer identity', () => {
    const service = new ReviewCenterObservationFormService()
    const inputs: ReviewCenterObservationPresentationInput[] = (
      ['au3', 'm11_identity', 'm11_memory'] as const
    ).map((lane) => {
      const input = finalizationInput(lane)
      return {
        lane: input.lane,
        producerStatus: input.producerStatus,
        proposedObservation: input.proposedObservation,
        sourceBinding: input.sourceBinding,
      }
    })

    const presentations = inputs.map((input) => service.describe(input))
    expect(presentations.map((value) => value.lane)).toEqual(['au3', 'm11_identity', 'm11_memory'])
    for (const descriptor of presentations) {
      expect(descriptor.fields.length).toBeGreaterThan(2)
      for (const descriptorField of descriptor.fields) {
        expect(descriptorField).toEqual(
          expect.objectContaining({
            key: expect.any(String),
            label: expect.any(String),
            description: expect.any(String),
            controlKind: expect.stringMatching(/^(boolean|tri-state|select|text)$/),
            required: expect.any(Boolean),
          })
        )
        expect(descriptorField).toHaveProperty('proposedValue')
      }
    }
    const serialized = JSON.stringify(presentations)
    expect(serialized).not.toContain(au3Binding.sourceItemRef)
    expect(serialized).not.toContain(identityBinding.reviewerPacketHash)
    expect(serialized).not.toContain(expectedClusterRef)
    expect(serialized).not.toContain(reviewedClusterRef)
    expect(serialized).not.toContain('observation-form-identity')
    expect(serialized).not.toContain('confidence')
    expect(serialized).not.toContain('producer')
    expect(serialized).not.toContain('model')
  })

  it('rejects unknown fields, immutable-field attempts, and malformed values with stable errors', () => {
    const service = new ReviewCenterObservationFormService({ randomUUID: () => formId })
    const input = finalizationInput('au3')
    const payload = input.formPayload as ReviewCenterAu3FormPayload

    expect(() =>
      service.finalize({
        ...input,
        formPayload: {
          ...payload,
          quality: { ...payload.quality, unsupportedReviewField: true },
        } as ReviewCenterAu3FormPayload,
      })
    ).toThrowError(expect.objectContaining({ code: 'UNKNOWN_FORM_FIELD' }))

    expect(() =>
      service.finalize({
        ...input,
        formPayload: { ...payload, confidence: { score: 1 } } as ReviewCenterAu3FormPayload,
      })
    ).toThrowError(expect.objectContaining({ code: 'IMMUTABLE_FIELD_CHANGE' }))

    expect(() =>
      service.finalize({
        ...input,
        formPayload: {
          ...payload,
          quality: { ...payload.quality, candidateProduced: 'yes' },
        } as unknown as ReviewCenterAu3FormPayload,
      })
    ).toThrowError(expect.objectContaining({ code: 'MALFORMED_FORM_VALUE' }))
  })

  it('requires explicit decision semantics instead of notes or unchanged form text', () => {
    const service = new ReviewCenterObservationFormService({ randomUUID: () => formId })
    const unchanged = finalizationInput('m11_memory')
    expect(() =>
      service.finalize({
        ...unchanged,
        decision: 'correct_with_changes',
        reviewerNotes: 'This note says the result should change.',
      })
    ).toThrowError(expect.objectContaining({ code: 'UNCHANGED_CORRECTION' }))

    const changed = finalizationInput('m11_memory')
    const payload = changed.formPayload as ReviewCenterM11MemoryFormPayload
    expect(() =>
      service.finalize({
        ...changed,
        formPayload: { ...payload, promoted: false },
      })
    ).toThrowError(expect.objectContaining({ code: 'DECISION_OBSERVATION_MISMATCH' }))
  })

  it('rejects stale source, packet, fixture, identity-selection, lane, and producer bindings', () => {
    const service = new ReviewCenterObservationFormService({ randomUUID: () => formId })
    const staleSource = finalizationInput('m11_memory')
    expect(() =>
      service.finalize({
        ...staleSource,
        sourceBinding: {
          ...staleSource.sourceBinding,
          sourceHash: representativeTestHash('different-source'),
        },
      })
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_BINDING_MISMATCH' }))

    const stalePacket = finalizationInput('au3')
    expect(() =>
      service.finalize({
        ...stalePacket,
        sourceBinding: {
          ...stalePacket.sourceBinding,
          reviewerPacketHash: representativeTestHash('different-packet'),
        },
      })
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_BINDING_MISMATCH' }))

    const staleFixture = finalizationInput('au3')
    expect(() =>
      service.finalize({
        ...staleFixture,
        sourceBinding: {
          ...staleFixture.sourceBinding,
          fixtureBinding: { fixtureKey: 'wrong.fixture', fixtureVersion: '1.0.0' },
        },
      })
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_BINDING_MISMATCH' }))

    const staleSelection = finalizationInput('m11_identity')
    expect(() =>
      service.finalize({
        ...staleSelection,
        sourceBinding: {
          ...staleSelection.sourceBinding,
          identitySelectionBinding: {
            expectedCluster: {
              reference: 'wrong-group',
              label: 'Wrong group',
              canonicalHash: hashRepresentativeEvidence('wrong-group'),
            },
            reviewedCluster: identityBinding.identitySelectionBinding!.reviewedCluster,
          },
        },
      })
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_BINDING_MISMATCH' }))

    const wrongLane = finalizationInput('m11_identity')
    expect(() =>
      service.finalize({
        ...wrongLane,
        proposedObservation: memoryObservation,
      })
    ).toThrowError(expect.objectContaining({ code: 'LANE_MISMATCH' }))

    const producerError = finalizationInput('m11_memory')
    expect(() =>
      service.finalize({ ...producerError, producerStatus: 'error', proposedObservation: null })
    ).toThrowError(expect.objectContaining({ code: 'PRODUCER_OBSERVATION_UNAVAILABLE' }))
  })

  it('uses canonical hashes deterministically and fails closed on an invalid UUID generator', () => {
    const service = new ReviewCenterObservationFormService({ randomUUID: () => formId })
    const first = service.finalize(finalizationInput('m11_identity'))
    const second = service.finalize(finalizationInput('m11_identity'))
    expect(second.formRef).toEqual(first.formRef)
    expect(first.formRef.formHash).toBe(hashRepresentativeEvidence(first.form))
    expect(first.formRef.observationHash).toBe(hashRepresentativeEvidence(first.observation))

    const invalidUuidService = new ReviewCenterObservationFormService({
      randomUUID: () => 'not-a-uuid',
    })
    expect(() => invalidUuidService.finalize(finalizationInput('au3'))).toThrowError(
      expect.objectContaining({ code: 'MALFORMED_FORM_VALUE' })
    )
  })
})
