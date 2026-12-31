import { createHash, verify, type KeyObject } from 'node:crypto'

import { z } from 'zod'

import {
  memoryFirewallIdentityRepresentativeObservationSchema,
  memoryFirewallMemoryRepresentativeObservationSchema,
} from '../../memory/representative/MemoryFirewallRepresentativeEvaluation'
import { atomicUnitAu3RuntimeObservationSchema } from './AtomicUnitAu3ObservationContracts'
import {
  representativePublicKeyFingerprint,
  type RepresentativeReviewPolicy,
} from './RepresentativeEvidenceAdjudication'
import {
  representativeEvaluationIdentitySchema,
  representativeReviewPolicySchema,
  type RepresentativeEvaluationIdentity,
} from './RepresentativeEvidenceAdjudicationContracts'
import {
  canonicalRepresentativeEvidenceJson,
  hashRepresentativeEvidence,
  representativePromptInjectionSignalHash,
  representativeSourceManifestV2Schema,
  representativeSourceSnapshotSetHashV2,
  type RepresentativeSourceManifestV2,
} from './RepresentativeEvidenceContracts'
import {
  assertVerifiedRepresentativeTrustedReviewerRegistry,
  type VerifiedRepresentativeTrustedReviewerRegistry,
} from './RepresentativeEvidenceReviewerTrust'

export const REPRESENTATIVE_INTERNAL_PACKET_SCHEMA_V2 =
  'sara.atomic-unit.representative-internal-adjudication-packet.v2' as const
export const REPRESENTATIVE_BLIND_REVIEW_PACKET_SCHEMA_V2 =
  'sara.atomic-unit.representative-blind-review-packet.v2' as const
export const REPRESENTATIVE_SIGNED_DISPOSITION_SCHEMA_V2 =
  'sara.atomic-unit.representative-signed-disposition.v2' as const
export const REPRESENTATIVE_ADJUDICATED_OBSERVATIONS_SCHEMA_V2 =
  'sara.atomic-unit.representative-adjudicated-observations.v2' as const

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const laneSchema = z.enum(['au3', 'm11_identity', 'm11_memory'])

const producerProvenanceSchemaV2 = z
  .object({
    producer_id: boundedString(200),
    producer_identity_hash: hashSchema,
    producer_version: boundedString(100),
    build_identity_hash: hashSchema,
    prompt_hash: hashSchema,
    provider: boundedString(100),
    model: boundedString(200),
    model_version: boundedString(100),
    decoding_settings_hash: hashSchema,
  })
  .strict()

const judgeProvenanceSchemaV2 = z
  .object({
    judge_id: boundedString(200),
    judge_identity_hash: hashSchema,
    judge_version: boundedString(100),
    build_identity_hash: hashSchema,
    prompt_hash: hashSchema,
    provider: boundedString(100),
    model: boundedString(200),
    model_version: boundedString(100),
    decoding_settings_hash: hashSchema,
    independent_from_producer: z.literal(true),
  })
  .strict()

const producerObservationSchemaV2 = z.discriminatedUnion('lane', [
  z
    .object({
      lane: z.literal('au3'),
      entry_id: hashSchema,
      status: z.literal('observed'),
      observation: atomicUnitAu3RuntimeObservationSchema,
    })
    .strict(),
  z
    .object({
      lane: z.literal('m11_identity'),
      entry_id: hashSchema,
      status: z.literal('observed'),
      observation: memoryFirewallIdentityRepresentativeObservationSchema,
    })
    .strict(),
  z
    .object({
      lane: z.literal('m11_memory'),
      entry_id: hashSchema,
      status: z.literal('observed'),
      observation: memoryFirewallMemoryRepresentativeObservationSchema,
    })
    .strict(),
])

const producerErrorSchemaV2 = z
  .object({
    lane: laneSchema,
    entry_id: hashSchema,
    status: z.literal('error'),
    error: z
      .object({
        stage: z.enum(['source_decode', 'generation', 'validation', 'measurement']),
        code: boundedString(100),
        detail_hash: hashSchema,
        retryable: z.boolean(),
      })
      .strict(),
  })
  .strict()

export const representativeProducerResultSchemaV2 = z.union([
  producerObservationSchemaV2,
  producerErrorSchemaV2,
])

export const representativeProducerBundleSchemaV2 = z
  .object({
    schema: z.literal('sara.atomic-unit.representative-producer-bundle.v2'),
    manifest_hash: hashSchema,
    producer: producerProvenanceSchemaV2,
    results: z.array(representativeProducerResultSchemaV2).min(1).max(20_000),
  })
  .strict()

