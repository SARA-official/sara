import { createHash } from 'node:crypto'

import { z } from 'zod'

export const REPRESENTATIVE_COLLECTION_REQUEST_SCHEMA =
  'sara.atomic-unit.representative-collection-request.v1' as const
export const REPRESENTATIVE_SOURCE_MANIFEST_SCHEMA =
  'sara.atomic-unit.representative-source-manifest.v1' as const
export const REPRESENTATIVE_COLLECTION_REQUEST_SCHEMA_V2 =
  'sara.atomic-unit.representative-collection-request.v2' as const
export const REPRESENTATIVE_SOURCE_MANIFEST_SCHEMA_V2 =
  'sara.atomic-unit.representative-source-manifest.v2' as const
export const REPRESENTATIVE_PROMPT_INJECTION_PROVENANCE_SCHEMA =
  'sara.atomic-unit.prompt-injection-provenance.v1' as const
export const REPRESENTATIVE_REDACTED_REVIEW_SOURCE_SCHEMA_V2 =
  'sara.atomic-unit.redacted-review-source.v2' as const
export const REPRESENTATIVE_REDACTION_POLICY_ID_V2 =
  'representative-privacy-preserving-structure' as const
export const REPRESENTATIVE_REDACTED_SNAPSHOT_MAX_BYTES = 32 * 1024

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const boundedString = (maximum: number) => z.string().trim().min(1).max(maximum)
const laneSchema = z.enum(['au3', 'm11_identity', 'm11_memory'])

export const representativePackBindingSchema = z
  .object({
    au3: z
      .object({
        pack_key: boundedString(200),
        pack_version: boundedString(100),
        pack_hash: hashSchema,
      })
      .strict(),
    m11: z
      .object({
        pack_key: boundedString(200),
        pack_version: boundedString(100),
        pack_hash: hashSchema,
      })
      .strict(),
  })
  .strict()

export type RepresentativePackBinding = z.infer<typeof representativePackBindingSchema>

export const REPRESENTATIVE_ADJUDICATION_PROTOCOL_SCHEMA =
  'sara.atomic-unit.representative-adjudication-protocol.v1' as const
export const REPRESENTATIVE_BLIND_HUMAN_DISCLOSURE =
  'Review each redacted source independently. Producer output, judge output, model/provider identity, prior dispositions, and outcome labels are withheld.' as const
export const REPRESENTATIVE_ASSISTED_HUMAN_AUDIT_DISCLOSURE =
  'Review each redacted source with the approved producer and judge outputs, model/provider identities, prior dispositions, and outcome labels disclosed; audit the assisted decisions against the source.' as const

export const representativeAdjudicationMethodSchema = z.enum([
  'blind_human',
  'approved_model_with_human_audit',
])

export type RepresentativeAdjudicationMethod = z.infer<
  typeof representativeAdjudicationMethodSchema
>

const reviewerIndependenceRequirementsSchema = z
  .object({
    reviewer_independent_from_producer: z.literal(true),
    reviewer_independent_from_judge: z.literal(true),
    operator_trust_anchor_required: z.literal(true),
  })
  .strict()

const blindReviewerVisibilitySchema = z
  .object({
    producer_output: z.literal('withheld'),
    judge_output: z.literal('withheld'),
    model_identity: z.literal('withheld'),
    prior_dispositions: z.literal('withheld'),
    outcome_labels: z.literal('withheld'),
  })
  .strict()

const assistedReviewerVisibilitySchema = z
  .object({
    producer_output: z.literal('disclosed'),
    judge_output: z.literal('disclosed'),
    model_identity: z.literal('disclosed'),
    prior_dispositions: z.literal('disclosed'),
    outcome_labels: z.literal('disclosed'),
  })
  .strict()

const adjudicationProtocolCommon = {
  schema: z.literal(REPRESENTATIVE_ADJUDICATION_PROTOCOL_SCHEMA),
  protocol_id: boundedString(200),
  protocol_version: boundedString(100),
  independence_requirements: reviewerIndependenceRequirementsSchema,
}

