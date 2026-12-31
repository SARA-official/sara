import { z } from 'zod'

import {
  semanticEmbeddingRevisionSchema,
  semanticRepresentationRevisionSchema,
  semanticSourceGenerationSchema,
} from './AtomicUnitSemanticSourceContracts'

export const ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA =
  'sara.atomic-retrieval-representation-owner.v1' as const
export const ATOMIC_DIRECT_RETRIEVAL_HIT_SCHEMA = 'sara.atomic-direct-retrieval-hit.v1' as const

const requiredRef = z.string().trim().min(1).max(300)
const requiredHash = z.string().trim().min(16).max(200)

const sharedOwnerFields = {
  schema: z.literal(ATOMIC_RETRIEVAL_REPRESENTATION_OWNER_SCHEMA),
  tenant_id: requiredRef,
  workspace_key: requiredRef,
  semantic_fingerprint: requiredHash,
  canonical_meaning_hash: requiredHash,
} as const

const storedUnitOwnerSchema = z
  .object({
    ...sharedOwnerFields,
    kind: z.literal('stored_unit'),
    atomic_unit_id: requiredRef,
    head_key: requiredRef.nullable(),
    head_version: z.number().int().positive().nullable(),
  })
  .strict()

const virtualUnitOwnerSchema = z
  .object({
    ...sharedOwnerFields,
    kind: z.literal('virtual_unit'),
    virtual_provider_id: requiredRef,
    virtual_provider_version: requiredRef,
    subject_object_ref_id: requiredRef,
    primary_scope_object_ref_id: requiredRef,
    source_generation: semanticSourceGenerationSchema,
  })
  .strict()

export const atomicRetrievalRepresentationOwnerSchema = z.discriminatedUnion('kind', [
  storedUnitOwnerSchema,
  virtualUnitOwnerSchema,
]).refine(
  (owner) => owner.kind !== 'stored_unit' || (owner.head_key === null) === (owner.head_version === null),
  { path: ['head_version'], message: 'A stored Unit head key and version must be present or null together.' }
)
export type AtomicRetrievalRepresentationOwner = z.infer<
  typeof atomicRetrievalRepresentationOwnerSchema
>

export const atomicRetrievalRepresentationArtifactSchema = z
  .object({
    artifact_ref: requiredRef,
    owner: atomicRetrievalRepresentationOwnerSchema,
    representation_kind: z.literal('canonical'),
    language: requiredRef,
    revision: semanticRepresentationRevisionSchema,
    rendered_text_hash: requiredHash,
  })
  .strict()

export const atomicRetrievalRepresentationBindingSchema = z
  .object({
    owner: atomicRetrievalRepresentationOwnerSchema,
    representation_kind: z.literal('canonical'),
    language: requiredRef,
    artifact_ref: requiredRef.nullable(),
    exposure_state: z.enum(['pending', 'active', 'stale', 'blocked', 'hidden']),
    binding_version: z.number().int().positive(),
    owner_generation_hash: requiredHash,
    representation_revision: semanticRepresentationRevisionSchema,
    embedding_revision: semanticEmbeddingRevisionSchema.nullable(),
    winning_operation_id: requiredRef.nullable(),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.exposure_state === 'active' &&
      (!value.artifact_ref || !value.embedding_revision || !value.winning_operation_id)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['exposure_state'],
        message:
          'An active representation binding requires an artifact, embedding revision, and winning operation.',
      })
    }
    if (value.owner_generation_hash !== value.representation_revision.owner_generation) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['representation_revision', 'owner_generation'],
        message: 'Representation revision must match the binding owner generation.',
      })
    }
  })

export const atomicDirectRetrievalHitSchema = z
  .object({
    schema: z.literal(ATOMIC_DIRECT_RETRIEVAL_HIT_SCHEMA),
    owner: atomicRetrievalRepresentationOwnerSchema,
    artifact_ref: requiredRef,
    representation_revision: semanticRepresentationRevisionSchema,
    embedding_revision: semanticEmbeddingRevisionSchema,
    label: z
      .object({
        key: requiredRef,
        schema_version: z.number().int().positive(),
      })
      .strict(),
    source_lineage_refs: z.array(requiredRef).min(1).max(100),
    evidence_lineage_refs: z.array(requiredRef).max(100),
    selection_origin: z.literal('vector'),
    ranking_score: z
      .object({
        kind: z.literal('ranking_only'),
        value: z.number().finite(),
      })
      .strict(),
    instruction_authority: z.literal(false),
  })
  .strict()
export type AtomicDirectRetrievalHit = z.infer<typeof atomicDirectRetrievalHitSchema>
