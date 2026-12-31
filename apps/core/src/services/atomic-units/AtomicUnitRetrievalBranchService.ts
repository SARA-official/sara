import {
  RETRIEVAL_ATOMIC_CANDIDATE_REF_PREFIX,
  RETRIEVAL_ATOMIC_INDEX_CONTRACT,
  type RetrievalAtomicFusionComponent,
  type RetrievalBranchCoverageStatus,
  type RetrievalCoverageGap,
  type RetrievalGatewayRequest,
  type RetrievalGatewayResult,
  type RetrievalRankingScore,
  type RetrievalStableSourceRef,
} from '../retrieval/RetrievalGatewayContracts'
import type {
  AtomicUnitConsumerCohort,
  AtomicUnitConsumerRouteCell,
  AtomicUnitConsumerRouteDecision,
} from './AtomicUnitConsumerRoutingService'
import { atomicUnitConsumerRouteFenceMatches } from './AtomicUnitConsumerRoutingService'
import { resolveAtomicUnitAu5Route, type AtomicUnitAu5RouteResolver } from './AtomicUnitAu5Routing'

/**
 * AU-M05 / C10 — the Atomic Unit branch of the Retrieval Gateway.
 *
 * The gateway executes the `atomic` branch itself (provider `atomic()` in
 * `RetrievalGatewayService`) and fuses it with sparse, dense, and graph like any
 * other branch. This module owns only what the gateway must not know:
 *
 *  - the admission policy for one representation candidate
 *    (`evaluateAtomicUnitRetrievalCandidate`), reused by the provider so every
 *    rejected Unit is counted as an exclusion instead of vanishing;
 *  - the rollout fence: whether this call's consumer cell admits the branch,
 *    and whether the grant was still current when the read finished;
 *  - the consumer-facing envelope that reports which read path was primary and
 *    why a fallback happened.
 *
 * It never re-ranks, never re-fuses, and never owns a budget or a continuation
 * token. The consumer-facing `result` is the gateway result untouched; the
 * `atomic` summary next to it is a read-only projection of the Units the
 * gateway already fused, kept for telemetry and the C11 chat consumer.
 */

export const ATOMIC_UNIT_RETRIEVAL_BRANCH_SCHEMA = 'sara.atomic-unit-retrieval-branch.v1' as const
export const ATOMIC_UNIT_RETRIEVAL_CELL_ID = 'au5.c9.retrieval-gateway.v1' as const

const MAX_LINEAGE_REFS = 100
const RESTRICTED_SENSITIVITY = 'restricted'

export interface AtomicUnitRetrievalLineageState {
  object_ref: string
  source_ref: RetrievalStableSourceRef
  visible: boolean
  deleted: boolean
  no_ai_usage: boolean
  stale: boolean
}

/**
 * One row of the representation index as the provider sees it: the binding,
 * the head that currently points at the owning Unit (if any), the Unit's own
 * label/validity/sensitivity (if the owner is a stored Unit), and every source
 * the Unit was derived from.
 */
export interface AtomicUnitRetrievalRepresentationCandidate {
  binding_ref: string
  owner_kind: 'stored_unit' | 'virtual_unit'
  owner_key: string
  unit_id: string | null
  head_key: string | null
  head_version: number | null
  head: Readonly<{
    exposure_state: 'active' | 'contested' | 'inactive' | 'hidden'
    head_version: number
    current_unit_id: string | null
  }> | null
  unit: Readonly<{
    label_key: string
    label_schema_version: number
    valid_from: string | null
    valid_until: string | null
    sensitivity: string
  }> | null
  semantic_fingerprint: string
  lineage: readonly AtomicUnitRetrievalLineageState[]
}

export type AtomicUnitRetrievalExclusionCode =
  | 'virtual_owner_unsupported'
  | 'invalid_contract'
  | 'head_not_current'
  | 'head_hidden'
  | 'head_contested'
  | 'head_inactive'
  | 'head_version_mismatch'
  | 'unit_not_valid_as_of'
  | 'unit_restricted'
  | 'lineage_missing'
  | 'lineage_deleted'
  | 'lineage_no_ai_usage'
  | 'lineage_not_visible'
  | 'lineage_stale'

