import { z } from 'zod'

import {
  memoryFirewallIdentityRepresentativeObservationSchema,
  memoryFirewallMemoryRepresentativeObservationSchema,
} from '../../memory/representative/MemoryFirewallRepresentativeEvaluation'
import { atomicUnitAu3RuntimeObservationSchema } from './AtomicUnitAu3ObservationContracts'
import {
  canonicalRepresentativeEvidenceJson,
  hashRepresentativeEvidence,
  representativeAdjudicationMethodSchema,
  representativeAdjudicationProtocolSchema,
  representativeSourceManifestSchema,
} from './RepresentativeEvidenceContracts'

export {
  representativeAdjudicationMethodSchema,
  representativeAdjudicationProtocolSchema,
} from './RepresentativeEvidenceContracts'
export type {
  RepresentativeAdjudicationMethod,
  RepresentativeAdjudicationProtocol,
} from './RepresentativeEvidenceContracts'

export const REPRESENTATIVE_ADJUDICATION_PACKET_SCHEMA =
  'sara.atomic-unit.representative-adjudication-packet.v1' as const
export const REPRESENTATIVE_REVIEW_POLICY_SCHEMA =
  'sara.atomic-unit.representative-review-policy.v1' as const
export const REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_SCHEMA =
  'sara.atomic-unit.trusted-reviewer-registry.v1' as const

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)

export const representativeEvaluationIdentitySchema = z
  .object({
    tenant_scope_hash: hashSchema,
    build_identity_hash: hashSchema,
    au3_pack_hash: hashSchema,
    m11_pack_hash: hashSchema,
    adjudication_method: representativeAdjudicationMethodSchema,
    review_protocol_hash: hashSchema,
    producer_bundle_hash: hashSchema,
    producer_prompt_hash: hashSchema,
    producer_model_identity_hash: hashSchema,
    judge_bundle_hash: hashSchema,
    judge_prompt_hash: hashSchema,
    judge_model_identity_hash: hashSchema,
    source_snapshot_hash: hashSchema,
    request_profile_hash: hashSchema,
    request_hash: hashSchema,
    manifest_hash: hashSchema,
  })
  .strict()

export type RepresentativeEvaluationIdentity = z.infer<
  typeof representativeEvaluationIdentitySchema
>

export const trustedReviewerKeySchema = z
  .object({
    signer_id_hash: hashSchema,
    key_id: boundedString(200),
    public_key_fingerprint_sha256: hashSchema,
  })
  .strict()

export const representativeReviewPolicySchema = z
  .object({
    schema: z.literal(REPRESENTATIVE_REVIEW_POLICY_SCHEMA),
    policy_id: boundedString(200),
    policy_version: boundedString(100),
    tenant_scope_hash: hashSchema,
    audit_seed_hash: hashSchema,
    random_audit_sample_size: z.number().int().min(1).max(20_000),
    trusted_reviewer_registry_hash: hashSchema,
    adjudication_method: representativeAdjudicationMethodSchema,
    review_protocol_hash: hashSchema,
    review_protocol: representativeAdjudicationProtocolSchema,
    evaluation_identity: representativeEvaluationIdentitySchema,
  })
  .strict()
  .superRefine((policy, context) => {
    if (policy.evaluation_identity.tenant_scope_hash !== policy.tenant_scope_hash) {
      context.addIssue({ code: 'custom', message: 'Review policy tenant bindings differ.' })
    }
    const protocolHash = hashRepresentativeEvidence(policy.review_protocol)
    if (policy.adjudication_method !== policy.review_protocol.method) {
      context.addIssue({
        code: 'custom',
        message: 'Review policy method differs from its protocol.',
      })
    }
    if (policy.review_protocol_hash !== protocolHash) {
      context.addIssue({ code: 'custom', message: 'Review policy protocol hash is stale.' })
    }
    if (
      policy.evaluation_identity.adjudication_method !== policy.adjudication_method ||
      policy.evaluation_identity.review_protocol_hash !== protocolHash
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Review policy evaluation identity is not bound to its adjudication protocol.',
      })
    }
  })