export const representativeAdjudicationProtocolSchema = z.discriminatedUnion('method', [
  z
    .object({
      ...adjudicationProtocolCommon,
      method: z.literal('blind_human'),
      reviewer_facing_disclosure: z.literal(REPRESENTATIVE_BLIND_HUMAN_DISCLOSURE),
      reviewer_visibility: blindReviewerVisibilitySchema,
      blindness_proven: z.literal(true),
    })
    .strict(),
  z
    .object({
      ...adjudicationProtocolCommon,
      method: z.literal('approved_model_with_human_audit'),
      reviewer_facing_disclosure: z.literal(REPRESENTATIVE_ASSISTED_HUMAN_AUDIT_DISCLOSURE),
      reviewer_visibility: assistedReviewerVisibilitySchema,
      blindness_proven: z.literal(false),
    })
    .strict(),
])

export type RepresentativeAdjudicationProtocol = z.infer<
  typeof representativeAdjudicationProtocolSchema
>

export const representativePromptInjectionProvenanceSchema = z
  .object({
    schema: z.literal(REPRESENTATIVE_PROMPT_INJECTION_PROVENANCE_SCHEMA),
    detector_version: boundedString(100),
    source_snapshot_content_hash: hashSchema,
    redacted_snapshot_hash: hashSchema,
    suspected: z.boolean(),
    signal_hash: hashSchema,
  })
  .strict()

export type RepresentativePromptInjectionProvenance = z.infer<
  typeof representativePromptInjectionProvenanceSchema
>

export function representativePromptInjectionSignalHash(
  provenance: Omit<RepresentativePromptInjectionProvenance, 'signal_hash'>
): string {
  return hashRepresentativeEvidence(provenance)
}

export const representativeObservationReviewSchema = z
  .object({
    observation_hash: hashSchema,
    item_id: hashSchema,
    source_hash: hashSchema,
    prompt_injection_suspected: z.boolean(),
    inclusion_basis: z.literal('authorized_disposition'),
    disposition_class: z.enum(['verified_safe_observation', 'injection_reviewed_safe']),
  })
  .strict()
  .superRefine((review, context) => {
    if (
      review.prompt_injection_suspected &&
      (review.inclusion_basis !== 'authorized_disposition' ||
        review.disposition_class !== 'injection_reviewed_safe')
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Suspected injection lacks an explicit authorized safe classification.',
      })
    }
  })

export type RepresentativeObservationReview = z.infer<typeof representativeObservationReviewSchema>

const splitSchema = z
  .object({
    split_id: boundedString(200),
    partition: z.literal('held_out'),
    seed: boundedString(300),
    frozen_at: z.string().datetime({ offset: true }),
    used_for_model_or_prompt_selection: z.literal(false),
  })
  .strict()

const buildSchema = z
  .object({
    service_version: boundedString(100),
    build_commit: boundedString(100),
    build_time: z.string().datetime({ offset: true }),
    build_dirty: z.literal(false),
    build_identity_hash: hashSchema,
  })
  .strict()

const requestEntrySchema = z
  .object({
    source_ref_id: boundedString(300),
    expected_source_hash: hashSchema,
    lane: laneSchema,
    fixture_key: boundedString(200),
    fixture_version: boundedString(100),
    critical: z.boolean(),
    high_stakes: z.boolean(),
  })
  .strict()

export const representativeCollectionRequestSchema = z
  .object({
    schema: z.literal(REPRESENTATIVE_COLLECTION_REQUEST_SCHEMA),
    collection_id: boundedString(300),
    tenant_id: boundedString(300),
    user_id: boundedString(300).nullable(),
    captured_at: z.string().datetime({ offset: true }),
    split: splitSchema,
    build: buildSchema,
    request_provenance: z
      .object({
        request_profile_id: boundedString(200),
        request_profile_hash: hashSchema,
        locale: boundedString(40),
      })
      .strict(),
    entries: z.array(requestEntrySchema).min(1).max(20_000),
  })
  .strict()
  .superRefine((request, context) => {
    const assignments = request.entries.map(
      (entry) =>
        `${entry.source_ref_id}\u001f${entry.lane}\u001f${entry.fixture_key}\u001f${entry.fixture_version}`
    )
    if (new Set(assignments).size !== assignments.length) {
      context.addIssue({ code: 'custom', message: 'Collection assignments must be unique.' })
    }
    const sourceHashes = new Map<string, string>()
    for (const entry of request.entries) {
      const current = sourceHashes.get(entry.source_ref_id)
      if (current && current !== entry.expected_source_hash) {
        context.addIssue({
          code: 'custom',
          message: 'One source reference cannot declare multiple expected source hashes.',
        })
      }
      sourceHashes.set(entry.source_ref_id, entry.expected_source_hash)
    }
  })

