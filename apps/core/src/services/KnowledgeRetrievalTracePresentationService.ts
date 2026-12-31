import { createHash } from 'node:crypto'

import type { AIRetrievalTraceTable } from '../config/database'

export const KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_SCHEMA =
  'sara.knowledge-retrieval-trace-product-projection.v1'

/** Envelope for a bounded page of the same projection; the rows are unchanged. */
export const KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_LIST_SCHEMA =
  'sara.knowledge-retrieval-trace-product-projection-list.v1'

/**
 * The legacy retrieval-trace table is tenant-bound, but it has no actor or
 * source-visibility binding. This projector is a redaction boundary, not an
 * authorization boundary.
 *
 * Product callers MUST restrict legacy projections to an existing
 * workspace-manager authority. Ordinary-member access MUST fail closed until a
 * future semantic trace is bound to both its actor and source visibility.
 */
export const KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_ACCESS_CONTRACT = {
  legacy_trace_actor_visibility_bound: false,
  minimum_authority: 'workspace_manager',
  ordinary_member_access: 'deny',
} as const

export type KnowledgeRetrievalTraceConsumerClassification =
  | AIRetrievalTraceTable['consumer_type']
  | 'unknown'

export type KnowledgeRetrievalTraceStageStatus = 'available' | 'empty' | 'unavailable' | 'invalid'

export type KnowledgeRetrievalTraceCoverageStatus = 'complete' | 'partial' | 'unavailable'

export type KnowledgeRetrievalTraceProjectionErrorCode =
  | 'invalid_consumer_type'
  | 'invalid_created_at'
  | 'invalid_trace_id'
  | 'invalid_token_estimate'
  | 'lexical_results_invalid'
  | 'selected_results_invalid'
  | 'vector_results_invalid'
  | 'fused_results_invalid'

export type KnowledgeRetrievalTraceCoverageLimitation =
  | 'lexical_results_unavailable'
  | 'selected_results_unavailable'
  | 'vector_results_unavailable'
  | 'fused_results_unavailable'
  | KnowledgeRetrievalTraceProjectionErrorCode

export interface KnowledgeRetrievalTraceStageProjection {
  status: KnowledgeRetrievalTraceStageStatus
  result_count: number
}

export interface KnowledgeRetrievalTraceProductProjection {
  schema: typeof KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_SCHEMA
  trace_ref: string | null
  created_at: string | null
  consumer_classification: KnowledgeRetrievalTraceConsumerClassification
  query_fingerprint: null
  query_fingerprint_status: 'unavailable_legacy_trace'
  stages: {
    lexical: KnowledgeRetrievalTraceStageProjection
    vector: KnowledgeRetrievalTraceStageProjection
    fused: KnowledgeRetrievalTraceStageProjection
    selected: KnowledgeRetrievalTraceStageProjection
  }
  selected_count: number
  token_estimate: number | null
  coverage: {
    status: KnowledgeRetrievalTraceCoverageStatus
    total_stage_count: 4
    available_stage_count: number
    populated_stage_count: number
    limitations: KnowledgeRetrievalTraceCoverageLimitation[]
  }
  errors: {
    count: number
    codes: KnowledgeRetrievalTraceProjectionErrorCode[]
  }
}

/**
 * Per-stage array lengths the *database* already computed, so a caller that needs only the counts
 * never has to fetch the payload to produce them (issue 0900).
 *
 * The stored stages are `jsonb`, which node-postgres materialises into JavaScript before this
 * projector ever runs: on the trace list that meant parsing 300-390 KB of stored payload per
 * request to emit four numbers. `jsonb_array_length` in the select list produces the same numbers
 * for the shape every real row has. A field is `null` or absent when the database could not decide
 * -- the stored value is not a JSON array -- and the projector then falls back to reading the value
 * itself, which is where `invalid` and `unavailable` go on being decided exactly as before.
 */
export interface KnowledgeRetrievalTraceStoredArrayCounts {
  lexical_result_count?: number | null
  vector_result_count?: number | null
  fused_result_count?: number | null
  selected_result_count?: number | null
}

export type KnowledgeRetrievalTracePresentationInput = Pick<
  AIRetrievalTraceTable,
  | 'id'
  | 'consumer_type'
  | 'lexical_results_json'
  | 'vector_results_json'
  | 'fused_results_json'
  | 'selected_knowledge_record_ids'
  | 'token_estimate'
  | 'created_at'