export type RepresentativeReviewPolicy = z.infer<typeof representativeReviewPolicySchema>

export const representativeTrustedReviewerRegistrySchema = z
  .object({
    schema: z.literal(REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_SCHEMA),
    registry_id: boundedString(200),
    registry_version: boundedString(100),
    tenant_scope_hash: hashSchema,
    build_identity_hash: hashSchema,
    evaluation_identity_hash: hashSchema,
    adjudication_method: representativeAdjudicationMethodSchema,
    review_protocol_hash: hashSchema,
    trusted_reviewer_keys: z.array(trustedReviewerKeySchema).min(1).max(100),
  })
  .strict()
  .superRefine((registry, context) => {
    const identities = registry.trusted_reviewer_keys.map(
      (key) => `${key.signer_id_hash}\u001f${key.key_id}`
    )
    if (new Set(identities).size !== identities.length) {
      context.addIssue({
        code: 'custom',
        message: 'Trusted reviewer key identities must be unique.',
      })
    }
  })

export type RepresentativeTrustedReviewerRegistry = z.infer<
  typeof representativeTrustedReviewerRegistrySchema
>

const producerProvenanceSchema = z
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

const judgeProvenanceSchema = z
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

export const representativeProducerOutputSchema = z.discriminatedUnion('lane', [
  z
    .object({
      lane: z.literal('au3'),
      entry_id: hashSchema,
      observation: atomicUnitAu3RuntimeObservationSchema,
    })
    .strict(),
  z
    .object({
      lane: z.literal('m11_identity'),
      entry_id: hashSchema,
      observation: memoryFirewallIdentityRepresentativeObservationSchema,
    })
    .strict(),
  z
    .object({
      lane: z.literal('m11_memory'),
      entry_id: hashSchema,
      observation: memoryFirewallMemoryRepresentativeObservationSchema,
    })
    .strict(),
])

export const representativeProducerBundleSchema = z
  .object({
    schema: z.literal('sara.atomic-unit.representative-producer-bundle.v1'),
    manifest_hash: hashSchema,
    producer: producerProvenanceSchema,
    outputs: z.array(representativeProducerOutputSchema).max(20_000),
  })
  .strict()

export type RepresentativeProducerBundle = z.infer<typeof representativeProducerBundleSchema>
export type RepresentativeProducerOutput = z.infer<typeof representativeProducerOutputSchema>

const judgeOutputSchema = z
  .object({
    entry_id: hashSchema,
    truth_hash: hashSchema,
    producer_observation_hash: hashSchema.nullable(),
    verdict: z.enum(['agree', 'disagree', 'needs_review']),
    reason_codes: z.array(boundedString(100)).max(20),
  })
  .strict()

export const representativeJudgeBundleSchema = z
  .object({
    schema: z.literal('sara.atomic-unit.representative-judge-bundle.v1'),
    manifest_hash: hashSchema,
    judge: judgeProvenanceSchema,
    outputs: z.array(judgeOutputSchema).max(20_000),
  })
  .strict()

export type RepresentativeJudgeBundle = z.infer<typeof representativeJudgeBundleSchema>

const packetItemSchema = z
  .object({
    item_id: hashSchema,
    entry_id: hashSchema,
    lane: z.enum(['au3', 'm11_identity', 'm11_memory']),
    source_hash: hashSchema,
    source_truth_hash: hashSchema,
    producer_observation_hash: hashSchema.nullable(),
    judge_output_hash: hashSchema.nullable(),
    judge_verdict: z.enum(['agree', 'disagree', 'needs_review', 'missing']),
    disagreement: z.boolean(),
    ambiguous: z.boolean(),
    critical: z.boolean(),
    high_stakes: z.boolean(),
    prompt_injection_suspected: z.boolean(),
    audit_required: z.boolean(),
  })
  .strict()

