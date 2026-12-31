/**
 * Client for the representation inspection surface
 * (`GET /api/knowledge/units/:unitId/representations`).
 *
 * The server hands back a whitelist projection of what a Unit is indexed as: kind, revisions,
 * exposure state, the artifact reference and a bounded preview of the indexed text -- never the
 * owner key, the lineage, or the whole rendered text. This client adds nothing to it.
 *
 * Two things it does add, because the panel cannot invent either of them: a failure *kind*, so
 * "you may not see this" reads differently from "this broke" and from "there is nothing here yet";
 * and a hard refusal to guess at a body it does not recognise, since a half-understood payload
 * rendered as an empty list is indistinguishable from a Unit with no representations.
 */

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export const KNOWLEDGE_UNIT_REPRESENTATION_SCHEMA =
  'sara.knowledge-unit-representation-inspection.v1'

export type KnowledgeRepresentationOwnerKind = 'stored_unit' | 'virtual_unit'
export type KnowledgeRepresentationExposureState =
  | 'pending'
  | 'active'
  | 'stale'
  | 'blocked'
  | 'hidden'
export type KnowledgeRepresentationArtifactStatus =
  | 'none'
  | 'available'
  | 'superseded'
  | 'missing'
  | 'unreadable'
export type KnowledgeRepresentationPreviewStatus = 'available' | 'redacted_for_role' | 'unavailable'
export type KnowledgeRepresentationEmptyReason =
  | 'unit_unknown'
  | 'capability_not_enabled'
  | 'store_absent'
  | 'store_unavailable'
  | 'no_bindings'
export type KnowledgeRepresentationOmissionCode =
  | 'rollout_unreadable'
  | 'unit_unverified'
  | 'representation_store_absent'
  | 'representation_store_unavailable'
  | 'binding_invalid'

export interface KnowledgeRepresentationEmbeddingRevision {
  provider: string
  model: string
  runtime: string
  dimensions: number
  index_contract: string
}

export interface KnowledgeRepresentationProjection {
  representation_kind: string
  language: string
  owner_kind: KnowledgeRepresentationOwnerKind
  owner_head_version: number | null
  exposure_state: KnowledgeRepresentationExposureState
  binding_version: number
  representation_revision: { contract: string; renderer: string; owner_generation_ref: string }
  embedding_revision: KnowledgeRepresentationEmbeddingRevision | null
  staleness: {
    stale: boolean
    since_binding_version: number | null
    since: string | null
    reason: string | null
  }
  artifact: {
    status: KnowledgeRepresentationArtifactStatus
    artifact_ref: string | null
    rendered_text_hash: string | null
    token_count: number | null
    preview: {
      status: KnowledgeRepresentationPreviewStatus
      text: string | null
      truncated: boolean
      max_chars: number
    }
    error_code: string | null
  }
  updated_at: string | null
}

export interface KnowledgeUnitRepresentationResult {
  schema: string
  unit_id: string
  unit_status: 'found' | 'unknown' | 'unverified'
  capability: {
    id: string
    version: string
    cell_id: string
    state: string
    stage: string | null
    enabled: boolean
    materialization_enabled: boolean
    reason: string
  }
  representations: KnowledgeRepresentationProjection[]
  returned_count: number
  empty_reason: KnowledgeRepresentationEmptyReason | null
  omissions: Array<{ code: KnowledgeRepresentationOmissionCode; reason: string }>
  reader_authority: 'workspace_manager' | 'ordinary_member'
}

/** `blocked` is a product state here, not an error: this surface is manager-only by contract. */
export type KnowledgeRepresentationFailureKind =
  | 'blocked'
  | 'unauthenticated'
  | 'not_wired'
  | 'failed'

export class KnowledgeRepresentationApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly kind: KnowledgeRepresentationFailureKind
  ) {
    super(message)
    this.name = 'KnowledgeRepresentationApiError'
  }
}

function failureKind(status: number): KnowledgeRepresentationFailureKind {
  if (status === 401) return 'unauthenticated'
  if (status === 403) return 'blocked'
  // A route that is not registered in this deployment is a wiring fact, not a server fault.
  if (status === 404) return 'not_wired'
  return 'failed'
}

export async function getUnitRepresentations(input: {
  unitId: string
  signal?: AbortSignal
}): Promise<KnowledgeUnitRepresentationResult> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/knowledge/units/${encodeURIComponent(input.unitId)}/representations`,
    { headers: await getAuthHeaders(), cache: 'no-store', signal: input.signal }
  )
  const body = (await response.json().catch(() => null)) as
    | (Partial<KnowledgeUnitRepresentationResult> & { error?: unknown; code?: unknown })
    | null

  if (!response.ok) {
    const code =
      typeof body?.code === 'string'
        ? body.code.slice(0, 100)
        : 'KNOWLEDGE_REPRESENTATION_READ_FAILED'
    const message =
      typeof body?.error === 'string'
        ? body.error
        : 'The representations of this unit could not be read.'
    throw new KnowledgeRepresentationApiError(
      message,
      code,
      response.status,
      failureKind(response.status)
    )
  }
  if (!body || !Array.isArray(body.representations) || typeof body.unit_status !== 'string') {
    throw new KnowledgeRepresentationApiError(
      'The representation list came back in a shape this page does not understand.',
      'INVALID_KNOWLEDGE_REPRESENTATION_RESPONSE',
      502,
      'failed'
    )
  }
  return {
    schema: typeof body.schema === 'string' ? body.schema : KNOWLEDGE_UNIT_REPRESENTATION_SCHEMA,
    unit_id: typeof body.unit_id === 'string' ? body.unit_id : input.unitId,
    unit_status: body.unit_status as KnowledgeUnitRepresentationResult['unit_status'],
    capability: body.capability as KnowledgeUnitRepresentationResult['capability'],
    representations: body.representations,
    returned_count: body.returned_count ?? body.representations.length,
    empty_reason: body.empty_reason ?? null,
    omissions: Array.isArray(body.omissions) ? body.omissions : [],
    reader_authority: body.reader_authority ?? 'workspace_manager',
  }
}