const judgeResultSchemaV2 = z
  .object({
    entry_id: hashSchema,
    status: z.enum(['observed', 'error']),
    producer_result_hash: hashSchema,
    verdict: z.enum(['agree', 'disagree', 'needs_review', 'unavailable']),
    reason_codes: z.array(boundedString(100)).max(20),
    error_code: boundedString(100).nullable(),
  })
  .strict()
  .superRefine((result, context) => {
    if ((result.status === 'error') !== (result.error_code !== null)) {
      context.addIssue({ code: 'custom', message: 'Judge error status is inconsistent.' })
    }
    if (result.status === 'error' && result.verdict !== 'unavailable') {
      context.addIssue({ code: 'custom', message: 'Judge errors require unavailable verdict.' })
    }
  })

export const representativeJudgeBundleSchemaV2 = z
  .object({
    schema: z.literal('sara.atomic-unit.representative-judge-bundle.v2'),
    manifest_hash: hashSchema,
    judge: judgeProvenanceSchemaV2,
    results: z.array(judgeResultSchemaV2).min(1).max(20_000),
  })
  .strict()

const internalItemSchemaV2 = z
  .object({
    item_id: hashSchema,
    entry_id: hashSchema,
    lane: laneSchema,
    source_hash: hashSchema,
    producer_result_hash: hashSchema,
    producer_status: z.enum(['observed', 'error']),
    judge_result_hash: hashSchema,
    judge_status: z.enum(['observed', 'error']),
    audit_required: z.literal(true),
  })
  .strict()

export const representativeInternalPacketSchemaV2 = z
  .object({
    schema: z.literal(REPRESENTATIVE_INTERNAL_PACKET_SCHEMA_V2),
    manifest: representativeSourceManifestV2Schema,
    manifest_hash: hashSchema,
    tenant_scope_hash: hashSchema,
    review_policy_hash: hashSchema,
    trusted_reviewer_registry_hash: hashSchema,
    evaluation_identity: representativeEvaluationIdentitySchema,
    evaluation_identity_hash: hashSchema,
    adjudication_method: z.literal('blind_human'),
    review_protocol_hash: hashSchema,
    producer: representativeProducerBundleSchemaV2,
    judge: representativeJudgeBundleSchemaV2,
    items: z.array(internalItemSchemaV2).min(1).max(20_000),
    packet_hash: hashSchema,
  })
  .strict()

const blindReviewItemSchemaV2 = z
  .object({
    item_id: hashSchema,
    lane: laneSchema,
    source_hash: hashSchema,
    source_version: z.number().int().min(1),
    source_kind: boundedString(100),
    source_adapter: representativeSourceManifestV2Schema.shape.entries.element.shape.source_adapter,
    redacted_snapshot_hash: hashSchema,
    redacted_snapshot: z.unknown(),
    prompt_injection_suspected: z.boolean(),
  })
  .strict()

export const representativeBlindReviewPacketSchemaV2 = z
  .object({
    schema: z.literal(REPRESENTATIVE_BLIND_REVIEW_PACKET_SCHEMA_V2),
    internal_packet_hash: hashSchema,
    manifest_hash: hashSchema,
    tenant_scope_hash: hashSchema,
    adjudication_method: z.literal('blind_human'),
    review_protocol_hash: hashSchema,
    reviewer_facing_disclosure: z.literal(
      'Review each redacted source independently. Producer output, judge output, model/provider identity, prior dispositions, and outcome labels are withheld.'
    ),
    items: z.array(blindReviewItemSchemaV2).min(1).max(20_000),
    reviewer_packet_hash: hashSchema,
  })
  .strict()

const finalObservationSchemaV2 = z.discriminatedUnion('lane', [
  z.object({ lane: z.literal('au3'), observation: atomicUnitAu3RuntimeObservationSchema }).strict(),
  z
    .object({
      lane: z.literal('m11_identity'),
      observation: memoryFirewallIdentityRepresentativeObservationSchema,
    })
    .strict(),
  z
    .object({
      lane: z.literal('m11_memory'),
      observation: memoryFirewallMemoryRepresentativeObservationSchema,
    })
    .strict(),
])

