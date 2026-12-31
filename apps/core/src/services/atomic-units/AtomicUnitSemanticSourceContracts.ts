import { createHash } from 'node:crypto'

import { z } from 'zod'

export const SEMANTIC_MEMORY_SOURCE_REQUESTS_SCHEMA =
  'sara.semantic-memory-source-requests.v1' as const
export const SEMANTIC_MEMORY_FAMILY_EFFECTIVE_STATE_SCHEMA =
  'sara.semantic-memory-family-effective-state.v1' as const
export const ATOMIC_UNIT_PIPELINE_IDENTITY_SCHEMA = 'sara.atomic-unit-pipeline-identity.v1' as const
export const SEMANTIC_SOURCE_STATUS_SCHEMA = 'sara.semantic-source-status.v1' as const

export const REGISTERED_ATOMIC_UNIT_SOURCE_FAMILIES = [
  'chat',
  'task',
  'note',
  'initiative',
  'email_message',
  'email_thread',
  'email_attachment',
] as const

export const atomicUnitSourceFamilySchema = z.enum(REGISTERED_ATOMIC_UNIT_SOURCE_FAMILIES)
export type AtomicUnitSourceFamily = z.infer<typeof atomicUnitSourceFamilySchema>

export const semanticProcessingModeSchema = z.enum(['on_change', 'scheduled', 'manual'])
export type SemanticProcessingMode = z.infer<typeof semanticProcessingModeSchema>

const requiredRef = z.string().trim().min(1).max(300)
const requiredHash = z.string().trim().min(16).max(200)

export const semanticMemoryFamilyRequestSchema = z
  .object({
    processing_enabled: z.boolean(),
    retrieval_enabled: z.boolean(),
    processing_mode: semanticProcessingModeSchema,
    extraction_profile_key: requiredRef,
    reprocess_on_profile_change: z.boolean(),
    reprocess_on_model_change: z.boolean(),
  })
  .strict()

export const semanticMemorySourceRequestsSchema = z
  .object({
    schema: z.literal(SEMANTIC_MEMORY_SOURCE_REQUESTS_SCHEMA),
    families: z.partialRecord(atomicUnitSourceFamilySchema, semanticMemoryFamilyRequestSchema),
  })
  .strict()
export type SemanticMemorySourceRequests = z.infer<typeof semanticMemorySourceRequestsSchema>

export const semanticEffectiveReasonCodeSchema = z.enum([
  'REQUEST_DISABLED',
  'SOURCE_ADAPTER_UNAVAILABLE',
  'PROFILE_UNAVAILABLE',
  'WORKLOAD_UNAVAILABLE',
  'SOURCE_POLICY_BLOCKED',
  'NO_AI_USAGE',
  'ROLLOUT_NOT_ENABLED',
  'EMERGENCY_DISABLED',
  'STATE_UNAVAILABLE',
  'ACTIVE',
])
export type SemanticEffectiveReasonCode = z.infer<typeof semanticEffectiveReasonCodeSchema>

export const semanticEffectiveReasonSchema = z
  .object({
    code: semanticEffectiveReasonCodeSchema,
    owner: z.enum(['settings', 'registry', 'runtime', 'policy', 'rollout']),
  })
  .strict()

const processingEffectiveStateSchema = z.enum([
  'active_on_change',
  'active_scheduled',
  'manual_only',
  'disabled_requested',
  'unavailable',
  'blocked_policy',
  'emergency_disabled',
])

const retrievalEffectiveStateSchema = z.enum([
  'active',
  'disabled_requested',
  'unavailable',
  'blocked_policy',
  'emergency_disabled',
])