export type AtomicUnitRetrievalCandidateVerdict =
  | Readonly<{
      admitted: true
      unit_id: string
      label_key: string
      label_schema_version: number
      head_key: string | null
      head_version: number | null
    }>
  | Readonly<{ admitted: false; code: AtomicUnitRetrievalExclusionCode; message: string }>

function rejected(
  code: AtomicUnitRetrievalExclusionCode,
  message: string
): AtomicUnitRetrievalCandidateVerdict {
  return { admitted: false, code, message }
}

/**
 * Decides whether one representation candidate may become a direct Unit hit.
 * Order matters only for which reason is reported; every path is a counted
 * exclusion. Lineage is judged per source, so a Unit derived from several
 * sources is rejected when any one of them is deleted, withdrawn from AI use,
 * invisible, or no longer at the version the Unit was derived from — the same
 * rule the pre-C10 index reader applied.
 */
export function evaluateAtomicUnitRetrievalCandidate(
  candidate: AtomicUnitRetrievalRepresentationCandidate,
  asOf: string
): AtomicUnitRetrievalCandidateVerdict {
  const asOfMs = Date.parse(asOf)
  if (!Number.isFinite(asOfMs)) throw new Error('Atomic Unit retrieval requires a valid as-of time.')
  if (candidate.owner_kind !== 'stored_unit') {
    return rejected(
      'virtual_owner_unsupported',
      'Virtual Unit representations carry no label in the binding and are not admitted yet.'
    )
  }
  const headlessDevelopment = candidate.unit?.label_key.startsWith('dev.') &&
    candidate.head_key === null && candidate.head_version === null
  if (
    !candidate.unit_id?.trim() ||
    (!headlessDevelopment && (!candidate.head_key?.trim() || !Number.isSafeInteger(candidate.head_version))) ||
    !candidate.semantic_fingerprint.trim() ||
    !candidate.unit ||
    !candidate.unit.label_key.trim() ||
    !Number.isSafeInteger(candidate.unit.label_schema_version)
  ) {
    return rejected('invalid_contract', 'The representation binding does not identify one Unit.')
  }
  if (!headlessDevelopment) {
    if (!candidate.head || candidate.head.current_unit_id !== candidate.unit_id) {
      return rejected('head_not_current', 'No head currently points at this Unit.')
    }
    if (candidate.head.exposure_state !== 'active') {
      const code = `head_${candidate.head.exposure_state}` as AtomicUnitRetrievalExclusionCode
      return rejected(code, `The Unit head is ${candidate.head.exposure_state}.`)
    }
    if (candidate.head.head_version !== candidate.head_version) {
      return rejected(
        'head_version_mismatch',
        'The representation was rendered for a different head version.'
      )
    }
  }
  const validFrom = candidate.unit.valid_from ? Date.parse(candidate.unit.valid_from) : null
  const validUntil = candidate.unit.valid_until ? Date.parse(candidate.unit.valid_until) : null
  if (
    (validFrom != null && (!Number.isFinite(validFrom) || validFrom > asOfMs)) ||
    (validUntil != null && (!Number.isFinite(validUntil) || validUntil <= asOfMs))
  ) {
    return rejected('unit_not_valid_as_of', 'The Unit is outside its validity window.')
  }
  if (candidate.unit.sensitivity === RESTRICTED_SENSITIVITY) {
    return rejected('unit_restricted', 'Restricted Units are not retrievable.')
  }
  if (candidate.lineage.length === 0 || candidate.lineage.length > MAX_LINEAGE_REFS) {
    return rejected('lineage_missing', 'The Unit has no usable source lineage.')
  }
  for (const source of candidate.lineage) {
    if (source.deleted) return rejected('lineage_deleted', 'A source of the Unit was deleted.')
    if (source.no_ai_usage) {
      return rejected('lineage_no_ai_usage', 'A source of the Unit is withdrawn from AI use.')
    }
    if (!source.visible) return rejected('lineage_not_visible', 'A source of the Unit is not visible.')
    if (source.stale) {
      return rejected('lineage_stale', 'A source of the Unit changed since the Unit was derived.')
    }
  }
  return {
    admitted: true,
    unit_id: candidate.unit_id,
    label_key: candidate.unit.label_key,
    label_schema_version: candidate.unit.label_schema_version,
    head_key: candidate.head_key,
    head_version: candidate.head_version,
  }
}