> &
  KnowledgeRetrievalTraceStoredArrayCounts

const CONSUMER_CLASSIFICATIONS = new Set<AIRetrievalTraceTable['consumer_type']>([
  'chat',
  'ai_employee',
  'semantic_search',
  'workflow',
  'builder_preview',
])

interface ParsedStoredArray {
  projection: KnowledgeRetrievalTraceStageProjection
  invalid: boolean
}

function parseStoredArray(value: unknown): ParsedStoredArray {
  if (value === null || value === undefined || value === '') {
    return {
      projection: { status: 'unavailable', result_count: 0 },
      invalid: false,
    }
  }

  let parsed: unknown = value
  for (let depth = 0; depth < 2 && typeof parsed === 'string'; depth += 1) {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return {
        projection: { status: 'invalid', result_count: 0 },
        invalid: true,
      }
    }
  }

  if (!Array.isArray(parsed)) {
    return {
      projection: { status: 'invalid', result_count: 0 },
      invalid: true,
    }
  }

  return {
    projection: {
      status: parsed.length === 0 ? 'empty' : 'available',
      result_count: parsed.length,
    },
    invalid: false,
  }
}

/**
 * The count the database supplied, when it supplied one. Anything else -- absent, `null`, or a
 * value that is not a whole non-negative number -- means the database did not decide, and the
 * stored value is read instead.
 */
function storedArrayFromCount(count: number | null | undefined): ParsedStoredArray | null {
  if (count === null || count === undefined) return null
  const length = Number(count)
  if (!Number.isSafeInteger(length) || length < 0) return null
  return {
    projection: { status: length === 0 ? 'empty' : 'available', result_count: length },
    invalid: false,
  }
}

/** The database's count when there is one; otherwise the stored payload, parsed as it always was. */
function storedArrayProjection(
  value: () => unknown,
  count: number | null | undefined
): ParsedStoredArray {
  return storedArrayFromCount(count) ?? parseStoredArray(value())
}

function projectTraceReference(id: unknown): string | null {
  if (typeof id !== 'string' || id.length === 0) return null
  return `retrieval_trace:sha256:${createHash('sha256').update(id).digest('hex')}`
}

function projectCreatedAt(createdAt: unknown): string | null {
  const date = createdAt instanceof Date ? createdAt : new Date(String(createdAt))
  if (!Number.isFinite(date.getTime())) return null
  return date.toISOString()
}

function projectConsumerType(consumerType: unknown): KnowledgeRetrievalTraceConsumerClassification {
  return CONSUMER_CLASSIFICATIONS.has(consumerType as AIRetrievalTraceTable['consumer_type'])
    ? (consumerType as AIRetrievalTraceTable['consumer_type'])
    : 'unknown'
}

function projectTokenEstimate(tokenEstimate: unknown): number | null {
  if (
    typeof tokenEstimate !== 'number' ||
    !Number.isSafeInteger(tokenEstimate) ||
    tokenEstimate < 0
  ) {
    return null
  }
  return tokenEstimate
}