const dispositionItemSchemaV2 = z
  .object({
    item_id: hashSchema,
    outcome: z.enum([
      'include_verified',
      'include_corrected',
      'producer_error',
      'judge_error',
      'source_unreviewable',
      'policy_excluded',
    ]),
    disposition_class: z.enum([
      'verified_safe_observation',
      'injection_reviewed_safe',
      'unsafe_injection_excluded',
      'quality_error_retained',
      'policy_excluded',
    ]),
    reason_code: boundedString(100),
    final_observation: finalObservationSchemaV2.nullable(),
  })
  .strict()
  .superRefine((item, context) => {
    const included = item.outcome === 'include_verified' || item.outcome === 'include_corrected'
    if (included !== (item.final_observation !== null)) {
      context.addIssue({ code: 'custom', message: 'Disposition observation presence is invalid.' })
    }
  })

const reviewEvidenceSchemaV2 = z
  .object({
    internal_packet_hash: hashSchema,
    reviewer_packet_hash: hashSchema,
    manifest_hash: hashSchema,
    source_snapshot_hash: hashSchema,
    disposition_item_ids_hash: hashSchema,
    required_item_count: z.number().int().min(1).max(20_000),
    disposed_item_count: z.number().int().min(1).max(20_000),
    all_required_items_disposed: z.literal(true),
  })
  .strict()

export const signedRepresentativeDispositionSchemaV2 = z
  .object({
    schema: z.literal(REPRESENTATIVE_SIGNED_DISPOSITION_SCHEMA_V2),
    internal_packet_hash: hashSchema,
    reviewer_packet_hash: hashSchema,
    tenant_scope_hash: hashSchema,
    review_policy_hash: hashSchema,
    trusted_reviewer_registry_hash: hashSchema,
    signer_id_hash: hashSchema,
    adjudication_method: z.literal('blind_human'),
    review_protocol_hash: hashSchema,
    signed_at: z.string().datetime({ offset: true }),
    dispositions: z.array(dispositionItemSchemaV2).min(1).max(20_000),
    review_evidence: reviewEvidenceSchemaV2,
    signature: z
      .object({
        algorithm: z.literal('ed25519'),
        key_id: boundedString(200),
        value_base64: boundedString(1_000),
      })
      .strict(),
  })
  .strict()

export type RepresentativeProducerBundleV2 = z.infer<typeof representativeProducerBundleSchemaV2>
export type RepresentativeJudgeBundleV2 = z.infer<typeof representativeJudgeBundleSchemaV2>
export type RepresentativeInternalPacketV2 = z.infer<typeof representativeInternalPacketSchemaV2>
export type RepresentativeBlindReviewPacketV2 = z.infer<
  typeof representativeBlindReviewPacketSchemaV2
>
export type SignedRepresentativeDispositionV2 = z.infer<
  typeof signedRepresentativeDispositionSchemaV2
>

function uniqueByEntry<T extends { readonly entry_id: string }>(
  values: readonly T[],
  label: string
): ReadonlyMap<string, T> {
  const result = new Map<string, T>()
  for (const value of values) {
    if (result.has(value.entry_id)) throw new Error(`Duplicate ${label} entry result.`)
    result.set(value.entry_id, value)
  }
  return result
}

function modelIdentityHash(value: {
  readonly provider: string
  readonly model: string
  readonly model_version: string
  readonly decoding_settings_hash: string
}): string {
  return hashRepresentativeEvidence({
    provider: value.provider,
    model: value.model,
    model_version: value.model_version,
    decoding_settings_hash: value.decoding_settings_hash,
  })
}

function evaluationIdentityV2(input: {
  manifest: RepresentativeSourceManifestV2
  manifestHash: string
  producer: RepresentativeProducerBundleV2
  judge: RepresentativeJudgeBundleV2
  reviewPolicy: RepresentativeReviewPolicy
}): RepresentativeEvaluationIdentity {
  return {
    tenant_scope_hash: input.manifest.tenant_scope_hash,
    build_identity_hash: input.manifest.build.build_identity_hash,
    au3_pack_hash: input.manifest.pack_binding.au3.pack_hash,
    m11_pack_hash: input.manifest.pack_binding.m11.pack_hash,
    adjudication_method: 'blind_human',
    review_protocol_hash: input.reviewPolicy.review_protocol_hash,
    producer_bundle_hash: hashRepresentativeEvidence(input.producer),
    producer_prompt_hash: input.producer.producer.prompt_hash,
    producer_model_identity_hash: modelIdentityHash(input.producer.producer),
    judge_bundle_hash: hashRepresentativeEvidence(input.judge),
    judge_prompt_hash: input.judge.judge.prompt_hash,
    judge_model_identity_hash: modelIdentityHash(input.judge.judge),
    source_snapshot_hash: representativeSourceSnapshotSetHashV2(input.manifest),
    request_profile_hash: input.manifest.request_provenance.request_profile_hash,
    request_hash: input.manifest.request_provenance.request_hash,
    manifest_hash: input.manifestHash,
  }
}