export interface AtomicUnitRetrievalHit {
  candidate_ref: string
  unit_id: string
  label_key: string
  label_schema_version: number
  semantic_fingerprint: string
  head_version: number | null
  ranking_score: RetrievalRankingScore
  chunk_refs: readonly string[]
  source_refs: readonly RetrievalStableSourceRef[]
  source_lineage_hashes: readonly string[]
}

/**
 * Consumer-facing summary of the atomic branch of one gateway result. It is
 * derived from the fused result and adds nothing to it.
 */
export interface AtomicUnitRetrievalBranchResult {
  schema: typeof ATOMIC_UNIT_RETRIEVAL_BRANCH_SCHEMA
  status: 'success' | 'partial' | 'unavailable'
  index_contract: typeof RETRIEVAL_ATOMIC_INDEX_CONTRACT
  results: readonly AtomicUnitRetrievalHit[]
  /** Source-backed candidates that a returned Unit was derived from (information, never suppression). */
  deduplicated_legacy_candidate_refs: readonly string[]
  exclusions: Readonly<{ total: number; by_code: Readonly<Record<string, number>> }>
  coverage: Readonly<{
    status: RetrievalBranchCoverageStatus
    examined_count: number
    eligible_count: number
    returned_count: number
    next_cursor: string | null
    gaps: readonly RetrievalCoverageGap[]
  }>
  omitted_count: number
}

export interface AtomicUnitRetrievalGatewayEnvelope {
  primary: 'legacy' | 'atomic'
  /** The single fused gateway result. Identical to a pre-C10 result when the branch was withheld. */
  result: RetrievalGatewayResult
  atomic: AtomicUnitRetrievalBranchResult | null
  atomic_error: string | null
  fallback_reason: string | null
  omitted_count: number
  rollout_cell_id: string
  rollout_cell: Readonly<AtomicUnitConsumerRouteCell> | null
  rollout_stage: string
  rollout_decision_revision: string | null
}