export class KnowledgeRetrievalTracePresentationService {
  toProductProjection(
    trace: KnowledgeRetrievalTracePresentationInput
  ): KnowledgeRetrievalTraceProductProjection {
    // The payload accessors are thunks so a row that carries its counts is never even read for
    // the stages it counted: the point of issue 0900 is that the big columns stay untouched.
    const lexical = storedArrayProjection(
      () => trace.lexical_results_json,
      trace.lexical_result_count
    )
    const vector = storedArrayProjection(() => trace.vector_results_json, trace.vector_result_count)
    const fused = storedArrayProjection(() => trace.fused_results_json, trace.fused_result_count)
    const selected = storedArrayProjection(
      () => trace.selected_knowledge_record_ids,
      trace.selected_result_count
    )
    const stages = {
      lexical: lexical.projection,
      vector: vector.projection,
      fused: fused.projection,
      selected: selected.projection,
    }

    const errors: KnowledgeRetrievalTraceProjectionErrorCode[] = []
    if (lexical.invalid) errors.push('lexical_results_invalid')
    if (vector.invalid) errors.push('vector_results_invalid')
    if (fused.invalid) errors.push('fused_results_invalid')
    if (selected.invalid) errors.push('selected_results_invalid')

    const traceRef = projectTraceReference(trace.id)
    if (!traceRef) errors.push('invalid_trace_id')

    const createdAt = projectCreatedAt(trace.created_at)
    if (!createdAt) errors.push('invalid_created_at')

    const consumerClassification = projectConsumerType(trace.consumer_type)
    if (consumerClassification === 'unknown') errors.push('invalid_consumer_type')

    const tokenEstimate = projectTokenEstimate(trace.token_estimate)
    if (trace.token_estimate !== null && tokenEstimate === null) {
      errors.push('invalid_token_estimate')
    }

    const stageEntries = Object.entries(stages) as Array<
      [keyof typeof stages, KnowledgeRetrievalTraceStageProjection]
    >
    const limitations: KnowledgeRetrievalTraceCoverageLimitation[] = [...errors]
    for (const [stage, projection] of stageEntries) {
      if (projection.status === 'unavailable') {
        limitations.push(`${stage}_results_unavailable`)
      }
    }

    const availableStageCount = stageEntries.filter(
      ([, projection]) => projection.status === 'available' || projection.status === 'empty'
    ).length
    const populatedStageCount = stageEntries.filter(
      ([, projection]) => projection.status === 'available'
    ).length
    const coverageStatus: KnowledgeRetrievalTraceCoverageStatus =
      availableStageCount === stageEntries.length
        ? 'complete'
        : availableStageCount === 0
          ? 'unavailable'
          : 'partial'

    return {
      schema: KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_SCHEMA,
      trace_ref: traceRef,
      created_at: createdAt,
      consumer_classification: consumerClassification,
      // Legacy query_hash is intentionally ignored: deterministic hashes of
      // low-entropy query text remain dictionary-testable.
      query_fingerprint: null,
      query_fingerprint_status: 'unavailable_legacy_trace',
      stages,
      selected_count: selected.projection.result_count,
      token_estimate: tokenEstimate,
      coverage: {
        status: coverageStatus,
        total_stage_count: 4,
        available_stage_count: availableStageCount,
        populated_stage_count: populatedStageCount,
        limitations,
      },
      errors: {
        count: errors.length,
        codes: errors,
      },
    }
  }
}

const knowledgeRetrievalTracePresentationService = new KnowledgeRetrievalTracePresentationService()

export function presentKnowledgeRetrievalTrace(
  trace: KnowledgeRetrievalTracePresentationInput
): KnowledgeRetrievalTraceProductProjection {
  return knowledgeRetrievalTracePresentationService.toProductProjection(trace)
}

/* ------------------------------------------------------------------------------------------------
 * Atomic Unit representation inspection (AU5 C13-b2).
 *
 * Same boundary, same pattern: a whitelist projection over what the representation store persists,
 * gated by the workspace-manager authority the trace routes already use. The projector is fed the
 * store's inspection entries (binding + bounded artifact preview) and emits only the fields below;
 * owner identity (tenant, workspace, fingerprint, meaning hash, head key), lineage refs, operation
 * ids and the binding's own id never leave. The rendered-text prefix is the one field whose
 * disclosure depends on the reader, and that dependency is a declared contract value, not a guard
 * side effect, so a widened route guard can never widen the text on its own.
 * ---------------------------------------------------------------------------------------------- */

import type {
  AtomicUnitRepresentationInspection,
  AtomicUnitRepresentationInspectionEntry,
} from './atomic-units/AtomicUnitRepresentationStore'
import type { AtomicUnitEffectiveRollout } from './atomic-units/AtomicUnitRolloutService'

export const KNOWLEDGE_UNIT_REPRESENTATION_INSPECTION_SCHEMA =
  'sara.knowledge-unit-representation-inspection.v1'

export const KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT = {
  minimum_authority: 'workspace_manager',
  ordinary_member_access: 'deny',
  /** The rendered-text prefix is disclosed at this authority and withheld below it. */
  artifact_preview_authority: 'workspace_manager',
  /** Cut at the database; the projector never sees more than this many characters. */
  artifact_preview_max_chars: 160,
} as const

export type KnowledgeReaderAuthority = 'ordinary_member' | 'workspace_manager'

