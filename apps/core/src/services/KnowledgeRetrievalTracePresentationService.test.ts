import { describe, expect, it } from 'vitest'

import {
  KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_ACCESS_CONTRACT,
  KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_SCHEMA,
  KnowledgeRetrievalTracePresentationService,
  type KnowledgeRetrievalTracePresentationInput,
} from './KnowledgeRetrievalTracePresentationService'

describe('KnowledgeRetrievalTracePresentationService', () => {
  const presenter = new KnowledgeRetrievalTracePresentationService()

  it('projects array and serialized-array stages without exposing raw trace content', () => {
    const marker = 'SECRET_MARKER_MUST_NEVER_REACH_PRODUCT'
    const trace = {
      id: `${marker}:trace-id`,
      tenant_id: `${marker}:tenant-id`,
      consumer_type: 'chat',
      consumer_id: `${marker}:consumer-id`,
      query_text: `${marker}:query-text`,
      query_hash: `${marker}:query-hash`,
      scope_json: { source_ref: `${marker}:scope` },
      metadata_filters_json: JSON.stringify({ filter: `${marker}:filter` }),
      lexical_results_json: [
        { knowledge_record_id: `${marker}:lexical-1`, score: 0.9 },
        { knowledge_record_id: `${marker}:lexical-2`, prompt: marker },
      ],
      vector_results_json: JSON.stringify([
        { knowledge_record_id: `${marker}:vector`, embedding: [0.1, 0.2] },
      ]),
      fused_results_json: JSON.stringify(
        JSON.stringify([{ knowledge_record_id: `${marker}:fused`, provider_payload: marker }])
      ),
      selected_knowledge_record_ids: JSON.stringify([
        `${marker}:selected-1`,
        `${marker}:selected-2`,
      ]),
      selected_evidence_json: [{ raw_evidence: marker }],
      token_estimate: 37,
      created_at: new Date('2026-07-24T08:30:00.000Z'),
      error_message: `${marker}:raw-error`,
      provider_payload: { secret: marker },
    } as unknown as KnowledgeRetrievalTracePresentationInput

    const projection = presenter.toProductProjection(trace)
    const serialized = JSON.stringify(projection)

    expect(projection).toEqual({
      schema: KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_SCHEMA,
      trace_ref: expect.stringMatching(/^retrieval_trace:sha256:[a-f0-9]{64}$/),
      created_at: '2026-07-24T08:30:00.000Z',
      consumer_classification: 'chat',
      query_fingerprint: null,
      query_fingerprint_status: 'unavailable_legacy_trace',
      stages: {
        lexical: { status: 'available', result_count: 2 },
        vector: { status: 'available', result_count: 1 },
        fused: { status: 'available', result_count: 1 },
        selected: { status: 'available', result_count: 2 },
      },
      selected_count: 2,
      token_estimate: 37,
      coverage: {
        status: 'complete',
        total_stage_count: 4,
        available_stage_count: 4,
        populated_stage_count: 4,
        limitations: [],
      },
      errors: { count: 0, codes: [] },
    })
    expect(serialized).not.toContain(marker)
    for (const rawField of [
      'tenant_id',
      'consumer_id',
      'query_text',
      'query_hash',
      'scope_json',
      'metadata_filters_json',
      'lexical_results_json',
      'vector_results_json',
      'fused_results_json',
      'selected_knowledge_record_ids',
      'selected_evidence_json',
      'knowledge_record_id',
      'raw_evidence',
      'score',
      'prompt',
      'embedding',
      'provider_payload',
      'error_message',
    ]) {
      expect(serialized).not.toContain(`"${rawField}"`)
    }
  })

  it('returns only enumerated content-free limitations for unavailable or malformed stages', () => {
    const marker = 'MALFORMED_SECRET_MARKER'
    const projection = presenter.toProductProjection({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      consumer_type: 'workflow',
      lexical_results_json: null,
      vector_results_json: `${marker}:not-json`,
      fused_results_json: JSON.stringify({ raw: marker }),
      selected_knowledge_record_ids: JSON.stringify([]),
      token_estimate: null,
      created_at: new Date('2026-07-24T09:00:00.000Z'),
    })
    const serialized = JSON.stringify(projection)

    expect(projection.coverage).toEqual({
      status: 'partial',
      total_stage_count: 4,
      available_stage_count: 1,
      populated_stage_count: 0,
      limitations: [
        'vector_results_invalid',
        'fused_results_invalid',
        'lexical_results_unavailable',
      ],
    })
    expect(projection.errors).toEqual({
      count: 2,
      codes: ['vector_results_invalid', 'fused_results_invalid'],
    })
    expect(serialized).not.toContain(marker)
  })

  /**
   * Issue 0900. The counts are the only thing the list presents from the four stored stages, and
   * fetching those stages to measure them cost 299-388 KB of parsed `jsonb` per request. The list
   * route now counts them with `jsonb_array_length` and leaves the payload in the database; this
   * test is what says the projector may not go looking for it anyway.
   *
   * The payload accessors throw, so any read at all is a failure and not a silent extra cost.
   */
  it('counts a stage from the database count without reading the stored payload at all', () => {
    const reads: string[] = []
    const poisoned = (field: string) => {
      reads.push(field)
      throw new Error(`the projector read ${field}`)
    }
    const projection = presenter.toProductProjection({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      consumer_type: 'semantic_search',
      get lexical_results_json() {
        return poisoned('lexical_results_json')
      },
      get vector_results_json() {
        return poisoned('vector_results_json')
      },
      get fused_results_json() {
        return poisoned('fused_results_json')
      },
      get selected_knowledge_record_ids() {
        return poisoned('selected_knowledge_record_ids')
      },
      lexical_result_count: 200,
      vector_result_count: 200,
      fused_result_count: 12,
      selected_result_count: 0,
      token_estimate: 4096,
      created_at: new Date('2026-09-07T15:00:00.000Z'),
    } as unknown as KnowledgeRetrievalTracePresentationInput)

    expect(reads).toEqual([])
    expect(projection.stages).toEqual({
      lexical: { status: 'available', result_count: 200 },
      vector: { status: 'available', result_count: 200 },
      fused: { status: 'available', result_count: 12 },
      // Zero is a count, not an absence: a counted empty stage is `empty`, never `unavailable`.
      selected: { status: 'empty', result_count: 0 },
    })
    expect(projection.selected_count).toBe(0)
    expect(projection.coverage.status).toBe('complete')
    expect(projection.errors).toEqual({ count: 0, codes: [] })
  })

  /**
   * The counts are pinned across the change: the same trace projected the old way (payload in the
   * process) and the new way (counted in the database, payload left there) must be the same object,
   * field for field. If a count ever moves, this is where it shows.
   */
  it('projects a row identically whether the stages were counted or parsed', () => {
    const stage = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        knowledge_record_id: `knowledge-record-${index}`,
        snippet: 'stored payload that never leaves the server',
      }))
    const shared = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      consumer_type: 'chat' as const,
      token_estimate: 1234,
      created_at: new Date('2026-09-07T15:30:00.000Z'),
    }

    const parsed = presenter.toProductProjection({
      ...shared,
      lexical_results_json: stage(7),
      vector_results_json: stage(3),
      fused_results_json: stage(9),
      selected_knowledge_record_ids: [],
    } as unknown as KnowledgeRetrievalTracePresentationInput)

    const counted = presenter.toProductProjection({
      ...shared,
      // What the list route now receives: the array shapes were counted and nulled at the database.
      lexical_results_json: null,
      vector_results_json: null,
      fused_results_json: null,
      selected_knowledge_record_ids: null,
      lexical_result_count: 7,
      vector_result_count: 3,
      fused_result_count: 9,
      selected_result_count: 0,
    } as unknown as KnowledgeRetrievalTracePresentationInput)

    expect(counted).toEqual(parsed)
    expect(counted.stages.lexical.result_count).toBe(7)
  })

  /**
   * A guard, not a proof of the fix: it passes against the old projector too, because the old
   * projector is exactly what it exercises. It says the fallback is still there for the shapes
   * `jsonb_array_length` cannot decide -- a stage that is not a JSON array -- so `invalid` and
   * `unavailable` keep being told apart by the only code that can tell them apart.
   */
  it('falls back to the stored value for every stage the database could not count', () => {
    const projection = presenter.toProductProjection({
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      consumer_type: 'chat',
      lexical_results_json: null,
      vector_results_json: 'not-json',
      fused_results_json: JSON.stringify({ shape: 'object' }),
      // A JSON string holding an encoded array: the database sees a string and declines to count,
      // and the projector's two-deep parse still finds the two entries.
      selected_knowledge_record_ids: JSON.stringify(['one', 'two']),
      lexical_result_count: null,
      vector_result_count: null,
      fused_result_count: null,
      selected_result_count: null,
      token_estimate: null,
      created_at: new Date('2026-09-07T16:00:00.000Z'),
    } as unknown as KnowledgeRetrievalTracePresentationInput)

    expect(projection.stages.lexical.status).toBe('unavailable')
    expect(projection.stages.vector.status).toBe('invalid')
    expect(projection.stages.fused.status).toBe('invalid')
    expect(projection.stages.selected).toEqual({ status: 'available', result_count: 2 })
  })

  it('declares the fail-closed legacy access boundary', () => {
    expect(KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_ACCESS_CONTRACT).toEqual({
      legacy_trace_actor_visibility_bound: false,
      minimum_authority: 'workspace_manager',
      ordinary_member_access: 'deny',
    })
  })
})