export interface AtomicAwareRetrievalGateway {
  retrieve(
    request: RetrievalGatewayRequest,
    options?: { signal?: AbortSignal; atomic?: { admitted: boolean } }
  ): Promise<RetrievalGatewayResult>
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

/**
 * Reads the atomic branch out of a fused gateway result. Returns null when the
 * branch was not part of the request (withheld), so a withheld run carries no
 * atomic summary at all.
 */
export function summarizeAtomicUnitRetrievalBranch(
  result: RetrievalGatewayResult
): AtomicUnitRetrievalBranchResult | null {
  if (!result.fusion.coverage.requested_branches.includes('atomic')) return null
  const branchCoverage = result.fusion.coverage.branch_coverage.find(
    (item) => item.branch === 'atomic'
  )
  const gaps = result.coverage_gaps.filter((gap) => gap.branch === 'atomic')
  const byCode: Record<string, number> = {}
  let total = 0
  for (const exclusion of result.fusion.exclusions) {
    if (exclusion.branch !== 'atomic' || exclusion.disposition !== 'excluded') continue
    byCode[exclusion.code] = (byCode[exclusion.code] ?? 0) + 1
    total += 1
  }
  const hits: AtomicUnitRetrievalHit[] = []
  const lineageObjects = new Set<string>()
  for (const candidate of result.fusion.results) {
    const component = candidate.components.find(
      (item): item is RetrievalAtomicFusionComponent => item.branch === 'atomic'
    )
    if (!component) continue
    for (const ref of candidate.source_refs) if (ref.object_ref) lineageObjects.add(ref.object_ref)
    hits.push({
      candidate_ref: candidate.candidate_ref,
      unit_id: component.unit_id,
      label_key: component.label_key,
      label_schema_version: component.label_schema_version,
      semantic_fingerprint: component.semantic_fingerprint,
      head_version: component.head_version,
      ranking_score: {
        kind: candidate.ranking_score.kind,
        calibration: candidate.ranking_score.calibration,
        value: candidate.ranking_score.value,
      },
      chunk_refs: unique(
        candidate.source_refs.filter((ref) => ref.kind === 'chunk').map((ref) => ref.ref)
      ).sort(),
      source_refs: candidate.source_refs.filter((ref) => ref.kind !== 'chunk'),
      source_lineage_hashes: unique(
        candidate.source_refs
          .filter((ref) => ref.kind !== 'chunk' && ref.source_hash)
          .map((ref) => ref.source_hash as string)
      ).sort(),
    })
  }
  const deduplicatedLegacy = result.fusion.results
    .filter(
      (candidate) =>
        !candidate.candidate_ref.startsWith(RETRIEVAL_ATOMIC_CANDIDATE_REF_PREFIX) &&
        lineageObjects.has(candidate.object_ref)
    )
    .map((candidate) => candidate.candidate_ref)
    .sort()
  const coverageStatus = branchCoverage?.status ?? 'unavailable'
  return {
    schema: ATOMIC_UNIT_RETRIEVAL_BRANCH_SCHEMA,
    status:
      coverageStatus === 'unavailable'
        ? 'unavailable'
        : coverageStatus === 'partial'
          ? 'partial'
          : 'success',
    index_contract: RETRIEVAL_ATOMIC_INDEX_CONTRACT,
    results: hits,
    deduplicated_legacy_candidate_refs: deduplicatedLegacy,
    exclusions: { total, by_code: byCode },
    coverage: {
      status: coverageStatus,
      examined_count: branchCoverage?.examined_count ?? 0,
      eligible_count: branchCoverage?.eligible_count ?? 0,
      returned_count: branchCoverage?.returned_count ?? 0,
      next_cursor: branchCoverage?.next_cursor ?? null,
      gaps,
    },
    omitted_count: 0,
  }
}

function envelope(input: {
  primary: 'legacy' | 'atomic'
  result: RetrievalGatewayResult
  atomic: AtomicUnitRetrievalBranchResult | null
  atomic_error: string | null
  fallback_reason: string | null
  route: AtomicUnitConsumerRouteDecision | null
}): AtomicUnitRetrievalGatewayEnvelope {
  return {
    primary: input.primary,
    result: input.result,
    atomic: input.atomic,
    atomic_error: input.atomic_error,
    fallback_reason: input.fallback_reason,
    omitted_count: input.atomic?.omitted_count ?? 0,
    rollout_cell_id: input.route?.cell.cell_id ?? ATOMIC_UNIT_RETRIEVAL_CELL_ID,
    rollout_cell: input.route?.cell ?? null,
    rollout_stage: input.route?.rollout.stage ?? 'unavailable',
    rollout_decision_revision: input.route?.rollout.decision_revision ?? null,
  }
}

export class AtomicUnitRetrievalBranchService {
  constructor(
    private readonly gateway: AtomicAwareRetrievalGateway,
    private readonly routing: AtomicUnitAu5RouteResolver
  ) {}

