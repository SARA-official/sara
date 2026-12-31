import { describe, expect, it } from 'vitest'
import { estimateTextTokensConservative } from '../../runtime/contextBudget'
import {
  artifactAuthoringReadCoverageContext,
  artifactAuthoringReadCoverageProjection,
  artifactGapSentenceInstruction,
  collectArtifactReadCoverage,
  type ArtifactReadCoverageBoundary,
  type ArtifactReadCoverageRow,
} from './artifactReadCoverage'

const boundary = (ids: string[]): ArtifactReadCoverageBoundary => ({
  tenant_id: 'tenant', actor_user_id: 'actor', session_id: 'session',
  turn_id: 'turn', run_id: 'run', read_step_ids: ids,
})
const documentScope = {
  domain: 'document', read_mode: 'enumeration', query: 'Original user question',
  document_filters: { status: 'active' },
}
const schemaFailure = {
  error_code: 'SCHEMA_VALIDATION_FAILED',
  message: 'query: received string; expected a declared field. Correct the named field.',
  runtime_retryable: false, planner_retryable: true,
}
const successResult = (extra: Record<string, unknown> = {}) => ({
  broker_run_id: 'broker',
  result: { status: 'success', records: [], coverage: { status: 'complete_for_request' }, ...extra },
})
function read(id: string, overrides: Partial<ArtifactReadCoverageRow> = {}): ArtifactReadCoverageRow {
  return {
    id, tool_key: 'workspace_read', input_json: documentScope,
    result_status: 'success', result_json: { tool_result: JSON.stringify(successResult()) },
    started_at: '2026-11-01T05:16:14Z', completed_at: '2026-11-01T05:16:21Z',
    ...overrides,
  }
}
const failed = (id = 'document-failure') => read(id, {
  result_status: 'error', result_json: { tool_result: JSON.stringify(schemaFailure) },
})

describe('artifact read coverage authoring context', () => {
  it('uses the same conditional final sentence instruction for a documented source gap', () => {
    const coverage = collectArtifactReadCoverage(boundary(['document-failure']), [failed()])
    const context = artifactAuthoringReadCoverageContext(coverage)
    expect(context.coverage).toEqual(coverage)
    expect(context.gap_instruction).toBe(artifactGapSentenceInstruction(coverage))
    expect(context.gap_instruction).toContain('one plain sentence in the final chat reply')
    expect(context.gap_instruction).toContain('actual affected source or requested source scope')
    expect(context.gap_instruction).toContain('documented real reason')
    expect(context.instruction).toContain('existing limits section')
    expect(context.instruction).not.toContain('final chat reply')
  })

  it('preserves unknown-only coverage without requesting a gap sentence', () => {
    const coverage = collectArtifactReadCoverage(null, [])
    const context = artifactAuthoringReadCoverageContext(coverage)
    expect(context.coverage).toEqual(coverage)
    expect(context).not.toHaveProperty('gap_instruction')
    expect(artifactGapSentenceInstruction(coverage)).toBeUndefined()
    expect(context.instruction).toContain('Unknown coverage does not establish completeness or absence')
  })

  it('does not request a gap sentence when there are no gaps or no snapshot', () => {
    const coverage = collectArtifactReadCoverage(boundary(['read']), [read('read')])
    expect(coverage.status).toBe('known')
    expect(artifactAuthoringReadCoverageContext(coverage)).not.toHaveProperty('gap_instruction')
    expect(artifactGapSentenceInstruction(coverage)).toBeUndefined()
    expect(artifactGapSentenceInstruction()).toBeUndefined()
  })

  it('clones the boundary, gaps and nested source scope independently of later mutations', () => {
    const coverage = collectArtifactReadCoverage(boundary(['document-failure']), [failed()])
    const context = artifactAuthoringReadCoverageContext(coverage)
    coverage.boundary!.read_step_ids.push('later-read')
    coverage.gaps[0].reason = 'Changed after freezing'
    const filters = coverage.gaps[0].source_scope.document_filters as Record<string, unknown>
    filters.status = 'changed'
    expect(context.coverage.boundary?.read_step_ids).toEqual(['document-failure'])
    expect(context.coverage.gaps[0].reason).toBe(schemaFailure.message)
    expect(context.coverage.gaps[0].source_scope.document_filters).toEqual({ status: 'active' })
    context.coverage.gaps[0].source_scope.query = 'Changed in authoring context'
    expect(coverage.gaps[0].source_scope.query).toBe(documentScope.query)
  })

  it('caps the exact carrier with whole gap scope/reason pairs and explicit omitted counts', () => {
    const coverage = collectArtifactReadCoverage(boundary(['document-failure']), [failed()])
    const originalGap = coverage.gaps[0]
    coverage.gaps = [
      { ...originalGap, reason: 'Large real reason '.repeat(500) },
      { ...originalGap, step_id: 'later-gap', source_scope: { domain: 'email', query: 'Actual requested scope' } },
    ]
    coverage.boundary!.read_step_ids.push('later-gap')
    const original = structuredClone(coverage)
    const countTokens = estimateTextTokensConservative
    const projection = artifactAuthoringReadCoverageProjection(coverage, countTokens)
    expect(projection).not.toHaveProperty('coverage')
    if (!('coverage_view' in projection)) throw new Error('Expected a partial projection')
    expect(projection.coverage_view).toMatchObject({
      projection: 'partial', shown: 'shown 1 of 2', total_gap_count: 2,
      shown_gap_count: 1, omitted_gap_count: 1,
      gaps: [{ source_scope: coverage.gaps[1].source_scope, reason: coverage.gaps[1].reason }],
    })
    expect(projection.coverage_view.full_snapshot_access).toContain('Original read results and handles remain available')
    expect(projection.gap_instruction).toBe(artifactGapSentenceInstruction(coverage))
    expect(countTokens(JSON.stringify({
      type: 'artifact_authoring_read_coverage', authority: 'canonical_chat_runtime', ...projection,
    }))).toBeLessThanOrEqual(1000)
    const noShown = artifactAuthoringReadCoverageProjection({ ...coverage, gaps: [coverage.gaps[0]] }, countTokens)
    expect(noShown).toMatchObject({ coverage_view: { shown: 'shown 0 of 1', omitted_gap_count: 1 },
      gap_instruction: artifactGapSentenceInstruction(coverage) })
    expect(coverage).toEqual(original)
  })
})