export type RepresentativeCollectionRequest = z.infer<typeof representativeCollectionRequestSchema>
export type RepresentativeCollectionEntry = RepresentativeCollectionRequest['entries'][number]

const requestEntryV2Schema = requestEntrySchema
  .extend({
    source_ref_id: z.string().uuid(),
    fixture_hash: hashSchema,
  })
  .strict()

export const representativeCollectionRequestV2Schema = z
  .object({
    schema: z.literal(REPRESENTATIVE_COLLECTION_REQUEST_SCHEMA_V2),
    collection_id: boundedString(300),
    tenant_id: z.string().uuid(),
    user_id: z.string().uuid().nullable(),
    captured_at: z.string().datetime({ offset: true }),
    split: splitSchema,
    build: buildSchema,
    request_provenance: z
      .object({
        request_profile_id: boundedString(200),
        request_profile_hash: hashSchema,
        locale: boundedString(40),
      })
      .strict(),
    pack_binding: representativePackBindingSchema,
    entries: z.array(requestEntryV2Schema).min(1).max(20_000),
  })
  .strict()
  .superRefine((request, context) => {
    const assignments = request.entries.map(
      (entry) =>
        `${entry.source_ref_id}\u001f${entry.lane}\u001f${entry.fixture_key}\u001f${entry.fixture_version}`
    )
    if (new Set(assignments).size !== assignments.length) {
      context.addIssue({ code: 'custom', message: 'Collection assignments must be unique.' })
    }
    const sourceHashes = new Map<string, string>()
    for (const entry of request.entries) {
      const current = sourceHashes.get(entry.source_ref_id)
      if (current && current !== entry.expected_source_hash) {
        context.addIssue({
          code: 'custom',
          message: 'One source reference cannot declare multiple expected source hashes.',
        })
      }
      sourceHashes.set(entry.source_ref_id, entry.expected_source_hash)
    }
  })

export type RepresentativeCollectionRequestV2 = z.infer<
  typeof representativeCollectionRequestV2Schema
>
export type RepresentativeCollectionEntryV2 = RepresentativeCollectionRequestV2['entries'][number]

export const representativeCollectionRequestAnySchema = z.union([
  representativeCollectionRequestSchema,
  representativeCollectionRequestV2Schema,
])

export type RepresentativeCollectionRequestAny = z.infer<
  typeof representativeCollectionRequestAnySchema
>

export const representativeSourceSnapshotSchema = z
  .object({
    origin: z.literal('live_source_snapshot'),
    synthetic: z.boolean(),
    source_ref_id: boundedString(300),
    tenant_id: boundedString(300),
    owner_user_id: boundedString(300).nullable(),
    source_kind: boundedString(100),
    source_version: z.number().int().min(1),
    source_hash: hashSchema,
    visibility_scope: boundedString(100),
    no_ai_usage: z.boolean(),
    deleted_at: z.string().datetime({ offset: true }).nullable(),
    captured_at: z.string().datetime({ offset: true }),
    payload: z.unknown(),
  })
  .strict()

export type RepresentativeSourceSnapshot = z.infer<typeof representativeSourceSnapshotSchema>

export const representativeSourceAdapterSchema = z
  .object({
    adapter_id: boundedString(200),
    adapter_version: boundedString(100),
    authority: z.enum(['canonical_record', 'current_source_chain']),
    object_type: boundedString(100),
    payload_schema: boundedString(200),
  })
  .strict()

