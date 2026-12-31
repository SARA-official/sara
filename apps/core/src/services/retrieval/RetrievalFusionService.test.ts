import { describe, expect, it } from 'vitest'
import {
  RETRIEVAL_BRANCH_RESULT_VERSION,
  RETRIEVAL_FUSION_INPUT_VERSION,
  RETRIEVAL_FUSION_VERSION,
  type RetrievalBranchCoverage,
  type RetrievalAtomicBranchHit,
  type RetrievalAtomicBranchResult,
  type RetrievalDenseBranchResult,
  type RetrievalGraphBranchResult,
  type RetrievalRankingScore,
  type RetrievalSparseBranchResult,
  type RetrievalStableSourceRef,
} from './RetrievalGatewayContracts'
import { fuseRetrievalBranches } from './RetrievalFusionService'

function score(value: number): RetrievalRankingScore {
  return { kind: 'ranking_score', calibration: 'ranking_only', value }
}

function sourceRef(ref: string, objectRef = 'object:1'): RetrievalStableSourceRef {
  return {
    ref,
    kind: ref.startsWith('chunk:') ? 'chunk' : 'object',
    object_ref: objectRef,
    source_hash: 'source-hash-1',
    version: 'v1',
  }
}

function coverage(overrides: Partial<RetrievalBranchCoverage> = {}): RetrievalBranchCoverage {
  return {
    status: 'complete',
    examined_count: 2,
    eligible_count: 2,
    returned_count: 2,
    remaining_estimate: 0,
    next_cursor: null,
    gaps: [],
    limitations: [],
    ...overrides,
  }
}

function sparseResult(
  hits: RetrievalSparseBranchResult['hits'],
  overrides: Partial<RetrievalSparseBranchResult> = {}
): RetrievalSparseBranchResult {
  return {
    schema: RETRIEVAL_BRANCH_RESULT_VERSION,
    branch: 'sparse',
    status: 'success',
    error: null,
    hits,
    coverage: coverage({ returned_count: hits.length }),
    exclusions: [],
    ...overrides,
  } as RetrievalSparseBranchResult
}

function denseResult(
  hits: RetrievalDenseBranchResult['hits'],
  overrides: Partial<RetrievalDenseBranchResult> = {}
): RetrievalDenseBranchResult {
  return {
    schema: RETRIEVAL_BRANCH_RESULT_VERSION,
    branch: 'dense',
    status: 'success',
    error: null,
    hits,
    coverage: coverage({ returned_count: hits.length }),
    exclusions: [],
    ...overrides,
  } as RetrievalDenseBranchResult
}

function graphResult(
  hits: RetrievalGraphBranchResult['hits'],
  overrides: Partial<RetrievalGraphBranchResult> = {}
): RetrievalGraphBranchResult {
  return {
    schema: RETRIEVAL_BRANCH_RESULT_VERSION,
    branch: 'graph',
    status: 'success',
    error: null,
    hits,
    coverage: coverage({ returned_count: hits.length }),
    exclusions: [],
    ...overrides,
  } as RetrievalGraphBranchResult
}

const sparseA = {
  candidate_ref: 'candidate:a',
  object_ref: 'object:1',
  chunk_ref: 'chunk:a',
  rank: 1,
  score: score(0.95),
  source_refs: [sourceRef('chunk:a')],
  limitations: [],
  matched_terms: ['invoice', 'ACME'],
  exact_identifier_match: false,
}

const denseA = {
  candidate_ref: 'candidate:a',
  object_ref: 'object:1',
  chunk_ref: 'chunk:a',
  rank: 2,
  score: score(0.88),
  source_refs: [sourceRef('object:1'), sourceRef('chunk:a')],
  limitations: ['Dense retrieval used embedding model v1.'],
  embedding_model: 'embedding-v1',
  vector_distance: 0.12,
}