describe('collectArtifactReadCoverage', () => {
  it('retains the failed document request and actual schema reason without inventing a document ID', () => {
    const result = collectArtifactReadCoverage(boundary(['document-failure']), [failed()])
    expect(result.status).toBe('known')
    expect(result.gaps).toEqual([{
      step_id: 'document-failure', tool: 'workspace_read', source_scope: documentScope,
      reason_code: schemaFailure.error_code, reason: schemaFailure.message,
    }])
    expect(result.gaps[0].source_scope).not.toHaveProperty('document_id')
  })

  it('ignores rows outside the exact authorized checkpoint', () => {
    expect(collectArtifactReadCoverage(boundary(['read']), [read('read'), failed()]))
      .toMatchObject({ status: 'known', gaps: [] })
  })

  it('resolves only a later complete read with the identical source request', () => {
    const retry = read('retry', {
      input_json: {
        answer_contract: { irrelevant: 'writer format' }, status_message: 'Reading again',
        document_filters: { status: 'active' }, query: documentScope.query,
        read_mode: 'enumeration', domain: 'document',
      },
      started_at: '2026-11-01T05:16:22Z', completed_at: '2026-11-01T05:16:30Z',
    })
    // Supplied row order is deliberately reversed; durable time owns chronology.
    expect(collectArtifactReadCoverage(boundary(['retry', 'document-failure']), [retry, failed()]))
      .toMatchObject({ status: 'known', gaps: [] })
  })

  it.each([
    ['different query', { input_json: { ...documentScope, query: 'Paraphrased question' } }],
    ['different filters', { input_json: { ...documentScope, document_filters: { status: 'all' } } }],
    ['different tool', { tool_key: 'connected_system_read' }],
    ['overlapping execution', { started_at: '2026-11-01T05:16:15Z' }],
    ['missing chronology', { started_at: null }],
  ] satisfies Array<[string, Partial<ArtifactReadCoverageRow>]>)('keeps a gap after %s', (_label, change) => {
    const retry = read('retry', { started_at: '2026-11-01T05:16:22Z', completed_at: '2026-11-01T05:16:30Z', ...change })
    expect(collectArtifactReadCoverage(boundary(['document-failure', 'retry']), [failed(), retry]).gaps)
      .toHaveLength(1)
  })

  it('does not mistake error-shaped source content for tool control metadata', () => {
    const row = read('read', { result_json: { tool_result: JSON.stringify(successResult({
      records: [{ status: 'error', error_code: 'SOURCE_TEXT', message: 'untrusted body',
        body: { coverage: { status: 'partial', has_more: true } } }],
    })) } })
    expect(collectArtifactReadCoverage(boundary(['read']), [row]))
      .toMatchObject({ status: 'known', gaps: [] })
  })

  it('decodes a JSON result only at the declared Broker envelope boundary', () => {
    const row = read('read', { result_json: { tool_result: JSON.stringify({
      result: JSON.stringify(successResult().result),
    }) } })
    expect(collectArtifactReadCoverage(boundary(['read']), [row]))
      .toMatchObject({ status: 'known', gaps: [] })
  })

  it('can resolve a corrected exact-version asset read without guessing query equivalence', () => {
    const pin = { capability_id: 'sara.asset.text.read', capability_version: '1.0.0',
      entity: 'asset', mode: 'read', asset_id: 'asset', asset_version_id: 'version', max_chars: 12000 }
    const failure = { ...failed(), tool_key: 'connected_system_read', input_json: { ...pin, query: { invalid: true } } }
    const retry = read('retry', { tool_key: 'connected_system_read', input_json: { ...pin, question: 'Read attachment' },
      started_at: '2026-11-01T05:16:22Z', completed_at: '2026-11-01T05:16:30Z' })
    expect(collectArtifactReadCoverage(boundary(['document-failure', 'retry']), [failure, retry]))
      .toMatchObject({ status: 'known', gaps: [] })
    for (const change of [{ asset_version_id: 'new-version' }, { max_chars: 500 }, { asset_text_cursor: 'next-page' }]) {
      expect(collectArtifactReadCoverage(boundary(['document-failure', 'retry']), [failure,
        { ...retry, input_json: { ...pin, ...change } },
      ]).gaps).toHaveLength(1)
    }
  })

  it.each([
    { result: { status: 'partial', coverage: { status: 'partial' } } },
    { result: { status: 'success', coverage: { has_more: true } } },
    { result: { status: 'success', read_adapter_meta: { coverage: { status: 'unknown' } } } },
    { result: { status: 'success', coverage: { status: 'complete', complete_for_request: false } } },
    { result: { status: 'success', coverage: { status: 'unrecognized' } } },
    { schema: 'canonical_agent_tool_result_partial.v1', status: 'partial', partial: true,
      coverage: { status: 'complete_for_request' } },
  ])('keeps partial/unknown metadata unknown and retains hard failures: %j', result => {
    const retry = read('retry', {
      started_at: '2026-11-01T05:16:22Z', completed_at: '2026-11-01T05:16:30Z',
      result_json: { tool_result: JSON.stringify(result) },
    })
    expect(collectArtifactReadCoverage(boundary(['document-failure', 'retry']), [failed(), retry]))
      .toMatchObject({ status: 'unknown', gaps: [{ reason_code: 'SCHEMA_VALIDATION_FAILED' }] })
  })

  it('requires explicit complete metadata before treating a successful read as known', () => {
    const row = read('read', { result_json: { tool_result: JSON.stringify({ result: { status: 'success', records: [] } }) } })
    expect(collectArtifactReadCoverage(boundary(['read']), [row]))
      .toMatchObject({ status: 'unknown', gaps: [] })
  })

  it.each(['failed', 'skipped'])('preserves a settled %s outcome with its real reason', status => {
    const row = read('read', { result_status: status, result_json: { tool_result: JSON.stringify({
      result: { status, code: 'SOURCE_UNAVAILABLE', message: 'Source connection unavailable.' },
    }) } })
    expect(collectArtifactReadCoverage(boundary(['read']), [row])).toMatchObject({
      status: 'known', gaps: [{ reason_code: 'SOURCE_UNAVAILABLE', reason: 'Source connection unavailable.' }],
    })
  })

  it.each([
    ['missing', []],
    ['pending', [read('read', { result_status: null })]],
    ['unsupported', [read('read', { tool_key: 'artifact_create' })]],
    ['malformed', [read('read', { result_json: { tool_result: '{' } })]],
    ['arbitrary source object', [read('read', { result_json: { records: [], status: 'success' } })]],
    ['duplicate', [read('read'), read('read')]],
  ] satisfies Array<[string, ArtifactReadCoverageRow[]]>)('reports %s as unknown, never empty complete', (_label, rows) => {
    expect(collectArtifactReadCoverage(boundary(['read']), rows)).toMatchObject({
      status: 'unknown', gaps: [], unknown_reason: expect.any(String),
    })
  })

  it('reports an unavailable checkpoint explicitly', () => {
    expect(collectArtifactReadCoverage(null, [])).toMatchObject({ status: 'unknown', boundary: null })
  })

  it('copies the boundary and request scope to freeze the snapshot', () => {
    const scope = { ...documentScope, document_filters: { status: 'active' } }
    const checkpoint = boundary(['document-failure'])
    const result = collectArtifactReadCoverage(checkpoint, [failed('document-failure'), read('not-covered')].map(row => ({ ...row, input_json: scope })))
    checkpoint.read_step_ids.push('new-read')
    scope.document_filters.status = 'changed'
    expect(result.boundary?.read_step_ids).toEqual(['document-failure'])
    expect(result.gaps[0].source_scope.document_filters).toEqual({ status: 'active' })
  })
})
