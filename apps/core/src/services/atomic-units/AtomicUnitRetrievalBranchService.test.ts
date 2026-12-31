import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import {
  RETRIEVAL_ATOMIC_INDEX_CONTRACT,
  RETRIEVAL_FUSION_RESULT_VERSION,
  RETRIEVAL_FUSION_VERSION,
  RETRIEVAL_GATEWAY_REQUEST_VERSION,
  RETRIEVAL_GATEWAY_RESULT_VERSION,
  type RetrievalBranchKind,
  type RetrievalCoverageGap,
  type RetrievalExclusion,
  type RetrievalFusedCandidate,
  type RetrievalGatewayRequest,
  type RetrievalGatewayResult,
} from '../retrieval/RetrievalGatewayContracts'
import {
  AtomicUnitRetrievalBranchService,
  AtomicUnitRetrievalGatewayHost,
  evaluateAtomicUnitRetrievalCandidate,
  summarizeAtomicUnitRetrievalBranch,
  type AtomicUnitRetrievalRepresentationCandidate,
} from './AtomicUnitRetrievalBranchService'
import type { AtomicUnitConsumerRouteDecision } from './AtomicUnitConsumerRoutingService'
import { ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA } from './AtomicUnitRolloutService'

const AS_OF = '2026-07-13T12:00:00.000Z'

const request: RetrievalGatewayRequest = {
  schema: RETRIEVAL_GATEWAY_REQUEST_VERSION,
  tenant_id: 'tenant-1',
  capability_id: 'search',
  profile_id: 'chat',
  mode: 'search',
  query: 'decision',
  source_scope: 'prepared_objects',
  noise_policy: 'chat_default',
  budget_profile: 'deep',
  limit: 5,
}

function sourceCandidate(id: string, objectRef: string, rank = 1): RetrievalFusedCandidate {
  const score = {
    kind: 'ranking_score' as const,
    calibration: 'ranking_only' as const,
    value: 1 / rank,
  }
  return {
    candidate_ref: `candidate:${id}`,
    object_ref: objectRef,
    chunk_ref: `rag_chunk:${id}`,
    source_refs: [
      { ref: objectRef, kind: 'object', object_ref: objectRef, source_hash: 'h1', version: '1' },
    ],
    ranking_score: { ...score, fusion_version: RETRIEVAL_FUSION_VERSION },
    score_breakdown: { sparse: score, dense: null, graph: null, atomic: null },
    branch_support_count: 1,
    best_rank: rank,
    components: [],
    limitations: [],
  }
}

function atomicCandidate(unitId: string, objectRef: string, rank = 1): RetrievalFusedCandidate {
  const score = {
    kind: 'ranking_score' as const,
    calibration: 'ranking_only' as const,
    value: 1 / rank,
  }
  return {
    candidate_ref: `atomic_unit:${unitId}`,
    object_ref: objectRef,
    chunk_ref: `rag_chunk:rep-${unitId}`,
    source_refs: [
      { ref: objectRef, kind: 'source', object_ref: objectRef, source_hash: 'h1', version: '1' },
      {
        ref: `rag_chunk:rep-${unitId}`,
        kind: 'chunk',
        object_ref: objectRef,
        source_hash: 'chunk-hash',
        version: null,
      },
    ],
    ranking_score: { ...score, fusion_version: RETRIEVAL_FUSION_VERSION },
    score_breakdown: { sparse: null, dense: null, graph: null, atomic: score },
    branch_support_count: 1,
    best_rank: rank,
    components: [
      {
        branch: 'atomic',
        rank,
        branch_score: score,
        weight: 1.2,
        rrf_contribution: score,
        unit_id: unitId,
        label_key: 'decision.current',
        label_schema_version: 1,
        head_key: `head:${unitId}`,
        head_version: 1,
        semantic_fingerprint: `fingerprint-${unitId}`,
        owner_kind: 'stored_unit',
        representation_revision: {
          owner_generation: 'gen-1',
          representation_contract: 'sara.atomic-unit-representation.v1',
          renderer: 'fixture',
        },
        embedding_revision: {
          provider: 'fixture',
          model: 'fixture-embedding',
          runtime: 'fixture',
          dimensions: 8,
          index_contract: RETRIEVAL_ATOMIC_INDEX_CONTRACT,
        },
        embedding_model: 'fixture-embedding',
        vector_distance: 0.1,
      },
    ],
    limitations: [],
  }
}

