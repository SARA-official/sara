import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * The object families whose detail routes mount the AU4 raw-units panel. `contact` joined them
 * when the contact route got the panel the initiative route already had; the resolution path is
 * generic over `object_type`, so this is the whole of the change on the client side.
 */
export type AtomicContextObjectType = 'initiative' | 'asset' | 'contact'
export type AtomicContextStatus = 'success' | 'partial' | 'unknown'

export interface AtomicContextObjectReference {
  object_ref_id: string
  object_type: string
  object_id: string
}

export interface AtomicContextLineageReference extends AtomicContextObjectReference {
  role: string
  source_version: string
  source_hash: string
  address_hash: string
  observed_at: string
}

export interface AtomicContextEvidenceReference extends AtomicContextLineageReference {
  locator_type: string
  visibility_scope: string
  trust_tier: string
}

export interface AtomicContextAssessment {
  assessment_id: string
  support_state: string
  confirmation_state: string
  authority_class: string
  confidence_kind: string
  calibrated_score?: number
  limitations: string[]
  assessed_at: string
}

export interface AtomicContextHead {
  head_key_hash: string
  head_version: number
  label_key: string
  label_major_version: number
  cardinality_key: string
  exposure_state: 'active' | 'contested'
  updated_at: string
}

export interface AtomicContextAssertion {
  unit_id: string
  unit_type: string
  label_key: string
  label_schema_version: number
  value_type: string
  value: unknown
  value_object_ref?: AtomicContextObjectReference
  qualifier_schema_version: number
  qualifiers: unknown
  assertion_group_id?: string
  condition_group_id?: string
  observed_at: string
  valid_from?: string
  valid_until?: string
  assessment: AtomicContextAssessment
  lineage: {
    semantic_fingerprint: string
    canonical_meaning_hash: string
    source_set_hash: string
    evidence_set_hash: string
    origin_kind: string
    origin_ref: string
    creation_operation_id: string
    sources: AtomicContextLineageReference[]
    evidence_refs: AtomicContextEvidenceReference[]
  }
}

export interface AtomicContextPreparedRequirement {
  profile_key: string
  lane_id: string
  lane_variant: string
  lane_version: string
  generation_number: number
  state: string
  freshness_status: 'unknown' | 'current' | 'stale' | 'expired'
  readiness_status:
    | 'unprepared'
    | 'preparing'
    | 'ready'
    | 'stale'
    | 'blocked'
    | 'error'
    | 'tombstoned'
  policy_status: string
  source_current: boolean
  output_fingerprint: string | null
  evaluated_at: string
  satisfied_at: string | null
}

export interface AtomicContextResponse {
  schema: 'sara.atomic-context-result.v1'
  status: AtomicContextStatus
  subject_refs: AtomicContextObjectReference[]
  units: Array<{ head: AtomicContextHead; assertion: AtomicContextAssertion }>
  contradictions: Array<{
    contradiction_group_id: string
    head: AtomicContextHead
    assertions: AtomicContextAssertion[]
    omitted_assertion_count: number
  }>
  coverage: {
    status: 'complete' | 'partial' | 'unavailable'
    scanned_head_count: number
    returned_head_count: number
    current_unit_count: number
    contradiction_count: number
    evidence_ref_count: number
    omitted_head_count: number
    omitted_assertion_count: number
    continuation_available: boolean
    scan_bound_reached: boolean
    prepared_requirements: AtomicContextPreparedRequirement[]
    missing_sources: Array<{
      reason_code: 'SOURCE_POLICY_FILTERED' | 'MISSING_LINEAGE' | 'LINEAGE_BOUND_EXCEEDED'
      count: number
    }>
    limitations: string[]
  }
  freshness: {
    state: 'current' | 'stale' | 'mixed' | 'unknown'
    basis: 'source_version_and_prepared_generation'
    latest_head_updated_at: string | null
    oldest_source_observed_at: string | null
  }
  missing_source_state: 'none' | 'detected' | 'unknown'
  omissions: {
    total_count: number
    policy_filtered_count: number
    missing_source_count: number
    lineage_bound_exceeded_count: number
    incomplete_head_count: number
    invalid_contradiction_count: number
    contract_rejected_count: number
    contract_rejected_head_count: number
    contract_rejected_assertion_count: number
    contested_assertion_count: number
  }
  omitted_count: number
  continuation_ref: string | null
  unit_set_hash: string
  prepared_generation: {
    state: 'current' | 'stale' | 'preparing' | 'blocked' | 'error' | 'mixed' | 'missing'
    generation_ref: string
    latest_generation_number: number | null
    requirements: AtomicContextPreparedRequirement[]
    omitted_count: number
  }
  limitations: string[]
}

