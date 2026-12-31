import { z } from 'zod'

import { atomicContextResponseSchema } from './AtomicContextService'
import type { RetrievalSourceRefKind } from '../retrieval/RetrievalGatewayContracts'

export const ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA =
  'sara.atomic-semantic-resolution-request.v1' as const
export const ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA =
  'sara.atomic-semantic-resolution-result.v1' as const
export const ATOMIC_SEMANTIC_CONTINUATION_SCOPE_SCHEMA =
  'sara.atomic-semantic-continuation-scope.v1' as const

const requiredRef = z.string().trim().min(1).max(300)
const requiredHash = z.string().trim().min(16).max(200)

export const semanticSelectorSchema = z.enum([
  'current',
  'historical',
  'relationships',
  'vector',
  'evidence',
])
export type SemanticSelector = z.infer<typeof semanticSelectorSchema>

export const atomicSemanticActorScopeSchema = z
  .object({
    tenant_id: requiredRef,
    user_id: requiredRef,
    workspace_key: requiredRef,
    visibility_policy_revision: requiredRef,
    source_policy_revision: requiredRef,
    allowed_visibility_scopes: z
      .array(z.enum(['tenant', 'scope']))
      .min(1)
      .max(2),
    deletion_enforced: z.literal(true),
    no_ai_usage_enforced: z.literal(true),
    memory_firewall_enforced: z.literal(true),
  })
  .strict()
  .refine(
    (value) =>
      new Set(value.allowed_visibility_scopes).size === value.allowed_visibility_scopes.length,
    {
      path: ['allowed_visibility_scopes'],
      message: 'Visibility scopes must be unique.',
    }
  )
export type AtomicSemanticActorScope = z.infer<typeof atomicSemanticActorScopeSchema>

export const workingContextBundleSchema = z
  .object({
    schema: z.literal('sara.working-context.v1'),
    items: z
      .array(
        z
          .object({
            item_id: requiredRef,
            kind: z.enum(['recent_message', 'current_run', 'active_task', 'tool_result']),
            content: z.string().max(20_000),
            runtime_ref: requiredRef,
            observed_at: z.string().datetime({ offset: true }),
            instruction_authority: z.literal(false),
          })
          .strict()
      )
      .max(100),
    omissions: z
      .object({
        total_count: z.number().int().nonnegative(),
        reason_codes: z.array(requiredRef).max(20),
      })
      .strict(),
  })
  .strict()

export const atomicSemanticResolutionRequestSchema = z
  .object({
    schema: z.literal(ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA),
    server_owned: z.literal(true),
    actor: atomicSemanticActorScopeSchema,
    route: z
      .object({
        consumer_key: z.enum(['chat-context', 'canonical-agent-context', 'context-read']),
        profile_key: requiredRef,
        capability_id: requiredRef,
        capability_version: requiredRef,
        cohort: z.enum(['control', 'canary']),
        route_revision: requiredRef,
      })
      .strict(),
    query: z
      .object({
        text: z.string().max(20_000),
        normalized_hash: requiredHash,
      })
      .strict(),
    current_refs: z
      .array(
        z
          .object({
            object_ref_id: requiredRef,
            selection_reason: z.enum(['current_run', 'selected_object', 'active_thread']),
          })
          .strict()
      )
      .max(50),
    working_context: workingContextBundleSchema,
    effective_selectors: z
      .object({
        exact: z.literal(true),
        relationships: z.boolean(),
        vector: z.boolean(),
        evidence: z.enum(['none', 'references', 'bounded_details']),
      })
      .strict(),
    bounds: z
      .object({
        max_claims: z.number().int().positive().max(100),
        max_chars: z.number().int().positive().max(100_000),
        deadline_ms: z.number().int().positive().max(120_000),
      })
      .strict(),
    continuations: z.partialRecord(semanticSelectorSchema, requiredRef).optional(),
  })
  .strict()
export type AtomicSemanticResolutionRequest = z.infer<typeof atomicSemanticResolutionRequestSchema>

export const atomicSemanticContinuationScopeSchema = z
  .object({
    schema: z.literal(ATOMIC_SEMANTIC_CONTINUATION_SCOPE_SCHEMA),
    selector: semanticSelectorSchema,
    tenant_id: requiredRef,
    user_id: requiredRef,
    workspace_key: requiredRef,
    visibility_policy_revision: requiredRef,
    route_revision: requiredRef,
    normalized_query_hash: requiredHash,
    current_refs_hash: requiredHash,
    unit_set_hash: requiredHash,
    prepared_generation_ref: requiredRef,
    representation_revision: requiredRef.nullable(),
    last_stable_position: requiredRef,
  })
  .strict()