function gatewayResult(input: {
  results: RetrievalFusedCandidate[]
  branches?: RetrievalBranchKind[]
  atomicCoverage?: 'complete' | 'partial' | 'unavailable' | 'absent'
  gaps?: RetrievalCoverageGap[]
  exclusions?: RetrievalExclusion[]
}): RetrievalGatewayResult {
  const branches = input.branches ?? ['sparse', 'dense', 'graph']
  const atomicCoverage = input.atomicCoverage ?? 'complete'
  const gaps = input.gaps ?? []
  return {
    schema: RETRIEVAL_GATEWAY_RESULT_VERSION,
    status: gaps.length ? 'partial' : 'success',
    request: {
      capability_id: request.capability_id,
      profile_id: request.profile_id,
      mode: request.mode,
      source_scope: request.source_scope,
      budget_profile: request.budget_profile,
      noise_policy: request.noise_policy,
    },
    execution: {
      requested_branches: branches,
      completed_branches: branches,
      duration_ms: 1,
      budget_ms: 100,
      budget_exhausted: false,
      background_continuation_allowed: false,
      raw_body_scan_executed: false,
      provider_payloads_included: false,
      scores_are_calibrated_confidence: false,
    },
    fusion: {
      schema: RETRIEVAL_FUSION_RESULT_VERSION,
      status: gaps.length ? 'partial' : 'success',
      fusion: {
        version: RETRIEVAL_FUSION_VERSION,
        algorithm: 'weighted_reciprocal_rank_fusion',
        rrf_k: 60,
        branch_weights: { sparse: 1, dense: 1, graph: 1, atomic: 1 },
        scores_are_calibrated_confidence: false,
      },
      results: input.results,
      coverage: {
        complete_for_request: gaps.length === 0,
        requested_branches: branches,
        completed_branches: branches,
        partial_branches: [],
        failed_branches: [],
        timed_out_branches: [],
        cancelled_branches: [],
        missing_branches: [],
        branch_coverage: branches
          .filter((branch) => branch !== 'atomic' || atomicCoverage !== 'absent')
          .map((branch) => ({
            branch,
            status: branch === 'atomic' && atomicCoverage !== 'absent' ? atomicCoverage : 'complete',
            examined_count: 3,
            eligible_count: 2,
            returned_count: input.results.length,
            remaining_estimate: 0,
            next_cursor: branch === 'atomic' && atomicCoverage === 'partial' ? 'atomic:after:3' : null,
          })),
        candidate_count_before_limit: input.results.length,
        returned_count: input.results.length,
        omitted_count: 0,
        gaps,
      },
      exclusions: input.exclusions ?? [],
      branch_failures: [],
      limitations: [],
    },
    evidence_packs: [],
    coverage_gaps: gaps,
    exclusions: input.exclusions ?? [],
    limitations: [],
  }
}