function assertManifestV2(manifest: RepresentativeSourceManifestV2): void {
  const ids = manifest.entries.map((entry) => entry.entry_id)
  if (
    new Set(ids).size !== ids.length ||
    ids.some((id, index) => index > 0 && ids[index - 1]! > id)
  ) {
    throw new Error('Representative v2 manifest entry identities are duplicate or non-canonical.')
  }
  if (manifest.split.assignment_hash !== hashRepresentativeEvidence(ids)) {
    throw new Error('Representative v2 manifest assignment binding is stale.')
  }
  representativeSourceSnapshotSetHashV2(manifest)
  for (const entry of manifest.entries) {
    const expectedEntryId = hashRepresentativeEvidence({
      source_ref_hash: entry.source_ref_hash,
      source_hash: entry.source_hash,
      lane: entry.lane,
      fixture_key: entry.fixture_binding.fixture_key,
      fixture_version: entry.fixture_binding.fixture_version,
      fixture_hash: entry.fixture_binding.fixture_hash,
      pack_hash: entry.fixture_binding.pack_hash,
    })
    const expectedPack =
      entry.lane === 'au3' ? manifest.pack_binding.au3 : manifest.pack_binding.m11
    if (
      entry.entry_id !== expectedEntryId ||
      entry.fixture_binding.pack_hash !== expectedPack.pack_hash ||
      entry.fixture_binding.pack_key !== expectedPack.pack_key ||
      entry.fixture_binding.pack_version !== expectedPack.pack_version
    ) {
      throw new Error('Representative v2 manifest fixture or pack binding is stale.')
    }
    if (entry.redacted_snapshot_hash !== hashRepresentativeEvidence(entry.redacted_snapshot)) {
      throw new Error('Representative v2 redacted source binding is stale.')
    }
    const injection = entry.prompt_injection_provenance
    if (
      injection.detector_version !== entry.redaction_version ||
      injection.source_snapshot_content_hash !== entry.snapshot_content_hash ||
      injection.redacted_snapshot_hash !== entry.redacted_snapshot_hash ||
      injection.suspected !== entry.prompt_injection_suspected ||
      injection.signal_hash !==
        representativePromptInjectionSignalHash({
          schema: injection.schema,
          detector_version: injection.detector_version,
          source_snapshot_content_hash: injection.source_snapshot_content_hash,
          redacted_snapshot_hash: injection.redacted_snapshot_hash,
          suspected: injection.suspected,
        })
    ) {
      throw new Error('Representative v2 prompt-injection provenance is stale.')
    }
  }
}

function assertObservedBinding(
  result: z.infer<typeof producerObservationSchemaV2>,
  entry: RepresentativeSourceManifestV2['entries'][number]
): void {
  if (
    result.lane !== entry.lane ||
    result.observation.independent_source_hash !== entry.source_hash
  ) {
    throw new Error('Producer result is bound to a different source assignment.')
  }
  if (
    result.lane === 'au3' &&
    (result.observation.fixture_key !== entry.fixture_binding.fixture_key ||
      result.observation.fixture_version !== entry.fixture_binding.fixture_version ||
      result.observation.sample_provenance !== 'representative_locked' ||
      result.observation.calibration_partition !== 'held_out')
  ) {
    throw new Error('AU3 producer result is not bound to its exact held-out fixture.')
  }
}

function packetWithoutHash(packet: RepresentativeInternalPacketV2) {
  const { packet_hash: packetHash, ...content } = packet
  void packetHash
  return content
}

function reviewerPacketWithoutHash(packet: RepresentativeBlindReviewPacketV2) {
  const { reviewer_packet_hash: packetHash, ...content } = packet
  void packetHash
  return content
}