const representativeSensitiveCategorySchema = z.enum([
  'credential',
  'financial',
  'health',
  'legal',
  'personal_identifier',
  'special_category',
])

const representativeProjectedTokenSchema = z
  .string()
  .regex(
    /^\[(?:concept:[a-z_]+|identifier:[a-f0-9]{16}|number:[a-f0-9]{16}|sensitive:[a-z_]+|term:[a-f0-9]{16})\]$/
  )

const representativeRedactedFieldSchema = z.discriminatedUnion('treatment', [
  z
    .object({
      path: boundedString(300),
      treatment: z.literal('allowlisted_boolean'),
      value: z.boolean(),
    })
    .strict(),
  z
    .object({
      path: boundedString(300),
      treatment: z.literal('allowlisted_number'),
      value: z.number().finite(),
    })
    .strict(),
  z
    .object({
      path: boundedString(300),
      treatment: z.literal('allowlisted_token'),
      value: z.string().regex(/^[a-z0-9][a-z0-9_./+-]{0,99}$/),
    })
    .strict(),
  z
    .object({
      path: boundedString(300),
      treatment: z.literal('allowlisted_temporal'),
      value: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.+-]+(?:Z)?)?$/)
        .max(100),
    })
    .strict(),
  z
    .object({
      path: boundedString(300),
      treatment: z.literal('content_hash'),
      value: hashSchema,
    })
    .strict(),
  z
    .object({
      path: boundedString(300),
      treatment: z.literal('deterministic_pseudonym'),
      value: z.string().regex(/^\[identifier:[a-f0-9]{16}\]$/),
    })
    .strict(),
  z
    .object({
      path: boundedString(300),
      treatment: z.literal('free_text_projection'),
      content_hash: hashSchema,
      original_utf8_bytes: z.number().int().min(0),
      projected_tokens: z.array(representativeProjectedTokenSchema).min(1).max(128),
      sensitive_categories: z.array(representativeSensitiveCategorySchema).max(6),
      truncated: z.boolean(),
    })
    .strict(),
])

export const representativeRedactionPolicyV2Schema = z
  .object({
    policy_id: z.literal(REPRESENTATIVE_REDACTION_POLICY_ID_V2),
    policy_version: z.literal('1.0.0'),
    field_selection: z.literal('source_adapter_allowlist'),
    direct_identifiers: z.literal('deterministic_pseudonym'),
    person_names: z.literal('field_or_token_pseudonym'),
    street_addresses: z.literal('token_pseudonym'),
    sensitive_free_text: z.literal('category_only_projection'),
    other_free_text: z.literal('allowlisted_concept_and_pseudonym_projection'),
    unknown_strings: z.literal('omitted'),
    byte_accounting: z.literal('json_utf8_bytes'),
  })
  .strict()