/**
 * Historical assertion event. Exists only on the v2 envelope (`historicalEventSchema` in
 * `AtomicContextService.ts`); v1 has no timeline section at all.
 */
export interface AtomicContextHistoricalEvent {
  event_id: string
  event_type: 'historical_assertion'
  observed_at: string
  assertion: AtomicContextAssertion
}

/**
 * The v2 envelope, mirroring `atomicContextResponseV2Schema` in `AtomicContextService.ts`.
 *
 * v2 is v1 with `units`/`contradictions` moved under `current`, plus a timeline (`events`,
 * `events_continuation_ref`), three extra coverage counters, one extra omission counter, and two
 * optional collaborator sections. Every other field is byte-identical to v1, which is why the panel
 * can render either once it reads units through the accessors below.
 *
 * `GET /api/atomic-context/{objectRefId}` returns whichever version its handler produced -- the
 * route parses with `atomicContextResponseV2Schema` or `atomicContextResponseSchema` depending on
 * `context.schema` and sends the result through unchanged. On origin/dev the read path produces v2,
 * and this client accepted only v1, so every mount rendered the contract-failure state. v1
 * acceptance is deliberately kept rather than replaced: v1 is still produced elsewhere in Core
 * (`AtomicContextService.read`, and the same route when the handler returns it).
 */
export interface AtomicContextResponseV2 extends Omit<
  AtomicContextResponse,
  'schema' | 'units' | 'contradictions' | 'coverage' | 'omissions'
> {
  schema: 'sara.atomic-context-result.v2'
  current: {
    units: AtomicContextResponse['units']
    contradictions: AtomicContextResponse['contradictions']
  }
  events: AtomicContextHistoricalEvent[]
  coverage: AtomicContextResponse['coverage'] & {
    historical_event_count: number
    scanned_event_count: number
    omitted_event_count: number
  }
  omissions: AtomicContextResponse['omissions'] & {
    historical_event_count: number
  }
  events_continuation_ref: string | null
  // Additive, present only when the optional Core collaborators are wired.
  completeness?: unknown
  relations?: {
    schema: 'sara.semantic-unit-relation-view-result.v1'
    entries: {
      relation_class:
        | 'supersedes'
        | 'superseded_by'
        | 'invalidated'
        | 'derived_from'
        | 'supports'
        | 'contradicts'
        | 'inferred_business_relation'
        | 'object_link'
      owner: 'transition' | 'derivation_source' | 'evidence' | 'relation_candidate' | 'object_link'
      unit_id: string | null
      related_unit_id: string | null
      related_object_ref_id: string | null
      reason_code: string
      observed_at: string
    }[]
    coverage: {
      state: 'complete' | 'partial' | 'unknown'
      scanned_count: number
      returned_count: number
      omitted_count: number
    }
    limitations: string[]
  }
}

/** Either envelope version. Both are currently produced by Core; neither may be rejected. */
export type AtomicContextResult = AtomicContextResponse | AtomicContextResponseV2

export function isAtomicContextV2(result: AtomicContextResult): result is AtomicContextResponseV2 {
  return result.schema === 'sara.atomic-context-result.v2'
}

/**
 * Version-agnostic accessors. Core does the same narrowing on its own side
 * (`AtomicUnitCanonicalAgentContextHost.ts`), so this mirrors an existing pattern rather than
 * inventing one.
 */
export function atomicContextUnits(result: AtomicContextResult): AtomicContextResponse['units'] {
  return isAtomicContextV2(result) ? result.current.units : result.units
}

export function atomicContextContradictions(
  result: AtomicContextResult
): AtomicContextResponse['contradictions'] {
  return isAtomicContextV2(result) ? result.current.contradictions : result.contradictions
}

/** Empty on v1, which carries no timeline -- not an error, and not an omission to report. */
export function atomicContextEvents(result: AtomicContextResult): AtomicContextHistoricalEvent[] {
  return isAtomicContextV2(result) ? result.events : []
}