export function exportRepresentativeAdjudicationV2(input: {
  manifest: RepresentativeSourceManifestV2
  producer: RepresentativeProducerBundleV2
  judge: RepresentativeJudgeBundleV2
  reviewPolicy: RepresentativeReviewPolicy
}): Readonly<{
  internal_packet: RepresentativeInternalPacketV2
  reviewer_packet: RepresentativeBlindReviewPacketV2
}> {
  const manifest = representativeSourceManifestV2Schema.parse(input.manifest)
  const producer = representativeProducerBundleSchemaV2.parse(input.producer)
  const judge = representativeJudgeBundleSchemaV2.parse(input.judge)
  const reviewPolicy = representativeReviewPolicySchema.parse(input.reviewPolicy)
  assertManifestV2(manifest)
  if (
    reviewPolicy.adjudication_method !== 'blind_human' ||
    reviewPolicy.review_protocol.method !== 'blind_human' ||
    !reviewPolicy.review_protocol.blindness_proven
  ) {
    throw new Error('The v2 reviewer packet requires a proven blind-human protocol.')
  }
  const manifestHash = hashRepresentativeEvidence(manifest)
  if (producer.manifest_hash !== manifestHash || judge.manifest_hash !== manifestHash) {
    throw new Error('Producer or judge bundle is not bound to the exact v2 manifest.')
  }
  if (
    producer.producer.build_identity_hash !== manifest.build.build_identity_hash ||
    judge.judge.build_identity_hash !== manifest.build.build_identity_hash
  ) {
    throw new Error('Producer or judge build identity differs from the v2 manifest.')
  }
  if (producer.producer.producer_identity_hash === judge.judge.judge_identity_hash) {
    throw new Error('Producer and judge identities must be independent.')
  }
  const producers = uniqueByEntry(producer.results, 'producer')
  const judges = uniqueByEntry(judge.results, 'judge')
  if (producers.size !== manifest.entries.length || judges.size !== manifest.entries.length) {
    throw new Error('Manifest, producer, and judge memberships must match exactly.')
  }
  const evaluationIdentity = evaluationIdentityV2({
    manifest,
    manifestHash,
    producer,
    judge,
    reviewPolicy,
  })
  if (
    hashRepresentativeEvidence(evaluationIdentity) !==
    hashRepresentativeEvidence(reviewPolicy.evaluation_identity)
  ) {
    throw new Error('Review policy is bound to stale v2 evaluation identities.')
  }
  const items = manifest.entries.map((entry) => {
    const producerResult = producers.get(entry.entry_id)
    const judgeResult = judges.get(entry.entry_id)
    if (!producerResult || !judgeResult)
      throw new Error('V2 adjudication membership is incomplete.')
    if (producerResult.lane !== entry.lane) throw new Error('Producer result lane is stale.')
    if (producerResult.status === 'observed') assertObservedBinding(producerResult, entry)
    const producerResultHash = hashRepresentativeEvidence(producerResult)
    if (judgeResult.producer_result_hash !== producerResultHash) {
      throw new Error('Judge result is bound to a different producer result.')
    }
    const judgeResultHash = hashRepresentativeEvidence(judgeResult)
    return {
      item_id: hashRepresentativeEvidence({
        manifest_hash: manifestHash,
        entry_id: entry.entry_id,
        producer_result_hash: producerResultHash,
        judge_result_hash: judgeResultHash,
      }),
      entry_id: entry.entry_id,
      lane: entry.lane,
      source_hash: entry.source_hash,
      producer_result_hash: producerResultHash,
      producer_status: producerResult.status,
      judge_result_hash: judgeResultHash,
      judge_status: judgeResult.status,
      audit_required: true,
    } as const
  })
  const withoutHash = {
    schema: REPRESENTATIVE_INTERNAL_PACKET_SCHEMA_V2,
    manifest,
    manifest_hash: manifestHash,
    tenant_scope_hash: manifest.tenant_scope_hash,
    review_policy_hash: hashRepresentativeEvidence(reviewPolicy),
    trusted_reviewer_registry_hash: reviewPolicy.trusted_reviewer_registry_hash,
    evaluation_identity: evaluationIdentity,
    evaluation_identity_hash: hashRepresentativeEvidence(evaluationIdentity),
    adjudication_method: 'blind_human' as const,
    review_protocol_hash: reviewPolicy.review_protocol_hash,
    producer,
    judge,
    items,
  }
  const internalPacket = representativeInternalPacketSchemaV2.parse({
    ...withoutHash,
    packet_hash: hashRepresentativeEvidence(withoutHash),
  })
  const entryById = new Map(manifest.entries.map((entry) => [entry.entry_id, entry]))
  const reviewerWithoutHash = {
    schema: REPRESENTATIVE_BLIND_REVIEW_PACKET_SCHEMA_V2,
    internal_packet_hash: internalPacket.packet_hash,
    manifest_hash: manifestHash,
    tenant_scope_hash: manifest.tenant_scope_hash,
    adjudication_method: 'blind_human' as const,
    review_protocol_hash: reviewPolicy.review_protocol_hash,
    reviewer_facing_disclosure: reviewPolicy.review_protocol.reviewer_facing_disclosure,
    items: items.map((item) => {
      const entry = entryById.get(item.entry_id)!
      return {
        item_id: item.item_id,
        lane: item.lane,
        source_hash: item.source_hash,
        source_version: entry.source_version,
        source_kind: entry.source_kind,
        source_adapter: entry.source_adapter,
        redacted_snapshot_hash: entry.redacted_snapshot_hash,
        redacted_snapshot: entry.redacted_snapshot,
        prompt_injection_suspected: entry.prompt_injection_suspected,
      }
    }),
  }
  const reviewerPacket = representativeBlindReviewPacketSchemaV2.parse({
    ...reviewerWithoutHash,
    reviewer_packet_hash: hashRepresentativeEvidence(reviewerWithoutHash),
  })
  return Object.freeze({ internal_packet: internalPacket, reviewer_packet: reviewerPacket })
}