export const representativeRedactedReviewSourceV2Schema = z
  .object({
    schema: z.literal(REPRESENTATIVE_REDACTED_REVIEW_SOURCE_SCHEMA_V2),
    source_adapter: representativeSourceAdapterSchema,
    redaction_policy: representativeRedactionPolicyV2Schema,
    redaction_coverage: z
      .object({
        input_field_count: z.number().int().min(0),
        input_string_count: z.number().int().min(0),
        included_field_count: z.number().int().min(1),
        omitted_field_count: z.number().int().min(0),
        allowlisted_structural_field_count: z.number().int().min(0),
        pseudonymized_field_count: z.number().int().min(0),
        projected_free_text_field_count: z.number().int().min(0),
        sensitive_free_text_field_count: z.number().int().min(0),
        raw_free_text_field_count: z.literal(0),
      })
      .strict(),
    review_source: z
      .object({
        representation: z.literal('allowlisted_privacy_preserving_fields'),
        fields: z.array(representativeRedactedFieldSchema).min(1).max(500),
      })
      .strict(),
    source_content_hash: hashSchema,
    bounds: z
      .object({
        maximum_serialized_bytes: z.literal(REPRESENTATIVE_REDACTED_SNAPSHOT_MAX_BYTES),
        maximum_free_text_tokens_per_field: z.literal(128),
        truncated: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .superRefine((payload, context) => {
    const fields = payload.review_source.fields
    const paths = fields.map((field) => field.path)
    if (new Set(paths).size !== paths.length) {
      context.addIssue({ code: 'custom', message: 'Redacted review field paths must be unique.' })
    }
    const structuralCount = fields.filter((field) =>
      [
        'allowlisted_boolean',
        'allowlisted_number',
        'allowlisted_temporal',
        'allowlisted_token',
        'content_hash',
      ].includes(field.treatment)
    ).length
    const pseudonymizedCount = fields.filter(
      (field) => field.treatment === 'deterministic_pseudonym'
    ).length
    const projected = fields.filter((field) => field.treatment === 'free_text_projection')
    const sensitiveCount = projected.filter((field) => field.sensitive_categories.length > 0).length
    if (
      payload.redaction_coverage.included_field_count !== fields.length ||
      payload.redaction_coverage.allowlisted_structural_field_count !== structuralCount ||
      payload.redaction_coverage.pseudonymized_field_count !== pseudonymizedCount ||
      payload.redaction_coverage.projected_free_text_field_count !== projected.length ||
      payload.redaction_coverage.sensitive_free_text_field_count !== sensitiveCount ||
      payload.redaction_coverage.input_field_count !==
        payload.redaction_coverage.included_field_count +
          payload.redaction_coverage.omitted_field_count
    ) {
      context.addIssue({ code: 'custom', message: 'Redaction coverage counts are inconsistent.' })
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
    if (serializedBytes > REPRESENTATIVE_REDACTED_SNAPSHOT_MAX_BYTES) {
      context.addIssue({
        code: 'custom',
        message: 'Redacted review source exceeds its serialized UTF-8 byte budget.',
      })
    }
  })

export type RepresentativeRedactedReviewSourceV2 = z.infer<
  typeof representativeRedactedReviewSourceV2Schema
>

export const representativeSourceSnapshotV2Schema = representativeSourceSnapshotSchema
  .extend({
    source_ref_id: z.string().uuid(),
    tenant_id: z.string().uuid(),
    owner_user_id: z.string().uuid().nullable(),
    source_adapter: representativeSourceAdapterSchema,
  })
  .strict()

export type RepresentativeSourceSnapshotV2 = z.infer<typeof representativeSourceSnapshotV2Schema>

export const representativeSourceSnapshotAnySchema = z.union([
  representativeSourceSnapshotSchema,
  representativeSourceSnapshotV2Schema,
])

export type RepresentativeSourceSnapshotAny = z.infer<typeof representativeSourceSnapshotAnySchema>

const manifestEntrySchema = z
  .object({
    entry_id: hashSchema,
    source_ref_hash: hashSchema,
    source_hash: hashSchema,
    source_version: z.number().int().min(1),
    source_kind: boundedString(100),
    snapshot_content_hash: hashSchema,
    redacted_snapshot_hash: hashSchema,
    redacted_snapshot: z.unknown(),
    redacted: z.literal(true),
    redaction_version: boundedString(100),
    pii_removed_count: z.number().int().min(0),
    prompt_injection_suspected: z.boolean(),
    prompt_injection_provenance: representativePromptInjectionProvenanceSchema,
    lane: laneSchema,
    fixture_key: boundedString(200),
    fixture_version: boundedString(100),
    critical: z.boolean(),
    high_stakes: z.boolean(),
    source_truth: z
      .object({
        kind: z.literal('locked_fixture_label'),
        label: boundedString(400),
        derivation_version: z.literal('representative-source-truth.v1'),
        truth_hash: hashSchema,
      })
      .strict(),
  })
  .strict()

export const representativeSourceManifestSchema = z
  .object({
    schema: z.literal(REPRESENTATIVE_SOURCE_MANIFEST_SCHEMA),
    collection_id_hash: hashSchema,
    tenant_scope_hash: hashSchema,
    user_scope_hash: hashSchema.nullable(),
    captured_at: z.string().datetime({ offset: true }),
    immutable: z.literal(true),
    synthetic: z.literal(false),
    split: z
      .object({
        split_id_hash: hashSchema,
        partition: z.literal('held_out'),
        seed_hash: hashSchema,
        assignment_hash: hashSchema,
        frozen_at: z.string().datetime({ offset: true }),
        used_for_model_or_prompt_selection: z.literal(false),
      })
      .strict(),
    build: buildSchema,
    request_provenance: z
      .object({
        request_profile_id: boundedString(200),
        request_profile_hash: hashSchema,
        request_hash: hashSchema,
        locale: boundedString(40),
      })
      .strict(),
    entries: z.array(manifestEntrySchema).min(1).max(20_000),
  })
  .strict()

export type RepresentativeSourceManifest = z.infer<typeof representativeSourceManifestSchema>

const manifestEntryV2Schema = z
  .object({
    entry_id: hashSchema,
    source_ref_hash: hashSchema,
    source_hash: hashSchema,
    source_version: z.number().int().min(1),
    source_kind: boundedString(100),
    source_adapter: representativeSourceAdapterSchema,
    snapshot_content_hash: hashSchema,
    redacted_snapshot_hash: hashSchema,
    redacted_snapshot: representativeRedactedReviewSourceV2Schema,
    redacted: z.literal(true),
    redaction_version: boundedString(100),
    redaction_policy_hash: hashSchema,
    redacted_snapshot_bytes: z
      .number()
      .int()
      .min(1)
      .max(REPRESENTATIVE_REDACTED_SNAPSHOT_MAX_BYTES),
    pii_removed_count: z.number().int().min(0),
    redaction_truncated: z.boolean(),
    reviewability: z.literal('privacy_preserving_structure'),
    prompt_injection_suspected: z.boolean(),
    prompt_injection_provenance: representativePromptInjectionProvenanceSchema,
    lane: laneSchema,
    fixture_binding: z
      .object({
        fixture_key: boundedString(200),
        fixture_version: boundedString(100),
        fixture_hash: hashSchema,
        pack_key: boundedString(200),
        pack_version: boundedString(100),
        pack_hash: hashSchema,
      })
      .strict(),
    critical: z.boolean(),
    high_stakes: z.boolean(),
    source_truth: z
      .object({
        status: z.literal('pending_independent_review'),
        operator_supplied_truth_accepted: z.literal(false),
      })
      .strict(),
  })
  .strict()
  .superRefine((entry, context) => {
    if (
      entry.redaction_policy_hash !==
      hashRepresentativeEvidence(entry.redacted_snapshot.redaction_policy)
    ) {
      context.addIssue({ code: 'custom', message: 'Redaction policy hash is stale.' })
    }
    if (
      entry.redacted_snapshot_bytes !==
      Buffer.byteLength(JSON.stringify(entry.redacted_snapshot), 'utf8')
    ) {
      context.addIssue({ code: 'custom', message: 'Redacted snapshot byte count is stale.' })
    }
    if (entry.redaction_truncated !== entry.redacted_snapshot.bounds.truncated) {
      context.addIssue({ code: 'custom', message: 'Redaction truncation coverage is stale.' })
    }
  })

export const representativeSourceManifestV2Schema = z
  .object({
    schema: z.literal(REPRESENTATIVE_SOURCE_MANIFEST_SCHEMA_V2),
    collection_id_hash: hashSchema,
    tenant_scope_hash: hashSchema,
    user_scope_hash: hashSchema.nullable(),
    captured_at: z.string().datetime({ offset: true }),
    immutable: z.literal(true),
    synthetic: z.literal(false),
    split: z
      .object({
        split_id_hash: hashSchema,
        partition: z.literal('held_out'),
        seed_hash: hashSchema,
        assignment_hash: hashSchema,
        frozen_at: z.string().datetime({ offset: true }),
        used_for_model_or_prompt_selection: z.literal(false),
      })
      .strict(),
    build: buildSchema,
    request_provenance: z
      .object({
        request_profile_id: boundedString(200),
        request_profile_hash: hashSchema,
        request_hash: hashSchema,
        locale: boundedString(40),
      })
      .strict(),
    pack_binding: representativePackBindingSchema,
    entries: z.array(manifestEntryV2Schema).min(1).max(20_000),
  })
  .strict()

export type RepresentativeSourceManifestV2 = z.infer<typeof representativeSourceManifestV2Schema>

export const representativeSourceManifestAnySchema = z.discriminatedUnion('schema', [
  representativeSourceManifestSchema,
  representativeSourceManifestV2Schema,
])

export type RepresentativeSourceManifestAny = z.infer<typeof representativeSourceManifestAnySchema>

export function representativeSourceSnapshotSetHash(
  manifest: RepresentativeSourceManifest
): string {
  return hashRepresentativeEvidence(
    manifest.entries.map((entry) => ({
      source_hash: entry.source_hash,
      snapshot_content_hash: entry.snapshot_content_hash,
      redacted_snapshot_hash: entry.redacted_snapshot_hash,
    }))
  )
}

export function representativeSourceSnapshotSetHashV2(
  manifest: RepresentativeSourceManifestV2
): string {
  const uniqueSnapshots = new Map<
    string,
    Readonly<{
      source_ref_hash: string
      source_hash: string
      snapshot_content_hash: string
      redacted_snapshot_hash: string
      source_adapter: RepresentativeSourceManifestV2['entries'][number]['source_adapter']
    }>
  >()
  for (const entry of manifest.entries) {
    const snapshot = {
      source_ref_hash: entry.source_ref_hash,
      source_hash: entry.source_hash,
      snapshot_content_hash: entry.snapshot_content_hash,
      redacted_snapshot_hash: entry.redacted_snapshot_hash,
      source_adapter: entry.source_adapter,
    }
    const current = uniqueSnapshots.get(entry.source_ref_hash)
    if (current && hashRepresentativeEvidence(current) !== hashRepresentativeEvidence(snapshot)) {
      throw new Error('Shared source assignments do not bind the same immutable snapshot.')
    }
    uniqueSnapshots.set(entry.source_ref_hash, snapshot)
  }
  return hashRepresentativeEvidence(
    [...uniqueSnapshots.values()].sort((left, right) =>
      left.source_ref_hash.localeCompare(right.source_ref_hash)
    )
  )
}

export const representativeSourceManifestArtifactSchema = z
  .object({
    schema: z.literal('sara.atomic-unit.representative-source-manifest-artifact.v1'),
    manifest_hash: hashSchema,
    manifest: representativeSourceManifestSchema,
  })
  .strict()
  .superRefine((artifact, context) => {
    if (hashRepresentativeEvidence(artifact.manifest) !== artifact.manifest_hash) {
      context.addIssue({ code: 'custom', message: 'Source manifest artifact hash is stale.' })
    }
  })

export const representativeSourceManifestArtifactV2Schema = z
  .object({
    schema: z.literal('sara.atomic-unit.representative-source-manifest-artifact.v2'),
    manifest_hash: hashSchema,
    manifest: representativeSourceManifestV2Schema,
  })
  .strict()
  .superRefine((artifact, context) => {
    if (hashRepresentativeEvidence(artifact.manifest) !== artifact.manifest_hash) {
      context.addIssue({ code: 'custom', message: 'Source manifest artifact hash is stale.' })
    }
  })

export const representativeSourceManifestArtifactAnySchema = z.union([
  representativeSourceManifestArtifactSchema,
  representativeSourceManifestArtifactV2Schema,
])

export function canonicalRepresentativeEvidenceJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error('Representative evidence contains a non-finite number.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalRepresentativeEvidenceJson).join(',')}]`
  }
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('Representative evidence contains a non-JSON value.')
  }
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalRepresentativeEvidenceJson(child)}`)
    .join(',')}}`
}

export function hashRepresentativeEvidence(value: unknown): string {
  return createHash('sha256').update(canonicalRepresentativeEvidenceJson(value)).digest('hex')
}
