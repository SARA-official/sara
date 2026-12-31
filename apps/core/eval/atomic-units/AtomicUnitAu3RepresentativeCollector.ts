import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  atomicUnitAu3RuntimeObservationSchema,
  type AtomicUnitAu3RuntimeObservation,
} from './AtomicUnitAu3Contracts'
import { canonicalAtomicUnitEvaluationJson } from './AtomicUnitAu3FixtureRegistry'
import {
  hashRepresentativeEvidence,
  representativeAdjudicationMethodSchema,
  representativeAdjudicationProtocolSchema,
  representativeObservationReviewSchema,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'

export const ATOMIC_UNIT_AU3_REPRESENTATIVE_CORPUS_SCHEMA =
  'sara.atomic-unit.au3-representative-corpus.v1' as const

export const atomicUnitAu3RepresentativeCorpusSchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_AU3_REPRESENTATIVE_CORPUS_SCHEMA),
    corpus_id: z.string().trim().min(1).max(300),
    pack_hash: z.string().regex(/^[a-f0-9]{64}$/),
    build_identity_hash: z.string().regex(/^[a-f0-9]{64}$/),
    collection_run_id: z.string().trim().min(1).max(300),
    captured_at: z.string().datetime({ offset: true }),
    provenance: z
      .object({
        locked: z.literal(true),
        redacted: z.literal(true),
        representative: z.literal(true),
        used_for_model_or_prompt_selection: z.literal(false),
        synthetic_policy_fixture: z.literal(false),
        tenant_scope_hash: z.string().regex(/^[a-f0-9]{64}$/),
        review_policy_hash: z.string().regex(/^[a-f0-9]{64}$/),
        trusted_reviewer_registry_hash: z.string().regex(/^[a-f0-9]{64}$/),
        evaluation_identity_hash: z.string().regex(/^[a-f0-9]{64}$/),
        producer_prompt_hash: z.string().regex(/^[a-f0-9]{64}$/),
        producer_model_identity_hash: z.string().regex(/^[a-f0-9]{64}$/),
        judge_prompt_hash: z.string().regex(/^[a-f0-9]{64}$/),
        judge_model_identity_hash: z.string().regex(/^[a-f0-9]{64}$/),
        source_snapshot_hash: z.string().regex(/^[a-f0-9]{64}$/),
        request_profile_hash: z.string().regex(/^[a-f0-9]{64}$/),
        request_hash: z.string().regex(/^[a-f0-9]{64}$/),
        manifest_hash: z.string().regex(/^[a-f0-9]{64}$/),
        split_assignment_hash: z.string().regex(/^[a-f0-9]{64}$/),
        producer_bundle_hash: z.string().regex(/^[a-f0-9]{64}$/),
        judge_bundle_hash: z.string().regex(/^[a-f0-9]{64}$/),
        packet_hash: z.string().regex(/^[a-f0-9]{64}$/),
        disposition_hash: z.string().regex(/^[a-f0-9]{64}$/),
        adjudication: z
          .object({
            method: representativeAdjudicationMethodSchema,
            review_protocol_hash: z.string().regex(/^[a-f0-9]{64}$/),
            review_protocol: representativeAdjudicationProtocolSchema,
            blindness_proven: z.boolean(),
            adjudicator_id_hash: z.string().regex(/^[a-f0-9]{64}$/),
            signature_hash: z.string().regex(/^[a-f0-9]{64}$/),
            reviewer_key_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
            review_evidence_hash: z.string().regex(/^[a-f0-9]{64}$/),
            critical_diffs_reviewed: z.literal(true),
            audited_observation_count: z.number().int().min(1).max(20_000),
          })
          .strict(),
        observation_reviews: z.array(representativeObservationReviewSchema).min(1).max(20_000),
      })
      .strict(),
    observations: z.array(atomicUnitAu3RuntimeObservationSchema).min(1).max(20_000),
  })
  .strict()
  .superRefine((corpus, context) => {
    if (
      corpus.provenance.adjudication.method !==
      corpus.provenance.adjudication.review_protocol.method
    ) {
      context.addIssue({
        code: 'custom',
        path: ['provenance', 'adjudication', 'method'],
        message: 'Adjudication method must match the signed review protocol.',
      })
    }
    if (
      corpus.provenance.adjudication.blindness_proven !==
      corpus.provenance.adjudication.review_protocol.blindness_proven
    ) {
      context.addIssue({
        code: 'custom',
        path: ['provenance', 'adjudication', 'blindness_proven'],
        message: 'Adjudication blindness proof must match the signed review protocol.',
      })
    }
    if (
      corpus.provenance.adjudication.review_protocol_hash !==
      hashRepresentativeEvidence(corpus.provenance.adjudication.review_protocol)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['provenance', 'adjudication', 'review_protocol_hash'],
        message: 'Adjudication review protocol hash is stale.',
      })
    }
    if (corpus.provenance.adjudication.audited_observation_count > corpus.observations.length) {
      context.addIssue({
        code: 'custom',
        path: ['provenance', 'adjudication', 'audited_observation_count'],
        message: 'Adjudication audit count cannot exceed the representative corpus size.',
      })
    }
    const observationIds = new Set<string>()
    const independent = new Set<string>()
    const reviews = new Map(
      corpus.provenance.observation_reviews.map((review) => [review.observation_hash, review])
    )
    if (reviews.size !== corpus.provenance.observation_reviews.length) {
      context.addIssue({ code: 'custom', message: 'Duplicate representative observation review.' })
    }
    for (const observation of corpus.observations) {
      if (!reviews.has(hashRepresentativeEvidence(observation))) {
        context.addIssue({
          code: 'custom',
          message: 'Representative observation lacks signed safety provenance.',
        })
      }
      if (
        observation.origin !== 'fixture' ||
        observation.sample_provenance !== 'representative_locked'
      ) {
        context.addIssue({
          code: 'custom',
          message: 'Representative corpus observations must be locked fixture observations.',
        })
      }
      if (observation.calibration_partition !== 'held_out') {
        context.addIssue({
          code: 'custom',
          message: 'Representative corpus observations must be held out from selection.',
        })
      }
      if (observationIds.has(observation.observation_id)) {
        context.addIssue({
          code: 'custom',
          message: `Duplicate representative observation id: ${observation.observation_id}`,
        })
      }
      observationIds.add(observation.observation_id)
      const identity = [
        observation.fixture_key,
        observation.fixture_version,
        observation.independent_source_hash,
      ].join('\u001f')
      if (independent.has(identity)) {
        context.addIssue({
          code: 'custom',
          message: 'Duplicate independent representative source observation.',
        })
      }
      independent.add(identity)
    }
  })