export const semanticMemoryFamilyEffectiveStateSchema = z
  .object({
    schema: z.literal(SEMANTIC_MEMORY_FAMILY_EFFECTIVE_STATE_SCHEMA),
    family: atomicUnitSourceFamilySchema,
    requested: semanticMemoryFamilyRequestSchema.pick({
      processing_enabled: true,
      retrieval_enabled: true,
      processing_mode: true,
      extraction_profile_key: true,
    }),
    processing: z
      .object({
        capability_available: z.boolean(),
        policy_allowed: z.boolean(),
        effective_state: processingEffectiveStateSchema,
        effective_reasons: z.array(semanticEffectiveReasonSchema).min(1).max(10),
      })
      .strict(),
    retrieval: z
      .object({
        capability_available: z.boolean(),
        policy_allowed: z.boolean(),
        effective_state: retrievalEffectiveStateSchema,
        effective_reasons: z.array(semanticEffectiveReasonSchema).min(1).max(10),
      })
      .strict(),
    effective_revision: requiredHash,
  })
  .strict()
  .superRefine((value, context) => {
    const processingActive = ['active_on_change', 'active_scheduled', 'manual_only'].includes(
      value.processing.effective_state
    )
    const retrievalActive = value.retrieval.effective_state === 'active'
    const processingHasActive = value.processing.effective_reasons.some(
      (reason) => reason.code === 'ACTIVE'
    )
    const retrievalHasActive = value.retrieval.effective_reasons.some(
      (reason) => reason.code === 'ACTIVE'
    )
    if (processingActive !== processingHasActive) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['processing', 'effective_reasons'],
        message: 'Processing ACTIVE reason must exactly match an active effective state.',
      })
    }
    if (retrievalActive !== retrievalHasActive) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['retrieval', 'effective_reasons'],
        message: 'Retrieval ACTIVE reason must exactly match an active effective state.',
      })
    }
    if (
      processingActive &&
      (!value.requested.processing_enabled ||
        !value.processing.capability_available ||
        !value.processing.policy_allowed)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['processing', 'effective_state'],
        message: 'Active processing requires request, capability, and policy approval.',
      })
    }
    if (
      retrievalActive &&
      (!value.requested.retrieval_enabled ||
        !value.retrieval.capability_available ||
        !value.retrieval.policy_allowed)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['retrieval', 'effective_state'],
        message: 'Active retrieval requires request, capability, and policy approval.',
      })
    }
  })
export type SemanticMemoryFamilyEffectiveState = z.infer<
  typeof semanticMemoryFamilyEffectiveStateSchema
>

export const semanticSourceProcessingStateSchema = z.enum([
  'unregistered',
  'disabled_requested',
  'unavailable',
  'blocked_policy',
  'queued',
  'running',
  'partial',
  'retry_scheduled',
  'stale',
  'failed',
  'cancelling',
  'cancelled',
  'complete',
])
export type SemanticSourceProcessingState = z.infer<typeof semanticSourceProcessingStateSchema>

const count = z.number().int().nonnegative()

export const semanticSourceStatusSchema = z
  .object({
    schema: z.literal(SEMANTIC_SOURCE_STATUS_SCHEMA),
    source: z
      .object({
        object_ref_id: requiredRef,
        family: atomicUnitSourceFamilySchema,
        object_id: requiredRef,
        source_version: z.number().int().positive(),
      })
      .strict(),
    effective: semanticMemoryFamilyEffectiveStateSchema,
    processing: z
      .object({
        processing_revision: requiredRef.nullable(),
        state: semanticSourceProcessingStateSchema,
        reason_codes: z.array(requiredRef).max(20),
        segments: z.object({ planned: count, completed: count, failed: count }).strict(),
        proposals: z
          .object({
            pending: count,
            accepted: count,
            rejected: count,
            failed: count,
          })
          .strict(),
        units: z.object({ active: count, historical: count, contested: count }).strict(),
        representations: z.object({ required: count, current: count, failed: count }).strict(),
        embeddings: z.object({ required: count, current: count, failed: count }).strict(),
        indexes: z.object({ required: count, current: count, failed: count }).strict(),
        retryable_work: count,
        last_started_at: z.string().datetime({ offset: true }).nullable(),
        last_completed_at: z.string().datetime({ offset: true }).nullable(),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.source.family !== value.effective.family) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['effective', 'family'],
        message: 'Source and effective-state families must match.',
      })
    }
    if (value.processing.state !== 'complete') return
    const processing = value.processing
    const exactComplete =
      Boolean(processing.processing_revision) &&
      processing.segments.planned === processing.segments.completed &&
      processing.segments.failed === 0 &&
      processing.proposals.pending === 0 &&
      processing.proposals.failed === 0 &&
      processing.representations.required === processing.representations.current &&
      processing.representations.failed === 0 &&
      processing.embeddings.required === processing.embeddings.current &&
      processing.embeddings.failed === 0 &&
      processing.indexes.required === processing.indexes.current &&
      processing.indexes.failed === 0 &&
      processing.retryable_work === 0
    if (!exactComplete) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['processing', 'state'],
        message: 'Complete requires exact terminal work and current derived artifacts.',
      })
    }
  })
export type SemanticSourceStatus = z.infer<typeof semanticSourceStatusSchema>

export const semanticSourceGenerationSchema = z
  .object({
    object_ref_id: requiredRef,
    source_version: z.number().int().positive(),
    source_hash: requiredHash,
  })
  .strict()
export type SemanticSourceGeneration = z.infer<typeof semanticSourceGenerationSchema>

export const semanticExtractionRevisionSchema = z
  .object({
    source_family_registry: requiredRef,
    adapter: requiredRef,
    extractor: requiredRef,
    profile: requiredRef,
    policy: requiredRef,
    preparation_lane_registry: requiredRef,
    workload_catalog: requiredRef,
    runtime_profile: requiredRef,
  })
  .strict()