export type AtomicSemanticContinuationScope = z.infer<typeof atomicSemanticContinuationScopeSchema>

/** Content-free comparison metadata for the facade's two authorized read sweeps only. */
export interface AtomicSemanticSnapshotComparison {
  readonly current_pages_equal: boolean
  readonly timeline_pages_equal: boolean
  readonly current_failures_equal: boolean
  readonly timeline_failures_equal: boolean
  readonly first_current_page_count: number
  readonly confirmed_current_page_count: number
  readonly first_timeline_page_count: number
  readonly confirmed_timeline_page_count: number
}

export class AtomicSemanticContinuationMismatchError extends Error {
  readonly code = 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH'

  constructor(message: string, readonly snapshotComparison?: AtomicSemanticSnapshotComparison) {
    super(message)
  }
}

const continuationFenceKeys = [
  'selector',
  'tenant_id',
  'user_id',
  'workspace_key',
  'visibility_policy_revision',
  'route_revision',
  'normalized_query_hash',
  'current_refs_hash',
  'unit_set_hash',
  'prepared_generation_ref',
  'representation_revision',
] as const satisfies readonly (keyof AtomicSemanticContinuationScope)[]

export function assertAtomicSemanticContinuationScope(
  candidate: unknown,
  expected: Omit<AtomicSemanticContinuationScope, 'schema' | 'last_stable_position'>
): AtomicSemanticContinuationScope {
  const parsed = atomicSemanticContinuationScopeSchema.parse(candidate)
  if (continuationFenceKeys.some((key) => parsed[key] !== expected[key])) {
    throw new AtomicSemanticContinuationMismatchError(
      'Atomic semantic continuation does not match the current trusted scope.'
    )
  }
  return parsed
}

// Design doc section 6.5 (`AtomicSemanticResolutionResultV1`) names `contradictions:
// AtomicContextContradiction[]`. No standalone `AtomicContextContradiction` export exists, but the
// exact shape already lives, frozen, as the `contradictions` array element of
// `atomicContextResponseSchema` in `AtomicContextService.ts` (`contradiction_group_id`, `head`,
// `assertions`, `omitted_assertion_count`) -- the authoritative exact/contested Atomic Context
// contract this facade composes over (design doc section 2.1). Reusing it here via `.element`
// avoids redeclaring a lookalike and avoids modifying `AtomicContextService.ts`, which is out of
// scope for this contract-only change.
export const atomicSemanticResolutionContradictionSchema =
  atomicContextResponseSchema.shape.contradictions.element
export type AtomicSemanticResolutionContradiction = z.infer<
  typeof atomicSemanticResolutionContradictionSchema
>

// Design doc section 6.4 (`AtomicSemanticClaimV1`) references `StableSourceRef[]` and
// `StableEvidenceRef[]` without giving their field shape, and no type by either name exists in the
// codebase (verified: no `StableSourceRef`/`StableEvidenceRef` anywhere in `apps/core/src`). The
// nearest existing, exported, already-named "stable ref" type is `RetrievalStableSourceRef` in
// `RetrievalGatewayContracts.ts` -- selector-agnostic (its `kind` already includes `'evidence'`),
// which matches this claim's `selection_origins` spanning exact/relationship/vector selectors. It is
// a plain TS interface with no zod validator, so it is ported field-for-field here rather than
// redeclared with different fields; the same shape is reused for both `source_refs` and
// `evidence_refs` because the codebase has no second, distinct evidence-ref shape to reuse instead.
const retrievalSourceRefKindSchema = z.enum([
  'object',
  'chunk',
  'evidence',
  'graph_edge',
  'provider_record',
  'source',
]) satisfies z.ZodType<RetrievalSourceRefKind>

const atomicSemanticStableRefSchema = z
  .object({
    ref: requiredRef,
    kind: retrievalSourceRefKindSchema,
    object_ref: requiredRef.nullable(),
    source_hash: requiredRef.nullable(),
    version: requiredRef.nullable(),
  })
  .strict()