/**
 * Rebuilds a result with different units/contradictions, writing them back into whichever slot the
 * source version uses. Page merging needs this; without it a merge would have to flatten v2 into v1
 * and silently drop the timeline and both optional sections.
 */
export function withAtomicContextUnits(
  result: AtomicContextResult,
  units: AtomicContextResponse['units'],
  contradictions: AtomicContextResponse['contradictions']
): AtomicContextResult {
  return isAtomicContextV2(result)
    ? { ...result, current: { units, contradictions } }
    : { ...result, units, contradictions }
}

interface PreparedObjectLookupResponse {
  objects?: Array<{
    object_ref_id?: unknown
    object_type?: unknown
    object_id?: unknown
  }>
}

interface AtomicContextEnvelope {
  atomic_context?: AtomicContextResult
  error?: {
    code?: unknown
    message?: unknown
  }
}

export class AtomicContextApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'AtomicContextApiError'
  }

  get disabled(): boolean {
    return this.code === 'ATOMIC_CONTEXT_DISABLED'
  }
}

export async function resolveAtomicContextObjectRef(input: {
  objectType: AtomicContextObjectType
  objectId: string
}): Promise<string> {
  const params = new URLSearchParams({
    object_type: input.objectType,
    q: input.objectId,
    limit: '2',
  })
  const response = await fetch(
    `${getApiBaseUrl()}/api/prepared-objects/admin/workbench/objects?${params.toString()}`,
    { headers: await getAuthHeaders() }
  )
  const body = (await response.json().catch(() => null)) as PreparedObjectLookupResponse | null

  if (!response.ok) {
    throw new AtomicContextApiError(
      'Atomic context subject could not be resolved.',
      'ATOMIC_CONTEXT_SUBJECT_LOOKUP_FAILED',
      response.status
    )
  }

  const exactMatches = (body?.objects ?? []).filter(
    (object) => object.object_type === input.objectType && object.object_id === input.objectId
  )
  const objectRefId = exactMatches[0]?.object_ref_id
  if (exactMatches.length !== 1 || typeof objectRefId !== 'string') {
    throw new AtomicContextApiError(
      'Atomic context is not prepared for this object.',
      'ATOMIC_CONTEXT_SUBJECT_NOT_FOUND',
      404
    )
  }
  return objectRefId
}

export async function getAtomicContextPage(
  objectRefId: string,
  options: { after?: string; limit?: number } = {}
): Promise<AtomicContextResult> {
  const params = new URLSearchParams({ limit: String(options.limit ?? 20) })
  if (options.after) params.set('after', options.after)

  const response = await fetch(
    `${getApiBaseUrl()}/api/atomic-context/${encodeURIComponent(objectRefId)}?${params.toString()}`,
    { headers: await getAuthHeaders() }
  )
  const body = (await response.json().catch(() => null)) as AtomicContextEnvelope | null

  if (!response.ok) {
    const code =
      typeof body?.error?.code === 'string' ? body.error.code : 'ATOMIC_CONTEXT_READ_FAILED'
    const message =
      typeof body?.error?.message === 'string'
        ? body.error.message
        : 'Atomic context could not be loaded.'
    throw new AtomicContextApiError(message, code, response.status)
  }
  // Both live envelope versions are accepted. Pinning this to v1 alone is what made the panel
  // unrenderable: the route emits v2 on origin/dev, so every successful read was converted into a
  // contract failure here. An unrecognised schema still fails closed -- widened, not opened.
  // Narrowed on the value itself rather than on an extracted `schema` local, so the return needs no
  // cast: if neither comparison holds, `atomicContext` is one of the two known envelopes.
  const atomicContext = body?.atomic_context
  if (
    atomicContext?.schema !== 'sara.atomic-context-result.v1' &&
    atomicContext?.schema !== 'sara.atomic-context-result.v2'
  ) {
    throw new AtomicContextApiError(
      'Atomic context returned an unsupported response.',
      'ATOMIC_CONTEXT_CONTRACT_FAILED',
      500
    )
  }
  return atomicContext
}

export async function getAtomicContextForSubject(input: {
  objectType: AtomicContextObjectType
  objectId: string
}): Promise<AtomicContextResult> {
  const objectRefId = await resolveAtomicContextObjectRef(input)
  return getAtomicContextPage(objectRefId)
}