export const representativeAdjudicationPacketSchema = z
  .object({
    schema: z.literal(REPRESENTATIVE_ADJUDICATION_PACKET_SCHEMA),
    manifest: representativeSourceManifestSchema,
    manifest_hash: hashSchema,
    tenant_scope_hash: hashSchema,
    review_policy_hash: hashSchema,
    trusted_reviewer_registry_hash: hashSchema,
    evaluation_identity_hash: hashSchema,
    adjudication_method: representativeAdjudicationMethodSchema,
    review_protocol_hash: hashSchema,
    producer: representativeProducerBundleSchema,
    judge: representativeJudgeBundleSchema,
    audit: z
      .object({
        seed_hash: hashSchema,
        requested_random_sample_size: z.number().int().min(1).max(20_000),
        selected_item_ids: z.array(hashSchema).max(20_000),
      })
      .strict(),
    items: z.array(packetItemSchema).min(1).max(20_000),
    human_review_certified: z.literal(false),
    packet_hash: hashSchema,
  })
  .strict()

export type RepresentativeAdjudicationPacket = z.infer<
  typeof representativeAdjudicationPacketSchema
>

const humanDispositionSchema = z
  .object({
    item_id: hashSchema,
    disposition: z.enum(['include', 'exclude']),
    disposition_class: z.enum([
      'verified_safe_observation',
      'injection_reviewed_safe',
      'unsafe_injection_excluded',
      'quality_excluded',
    ]),
    reason_code: boundedString(100),
    final_observation_hash: hashSchema.nullable(),
  })
  .strict()

export const signedRepresentativeDispositionSchema = z
  .object({
    schema: z.literal('sara.atomic-unit.representative-signed-disposition.v1'),
    packet_hash: hashSchema,
    tenant_scope_hash: hashSchema,
    review_policy_hash: hashSchema,
    trusted_reviewer_registry_hash: hashSchema,
    signer_id_hash: hashSchema,
    adjudication_method: representativeAdjudicationMethodSchema,
    review_protocol_hash: hashSchema,
    signed_at: z.string().datetime({ offset: true }),
    dispositions: z.array(humanDispositionSchema).max(20_000),
    review_evidence: z
      .object({
        manifest_hash: hashSchema,
        producer_bundle_hash: hashSchema,
        judge_bundle_hash: hashSchema,
        source_truth_set_hash: hashSchema,
        selected_item_ids_hash: hashSchema,
        disposition_item_ids_hash: hashSchema,
        required_item_count: z.number().int().min(1).max(20_000),
        audited_item_count: z.number().int().min(1).max(20_000),
        all_required_items_disposed: z.literal(true),
      })
      .strict(),
    signature: z
      .object({
        algorithm: z.literal('ed25519'),
        key_id: boundedString(200),
        value_base64: boundedString(1_000),
      })
      .strict(),
  })
  .strict()

export type SignedRepresentativeDisposition = z.infer<typeof signedRepresentativeDispositionSchema>

export function canonicalSignedDispositionPayload(
  disposition: Omit<SignedRepresentativeDisposition, 'signature'> & {
    readonly signature: SignedRepresentativeDisposition['signature']
  }
): string {
  return canonicalRepresentativeEvidenceJson({
    schema: disposition.schema,
    packet_hash: disposition.packet_hash,
    tenant_scope_hash: disposition.tenant_scope_hash,
    review_policy_hash: disposition.review_policy_hash,
    trusted_reviewer_registry_hash: disposition.trusted_reviewer_registry_hash,
    signer_id_hash: disposition.signer_id_hash,
    adjudication_method: disposition.adjudication_method,
    review_protocol_hash: disposition.review_protocol_hash,
    signed_at: disposition.signed_at,
    dispositions: disposition.dispositions,
    review_evidence: disposition.review_evidence,
    signature: {
      algorithm: disposition.signature.algorithm,
      key_id: disposition.signature.key_id,
    },
  })
}