export type KnowledgeUnitRepresentationArtifactStatus =
  | 'available'
  | 'superseded'
  | 'missing'
  | 'none'
  | 'unreadable'

export type KnowledgeUnitRepresentationPreviewStatus =
  | 'available'
  | 'redacted_for_role'
  | 'unavailable'

export type KnowledgeUnitRepresentationStalenessReason =
  | 'exposure_state_stale'
  | 'artifact_superseded'

export interface KnowledgeUnitRepresentationProjection {
  representation_kind: 'canonical'
  language: string
  owner_kind: 'stored_unit' | 'virtual_unit'
  owner_head_version: number | null
  exposure_state: 'pending' | 'active' | 'stale' | 'blocked' | 'hidden'
  binding_version: number
  representation_revision: {
    contract: string
    renderer: string
    /** A short handle on the owner generation fence, enough to compare two rows, never the owner. */
    owner_generation_ref: string
  }
  embedding_revision: {
    provider: string
    model: string
    runtime: string
    dimensions: number
    index_contract: string
  } | null
  staleness: {
    stale: boolean
    since_binding_version: number | null
    since: string | null
    reason: KnowledgeUnitRepresentationStalenessReason | null
  }
  artifact: {
    status: KnowledgeUnitRepresentationArtifactStatus
    /** `rag_chunk:<id>` -- the chunk row the retrieval index actually serves. */
    artifact_ref: string | null
    rendered_text_hash: string | null
    token_count: number | null
    preview: {
      status: KnowledgeUnitRepresentationPreviewStatus
      text: string | null
      truncated: boolean
      max_chars: number
    }
    error_code: string | null
  }
  updated_at: string
}

export type KnowledgeUnitRepresentationEmptyReason =
  | 'unit_unknown'
  | 'capability_not_enabled'
  | 'store_absent'
  | 'store_unavailable'
  | 'no_bindings'

export type KnowledgeUnitRepresentationOmissionCode =
  | 'rollout_unreadable'
  | 'unit_unverified'
  | 'representation_store_absent'
  | 'representation_store_unavailable'
  | 'binding_invalid'

export interface KnowledgeUnitRepresentationOmission {
  code: KnowledgeUnitRepresentationOmissionCode
  reason: string
}

export interface KnowledgeUnitRepresentationCapabilityProjection {
  id: string
  version: string
  cell_id: string
  state: AtomicUnitEffectiveRollout['state'] | 'unreadable'
  stage: AtomicUnitEffectiveRollout['stage'] | null
  enabled: boolean
  materialization_enabled: boolean
  reason: string
}

export interface KnowledgeUnitRepresentationInspectionProjection {
  schema: typeof KNOWLEDGE_UNIT_REPRESENTATION_INSPECTION_SCHEMA
  unit_id: string
  unit_status: 'found' | 'unknown' | 'unverified'
  reader_authority: KnowledgeReaderAuthority
  capability: KnowledgeUnitRepresentationCapabilityProjection
  representations: KnowledgeUnitRepresentationProjection[]
  returned_count: number
  /** Why the list is empty, when it is. `null` whenever at least one representation is listed. */
  empty_reason: KnowledgeUnitRepresentationEmptyReason | null
  omissions: KnowledgeUnitRepresentationOmission[]
}

export interface KnowledgeUnitRepresentationInspectionInput {
  unit_id: string
  unit_status: 'found' | 'unknown' | 'unverified'
  reader: { authority: KnowledgeReaderAuthority }
  capability: KnowledgeUnitRepresentationCapabilityProjection
  /** `null` when the store was not read: the cell is off, the unit is unknown, or the read failed. */
  inspection: AtomicUnitRepresentationInspection | null
  /**
   * `absent` is the schema-not-applied case (SQLSTATE 42P01/42703 on the binding table or the
   * owner columns); `unavailable` is every other failed read. Both are disclosed, never thrown.
   */
  store_failure: { kind: 'absent' | 'unavailable'; reason: string } | null
  omissions?: KnowledgeUnitRepresentationOmission[]
}

function shortGenerationRef(hash: string): string {
  return `owner_generation:${hash.slice(0, 12)}`
}