function route(
  primaryRead: 'legacy' | 'atomic',
  options: { fallback?: boolean; revision?: string | null; shadow?: boolean } = {}
): AtomicUnitConsumerRouteDecision {
  const enabled = primaryRead === 'atomic'
  const fallback = options.fallback ?? false
  return {
    schema: 'sara.atomic-unit-consumer-route.v1',
    tenant_id: request.tenant_id,
    cell: {
      cell_id: 'au5.c9.retrieval-gateway.v1',
      consumer_key: 'retrieval-gateway.atomic-unit-branch',
      object_family: 'prepared-object',
      profile_key: 'retrieval-gateway.v2',
      label_key: 'atomic-unit.retrieval-candidate',
      source_class: 'current-policy-visible-lineage',
      capability_id: 'atomic-units.retrieval-gateway',
      capability_version: '1.0.0',
    },
    cohort: 'control',
    primary_read: primaryRead,
    shadow_read_enabled: options.shadow ?? false,
    fallback_allowed: fallback,
    rollout: {
      schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
      tenant_id: request.tenant_id,
      capability_id: 'atomic-units.retrieval-gateway',
      capability_version: '1.0.0',
      stage: enabled ? (fallback ? 'preferred_with_fallback' : 'default') : 'disabled',
      enabled,
      shadow_evaluation_enabled: options.shadow ?? false,
      fixture_evaluation_enabled: false,
      materialization_enabled: enabled,
      consumer_read_enabled: enabled,
      fallback_allowed: fallback,
      emergency_disabled: false,
      decision_id: enabled ? 'decision-1' : null,
      decision_revision: options.revision ?? (enabled ? '1' : null),
      scorecard_id: enabled ? 'scorecard-1' : null,
      scorecard_input_hash: enabled ? 'scorecard-hash-1' : null,
      state: enabled ? 'decision_applied' : 'decision_missing',
      reason: 'test route',
    },
  }
}

function representationCandidate(
  overrides: Partial<AtomicUnitRetrievalRepresentationCandidate> = {}
): AtomicUnitRetrievalRepresentationCandidate {
  return {
    binding_ref: 'atomic_unit_representation_binding:b1',
    owner_kind: 'stored_unit',
    owner_key: 'stored:unit-1',
    unit_id: 'unit-1',
    head_key: 'head-1',
    head_version: 3,
    head: { exposure_state: 'active', head_version: 3, current_unit_id: 'unit-1' },
    unit: {
      label_key: 'decision.current',
      label_schema_version: 1,
      valid_from: null,
      valid_until: null,
      sensitivity: 'internal',
    },
    semantic_fingerprint: 'fingerprint-1',
    lineage: [
      {
        object_ref: 'object_ref:1',
        source_ref: {
          ref: 'object_ref:1',
          kind: 'source',
          object_ref: 'object_ref:1',
          source_hash: 'hash-1',
          version: '1',
        },
        visible: true,
        deleted: false,
        no_ai_usage: false,
        stale: false,
      },
    ],
    ...overrides,
  }
}

const lineageWith = (patch: Partial<AtomicUnitRetrievalRepresentationCandidate['lineage'][number]>) =>
  [{ ...representationCandidate().lineage[0], ...patch }]