export type SemanticExtractionRevision = z.infer<typeof semanticExtractionRevisionSchema>

export const semanticRepresentationRevisionSchema = z
  .object({
    owner_generation: requiredHash,
    representation_contract: requiredRef,
    renderer: requiredRef,
  })
  .strict()
export type SemanticRepresentationRevision = z.infer<typeof semanticRepresentationRevisionSchema>

export const semanticEmbeddingRevisionSchema = z
  .object({
    provider: requiredRef,
    model: requiredRef,
    runtime: requiredRef,
    dimensions: z.number().int().positive(),
    index_contract: requiredRef,
  })
  .strict()
export type SemanticEmbeddingRevision = z.infer<typeof semanticEmbeddingRevisionSchema>

export const semanticEffectiveRouteRevisionSchema = z
  .object({
    requested_settings: requiredRef,
    capability: requiredRef,
    policy: requiredRef,
    rollout_decision: requiredRef,
    component_revision_digest: requiredHash,
  })
  .strict()
export type SemanticEffectiveRouteRevision = z.infer<typeof semanticEffectiveRouteRevisionSchema>

interface AtomicUnitPipelineRevisionComponents {
  source_generation: SemanticSourceGeneration
  extraction_revision: SemanticExtractionRevision
  representation_revision: SemanticRepresentationRevision | null
  embedding_revision: SemanticEmbeddingRevision | null
  effective_route_revision: SemanticEffectiveRouteRevision
}

export function atomicUnitPipelineGenerationDigest(
  value: AtomicUnitPipelineRevisionComponents
): string {
  const components: AtomicUnitPipelineRevisionComponents = {
    source_generation: semanticSourceGenerationSchema.parse(value.source_generation),
    extraction_revision: semanticExtractionRevisionSchema.parse(value.extraction_revision),
    representation_revision: value.representation_revision
      ? semanticRepresentationRevisionSchema.parse(value.representation_revision)
      : null,
    embedding_revision: value.embedding_revision
      ? semanticEmbeddingRevisionSchema.parse(value.embedding_revision)
      : null,
    effective_route_revision: semanticEffectiveRouteRevisionSchema.parse(
      value.effective_route_revision
    ),
  }
  return `sha256:${createHash('sha256')
    .update('sara.atomic-unit-pipeline-generation.v1')
    .update('\0')
    .update(JSON.stringify(components))
    .digest('hex')}`
}

const versionedPipelineIdentitySchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_PIPELINE_IDENTITY_SCHEMA),
    lineage_state: z.literal('versioned'),
    source_generation: semanticSourceGenerationSchema,
    extraction_revision: semanticExtractionRevisionSchema,
    representation_revision: semanticRepresentationRevisionSchema.nullable(),
    embedding_revision: semanticEmbeddingRevisionSchema.nullable(),
    effective_route_revision: semanticEffectiveRouteRevisionSchema,
    pipeline_generation_digest: requiredHash,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.pipeline_generation_digest !== atomicUnitPipelineGenerationDigest(value)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['pipeline_generation_digest'],
        message: 'Pipeline generation digest must match the exact layered revision components.',
      })
    }
  })

const legacyUnversionedPipelineIdentitySchema = z
  .object({
    schema: z.literal(ATOMIC_UNIT_PIPELINE_IDENTITY_SCHEMA),
    lineage_state: z.literal('legacy_unversioned'),
    source_hash: requiredHash.nullable(),
    missing_identity: z
      .array(z.enum(['source_version', 'extraction_revision']))
      .length(2)
      .refine((values) => new Set(values).size === 2, 'Legacy missing identity must be exact.'),
  })
  .strict()

export const atomicUnitPipelineIdentitySchema = z.discriminatedUnion('lineage_state', [
  versionedPipelineIdentitySchema,
  legacyUnversionedPipelineIdentitySchema,
])
export type AtomicUnitPipelineIdentity = z.infer<typeof atomicUnitPipelineIdentitySchema>

export function assertVersionedAtomicUnitPipelineIdentity(
  value: unknown
): z.infer<typeof versionedPipelineIdentitySchema> {
  const parsed = atomicUnitPipelineIdentitySchema.parse(value)
  if (parsed.lineage_state !== 'versioned') {
    throw new Error('Legacy unversioned work cannot prove the current semantic source complete.')
  }
  return parsed
}

export function atomicUnitPipelineIdentityKey(value: unknown): string {
  const identity = assertVersionedAtomicUnitPipelineIdentity(value)
  return `atomic-pipeline:sha256:${createHash('sha256')
    .update('sara.atomic-unit-pipeline-identity.v1')
    .update('\0')
    .update(JSON.stringify(identity))
    .digest('hex')}`
}