function artifactRefOf(entry: AtomicUnitRepresentationInspectionEntry): string | null {
  const artifact = entry.artifact
  switch (artifact.status) {
    case 'none':
      return null
    case 'available':
    case 'superseded':
      return `rag_chunk:${artifact.preview.rag_chunk_id}`
    case 'missing':
    case 'unreadable':
      return `rag_chunk:${artifact.rag_chunk_id}`
  }
}

export function presentAtomicUnitRepresentation(
  entry: AtomicUnitRepresentationInspectionEntry,
  reader: { authority: KnowledgeReaderAuthority }
): KnowledgeUnitRepresentationProjection {
  const binding = entry.binding
  const maxChars = KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.artifact_preview_max_chars
  const previewAllowed =
    reader.authority ===
    KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.artifact_preview_authority

  const artifact = entry.artifact
  const hasPreview = artifact.status === 'available' || artifact.status === 'superseded'
  const preview = hasPreview ? artifact.preview : null

  const stalenessReason: KnowledgeUnitRepresentationStalenessReason | null =
    binding.exposure_state === 'stale'
      ? 'exposure_state_stale'
      : artifact.status === 'superseded'
        ? 'artifact_superseded'
        : null

  return {
    representation_kind: binding.representation_kind,
    language: binding.language,
    owner_kind: entry.owner_kind,
    owner_head_version: binding.owner.kind === 'stored_unit' ? binding.owner.head_version : null,
    exposure_state: binding.exposure_state,
    binding_version: binding.binding_version,
    representation_revision: {
      contract: binding.representation_revision.representation_contract,
      renderer: binding.representation_revision.renderer,
      owner_generation_ref: shortGenerationRef(binding.owner_generation_hash),
    },
    embedding_revision: binding.embedding_revision
      ? {
          provider: binding.embedding_revision.provider,
          model: binding.embedding_revision.model,
          runtime: binding.embedding_revision.runtime,
          dimensions: binding.embedding_revision.dimensions,
          index_contract: binding.embedding_revision.index_contract,
        }
      : null,
    staleness: {
      stale: stalenessReason !== null,
      since_binding_version: stalenessReason ? binding.binding_version : null,
      since: stalenessReason ? binding.updated_at : null,
      reason: stalenessReason,
    },
    artifact: {
      status: artifact.status,
      artifact_ref: artifactRefOf(entry),
      rendered_text_hash: preview ? preview.chunk_hash : null,
      token_count: preview ? preview.token_count : null,
      preview: {
        status: !preview ? 'unavailable' : previewAllowed ? 'available' : 'redacted_for_role',
        text: preview && previewAllowed ? preview.text_prefix.slice(0, maxChars) : null,
        truncated: preview ? preview.text_truncated : false,
        max_chars: maxChars,
      },
      error_code: artifact.status === 'unreadable' ? artifact.error_code : null,
    },
    updated_at: binding.updated_at,
  }
}

export function presentAtomicUnitRepresentationInspection(
  input: KnowledgeUnitRepresentationInspectionInput
): KnowledgeUnitRepresentationInspectionProjection {
  const omissions: KnowledgeUnitRepresentationOmission[] = [...(input.omissions ?? [])]
  if (input.store_failure) {
    omissions.push({
      code:
        input.store_failure.kind === 'absent'
          ? 'representation_store_absent'
          : 'representation_store_unavailable',
      reason: input.store_failure.reason,
    })
  }
  const representations = input.inspection
    ? input.inspection.representations.map((entry) =>
        presentAtomicUnitRepresentation(entry, input.reader)
      )
    : []
  if (input.inspection) omissions.push(...input.inspection.omissions)

  let emptyReason: KnowledgeUnitRepresentationEmptyReason | null = null
  if (representations.length === 0) {
    if (input.unit_status === 'unknown') emptyReason = 'unit_unknown'
    else if (input.store_failure)
      emptyReason = input.store_failure.kind === 'absent' ? 'store_absent' : 'store_unavailable'
    else if (!input.capability.enabled) emptyReason = 'capability_not_enabled'
    else emptyReason = 'no_bindings'
  }

  return {
    schema: KNOWLEDGE_UNIT_REPRESENTATION_INSPECTION_SCHEMA,
    unit_id: input.unit_id,
    unit_status: input.unit_status,
    reader_authority: input.reader.authority,
    capability: input.capability,
    representations,
    returned_count: representations.length,
    empty_reason: emptyReason,
    omissions,
  }
}