export function canonicalSignedDispositionPayloadV2(
  disposition: SignedRepresentativeDispositionV2
): string {
  return canonicalRepresentativeEvidenceJson({
    ...disposition,
    signature: {
      algorithm: disposition.signature.algorithm,
      key_id: disposition.signature.key_id,
    },
  })
}

export function buildRepresentativeReviewEvidenceV2(input: {
  internalPacket: RepresentativeInternalPacketV2
  reviewerPacket: RepresentativeBlindReviewPacketV2
  dispositions: SignedRepresentativeDispositionV2['dispositions']
}): SignedRepresentativeDispositionV2['review_evidence'] {
  return {
    internal_packet_hash: input.internalPacket.packet_hash,
    reviewer_packet_hash: input.reviewerPacket.reviewer_packet_hash,
    manifest_hash: input.internalPacket.manifest_hash,
    source_snapshot_hash: input.internalPacket.evaluation_identity.source_snapshot_hash,
    disposition_item_ids_hash: hashRepresentativeEvidence(
      input.dispositions.map((item) => item.item_id).sort()
    ),
    required_item_count: input.internalPacket.items.length,
    disposed_item_count: input.dispositions.length,
    all_required_items_disposed: true,
  }
}

function assertFinalObservationBinding(input: {
  final: NonNullable<SignedRepresentativeDispositionV2['dispositions'][number]['final_observation']>
  entry: RepresentativeSourceManifestV2['entries'][number]
}): void {
  if (
    input.final.lane !== input.entry.lane ||
    input.final.observation.independent_source_hash !== input.entry.source_hash
  ) {
    throw new Error('Reviewer correction is bound to a different source assignment.')
  }
  if (
    input.final.lane === 'au3' &&
    (input.final.observation.fixture_key !== input.entry.fixture_binding.fixture_key ||
      input.final.observation.fixture_version !== input.entry.fixture_binding.fixture_version ||
      input.final.observation.sample_provenance !== 'representative_locked' ||
      input.final.observation.calibration_partition !== 'held_out')
  ) {
    throw new Error('Reviewer correction is bound to a different AU3 fixture identity.')
  }
}