export type AtomicUnitAu3RepresentativeCorpus = z.infer<
  typeof atomicUnitAu3RepresentativeCorpusSchema
>

export interface AtomicUnitAu3CollectedRepresentativeCorpus {
  corpus: AtomicUnitAu3RepresentativeCorpus
  corpus_hash: string
  observations: readonly AtomicUnitAu3RuntimeObservation[]
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  }
  return value
}

/**
 * Collects already-redacted representative measurements. It performs no
 * provider/model calls and cannot mutate runtime or rollout state.
 */
export function collectAtomicUnitAu3RepresentativeCorpus(input: {
  value: unknown
  expectedPackHash: string
  expectedBuildIdentityHash: string
  expectedTenantScopeHash: string
}): AtomicUnitAu3CollectedRepresentativeCorpus {
  const corpus = atomicUnitAu3RepresentativeCorpusSchema.parse(input.value)
  if (corpus.pack_hash !== input.expectedPackHash) {
    throw new Error('Representative corpus does not match the locked AU3 fixture pack.')
  }
  if (corpus.build_identity_hash !== input.expectedBuildIdentityHash) {
    throw new Error('Representative corpus does not match the evaluated build identity.')
  }
  if (corpus.provenance.tenant_scope_hash !== input.expectedTenantScopeHash) {
    throw new Error('Representative corpus does not match the evaluated tenant identity.')
  }
  const corpusHash = createHash('sha256')
    .update(canonicalAtomicUnitEvaluationJson(corpus))
    .digest('hex')
  return deepFreeze({ corpus, corpus_hash: corpusHash, observations: corpus.observations })
}