// Design doc section 6.4, ported field-for-field. This is a new type: no `AtomicSemanticClaimV1` or
// equivalent exists anywhere else in the codebase (verified by search), so nothing is being
// redeclared as a lookalike here -- this is the first and only definition.
export const atomicSemanticClaimSchema = z
  .object({
    claim_id: requiredRef,
    rendered_content: z.string(),
    unit_ref: requiredRef.nullable(),
    subject_ref: requiredRef,
    label: z
      .object({
        key: requiredRef,
        schema_version: z.number().int().nonnegative(),
      })
      .strict(),
    semantic_identity: z
      .object({
        semantic_fingerprint: requiredHash,
        canonical_meaning_hash: requiredHash,
        cardinality_key: z.string().min(1).max(4_096).nullable(),
      })
      .strict(),
    source_refs: z.array(atomicSemanticStableRefSchema),
    evidence_refs: z.array(atomicSemanticStableRefSchema),
    source_set_hash: requiredHash,
    evidence_set_hash: requiredHash,
    authority_class: requiredRef,
    derivation_type: z.enum([
      'virtual_canonical',
      'stored_assertion',
      'accepted_relationship_context',
    ]),
    observer_ref: requiredRef.nullable(),
    current_state: z.enum(['current', 'historical', 'contested']),
    selection_origins: z
      .array(z.enum(['exact', 'relationship', 'vector']))
      .min(1)
      .max(3),
    ranking_score: z
      .object({
        kind: z.literal('ranking_only'),
        value: z.number(),
      })
      .strict()
      .nullable(),
    limitations: z.array(z.string()),
    instruction_authority: z.literal(false),
  })
  .strict()
export type AtomicSemanticClaim = z.infer<typeof atomicSemanticClaimSchema>

const semanticCoverageSchema = z
  .object({
    status: z.enum(['complete', 'partial', 'disabled', 'unavailable']),
    examined_count: z.number().int().nonnegative(),
    eligible_count: z.number().int().nonnegative(),
    returned_count: z.number().int().nonnegative(),
    limitations: z.array(z.string()),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.returned_count > value.eligible_count ||
      value.eligible_count > value.examined_count
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['returned_count'],
        message: 'Coverage counts must satisfy returned <= eligible <= examined.',
      })
    }
  })

export const atomicSemanticResolutionResultSchema = z
  .object({
    schema: z.literal(ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA),
    status: z.enum(['complete', 'partial', 'unavailable']),
    // Design doc section 6.5: the result must be *able* to carry Working Context, resolved
    // semantic claims, and contradictions -- not meta/telemetry only. That is the omission this
    // change fixes.
    //
    // These three are REQUIRED, matching the design doc's `AtomicSemanticResolutionResultV1`.
    //
    // An earlier revision of this change made them optional, because
    // `AtomicUnitSemanticResolutionFacade.resolve()` is a real consumer that calls `.parse()` on a
    // result it assembles, and that object did not populate them -- so requiring them broke its
    // tests. Optional would have been the smaller edit, but it preserves half the defect this
    // amendment exists to remove: with an optional field a consumer cannot distinguish "resolution
    // ran and found no claims" from "this producer cannot express claims at all". That ambiguity is
    // the omission, restated.
    //
    // The facade now emits all three, with empty collections where it has no content yet
    // (`AtomicUnitSemanticResolutionFacade.ts`). An empty array is a statement a consumer can act
    // on; an absent field is not. Slice 4 replaces the empty collections with real content.
    //
    // Cost of requiring them is lowest now and rises with every producer added: today exactly one
    // producer exists.
    working_context: workingContextBundleSchema,
    semantic_claims: z.array(atomicSemanticClaimSchema).max(100),
    contradictions: z.array(atomicSemanticResolutionContradictionSchema).max(100),
    coverage: z.record(semanticSelectorSchema, semanticCoverageSchema),
    omissions: z
      .array(
        z
          .object({
            selector: semanticSelectorSchema,
            reason_code: requiredRef,
            count: z.number().int().nonnegative(),
            resumable: z.boolean(),
            continuation_ref: requiredRef.nullable(),
          })
          .strict()
          .superRefine((value, context) => {
            if (value.resumable !== Boolean(value.continuation_ref)) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['continuation_ref'],
                message: 'Only resumable omissions may expose a continuation reference.',
              })
            }
          })
      )
      .max(100),
    continuations: z.partialRecord(semanticSelectorSchema, requiredRef),
    fences: z
      .object({
        route_revision: requiredRef,
        visibility_policy_revision: requiredRef,
        unit_set_hash: requiredHash,
        prepared_generation_ref: requiredRef,
        representation_revision: requiredRef.nullable(),
      })
      .strict(),
    trace_ref: requiredRef,
  })
  .strict()
  .superRefine((value, context) => {
    for (const selector of semanticSelectorSchema.options) {
      const continuation = value.continuations[selector]
      const resumable = value.omissions.find(
        (omission) => omission.selector === selector && omission.resumable
      )
      if (continuation !== resumable?.continuation_ref) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['continuations', selector],
          message: 'Selector continuation must match exactly one resumable omission.',
        })
      }
    }
  })