describe('evaluateAtomicUnitRetrievalCandidate (B6 policy)', () => {
  it('admits a current active Unit with current visible lineage', () => {
    expect(evaluateAtomicUnitRetrievalCandidate(representationCandidate(), AS_OF)).toEqual({
      admitted: true,
      unit_id: 'unit-1',
      label_key: 'decision.current',
      label_schema_version: 1,
      head_key: 'head-1',
      head_version: 3,
    })
  })

  it('admits only a dev Unit with a complete null head pair and usable lineage', () => {
    const headless = representationCandidate({ head: null, head_key: null, head_version: null })
    const development = { ...headless, unit: { ...headless.unit!, label_key: 'dev.decision' } }
    expect(evaluateAtomicUnitRetrievalCandidate(development, AS_OF)).toMatchObject({
      admitted: true, label_key: 'dev.decision', head_key: null, head_version: null,
    })
    expect(evaluateAtomicUnitRetrievalCandidate(headless, AS_OF)).toMatchObject({
      admitted: false, code: 'invalid_contract',
    })
    expect(evaluateAtomicUnitRetrievalCandidate({ ...development, head_version: 1 }, AS_OF))
      .toMatchObject({ admitted: false, code: 'invalid_contract' })
    expect(evaluateAtomicUnitRetrievalCandidate({ ...development, lineage: lineageWith({ no_ai_usage: true }) }, AS_OF))
      .toMatchObject({ admitted: false, code: 'lineage_no_ai_usage' })
  })

  it.each([
    [
      'hidden head',
      { head: { exposure_state: 'hidden', head_version: 3, current_unit_id: 'unit-1' } },
      'head_hidden',
    ],
    [
      'contested head',
      { head: { exposure_state: 'contested', head_version: 3, current_unit_id: 'unit-1' } },
      'head_contested',
    ],
    [
      'inactive head',
      { head: { exposure_state: 'inactive', head_version: 3, current_unit_id: 'unit-1' } },
      'head_inactive',
    ],
    ['no head points at the Unit', { head: null }, 'head_not_current'],
    [
      'head moved on to another Unit',
      { head: { exposure_state: 'active', head_version: 4, current_unit_id: 'unit-2' } },
      'head_not_current',
    ],
    [
      'representation rendered for an older head version',
      { head: { exposure_state: 'active', head_version: 4, current_unit_id: 'unit-1' } },
      'head_version_mismatch',
    ],
    ['source withdrawn from AI use', { lineage: lineageWith({ no_ai_usage: true }) }, 'lineage_no_ai_usage'],
    ['source deleted', { lineage: lineageWith({ deleted: true }) }, 'lineage_deleted'],
    ['source changed since derivation', { lineage: lineageWith({ stale: true }) }, 'lineage_stale'],
    ['source not visible', { lineage: lineageWith({ visible: false }) }, 'lineage_not_visible'],
    ['no lineage at all', { lineage: [] }, 'lineage_missing'],
    [
      'Unit not yet valid',
      {
        unit: {
          ...representationCandidate().unit!,
          valid_from: '2026-08-01T00:00:00.000Z',
        },
      },
      'unit_not_valid_as_of',
    ],
    [
      'restricted Unit',
      { unit: { ...representationCandidate().unit!, sensitivity: 'restricted' } },
      'unit_restricted',
    ],
    [
      'virtual owner',
      { owner_kind: 'virtual_unit', unit_id: null, head_key: null, head_version: null, unit: null },
      'virtual_owner_unsupported',
    ],
  ] as const)('rejects %s with a stable code', (_label, overrides, code) => {
    const verdict = evaluateAtomicUnitRetrievalCandidate(
      representationCandidate(overrides as Partial<AtomicUnitRetrievalRepresentationCandidate>),
      AS_OF
    )
    expect(verdict.admitted).toBe(false)
    expect(verdict).toMatchObject({ admitted: false, code })
  })

  it('never suppresses a Unit because another Unit shares its lineage', () => {
    const first = representationCandidate({ unit_id: 'unit-1', owner_key: 'stored:unit-1' })
    const second = representationCandidate({
      unit_id: 'unit-2',
      owner_key: 'stored:unit-2',
      head: { exposure_state: 'active', head_version: 3, current_unit_id: 'unit-2' },
    })
    expect(evaluateAtomicUnitRetrievalCandidate(first, AS_OF).admitted).toBe(true)
    expect(evaluateAtomicUnitRetrievalCandidate(second, AS_OF).admitted).toBe(true)
  })
})

