/**
 * The redacted-trace contract (`AU5 C13-b1`, gate G3a).
 *
 * Redaction here is a whitelist projection, never a text scrubber: the projector is fed a row that
 * carries query text, stored result payloads and a query hash, and the shipped object must contain
 * none of it. The list envelope reuses the same per-row projection, so widening one widens both --
 * which is exactly what this file exists to make impossible to do quietly.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_LIST_SCHEMA,
  KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_SCHEMA,
  presentKnowledgeRetrievalTrace,
} from '../../services/KnowledgeRetrievalTracePresentationService'

const FORBIDDEN_KEYS = [
  'intent_json',
  'plan_json',
  'result_json',
  'error_json',
  'query_text',
  'query_hash',
  'scope_json',
  'metadata_filters_json',
  'lexical_results_json',
  'vector_results_json',
  'fused_results_json',
  'selected_knowledge_record_ids',
  'consumer_id',
  'tenant_id',
  'id',
]

const SECRET_MARKERS = [
  'when does nora sonntag land in vienna',
  'sha256-of-the-raw-query',
  'knowledge-record-11111111',
  'provider-response-body',
]

function traceRow() {
  return {
    id: 'trace-0001',
    consumer_type: 'chat' as const,
    lexical_results_json: JSON.stringify([
      { knowledge_record_id: 'knowledge-record-11111111', snippet: 'provider-response-body' },
      { knowledge_record_id: 'knowledge-record-22222222' },
    ]),
    vector_results_json: JSON.stringify([{ knowledge_record_id: 'knowledge-record-11111111' }]),
    fused_results_json: JSON.stringify([{ knowledge_record_id: 'knowledge-record-11111111' }]),
    selected_knowledge_record_ids: JSON.stringify(['knowledge-record-11111111']),
    token_estimate: 1234,
    created_at: new Date('2026-09-06T04:00:00.000Z'),
  }
}

describe('AU5 C13-b1 redacted retrieval-trace projection', () => {
  it('emits the whitelist and none of the payload-bearing columns', () => {
    const projection = presentKnowledgeRetrievalTrace(traceRow())
    const serialized = JSON.stringify(projection)

    expect(Object.keys(projection).sort()).toEqual(
      [
        'schema',
        'trace_ref',
        'created_at',
        'consumer_classification',
        'query_fingerprint',
        'query_fingerprint_status',
        'stages',
        'selected_count',
        'token_estimate',
        'coverage',
        'errors',
      ].sort()
    )
    for (const key of FORBIDDEN_KEYS) {
      expect(serialized).not.toContain(`"${key}"`)
    }
  })

  it('never carries query text, a query hash, or a stored record identifier', () => {
    const serialized = JSON.stringify(
      presentKnowledgeRetrievalTrace({
        ...traceRow(),
        // The legacy row does carry the raw query; the projector must not.
        ...({ query_text: 'When does Nora Sonntag land in Vienna', query_hash: 'sha256-of-the-raw-query' } as Record<
          string,
          unknown
        >),
      } as Parameters<typeof presentKnowledgeRetrievalTrace>[0])
    ).toLowerCase()

    for (const marker of SECRET_MARKERS) {
      expect(serialized).not.toContain(marker)
    }
  })

  it('keeps query_fingerprint null and says why, instead of hashing low-entropy text', () => {
    const projection = presentKnowledgeRetrievalTrace(traceRow())
    expect(projection.query_fingerprint).toBeNull()
    expect(projection.query_fingerprint_status).toBe('unavailable_legacy_trace')
    expect(projection.trace_ref).toMatch(/^retrieval_trace:sha256:[0-9a-f]{64}$/)
    expect(projection.trace_ref).not.toContain('trace-0001')
  })

  it('reports stage status and counts only, never the results themselves', () => {
    const projection = presentKnowledgeRetrievalTrace(traceRow())
    expect(projection.stages.lexical).toEqual({ status: 'available', result_count: 2 })
    expect(projection.stages.selected).toEqual({ status: 'available', result_count: 1 })
    expect(projection.selected_count).toBe(1)
    expect(projection.token_estimate).toBe(1234)
    expect(projection.coverage.status).toBe('complete')
    expect(projection.errors).toEqual({ count: 0, codes: [] })
  })

  it('names an unavailable stage instead of reporting it as empty', () => {
    const projection = presentKnowledgeRetrievalTrace({
      ...traceRow(),
      vector_results_json: null,
      fused_results_json: 'not-json',
    })
    expect(projection.stages.vector.status).toBe('unavailable')
    expect(projection.stages.fused.status).toBe('invalid')
    expect(projection.coverage.status).toBe('partial')
    expect(projection.coverage.limitations).toContain('vector_results_unavailable')
    expect(projection.errors.codes).toContain('fused_results_invalid')
  })

  it('serves the list through the same per-row projection, under its own schema id', () => {
    const routes = readFileSync(join(__dirname, '..', 'knowledge.ts'), 'utf8')
    const listStart = routes.indexOf("'/api/knowledge/traces',")
    expect(listStart).toBeGreaterThanOrEqual(0)
    const listRoute = routes.slice(listStart, routes.indexOf("'/api/knowledge/traces/:id'"))

    expect(listRoute).toContain('presentKnowledgeRetrievalTrace(trace)')
    expect(listRoute).toContain('KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_LIST_SCHEMA')
    expect(listRoute).not.toContain('selectAll()')
    for (const key of ['query_text', 'query_hash', 'scope_json', 'metadata_filters_json']) {
      expect(listRoute).not.toContain(`'${key}'`)
    }
    expect(KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_LIST_SCHEMA).toBe(
      'sara.knowledge-retrieval-trace-product-projection-list.v1'
    )
    expect(KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_PROJECTION_SCHEMA).toBe(
      'sara.knowledge-retrieval-trace-product-projection.v1'
    )
  })
})
