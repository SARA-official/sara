import { describe, expect, it } from 'vitest'
import type { ToolBrokerIntent } from '../types'
import { buildInternalReadResult, type ToolBrokerInternalExecution } from './InternalCapabilityExecutors'

function knowledgeExecution(): ToolBrokerInternalExecution {
  return {
    status: 'partial',
    records: Array.from({ length: 5 }, (_, index) => ({ ref: `atomic_unit:00000000-0000-4000-8000-${String(index).padStart(12, '0')}` })),
    source_refs: [],
    limitations: ['Returned 5 workspace records; additional matching records exist.'],
    complete_for_request: false,
    returned_count: 5,
    examined_count: 29_403,
    omitted_count: 29_398,
    has_more: true,
    negative_claims_allowed: false,
    effective_query_terms: ['Harness'],
    dropped_query_terms: [],
    order_by: 'relevance',
    candidate_pool_limit: 29_403,
    provider_page: 1,
    provider_page_size: 5,
  }
}

function knowledgeIntent(count?: number): ToolBrokerIntent {
  return {
    operation: 'read',
    entity: 'workspace',
    mode: 'read',
    capability_id: 'workspace.read',
    coverage_goal: 'bounded',
    result_level: 'preview',
    ...(count === undefined ? {} : { count }),
    workspace: {
      domain: 'knowledge',
      category: 'dev',
      read_mode: 'search',
      answer_contract: 'fact',
      question: 'Harness',
      ...(count === undefined ? {} : { count }),
    },
  } as ToolBrokerIntent
}

describe('internal read requested count metadata', () => {
  it('does not turn the byte-limited returned page into a requested count when the caller sent no count', () => {
    const result = buildInternalReadResult({
      intent: knowledgeIntent(),
      execution: knowledgeExecution(),
      traceId: 'trace-no-count',
      adapter: { id: 'sara.workspace-read', version: '2.0.0' },
      resource: 'sara.workspace-read',
    })
    expect(result.intent.count).toBeUndefined()
    expect('count' in result.intent).toBe(false)
    expect(result.coverage.requested_count).toBeUndefined()
    expect('requested_count' in result.coverage).toBe(false)
    expect(result.coverage.returned_count).toBe(5)
    expect(result.coverage.provider_page_size).toBe(5)
    expect(result.coverage.has_more).toBe(true)
  })

  it('keeps an explicit caller count as requested_count', () => {
    const result = buildInternalReadResult({
      intent: knowledgeIntent(20),
      execution: knowledgeExecution(),
      traceId: 'trace-explicit-count',
      adapter: { id: 'sara.workspace-read', version: '2.0.0' },
      resource: 'sara.workspace-read',
    })
    expect(result.intent.count).toBe(20)
    expect(result.coverage.requested_count).toBe(20)
    expect(result.coverage.provider_page_size).toBe(5)
  })
})