describe('summarizeAtomicUnitRetrievalBranch', () => {
  it('reads Units out of the fused result and reports covered source candidates without suppressing them', () => {
    const result = gatewayResult({
      branches: ['sparse', 'dense', 'graph', 'atomic'],
      results: [
        atomicCandidate('unit-1', 'object_ref:1', 1),
        sourceCandidate('source-1', 'object_ref:1', 2),
        sourceCandidate('source-2', 'object_ref:2', 3),
      ],
      exclusions: [
        {
          exclusion_ref: 'atomic:head_hidden:b2',
          candidate_ref: 'atomic_unit:unit-2',
          branch: 'atomic',
          code: 'head_hidden',
          disposition: 'excluded',
          message: 'hidden',
          source_refs: [],
        },
      ],
    })

    const summary = summarizeAtomicUnitRetrievalBranch(result)

    expect(summary).toMatchObject({
      status: 'success',
      index_contract: RETRIEVAL_ATOMIC_INDEX_CONTRACT,
      deduplicated_legacy_candidate_refs: ['candidate:source-1'],
      exclusions: { total: 1, by_code: { head_hidden: 1 } },
    })
    expect(summary?.results.map((hit) => hit.unit_id)).toEqual(['unit-1'])
    expect(summary?.results[0]).toMatchObject({
      candidate_ref: 'atomic_unit:unit-1',
      chunk_refs: ['rag_chunk:rep-unit-1'],
      source_lineage_hashes: ['h1'],
    })
    expect(result.fusion.results).toHaveLength(3)
  })

  it('returns null when the branch was withheld', () => {
    expect(summarizeAtomicUnitRetrievalBranch(gatewayResult({ results: [] }))).toBeNull()
  })
})