describe('RetrievalFusionService', () => {
  it('fuses sparse, dense, and accepted graph ranks while preserving stable refs', () => {
    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['sparse', 'dense', 'graph'],
      branch_results: [
        graphResult([
          {
            candidate_ref: 'candidate:a',
            object_ref: 'object:1',
            chunk_ref: 'chunk:a',
            rank: 1,
            score: score(0.7),
            source_refs: [sourceRef('edge:1')],
            limitations: [],
            edge_status: 'accepted',
            edge_refs: ['edge:1'],
            expansion_reason: 'Accepted customer-to-invoice edge.',
          },
        ]),
        denseResult([denseA]),
        sparseResult([sparseA]),
      ],
      limit: 10,
    })

    expect(result.status).toBe('success')
    expect(result.coverage.complete_for_request).toBe(true)
    expect(result.results).toHaveLength(1)
    expect(result.results[0].candidate_ref).toBe('candidate:a')
    expect(result.results[0].branch_support_count).toBe(3)
    expect(result.results[0].components.map((component) => component.branch)).toEqual([
      'sparse',
      'dense',
      'graph',
    ])
    expect(result.results[0].source_refs.map((ref) => ref.ref)).toEqual([
      'chunk:a',
      'edge:1',
      'object:1',
    ])
    expect(result.results[0].ranking_score).toMatchObject({
      kind: 'ranking_score',
      calibration: 'ranking_only',
      fusion_version: RETRIEVAL_FUSION_VERSION,
    })
    expect(result.fusion.scores_are_calibrated_confidence).toBe(false)
  })

  it('uses deterministic candidate and branch ordering regardless of input order', () => {
    const candidateB = {
      ...sparseA,
      candidate_ref: 'candidate:b',
      object_ref: 'object:2',
      chunk_ref: 'chunk:b',
      source_refs: [sourceRef('chunk:b', 'object:2')],
    }
    const sparse = sparseResult([candidateB, sparseA])
    const dense = denseResult([
      {
        ...denseA,
        candidate_ref: 'candidate:b',
        object_ref: 'object:2',
        chunk_ref: 'chunk:b',
        rank: 1,
        source_refs: [sourceRef('chunk:b', 'object:2')],
      },
    ])

    const left = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['dense', 'sparse'],
      branch_results: [dense, sparse],
      limit: 10,
    })
    const right = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['sparse', 'dense'],
      branch_results: [sparseResult([sparseA, candidateB]), dense],
      limit: 10,
    })

    expect(right).toEqual(left)
    expect(left.results.map((candidate) => candidate.candidate_ref)).toEqual([
      'candidate:b',
      'candidate:a',
    ])
  })

  it('uses the stable candidate reference as the final tie-breaker', () => {
    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['sparse', 'dense'],
      branch_results: [
        denseResult([
          {
            ...denseA,
            candidate_ref: 'candidate:b',
            object_ref: 'object:2',
            chunk_ref: 'chunk:b',
            rank: 1,
            source_refs: [sourceRef('chunk:b', 'object:2')],
          },
        ]),
        sparseResult([sparseA]),
      ],
      limit: 10,
    })

    expect(result.results[0].ranking_score.value).toBe(result.results[1].ranking_score.value)
    expect(result.results.map((candidate) => candidate.candidate_ref)).toEqual([
      'candidate:a',
      'candidate:b',
    ])
  })

  it('counts a duplicate candidate only once per branch and preserves its references', () => {
    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['sparse'],
      branch_results: [
        sparseResult([
          sparseA,
          {
            ...sparseA,
            rank: 3,
            source_refs: [sourceRef('object:1')],
          },
        ]),
      ],
      limit: 10,
    })

    expect(result.results).toHaveLength(1)
    expect(result.results[0].components).toHaveLength(1)
    expect(result.results[0].source_refs.map((ref) => ref.ref)).toEqual(['chunk:a', 'object:1'])
    expect(result.exclusions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'duplicate_branch_hit',
          disposition: 'ignored_duplicate',
        }),
      ])
    )
  })

  it('rejects graph hits that are not accepted even when untyped input bypasses the contract', () => {
    const graph = graphResult([
      {
        candidate_ref: 'candidate:graph',
        object_ref: 'object:3',
        chunk_ref: null,
        rank: 1,
        score: score(0.8),
        source_refs: [sourceRef('edge:unreviewed', 'object:3')],
        limitations: [],
        edge_status: 'accepted',
        edge_refs: ['edge:unreviewed'],
        expansion_reason: 'Unreviewed edge.',
      },
    ])
    ;(graph.hits[0] as { edge_status: string }).edge_status = 'candidate'

    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['graph'],
      branch_results: [graph],
      limit: 10,
    })

    expect(result.status).toBe('partial')
    expect(result.results).toEqual([])
    expect(result.exclusions[0]).toMatchObject({ code: 'graph_edge_not_accepted' })
    expect(result.coverage.gaps).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'graph_edge_not_accepted' })])
    )
  })

  it('returns useful partial fusion output with explicit timed-out branch failure', () => {
    const timeout: RetrievalDenseBranchResult = {
      schema: RETRIEVAL_BRANCH_RESULT_VERSION,
      branch: 'dense',
      status: 'timed_out',
      error: {
        branch: 'dense',
        code: 'DENSE_TIMEOUT',
        message: 'Dense retrieval exceeded its branch budget.',
        retryable: true,
        resume_token: 'dense:cursor:2',
      },
      hits: [],
      coverage: coverage({
        status: 'partial',
        returned_count: 0,
        remaining_estimate: null,
        next_cursor: 'dense:cursor:2',
      }),
      exclusions: [],
    }

    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['sparse', 'dense'],
      branch_results: [timeout, sparseResult([sparseA])],
      limit: 10,
    })

    expect(result.status).toBe('partial')
    expect(result.results.map((candidate) => candidate.candidate_ref)).toEqual(['candidate:a'])
    expect(result.coverage.timed_out_branches).toEqual(['dense'])
    expect(result.coverage.complete_for_request).toBe(false)
    expect(result.branch_failures).toEqual([timeout.error])
    expect(result.coverage.gaps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'branch_timed_out', retryable: true }),
      ])
    )
  })

  it('fails only when no requested branch returns usable output', () => {
    const failed = denseResult([], {
      status: 'failed',
      error: {
        branch: 'dense',
        code: 'DENSE_FAILED',
        message: 'Dense branch failed.',
        retryable: false,
        resume_token: null,
      },
      coverage: coverage({ status: 'unavailable', returned_count: 0 }),
    } as Partial<RetrievalDenseBranchResult>)

    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['dense'],
      branch_results: [failed],
      limit: 10,
    })

    expect(result.status).toBe('failed')
    expect(result.results).toEqual([])
    expect(result.coverage.failed_branches).toEqual(['dense'])
  })

  it('reports omitted candidates without changing complete branch coverage', () => {
    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['sparse'],
      branch_results: [
        sparseResult([
          sparseA,
          {
            ...sparseA,
            candidate_ref: 'candidate:b',
            object_ref: 'object:2',
            chunk_ref: 'chunk:b',
            rank: 2,
            source_refs: [sourceRef('chunk:b', 'object:2')],
          },
        ]),
      ],
      limit: 1,
    })

    expect(result.status).toBe('success')
    expect(result.coverage.complete_for_request).toBe(true)
    expect(result.coverage.candidate_count_before_limit).toBe(2)
    expect(result.coverage.returned_count).toBe(1)
    expect(result.coverage.omitted_count).toBe(1)
  })

  it('excludes a candidate when branches disagree about its stable identity', () => {
    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['sparse', 'dense'],
      branch_results: [
        sparseResult([sparseA]),
        denseResult([{ ...denseA, object_ref: 'object:conflict' }]),
      ],
      limit: 10,
    })

    expect(result.status).toBe('partial')
    expect(result.results).toEqual([])
    expect(result.exclusions).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'candidate_identity_conflict' })])
    )
  })
})

