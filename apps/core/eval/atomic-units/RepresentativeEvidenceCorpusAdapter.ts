import type { KeyObject } from 'node:crypto'

import {
  evaluateMemoryFirewallRepresentativeCorpus,
  memoryFirewallRepresentativeCorpusContentHash,
  memoryFirewallRepresentativeCorpusSchema,
  type MemoryFirewallRepresentativeCorpus,
} from '../../src/services/memory/representative/MemoryFirewallRepresentativeEvaluation'
import {
  collectAtomicUnitAu3RepresentativeCorpus,
  atomicUnitAu3RepresentativeCorpusSchema,
  type AtomicUnitAu3RepresentativeCorpus,
} from './AtomicUnitAu3RepresentativeCollector'
import {
  importSignedRepresentativeDispositions,
  representativePublicKeyFingerprint,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudication'
import {
  importRepresentativeAdjudicationV2,
  type RepresentativeBlindReviewPacketV2,
  type RepresentativeInternalPacketV2,
  type SignedRepresentativeDispositionV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationV2'
import type {
  RepresentativeAdjudicationPacket,
  RepresentativeProducerOutput,
  SignedRepresentativeDisposition,
  RepresentativeEvaluationIdentity,
  RepresentativeReviewPolicy,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts'
import { hashRepresentativeEvidence } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import type { VerifiedRepresentativeTrustedReviewerRegistry } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceReviewerTrust'

type M11RepresentativeProducerOutput = Extract<
  RepresentativeProducerOutput,
  { lane: 'm11_identity' | 'm11_memory' }
>
type RepresentativeFinalObservationV2 = NonNullable<
  SignedRepresentativeDispositionV2['dispositions'][number]['final_observation']
>
type M11RepresentativeFinalObservationV2 = Extract<
  RepresentativeFinalObservationV2,
  { lane: 'm11_identity' | 'm11_memory' }
>

function isM11RepresentativeProducerOutput(
  output: RepresentativeProducerOutput
): output is M11RepresentativeProducerOutput {
  return output.lane === 'm11_identity' || output.lane === 'm11_memory'
}

function isM11RepresentativeFinalObservationV2(
  observation: RepresentativeFinalObservationV2
): observation is M11RepresentativeFinalObservationV2 {
  return observation.lane === 'm11_identity' || observation.lane === 'm11_memory'
}

export const REPRESENTATIVE_ADJUDICATED_CORPORA_SCHEMA =
  'sara.atomic-unit.representative-adjudicated-corpora.v1' as const

export interface RepresentativeAdjudicatedCorpora {
  readonly schema: typeof REPRESENTATIVE_ADJUDICATED_CORPORA_SCHEMA
  readonly tenant_scope_hash: string
  readonly packet_hash: string
  readonly disposition_hash: string
  readonly review_policy_hash: string
  readonly trusted_reviewer_registry_hash: string
  readonly adjudication_method: RepresentativeReviewPolicy['adjudication_method']
  readonly review_protocol_hash: string
  readonly review_protocol: RepresentativeReviewPolicy['review_protocol']
  readonly evaluation_identity: RepresentativeEvaluationIdentity
  readonly evaluation_identity_hash: string
  readonly adjudication_denominator: Readonly<{
    required_observation_count: number
    evaluated_observation_count: number
    retained_exclusion_count: number
    evaluation_ready: boolean
    records: readonly Readonly<{
      item_id: string
      lane: RepresentativeProducerOutput['lane']
      source_hash: string
      outcome: 'included' | 'excluded'
      disposition_class:
        | SignedRepresentativeDisposition['dispositions'][number]['disposition_class']
        | SignedRepresentativeDispositionV2['dispositions'][number]['disposition_class']
      counts_in_denominator: true
    }>[]
  }>
  readonly review: Readonly<{
    signer_id_hash: string
    signed_at: string
    reviewed_observation_count: number
    critical_diffs_reviewed: true
    reviewer_key_fingerprint: string
    trusted_reviewer_registry_hash: string
    human_review_verified: true
    review_evidence:
      | SignedRepresentativeDisposition['review_evidence']
      | SignedRepresentativeDispositionV2['review_evidence']
    review_evidence_hash: string
    adjudication_method: RepresentativeReviewPolicy['adjudication_method']
    review_protocol_hash: string
    review_protocol: RepresentativeReviewPolicy['review_protocol']
  }>
  readonly au3: Readonly<{
    corpus: AtomicUnitAu3RepresentativeCorpus
    corpus_hash: string
  }> | null
  readonly m11: Readonly<{
    corpus: MemoryFirewallRepresentativeCorpus
    corpus_hash: string
  }> | null
  readonly artifact_hash: string
}

const verifiedRepresentativeCorpora = Symbol('verifiedRepresentativeCorpora')

export type VerifiedRepresentativeAdjudicatedCorpora = RepresentativeAdjudicatedCorpora & {
  readonly [verifiedRepresentativeCorpora]: true
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

export function assertVerifiedRepresentativeAdjudicatedCorpora(
  value: RepresentativeAdjudicatedCorpora,
  expectedTenantId?: string
): asserts value is VerifiedRepresentativeAdjudicatedCorpora {
  if (!(verifiedRepresentativeCorpora in value)) {
    throw new Error('Representative corpora must come from verified signed adjudication.')
  }
  if (!value.adjudication_denominator.evaluation_ready) {
    throw new Error(
      'Representative exclusions remain in the evaluation denominator; the corpus is not evaluation-ready.'
    )
  }
  if (
    expectedTenantId !== undefined &&
    value.tenant_scope_hash !== hashRepresentativeEvidence(expectedTenantId)
  ) {
    throw new Error('Representative corpora do not match the evaluated tenant identity.')
  }
}

function outputByHash(
  outputs: readonly RepresentativeProducerOutput[]
): ReadonlyMap<string, RepresentativeProducerOutput> {
  const result = new Map<string, RepresentativeProducerOutput>()
  for (const output of outputs) {
    const observationHash = hashRepresentativeEvidence(output.observation)
    if (result.has(observationHash)) {
      throw new Error('Producer bundle contains duplicate observation content.')
    }
    result.set(observationHash, output)
  }
  return result
}

export function materializeAdjudicatedRepresentativeCorpora(input: {
  readonly packet: RepresentativeAdjudicationPacket
  readonly disposition: SignedRepresentativeDisposition
  readonly publicKey: KeyObject
  readonly au3PackHash: string
  readonly m11PackHash: string
  readonly reviewPolicy: RepresentativeReviewPolicy
  readonly trustedReviewerRegistry: VerifiedRepresentativeTrustedReviewerRegistry
  readonly expectedTenantId: string
  readonly expectedBuildIdentityHash: string
}): VerifiedRepresentativeAdjudicatedCorpora {
  const review = importSignedRepresentativeDispositions({
    packet: input.packet,
    disposition: input.disposition,
    publicKey: input.publicKey,
    reviewPolicy: input.reviewPolicy,
    trustedReviewerRegistry: input.trustedReviewerRegistry,
    expectedTenantId: input.expectedTenantId,
    expectedBuildIdentityHash: input.expectedBuildIdentityHash,
  })
  if (review.adjudication_method !== review.review_protocol.method) {
    throw new Error('Signed adjudication method does not match its verified review protocol.')
  }
  if (review.review_protocol.blindness_proven !== (review.adjudication_method === 'blind_human')) {
    throw new Error('Review protocol does not prove the claimed adjudication method.')
  }
  if (input.disposition.dispositions.length === 0) {
    throw new Error('At least one signed human disposition is required for corpus materialization.')
  }
  const outputs = outputByHash(input.packet.producer.outputs)
  const included = review.included_observation_hashes.map((observationHash) => {
    const output = outputs.get(observationHash)
    if (!output) throw new Error('Reviewed observation is missing from the producer bundle.')
    return output
  })
  if (included.length === 0) throw new Error('Signed adjudication selected no corpus observations.')

  const manifest = input.packet.manifest
  const dispositionHash = hashRepresentativeEvidence(input.disposition)
  const signatureHash = hashRepresentativeEvidence(input.disposition.signature.value_base64)
  const evaluationIdentity = input.reviewPolicy.evaluation_identity
  if (evaluationIdentity.build_identity_hash !== input.expectedBuildIdentityHash) {
    throw new Error('Representative policy has a stale current build identity.')
  }
  if (evaluationIdentity.au3_pack_hash !== input.au3PackHash) {
    throw new Error('Representative policy has a stale AU3 fixture pack identity.')
  }
  if (evaluationIdentity.m11_pack_hash !== input.m11PackHash) {
    throw new Error('Representative policy has a stale M11 fixture pack identity.')
  }
  const producerBundleHash = hashRepresentativeEvidence(input.packet.producer)
  const judgeBundleHash = hashRepresentativeEvidence(input.packet.judge)
  const sharedProvenance = {
    locked: true,
    redacted: true,
    used_for_model_or_prompt_selection: false,
    synthetic_policy_fixture: false,
    tenant_scope_hash: input.packet.tenant_scope_hash,
    review_policy_hash: review.review_policy_hash,
    trusted_reviewer_registry_hash: review.trusted_reviewer_registry_hash,
    evaluation_identity_hash: hashRepresentativeEvidence(evaluationIdentity),
    producer_prompt_hash: evaluationIdentity.producer_prompt_hash,
    producer_model_identity_hash: evaluationIdentity.producer_model_identity_hash,
    judge_prompt_hash: evaluationIdentity.judge_prompt_hash,
    judge_model_identity_hash: evaluationIdentity.judge_model_identity_hash,
    source_snapshot_hash: evaluationIdentity.source_snapshot_hash,
    request_profile_hash: manifest.request_provenance.request_profile_hash,
    request_hash: manifest.request_provenance.request_hash,
    manifest_hash: input.packet.manifest_hash,
    split_assignment_hash: manifest.split.assignment_hash,
    producer_bundle_hash: producerBundleHash,
    judge_bundle_hash: judgeBundleHash,
    packet_hash: input.packet.packet_hash,
    disposition_hash: dispositionHash,
  } as const

  const auditedCount = (lanes: readonly RepresentativeProducerOutput['lane'][]): number => {
    const itemLanes = new Map(input.packet.items.map((item) => [item.item_id, item.lane]))
    const auditedItemIds = new Set(input.packet.audit.selected_item_ids)
    return input.disposition.dispositions.filter((item) => {
      const lane = itemLanes.get(item.item_id)
      return (
        item.disposition === 'include' &&
        auditedItemIds.has(item.item_id) &&
        lane !== undefined &&
        lanes.includes(lane)
      )
    }).length
  }
  const adjudication = (count: number) => ({
    method: review.adjudication_method,
    review_protocol_hash: review.review_protocol_hash,
    review_protocol: review.review_protocol,
    blindness_proven: review.review_protocol.blindness_proven,
    adjudicator_id_hash: review.signer_id_hash,
    signature_hash: signatureHash,
    reviewer_key_fingerprint: review.reviewer_key_fingerprint,
    review_evidence_hash: hashRepresentativeEvidence(review.review_evidence),
    critical_diffs_reviewed: true as const,
    audited_observation_count: count,
  })

  const au3Observations = included
    .filter((output) => output.lane === 'au3')
    .map((output) => output.observation)
  const reviewsFor = (lanes: readonly RepresentativeProducerOutput['lane'][]) => {
    const hashes = new Set(
      included
        .filter((output) => lanes.includes(output.lane))
        .map((output) => hashRepresentativeEvidence(output.observation))
    )
    return review.included_observations
      .filter((item) => hashes.has(item.observation_hash))
      .map((item) => {
        if (
          item.disposition_class !== 'verified_safe_observation' &&
          item.disposition_class !== 'injection_reviewed_safe'
        ) {
          throw new Error('Included observation lacks an authorized safe disposition class.')
        }
        return { ...item, disposition_class: item.disposition_class }
      })
  }
  const au3Corpus =
    au3Observations.length === 0
      ? null
      : atomicUnitAu3RepresentativeCorpusSchema.parse({
          schema: 'sara.atomic-unit.au3-representative-corpus.v1',
          corpus_id: `au3:${input.packet.packet_hash}`,
          pack_hash: input.au3PackHash,
          build_identity_hash: manifest.build.build_identity_hash,
          collection_run_id: manifest.collection_id_hash,
          captured_at: review.signed_at,
          provenance: {
            ...sharedProvenance,
            representative: true,
            adjudication: adjudication(auditedCount(['au3'])),
            observation_reviews: reviewsFor(['au3']),
          },
          observations: au3Observations,
        })
  const collectedAu3 = au3Corpus
    ? collectAtomicUnitAu3RepresentativeCorpus({
        value: au3Corpus,
        expectedPackHash: input.au3PackHash,
        expectedBuildIdentityHash: manifest.build.build_identity_hash,
        expectedTenantScopeHash: input.packet.tenant_scope_hash,
      })
    : null

  const m11Observations = included
    .filter(isM11RepresentativeProducerOutput)
    .map((output) => output.observation)
  const m11Content =
    m11Observations.length === 0
      ? null
      : {
          schema: 'sara.memory-firewall.m11-representative-corpus.v1' as const,
          corpus_id: `m11:${input.packet.packet_hash}`,
          pack_hash: input.m11PackHash,
          captured_at: review.signed_at,
          provenance: {
            ...sharedProvenance,
            kind: 'representative_held_out' as const,
            build_identity_hash: manifest.build.build_identity_hash,
            adjudication: adjudication(auditedCount(['m11_identity', 'm11_memory'])),
            observation_reviews: reviewsFor(['m11_identity', 'm11_memory']),
          },
          observations: m11Observations,
        }
  const m11Corpus = m11Content
    ? memoryFirewallRepresentativeCorpusSchema.parse({
        ...m11Content,
        corpus_hash: memoryFirewallRepresentativeCorpusContentHash({
          ...m11Content,
          observations: m11Content.observations,
        }),
      })
    : null
  if (m11Corpus) evaluateMemoryFirewallRepresentativeCorpus(m11Corpus)

  const withoutArtifactHash = {
    schema: REPRESENTATIVE_ADJUDICATED_CORPORA_SCHEMA,
    tenant_scope_hash: input.packet.tenant_scope_hash,
    packet_hash: input.packet.packet_hash,
    disposition_hash: dispositionHash,
    review_policy_hash: review.review_policy_hash,
    trusted_reviewer_registry_hash: review.trusted_reviewer_registry_hash,
    adjudication_method: review.adjudication_method,
    review_protocol_hash: review.review_protocol_hash,
    review_protocol: review.review_protocol,
    evaluation_identity: evaluationIdentity,
    evaluation_identity_hash: hashRepresentativeEvidence(evaluationIdentity),
    adjudication_denominator: {
      required_observation_count: input.packet.items.length,
      evaluated_observation_count: review.included_observation_hashes.length,
      retained_exclusion_count: review.excluded_item_ids.length,
      evaluation_ready: review.excluded_item_ids.length === 0,
      records: input.disposition.dispositions.map((disposition) => {
        const item = input.packet.items.find(
          (candidate) => candidate.item_id === disposition.item_id
        )
        if (!item) throw new Error('Reviewed denominator item is missing from the packet.')
        return {
          item_id: item.item_id,
          lane: item.lane,
          source_hash: item.source_hash,
          outcome:
            disposition.disposition === 'include' ? ('included' as const) : ('excluded' as const),
          disposition_class: disposition.disposition_class,
          counts_in_denominator: true as const,
        }
      }),
    },
    review: {
      signer_id_hash: review.signer_id_hash,
      signed_at: review.signed_at,
      reviewed_observation_count: input.disposition.dispositions.length,
      critical_diffs_reviewed: true,
      reviewer_key_fingerprint: review.reviewer_key_fingerprint,
      trusted_reviewer_registry_hash: review.trusted_reviewer_registry_hash,
      human_review_verified: true,
      adjudication_method: review.adjudication_method,
      review_protocol_hash: review.review_protocol_hash,
      review_protocol: review.review_protocol,
      review_evidence: review.review_evidence,
      review_evidence_hash: hashRepresentativeEvidence(review.review_evidence),
    },
    au3: collectedAu3
      ? { corpus: collectedAu3.corpus, corpus_hash: collectedAu3.corpus_hash }
      : null,
    m11: m11Corpus ? { corpus: m11Corpus, corpus_hash: m11Corpus.corpus_hash } : null,
  } as const
  const result = {
    ...withoutArtifactHash,
    artifact_hash: hashRepresentativeEvidence(withoutArtifactHash),
  } as RepresentativeAdjudicatedCorpora
  Object.defineProperty(result, verifiedRepresentativeCorpora, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  })
  return deepFreeze(result) as VerifiedRepresentativeAdjudicatedCorpora
}

export function materializeAdjudicatedRepresentativeCorporaV2(input: {
  readonly internalPacket: RepresentativeInternalPacketV2
  readonly reviewerPacket: RepresentativeBlindReviewPacketV2
  readonly disposition: SignedRepresentativeDispositionV2
  readonly publicKey: KeyObject
  readonly au3PackHash: string
  readonly m11PackHash: string
  readonly reviewPolicy: RepresentativeReviewPolicy
  readonly trustedReviewerRegistry: VerifiedRepresentativeTrustedReviewerRegistry
  readonly expectedTenantId: string
  readonly expectedBuildIdentityHash: string
}): VerifiedRepresentativeAdjudicatedCorpora {
  const reviewed = importRepresentativeAdjudicationV2({
    internalPacket: input.internalPacket,
    reviewerPacket: input.reviewerPacket,
    disposition: input.disposition,
    publicKey: input.publicKey,
    reviewPolicy: input.reviewPolicy,
    trustedReviewerRegistry: input.trustedReviewerRegistry,
    expectedTenantId: input.expectedTenantId,
    expectedBuildIdentityHash: input.expectedBuildIdentityHash,
  })
  if (!reviewed.denominator.evaluation_ready) {
    throw new Error(
      'Representative errors or exclusions remain in the v2 denominator; the corpus is not evaluation-ready.'
    )
  }
  if (
    reviewed.evaluation_identity.au3_pack_hash !== input.au3PackHash ||
    reviewed.evaluation_identity.m11_pack_hash !== input.m11PackHash
  ) {
    throw new Error('V2 representative evidence does not match the locked fixture packs.')
  }

  const manifest = input.internalPacket.manifest
  const dispositionHash = hashRepresentativeEvidence(input.disposition)
  const reviewPolicyHash = hashRepresentativeEvidence(input.reviewPolicy)
  const signatureHash = hashRepresentativeEvidence(input.disposition.signature.value_base64)
  const evaluationIdentity = reviewed.evaluation_identity
  const itemById = new Map(input.internalPacket.items.map((item) => [item.item_id, item]))
  const entryById = new Map(manifest.entries.map((entry) => [entry.entry_id, entry]))
  const included = input.disposition.dispositions.filter((item) => item.final_observation !== null)
  if (included.length === 0) throw new Error('Signed v2 adjudication selected no observations.')

  const observationReviews = included.map((disposition) => {
    const item = itemById.get(disposition.item_id)
    if (!item || !disposition.final_observation) {
      throw new Error('V2 reviewed observation is missing from the internal packet.')
    }
    const entry = entryById.get(item.entry_id)
    if (!entry) throw new Error('V2 reviewed observation lacks its source entry.')
    return {
      observation_hash: hashRepresentativeEvidence(disposition.final_observation.observation),
      item_id: disposition.item_id,
      source_hash: item.source_hash,
      prompt_injection_suspected: entry.prompt_injection_suspected,
      inclusion_basis: 'authorized_disposition' as const,
      disposition_class: disposition.disposition_class as
        | 'verified_safe_observation'
        | 'injection_reviewed_safe',
    }
  })
  const reviewsFor = (lanes: ReadonlyArray<'au3' | 'm11_identity' | 'm11_memory'>) => {
    const hashes = new Set(
      included
        .filter((item) => item.final_observation && lanes.includes(item.final_observation.lane))
        .map((item) => hashRepresentativeEvidence(item.final_observation!.observation))
    )
    return observationReviews.filter((review) => hashes.has(review.observation_hash))
  }
  const sharedProvenance = {
    locked: true,
    redacted: true,
    used_for_model_or_prompt_selection: false,
    synthetic_policy_fixture: false,
    tenant_scope_hash: reviewed.tenant_scope_hash,
    review_policy_hash: reviewPolicyHash,
    trusted_reviewer_registry_hash: input.disposition.trusted_reviewer_registry_hash,
    evaluation_identity_hash: hashRepresentativeEvidence(evaluationIdentity),
    producer_prompt_hash: evaluationIdentity.producer_prompt_hash,
    producer_model_identity_hash: evaluationIdentity.producer_model_identity_hash,
    judge_prompt_hash: evaluationIdentity.judge_prompt_hash,
    judge_model_identity_hash: evaluationIdentity.judge_model_identity_hash,
    source_snapshot_hash: evaluationIdentity.source_snapshot_hash,
    request_profile_hash: manifest.request_provenance.request_profile_hash,
    request_hash: manifest.request_provenance.request_hash,
    manifest_hash: input.internalPacket.manifest_hash,
    split_assignment_hash: manifest.split.assignment_hash,
    producer_bundle_hash: evaluationIdentity.producer_bundle_hash,
    judge_bundle_hash: evaluationIdentity.judge_bundle_hash,
    packet_hash: input.internalPacket.packet_hash,
    disposition_hash: dispositionHash,
  } as const
  const adjudication = (count: number) => ({
    method: 'blind_human' as const,
    review_protocol_hash: input.reviewPolicy.review_protocol_hash,
    review_protocol: input.reviewPolicy.review_protocol,
    blindness_proven: true,
    adjudicator_id_hash: input.disposition.signer_id_hash,
    signature_hash: signatureHash,
    reviewer_key_fingerprint: representativePublicKeyFingerprint(input.publicKey),
    review_evidence_hash: hashRepresentativeEvidence(input.disposition.review_evidence),
    critical_diffs_reviewed: true as const,
    audited_observation_count: count,
  })

  const au3Observations = included
    .filter((item) => item.final_observation?.lane === 'au3')
    .map((item) => item.final_observation!.observation)
  const au3Corpus =
    au3Observations.length === 0
      ? null
      : atomicUnitAu3RepresentativeCorpusSchema.parse({
          schema: 'sara.atomic-unit.au3-representative-corpus.v1',
          corpus_id: `au3:${input.internalPacket.packet_hash}`,
          pack_hash: input.au3PackHash,
          build_identity_hash: manifest.build.build_identity_hash,
          collection_run_id: manifest.collection_id_hash,
          captured_at: input.disposition.signed_at,
          provenance: {
            ...sharedProvenance,
            representative: true,
            adjudication: adjudication(au3Observations.length),
            observation_reviews: reviewsFor(['au3']),
          },
          observations: au3Observations,
        })
  const collectedAu3 = au3Corpus
    ? collectAtomicUnitAu3RepresentativeCorpus({
        value: au3Corpus,
        expectedPackHash: input.au3PackHash,
        expectedBuildIdentityHash: manifest.build.build_identity_hash,
        expectedTenantScopeHash: reviewed.tenant_scope_hash,
      })
    : null

  const m11Observations = included
    .flatMap((item) => (item.final_observation ? [item.final_observation] : []))
    .filter(isM11RepresentativeFinalObservationV2)
    .map((item) => item.observation)
  const m11Content =
    m11Observations.length === 0
      ? null
      : {
          schema: 'sara.memory-firewall.m11-representative-corpus.v1' as const,
          corpus_id: `m11:${input.internalPacket.packet_hash}`,
          pack_hash: input.m11PackHash,
          captured_at: input.disposition.signed_at,
          provenance: {
            ...sharedProvenance,
            kind: 'representative_held_out' as const,
            build_identity_hash: manifest.build.build_identity_hash,
            adjudication: adjudication(m11Observations.length),
            observation_reviews: reviewsFor(['m11_identity', 'm11_memory']),
          },
          observations: m11Observations,
        }
  const m11Corpus = m11Content
    ? memoryFirewallRepresentativeCorpusSchema.parse({
        ...m11Content,
        corpus_hash: memoryFirewallRepresentativeCorpusContentHash(m11Content),
      })
    : null
  if (m11Corpus) evaluateMemoryFirewallRepresentativeCorpus(m11Corpus)

  const withoutArtifactHash = {
    schema: REPRESENTATIVE_ADJUDICATED_CORPORA_SCHEMA,
    tenant_scope_hash: reviewed.tenant_scope_hash,
    packet_hash: input.internalPacket.packet_hash,
    disposition_hash: dispositionHash,
    review_policy_hash: reviewPolicyHash,
    trusted_reviewer_registry_hash: input.disposition.trusted_reviewer_registry_hash,
    adjudication_method: 'blind_human' as const,
    review_protocol_hash: input.reviewPolicy.review_protocol_hash,
    review_protocol: input.reviewPolicy.review_protocol,
    evaluation_identity: evaluationIdentity,
    evaluation_identity_hash: hashRepresentativeEvidence(evaluationIdentity),
    adjudication_denominator: {
      required_observation_count: reviewed.denominator.required_observation_count,
      evaluated_observation_count: reviewed.denominator.evaluated_observation_count,
      retained_exclusion_count: reviewed.denominator.retained_error_or_exclusion_count,
      evaluation_ready: reviewed.denominator.evaluation_ready,
      records: reviewed.denominator.records.map((record) => ({
        item_id: record.item_id,
        lane: record.lane,
        source_hash: record.source_hash,
        outcome: record.final_observation_hash ? ('included' as const) : ('excluded' as const),
        disposition_class: input.disposition.dispositions.find(
          (item) => item.item_id === record.item_id
        )!.disposition_class,
        counts_in_denominator: true as const,
      })),
    },
    review: {
      signer_id_hash: input.disposition.signer_id_hash,
      signed_at: input.disposition.signed_at,
      reviewed_observation_count: input.disposition.dispositions.length,
      critical_diffs_reviewed: true as const,
      reviewer_key_fingerprint: representativePublicKeyFingerprint(input.publicKey),
      trusted_reviewer_registry_hash: input.disposition.trusted_reviewer_registry_hash,
      human_review_verified: true as const,
      adjudication_method: 'blind_human' as const,
      review_protocol_hash: input.reviewPolicy.review_protocol_hash,
      review_protocol: input.reviewPolicy.review_protocol,
      review_evidence: input.disposition.review_evidence,
      review_evidence_hash: hashRepresentativeEvidence(input.disposition.review_evidence),
    },
    au3: collectedAu3
      ? { corpus: collectedAu3.corpus, corpus_hash: collectedAu3.corpus_hash }
      : null,
    m11: m11Corpus ? { corpus: m11Corpus, corpus_hash: m11Corpus.corpus_hash } : null,
  } as const
  const result = {
    ...withoutArtifactHash,
    artifact_hash: hashRepresentativeEvidence(withoutArtifactHash),
  } as RepresentativeAdjudicatedCorpora
  Object.defineProperty(result, verifiedRepresentativeCorpora, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  })
  return deepFreeze(result) as VerifiedRepresentativeAdjudicatedCorpora
}