  async retrieve(
    input: Readonly<{
      request: RetrievalGatewayRequest
      cohort: AtomicUnitConsumerCohort
      signal?: AbortSignal
    }>
  ): Promise<AtomicUnitRetrievalGatewayEnvelope> {
    const resolve = () =>
      resolveAtomicUnitAu5Route(this.routing, 'retrieval', {
        tenantId: input.request.tenant_id,
        cohort: input.cohort,
      }).catch(() => null)
    const route = await resolve()
    input.signal?.throwIfAborted()
    const admitted = Boolean(route && (route.shadow_read_enabled || route.primary_read === 'atomic'))
    if (!route || !admitted) {
      const result = await this.gateway.retrieve(input.request, {
        signal: input.signal,
        atomic: { admitted: false },
      })
      return envelope({
        primary: 'legacy',
        result,
        atomic: null,
        atomic_error: route ? null : 'ATOMIC_ROUTE_UNAVAILABLE',
        fallback_reason: null,
        route,
      })
    }

    let result: RetrievalGatewayResult
    try {
      result = await this.gateway.retrieve(input.request, {
        signal: input.signal,
        atomic: { admitted: true },
      })
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason ?? error
      if (route.primary_read === 'atomic' && !route.fallback_allowed) throw error
      const legacyOnly = await this.gateway.retrieve(input.request, {
        signal: input.signal,
        atomic: { admitted: false },
      })
      return envelope({
        primary: 'legacy',
        result: legacyOnly,
        atomic: null,
        atomic_error: error instanceof Error ? error.message.slice(0, 200) : 'ATOMIC_BRANCH_FAILED',
        fallback_reason: route.primary_read === 'atomic' ? 'ATOMIC_BRANCH_FAILED' : null,
        route,
      })
    }
    input.signal?.throwIfAborted()

    const currentRoute = await resolve()
    input.signal?.throwIfAborted()
    if (!currentRoute || !atomicUnitConsumerRouteFenceMatches(route, currentRoute)) {
      // The grant changed while the branch ran: its output must not reach the
      // consumer. Re-run without the branch rather than hand out fused Units.
      const legacyOnly = await this.gateway.retrieve(input.request, {
        signal: input.signal,
        atomic: { admitted: false },
      })
      return envelope({
        primary: 'legacy',
        result: legacyOnly,
        atomic: null,
        atomic_error: 'ATOMIC_ROLLOUT_STALE',
        fallback_reason: route.primary_read === 'atomic' ? 'ATOMIC_ROLLOUT_STALE' : null,
        route: currentRoute ?? route,
      })
    }

    const atomic = summarizeAtomicUnitRetrievalBranch(result)
    const branchUnavailable = !atomic || atomic.coverage.status === 'unavailable'
    const unavailableCode = atomic?.coverage.gaps[0]?.code ?? 'ATOMIC_BRANCH_UNAVAILABLE'
    if (route.primary_read === 'atomic' && branchUnavailable) {
      return envelope({
        primary: 'legacy',
        result,
        atomic,
        atomic_error: unavailableCode,
        fallback_reason: unavailableCode,
        route,
      })
    }
    return envelope({
      primary: route.primary_read,
      result,
      atomic,
      atomic_error: branchUnavailable ? unavailableCode : null,
      fallback_reason: null,
      route,
    })
  }
}

interface AtomicUnitRetrievalBranchPort {
  retrieve(
    input: Readonly<{
      request: RetrievalGatewayRequest
      cohort: AtomicUnitConsumerCohort
      signal?: AbortSignal
    }>
  ): Promise<AtomicUnitRetrievalGatewayEnvelope>
}

/**
 * A fallback the envelope reports must survive into the gateway result the
 * production consumers actually hold, or it was never disclosed: the planner
 * node stores `fusion.coverage` and the chat projection reads the run's gap
 * codes from there. When the Atomic branch was the primary read and the
 * consumer got the legacy branches instead, that fact becomes a coverage gap
 * with the fallback reason as its stable code. A run with no fallback returns
 * the gateway result untouched, so the default-off path stays identical to dev.
 */
export function discloseAtomicRetrievalFallback(
  envelope: Pick<AtomicUnitRetrievalGatewayEnvelope, 'result' | 'fallback_reason'>
): RetrievalGatewayResult {
  const { result, fallback_reason: reason } = envelope
  if (!reason) return result
  const code = reason.toLowerCase()
  const alreadyDisclosed = result.coverage_gaps.some(
    (gap) => gap.branch === 'atomic' && gap.code === code
  )
  if (alreadyDisclosed) return result
  const gap: RetrievalCoverageGap = {
    gap_ref: `atomic:${code}`,
    branch: 'atomic',
    code,
    severity: 'warning',
    message: `The Atomic Unit branch was the primary read but the answer came from the existing branches (${reason}).`,
    retryable: true,
    resume_token: null,
  }
  return {
    ...result,
    status: result.status === 'success' ? 'partial' : result.status,
    coverage_gaps: [...result.coverage_gaps, gap],
    fusion: {
      ...result.fusion,
      coverage: {
        ...result.fusion.coverage,
        complete_for_request: false,
        gaps: [...result.fusion.coverage.gaps, gap],
      },
    },
  }
}

/**
 * Production host: the object `WorkPlanner` and other callers hold as the
 * Retrieval Gateway. It only threads the control cohort through the rollout
 * fence and hands back the gateway's own fused result — no re-ranking. The
 * one thing it adds is the fallback disclosure above.
 */
export class AtomicUnitRetrievalGatewayHost {
  constructor(private readonly branch: AtomicUnitRetrievalBranchPort) {}

  async retrieve(
    request: RetrievalGatewayRequest,
    options: { signal?: AbortSignal } = {}
  ): Promise<RetrievalGatewayResult> {
    const envelope = await this.branch.retrieve({
      request,
      cohort: 'control',
      signal: options.signal,
    })
    return discloseAtomicRetrievalFallback(envelope)
  }
}