function atomicResult(
  hits: RetrievalAtomicBranchResult['hits'],
  overrides: Partial<RetrievalAtomicBranchResult> = {}
): RetrievalAtomicBranchResult {
  return {
    schema: RETRIEVAL_BRANCH_RESULT_VERSION,
    branch: 'atomic',
    status: 'success',
    error: null,
    hits,
    coverage: coverage({ returned_count: hits.length }),
    exclusions: [],
    ...overrides,
  } as RetrievalAtomicBranchResult
}

function atomicHit(input: {
  unitId: string
  rank: number
  chunkRef: string
  sourceRefs: RetrievalStableSourceRef[]
}): RetrievalAtomicBranchHit {
  return {
    candidate_ref: `atomic_unit:${input.unitId}`,
    object_ref: input.sourceRefs[0]?.object_ref ?? 'object:1',
    chunk_ref: input.chunkRef,
    rank: input.rank,
    score: score(1 - input.rank / 10),
    source_refs: input.sourceRefs,
    limitations: [],
    unit_id: input.unitId,
    label_key: 'fact.person.role',
    label_schema_version: 1,
    head_key: `head:${input.unitId}`,
    head_version: 2,
    semantic_fingerprint: 'f'.repeat(64),
    owner_kind: 'stored_unit',
    representation_revision: {
      owner_generation: 'g'.repeat(64),
      representation_contract: 'sara.atomic-unit-representation.v1',
      renderer: 'fixture-renderer',
    },
    embedding_revision: {
      provider: 'fixture',
      model: 'embedding-v1',
      runtime: 'fixture-runtime',
      dimensions: 8,
      index_contract: 'representation-binding-and-embedding-only',
    },
    embedding_model: 'embedding-v1',
    vector_distance: input.rank / 10,
  }
}