describe('AtomicUnitRetrievalBranchService', () => {
  it('withholds the atomic branch from the gateway when the exact route is disabled', async () => {
    const existing = gatewayResult({ results: [] })
    const gateway = { retrieve: vi.fn().mockResolvedValue(existing) }
    const service = new AtomicUnitRetrievalBranchService(gateway, {
      resolve: vi.fn().mockResolvedValue(route('legacy')),
    })

    const result = await service.retrieve({ request, cohort: 'control' })

    expect(result).toMatchObject({ primary: 'legacy', result: existing, atomic: null, atomic_error: null })
    expect(gateway.retrieve).toHaveBeenCalledOnce()
    expect(gateway.retrieve).toHaveBeenCalledWith(request, {
      signal: undefined,
      atomic: { admitted: false },
    })
  })

  it('admits the branch for a shadow read and reports the atomic summary next to the fused result', async () => {
    const fused = gatewayResult({
      branches: ['sparse', 'dense', 'graph', 'atomic'],
      results: [atomicCandidate('unit-1', 'object_ref:1')],
    })
    const gateway = { retrieve: vi.fn().mockResolvedValue(fused) }
    const service = new AtomicUnitRetrievalBranchService(gateway, {
      resolve: vi.fn().mockResolvedValue(route('legacy', { shadow: true })),
    })

    const result = await service.retrieve({ request, cohort: 'control' })

    expect(gateway.retrieve).toHaveBeenCalledWith(request, {
      signal: undefined,
      atomic: { admitted: true },
    })
    expect(result.primary).toBe('legacy')
    expect(result.result).toBe(fused)
    expect(result.atomic?.results.map((hit) => hit.unit_id)).toEqual(['unit-1'])
  })

  it('B5: falls back to legacy with a non-null reason when no active binding is readable', async () => {
    const fused = gatewayResult({
      branches: ['sparse', 'dense', 'graph', 'atomic'],
      results: [sourceCandidate('source-1', 'object_ref:1')],
      atomicCoverage: 'unavailable',
      gaps: [
        {
          gap_ref: 'atomic:representation_index_empty',
          branch: 'atomic',
          code: 'representation_index_empty',
          severity: 'warning',
          message: 'No active Atomic Unit representation is indexed.',
          retryable: true,
          resume_token: null,
        },
      ],
    })
    const service = new AtomicUnitRetrievalBranchService(
      { retrieve: vi.fn().mockResolvedValue(fused) },
      { resolve: vi.fn().mockResolvedValue(route('atomic', { fallback: true })) }
    )

    const result = await service.retrieve({ request, cohort: 'control' })

    expect(result.primary).toBe('legacy')
    expect(result.fallback_reason).toBe('representation_index_empty')
    expect(result.atomic_error).toBe('representation_index_empty')
    expect(result.atomic).toMatchObject({
      status: 'unavailable',
      results: [],
      coverage: { status: 'unavailable' },
    })
    expect(result.atomic?.coverage.gaps[0]?.code).toBe('representation_index_empty')
    expect(result.result.status).toBe('partial')
  })

  it('re-runs without the branch when the exact rollout revision changes during the read', async () => {
    const fused = gatewayResult({
      branches: ['sparse', 'dense', 'graph', 'atomic'],
      results: [atomicCandidate('unit-1', 'object_ref:1')],
    })
    const legacyOnly = gatewayResult({ results: [sourceCandidate('source-1', 'object_ref:1')] })
    const gateway = {
      retrieve: vi.fn().mockResolvedValueOnce(fused).mockResolvedValueOnce(legacyOnly),
    }
    const routing = {
      resolve: vi
        .fn()
        .mockResolvedValueOnce(route('atomic', { revision: '1' }))
        .mockResolvedValueOnce(route('legacy')),
    }
    const service = new AtomicUnitRetrievalBranchService(gateway, routing)

    const result = await service.retrieve({ request, cohort: 'control' })

    expect(result).toMatchObject({
      primary: 'legacy',
      result: legacyOnly,
      atomic: null,
      atomic_error: 'ATOMIC_ROLLOUT_STALE',
      fallback_reason: 'ATOMIC_ROLLOUT_STALE',
      rollout_stage: 'disabled',
    })
    expect(routing.resolve).toHaveBeenCalledTimes(2)
    expect(gateway.retrieve).toHaveBeenLastCalledWith(request, {
      signal: undefined,
      atomic: { admitted: false },
    })
  })

  it('propagates cancellation without invoking one-step legacy fallback', async () => {
    const controller = new AbortController()
    const gateway = {
      retrieve: vi.fn().mockImplementation(async () => {
        controller.abort(new Error('cancelled'))
        throw controller.signal.reason
      }),
    }
    const service = new AtomicUnitRetrievalBranchService(gateway, {
      resolve: vi.fn().mockResolvedValue(route('atomic', { fallback: true })),
    })

    await expect(
      service.retrieve({ request, cohort: 'control', signal: controller.signal })
    ).rejects.toThrow('cancelled')
    expect(gateway.retrieve).toHaveBeenCalledOnce()
  })

  it('throws when the atomic primary read fails and fallback is not allowed', async () => {
    const gateway = { retrieve: vi.fn().mockRejectedValue(new Error('embedding runtime down')) }
    const service = new AtomicUnitRetrievalBranchService(gateway, {
      resolve: vi.fn().mockResolvedValue(route('atomic', { fallback: false })),
    })

    await expect(service.retrieve({ request, cohort: 'control' })).rejects.toThrow(
      'embedding runtime down'
    )
  })

  it('fails closed to the existing gateway when route resolution is unavailable', async () => {
    const existing = gatewayResult({ results: [] })
    const gateway = { retrieve: vi.fn().mockResolvedValue(existing) }
    const service = new AtomicUnitRetrievalBranchService(gateway, {
      resolve: vi.fn().mockRejectedValue(new Error('ledger offline')),
    })

    const result = await service.retrieve({ request, cohort: 'control' })

    expect(result).toMatchObject({
      primary: 'legacy',
      result: existing,
      atomic: null,
      atomic_error: 'ATOMIC_ROUTE_UNAVAILABLE',
    })
    expect(gateway.retrieve).toHaveBeenCalledWith(request, {
      signal: undefined,
      atomic: { admitted: false },
    })
  })

  it('returns the identical gateway result through the production host', async () => {
    const existing = gatewayResult({ results: [sourceCandidate('source-1', 'object_ref:1')] })
    const branch = {
      retrieve: vi.fn().mockResolvedValue({
        primary: 'legacy',
        result: existing,
        atomic: null,
        atomic_error: null,
        fallback_reason: null,
        omitted_count: 0,
        rollout_cell_id: 'au5.c9.retrieval-gateway.v1',
        rollout_cell: null,
        rollout_stage: 'disabled',
        rollout_decision_revision: null,
      }),
    }
    const host = new AtomicUnitRetrievalGatewayHost(branch)

    const result = await host.retrieve(request)

    expect(result).toBe(existing)
  })

  it('B5: the host discloses a primary-atomic fallback as a coverage gap the consumer receives', async () => {
    // The wrapper's envelope is not what production holds; the gateway result is. A fallback
    // that only lives on the envelope is thrown away by the host, so it must become a gap on the
    // result: that is the object the planner node stores and the chat projection reads.
    const legacyOnly = gatewayResult({ results: [sourceCandidate('source-1', 'object_ref:1')] })
    const branch = {
      retrieve: vi.fn().mockResolvedValue({
        primary: 'legacy',
        result: legacyOnly,
        atomic: null,
        atomic_error: 'connection refused',
        fallback_reason: 'ATOMIC_BRANCH_FAILED',
        omitted_count: 0,
        rollout_cell_id: 'au5.c9.retrieval-gateway.v1',
        rollout_cell: null,
        rollout_stage: 'preferred_with_fallback',
        rollout_decision_revision: 3,
      }),
    }

    const result = await new AtomicUnitRetrievalGatewayHost(branch).retrieve(request)

    expect(result).not.toBe(legacyOnly)
    expect(result.status).toBe('partial')
    expect(result.fusion.coverage.complete_for_request).toBe(false)
    const gap = result.coverage_gaps.find((item) => item.branch === 'atomic')
    expect(gap).toMatchObject({
      gap_ref: 'atomic:atomic_branch_failed',
      code: 'atomic_branch_failed',
      severity: 'warning',
      retryable: true,
    })
    expect(result.fusion.coverage.gaps).toContainEqual(gap)
    // The legacy result object itself is untouched.
    expect(legacyOnly.coverage_gaps).toEqual([])
    expect(legacyOnly.status).toBe('success')
  })

  it('B5: the host does not duplicate a gap the branch already reported', async () => {
    const fused = gatewayResult({
      branches: ['sparse', 'dense', 'graph', 'atomic'],
      results: [sourceCandidate('source-1', 'object_ref:1')],
      atomicCoverage: 'unavailable',
      gaps: [
        {
          gap_ref: 'atomic:representation_store_unreadable',
          branch: 'atomic',
          code: 'representation_store_unreadable',
          severity: 'error',
          message: 'The representation binding table is not readable by this role.',
          retryable: false,
          resume_token: null,
        },
      ],
    })
    const service = new AtomicUnitRetrievalBranchService(
      { retrieve: vi.fn().mockResolvedValue(fused) },
      { resolve: vi.fn().mockResolvedValue(route('atomic', { fallback: true })) }
    )

    const result = await new AtomicUnitRetrievalGatewayHost(service).retrieve(request)

    expect(result).toBe(fused)
    expect(result.coverage_gaps.filter((gap) => gap.branch === 'atomic')).toHaveLength(1)
    expect(result.coverage_gaps[0]?.code).toBe('representation_store_unreadable')
  })
})

describe('B2: the atomic path owns no fusion, budget, or continuation', () => {
  const source = readFileSync(join(__dirname, 'AtomicUnitRetrievalBranchService.ts'), 'utf8')

  it('never rebuilds results from the fused output', () => {
    expect(source).not.toMatch(/fusion\.results\s*\)\s*\n?\s*const/)
    expect(source).not.toMatch(/legacy\.fusion\.results/)
    expect(source).not.toMatch(/RetrievalFusionService/)
    expect(source).not.toMatch(/\bfuse\(/)
    expect(source).not.toMatch(/branch_timeout_ms/)
    expect(source).not.toMatch(/findByExistingChunkCandidates/)
  })
})