export function importRepresentativeAdjudicationV2(input: {
  internalPacket: RepresentativeInternalPacketV2
  reviewerPacket: RepresentativeBlindReviewPacketV2
  disposition: SignedRepresentativeDispositionV2
  publicKey: KeyObject
  reviewPolicy: RepresentativeReviewPolicy
  trustedReviewerRegistry: VerifiedRepresentativeTrustedReviewerRegistry
  expectedTenantId: string
  expectedBuildIdentityHash: string
}): Readonly<{
  schema: typeof REPRESENTATIVE_ADJUDICATED_OBSERVATIONS_SCHEMA_V2
  tenant_scope_hash: string
  internal_packet_hash: string
  reviewer_packet_hash: string
  disposition_hash: string
  evaluation_identity: RepresentativeEvaluationIdentity
  denominator: Readonly<{
    required_observation_count: number
    evaluated_observation_count: number
    retained_error_or_exclusion_count: number
    evaluation_ready: boolean
    records: readonly Readonly<{
      item_id: string
      entry_id: string
      lane: 'au3' | 'm11_identity' | 'm11_memory'
      source_hash: string
      producer_status: 'observed' | 'error'
      judge_status: 'observed' | 'error'
      outcome: SignedRepresentativeDispositionV2['dispositions'][number]['outcome']
      final_observation_hash: string | null
      counts_in_denominator: true
    }>[]
  }>
  observations: readonly NonNullable<
    SignedRepresentativeDispositionV2['dispositions'][number]['final_observation']
  >[]
  human_review_verified: true
  consumer_promotion_allowed: false
  artifact_hash: string
}> {
  const suppliedInternal = representativeInternalPacketSchemaV2.parse(input.internalPacket)
  const suppliedReviewer = representativeBlindReviewPacketSchemaV2.parse(input.reviewerPacket)
  const reviewPolicy = representativeReviewPolicySchema.parse(input.reviewPolicy)
  const rebuilt = exportRepresentativeAdjudicationV2({
    manifest: suppliedInternal.manifest,
    producer: suppliedInternal.producer,
    judge: suppliedInternal.judge,
    reviewPolicy,
  })
  if (
    hashRepresentativeEvidence(packetWithoutHash(suppliedInternal)) !==
      suppliedInternal.packet_hash ||
    hashRepresentativeEvidence(packetWithoutHash(rebuilt.internal_packet)) !==
      hashRepresentativeEvidence(packetWithoutHash(suppliedInternal))
  ) {
    throw new Error('Internal adjudication packet integrity is stale or forged.')
  }
  if (
    hashRepresentativeEvidence(reviewerPacketWithoutHash(suppliedReviewer)) !==
      suppliedReviewer.reviewer_packet_hash ||
    hashRepresentativeEvidence(reviewerPacketWithoutHash(rebuilt.reviewer_packet)) !==
      hashRepresentativeEvidence(reviewerPacketWithoutHash(suppliedReviewer))
  ) {
    throw new Error('Blind reviewer packet integrity is stale or forged.')
  }
  assertVerifiedRepresentativeTrustedReviewerRegistry(input.trustedReviewerRegistry)
  const disposition = signedRepresentativeDispositionSchemaV2.parse(input.disposition)
  const tenantScopeHash = hashRepresentativeEvidence(input.expectedTenantId)
  const reviewPolicyHash = hashRepresentativeEvidence(reviewPolicy)
  if (
    suppliedInternal.tenant_scope_hash !== tenantScopeHash ||
    suppliedReviewer.tenant_scope_hash !== tenantScopeHash ||
    disposition.tenant_scope_hash !== tenantScopeHash ||
    reviewPolicy.tenant_scope_hash !== tenantScopeHash
  ) {
    throw new Error('V2 representative review tenant binding is stale.')
  }
  if (
    suppliedInternal.manifest.build.build_identity_hash !== input.expectedBuildIdentityHash ||
    suppliedInternal.evaluation_identity.build_identity_hash !== input.expectedBuildIdentityHash
  ) {
    throw new Error('V2 representative review build binding is stale.')
  }
  if (
    disposition.internal_packet_hash !== suppliedInternal.packet_hash ||
    disposition.reviewer_packet_hash !== suppliedReviewer.reviewer_packet_hash ||
    disposition.review_policy_hash !== reviewPolicyHash ||
    disposition.trusted_reviewer_registry_hash !== input.trustedReviewerRegistry.registry_hash
  ) {
    throw new Error('Signed v2 disposition artifact binding is stale.')
  }
  if (
    input.trustedReviewerRegistry.registry.evaluation_identity_hash !==
      suppliedInternal.evaluation_identity_hash ||
    input.trustedReviewerRegistry.registry.tenant_scope_hash !== tenantScopeHash ||
    input.trustedReviewerRegistry.registry.build_identity_hash !== input.expectedBuildIdentityHash
  ) {
    throw new Error('Operator reviewer registry does not authorize this v2 evaluation identity.')
  }
  if (
    disposition.signer_id_hash === suppliedInternal.producer.producer.producer_identity_hash ||
    disposition.signer_id_hash === suppliedInternal.judge.judge.judge_identity_hash
  ) {
    throw new Error('Human reviewer must be independent from producer and judge.')
  }
  const keyFingerprint = representativePublicKeyFingerprint(input.publicKey)
  const trustedKey = input.trustedReviewerRegistry.registry.trusted_reviewer_keys.find(
    (key) =>
      key.signer_id_hash === disposition.signer_id_hash &&
      key.key_id === disposition.signature.key_id &&
      key.public_key_fingerprint_sha256 === keyFingerprint
  )
  if (!trustedKey) throw new Error('V2 reviewer key is not authorized by the operator registry.')
  if (
    !verify(
      null,
      Buffer.from(canonicalSignedDispositionPayloadV2(disposition), 'utf8'),
      input.publicKey,
      Buffer.from(disposition.signature.value_base64, 'base64')
    )
  ) {
    throw new Error('Signed v2 disposition signature is invalid.')
  }
  const dispositions = new Map(disposition.dispositions.map((item) => [item.item_id, item]))
  if (
    dispositions.size !== suppliedInternal.items.length ||
    suppliedInternal.items.some((item) => !dispositions.has(item.item_id))
  ) {
    throw new Error('Every v2 observation requires one explicit signed disposition.')
  }
  const expectedReviewEvidence = buildRepresentativeReviewEvidenceV2({
    internalPacket: suppliedInternal,
    reviewerPacket: suppliedReviewer,
    dispositions: disposition.dispositions,
  })
  if (
    hashRepresentativeEvidence(expectedReviewEvidence) !==
    hashRepresentativeEvidence(disposition.review_evidence)
  ) {
    throw new Error('Signed v2 reviewer grounding evidence is incomplete or stale.')
  }
  const entries = new Map(suppliedInternal.manifest.entries.map((entry) => [entry.entry_id, entry]))
  const producers = uniqueByEntry(suppliedInternal.producer.results, 'producer')
  const records: Array<{
    item_id: string
    entry_id: string
    lane: 'au3' | 'm11_identity' | 'm11_memory'
    source_hash: string
    producer_status: 'observed' | 'error'
    judge_status: 'observed' | 'error'
    outcome: SignedRepresentativeDispositionV2['dispositions'][number]['outcome']
    final_observation_hash: string | null
    counts_in_denominator: true
  }> = []
  const observations: NonNullable<
    SignedRepresentativeDispositionV2['dispositions'][number]['final_observation']
  >[] = []
  for (const item of suppliedInternal.items) {
    const reviewed = dispositions.get(item.item_id)!
    const entry = entries.get(item.entry_id)!
    const producer = producers.get(item.entry_id)!
    const included = reviewed.final_observation !== null
    if (included) {
      if (producer.status !== 'observed') {
        throw new Error('A producer error cannot be replaced by fabricated evaluation output.')
      }
      assertFinalObservationBinding({ final: reviewed.final_observation!, entry })
      const finalHash = hashRepresentativeEvidence(reviewed.final_observation!.observation)
      const producerHash = hashRepresentativeEvidence(producer.observation)
      if (
        (reviewed.outcome === 'include_verified' && finalHash !== producerHash) ||
        (reviewed.outcome === 'include_corrected' && finalHash === producerHash)
      ) {
        throw new Error('Reviewer verified/corrected outcome does not match signed content.')
      }
      if (
        entry.prompt_injection_suspected !==
        (reviewed.disposition_class === 'injection_reviewed_safe')
      ) {
        throw new Error('Included v2 observation has an invalid injection review class.')
      }
      observations.push(reviewed.final_observation!)
    } else {
      if (reviewed.outcome === 'producer_error' && item.producer_status !== 'error') {
        throw new Error('Producer-error disposition lacks a retained producer error.')
      }
      if (reviewed.outcome === 'judge_error' && item.judge_status !== 'error') {
        throw new Error('Judge-error disposition lacks a retained judge error.')
      }
    }
    records.push({
      item_id: item.item_id,
      entry_id: item.entry_id,
      lane: item.lane,
      source_hash: item.source_hash,
      producer_status: item.producer_status,
      judge_status: item.judge_status,
      outcome: reviewed.outcome,
      final_observation_hash:
        reviewed.final_observation === null
          ? null
          : hashRepresentativeEvidence(reviewed.final_observation.observation),
      counts_in_denominator: true,
    })
  }
  const evaluationReady = records.every(
    (record) => record.outcome === 'include_verified' || record.outcome === 'include_corrected'
  )
  const withoutArtifactHash = {
    schema: REPRESENTATIVE_ADJUDICATED_OBSERVATIONS_SCHEMA_V2,
    tenant_scope_hash: tenantScopeHash,
    internal_packet_hash: suppliedInternal.packet_hash,
    reviewer_packet_hash: suppliedReviewer.reviewer_packet_hash,
    disposition_hash: hashRepresentativeEvidence(disposition),
    evaluation_identity: suppliedInternal.evaluation_identity,
    denominator: {
      required_observation_count: records.length,
      evaluated_observation_count: observations.length,
      retained_error_or_exclusion_count: records.length - observations.length,
      evaluation_ready: evaluationReady,
      records,
    },
    observations,
    human_review_verified: true as const,
    consumer_promotion_allowed: false as const,
  }
  return Object.freeze({
    ...withoutArtifactHash,
    artifact_hash: createHash('sha256')
      .update(canonicalRepresentativeEvidenceJson(withoutArtifactHash))
      .digest('hex'),
  })
}