describe('RetrievalFusionService atomic branch', () => {
  const lineage = sourceRef('object:lineage-1', 'object:lineage-1')

  it('B3: collapses two atomic hits for the same Unit into one candidate', () => {
    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['atomic'],
      branch_results: [
        atomicResult([
          atomicHit({ unitId: 'unit-1', rank: 1, chunkRef: 'chunk:rep-de', sourceRefs: [lineage] }),
          atomicHit({ unitId: 'unit-1', rank: 2, chunkRef: 'chunk:rep-en', sourceRefs: [lineage] }),
        ]),
      ],
      limit: 10,
    })

    expect(result.status).toBe('success')
    expect(result.results.map((item) => item.candidate_ref)).toEqual(['atomic_unit:unit-1'])
    const [fused] = result.results
    expect(fused?.branch_support_count).toBe(1)
    expect(fused?.components).toHaveLength(1)
    expect(fused?.components[0]).toMatchObject({
      branch: 'atomic',
      unit_id: 'unit-1',
      label_key: 'fact.person.role',
      head_version: 2,
    })
    expect(fused?.score_breakdown.atomic).not.toBeNull()
    expect(fused?.source_refs.map((ref) => ref.ref)).toEqual(['object:lineage-1'])
    expect(result.exclusions.filter((item) => item.disposition === 'excluded')).toEqual([])
    expect(result.exclusions.map((item) => item.disposition)).toEqual(['ignored_duplicate'])
  })

  it('B3: keeps two different Units extracted from one source as two candidates', () => {
    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['atomic'],
      branch_results: [
        atomicResult([
          atomicHit({ unitId: 'unit-1', rank: 1, chunkRef: 'chunk:rep-1', sourceRefs: [lineage] }),
          atomicHit({ unitId: 'unit-2', rank: 2, chunkRef: 'chunk:rep-2', sourceRefs: [lineage] }),
        ]),
      ],
      limit: 10,
    })

    expect(result.results.map((item) => item.candidate_ref)).toEqual([
      'atomic_unit:unit-1',
      'atomic_unit:unit-2',
    ])
    for (const fused of result.results) {
      expect(fused.source_refs.map((ref) => ref.ref)).toEqual(['object:lineage-1'])
    }
    expect(result.exclusions).toEqual([])
    expect(result.coverage.returned_count).toBe(2)
  })

  it('B4: counts a source shared by several representations of one Unit exactly once', () => {
    const chunkDe = sourceRef('chunk:rep-de', 'object:lineage-1')
    const chunkEn = sourceRef('chunk:rep-en', 'object:lineage-1')
    const result = fuseRetrievalBranches({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: ['atomic', 'dense'],
      branch_results: [
        atomicResult([
          atomicHit({
            unitId: 'unit-1',
            rank: 1,
            chunkRef: 'chunk:rep-de',
            sourceRefs: [lineage, chunkDe],
          }),
          atomicHit({
            unitId: 'unit-1',
            rank: 2,
            chunkRef: 'chunk:rep-en',
            sourceRefs: [lineage, chunkEn],
          }),
        ]),
        denseResult([
          {
            ...denseA,
            candidate_ref: 'atomic_unit:unit-1',
            object_ref: 'object:lineage-1',
            chunk_ref: 'chunk:rep-de',
            source_refs: [lineage],
          },
        ]),
      ],
      limit: 10,
    })

    const [fused] = result.results
    expect(result.results).toHaveLength(1)
    expect(fused?.branch_support_count).toBe(2)
    expect(fused?.source_refs.filter((ref) => ref.ref === 'object:lineage-1')).toHaveLength(1)
    expect(fused?.source_refs.map((ref) => ref.ref).sort()).toEqual([
      'chunk:rep-de',
      'chunk:rep-en',
      'object:lineage-1',
    ])
    expect(result.fusion.branch_weights.atomic).toBeGreaterThan(0)
  })
})
