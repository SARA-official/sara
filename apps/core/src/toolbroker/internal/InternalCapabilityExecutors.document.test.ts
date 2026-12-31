import { describe, expect, it, vi } from 'vitest'

import { ToolBrokerError } from '../errors/ToolBrokerError'
import { canonicalAgentToolSchemas, compileProviderSafeJsonSchema } from '../../ai-employees/canonical/tools/schemas'
import type { ToolBrokerIntent } from '../types'
import {
  buildInternalReadResult,
  defaultToolBrokerInternalCapabilityExecutors,
  SaraDocumentRetrievalInternalExecutor,
  DocumentCompareInternalExecutor,
  SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
  type ToolBrokerInternalDocumentGateway,
  type ToolBrokerInternalExecution,
} from './InternalCapabilityExecutors'

describe('DocumentCompareInternalExecutor ordered versions', () => {
  it('accepts ordered parts on both sides, preserves legacy pins and rejects empty or conflicting versions', () => {
    const a = { asset_id: '10000000-0000-4000-8000-000000000001', asset_version_id: '20000000-0000-4000-8000-000000000001' }
    const b = { asset_id: '10000000-0000-4000-8000-000000000002', asset_version_id: '20000000-0000-4000-8000-000000000002' }
    const base = { operation: 'read', capability_id: 'document.compare', entity: 'document', mode: 'compare', coverage_goal: 'bounded', result_level: 'preview' }
    const executor = new DocumentCompareInternalExecutor({})
    for (const versions of [{ compare_from: [a, b], compare_with: [b, a] }, { ...a, compare_with: b }, { ...a, compare_with: [b, a] }]) {
      const parsed = canonicalAgentToolSchemas.connected_system_read.parse({ ...base, ...versions })
      expect(executor.validateIntent(parsed as ToolBrokerIntent)).toMatchObject({
        ...versions, compare_with: Array.isArray(versions.compare_with) ? versions.compare_with : [versions.compare_with],
      })
    }
    for (const versions of [{ compare_from: [], compare_with: [b] }, { compare_from: [a], compare_with: [] },
      { compare_from: [a], compare_with: [{ ...b, asset_version_id: 'bad' }] }]) {
      expect(canonicalAgentToolSchemas.connected_system_read.safeParse({ ...base, ...versions }).success).toBe(false)
      expect(() => executor.validateIntent({ ...base, ...versions } as ToolBrokerIntent)).toThrow()
    }
    expect(() => executor.validateIntent({ ...base, ...b, compare_from: [a], compare_with: [b] } as ToolBrokerIntent)).toThrow()
    const wire = compileProviderSafeJsonSchema(canonicalAgentToolSchemas.connected_system_read) as Record<string, any>
    for (const field of ['compare_from', 'compare_with']) {
      expect(wire.properties[field].type).toBe('array')
      expect(wire.properties[field].items.properties.asset_id.type).toBe('string')
      expect(wire.properties[field].items.properties.asset_version_id.type).toBe('string')
    }
  })
})

function assetCursor(createdAt = '2026-08-22T09:00:00.000Z', id = 'asset-cursor-id'): string {
  return Buffer.from(JSON.stringify({ created_at: createdAt, id }), 'utf8').toString('base64url')
}

function documentIntent(overrides: Partial<ToolBrokerIntent> = {}): ToolBrokerIntent {
  return {
    operation: 'read',
    capability_id: SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID,
    entity: 'document',
    mode: 'search',
    count: 2,
    coverage_goal: 'bounded',
    result_level: 'preview',
    sort: { semantic_field: 'created_at', direction: 'desc' },
    ...overrides,
  }
}

describe('SaraDocumentRetrievalInternalExecutor', () => {
  it('passes only the model-owned bounded query/count to tenant-scoped AssetService.list', async () => {
    const list = vi.fn(async () => ({
      items: [
        {
          id: 'asset-1',
          tenant_id: 'tenant-1',
          title: 'Contract',
          original_filename: 'contract.pdf',
          mime: 'application/pdf',
          size_bytes: 4200,
          status: 'ready',
          no_ai_usage: false,
          created_at: new Date('2026-08-22T10:00:00.000Z'),
          updated_at: new Date('2026-08-22T10:05:00.000Z'),
          description: 'must not leak',
          current_version_info: { storage_path: 'must-not-leak' },
        },
      ],
      next_cursor: null,
    }))
    const gateway: ToolBrokerInternalDocumentGateway = { list }
    const executor = new SaraDocumentRetrievalInternalExecutor(async () => gateway)
    const intent = executor.validateIntent(documentIntent({ query: 'contract' }))

    const result = await executor.execute({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent,
      traceId: 'trace-1',
      signal: new AbortController().signal,
    })

    expect(list).toHaveBeenCalledWith({
      tenant_id: 'tenant-1',
      type: 'document',
      limit: 2,
      search: 'contract',
    })
    expect(result).toMatchObject({
      status: 'success',
      complete_for_request: true,
      has_more: false,
      negative_claims_allowed: false,
      semantic_sort: { field: 'created_at', direction: 'desc' },
      records: [
        {
          ref: 'asset:asset-1',
          entity: 'document',
          original_filename: 'contract.pdf',
          created_at: '2026-08-22T10:00:00.000Z',
        },
      ],
      continuation: { supported: true, token: null },
    })
    expect(result.records[0]).not.toHaveProperty('description')
    expect(result.records[0]).not.toHaveProperty('current_version_info')
  })

  it('excludes no-AI assets and reports the bounded result as partial', async () => {
    const rawCursor = assetCursor()
    const executor = new SaraDocumentRetrievalInternalExecutor(async () => ({
      list: vi.fn(async () => ({
        items: [
          {
            id: 'asset-hidden',
            original_filename: 'hidden.pdf',
            mime: 'application/pdf',
            status: 'ready',
            no_ai_usage: true,
            created_at: new Date('2026-08-22T10:00:00.000Z'),
            updated_at: new Date('2026-08-22T10:00:00.000Z'),
          },
        ],
        next_cursor: rawCursor,
      })),
    }))

    const result = await executor.execute({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent: executor.validateIntent(documentIntent()),
      traceId: 'trace-2',
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({
      status: 'partial',
      records: [],
      returned_count: 0,
      examined_count: 1,
      omitted_count: 1,
      has_more: true,
      negative_claims_allowed: false,
      continuation: { supported: true, token: expect.any(String) },
    })
    expect(result.limitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Additional matching documents'),
        expect.stringContaining('prohibit AI usage'),
      ])
    )
  })

  it('wraps the AssetService cursor and genuinely continues the same tenant-bound read', async () => {
    const rawCursor = assetCursor()
    const list = vi
      .fn()
      .mockResolvedValueOnce({ items: [], next_cursor: rawCursor })
      .mockResolvedValueOnce({
        items: [
          {
            id: 'asset-2',
            original_filename: 'continued.pdf',
            mime: 'application/pdf',
            status: 'ready',
            created_at: new Date('2026-08-21T10:00:00.000Z'),
            updated_at: new Date('2026-08-21T10:05:00.000Z'),
          },
        ],
        next_cursor: null,
      })
    const executor = new SaraDocumentRetrievalInternalExecutor(async () => ({ list }))
    const firstIntent = executor.validateIntent(documentIntent({ query: ' contract ' }))
    const first = await executor.execute({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent: firstIntent,
      traceId: 'trace-first',
      signal: new AbortController().signal,
    })
    const token = first.continuation?.token

    expect(token).toEqual(expect.any(String))
    expect(token).not.toBe(rawCursor)

    const second = await executor.execute({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent: executor.validateIntent(
        documentIntent({ query: 'contract', document_cursor: token! })
      ),
      traceId: 'trace-second',
      signal: new AbortController().signal,
    })

    expect(list).toHaveBeenNthCalledWith(2, {
      tenant_id: 'tenant-1',
      type: 'document',
      limit: 2,
      search: 'contract',
      cursor: rawCursor,
    })
    expect(second.records).toEqual([
      expect.objectContaining({ ref: 'asset:asset-2', original_filename: 'continued.pdf' }),
    ])
    expect(second.continuation).toEqual({ supported: true, token: null })
  })

  it.each([
    ['query', 'tenant-1', { query: 'different' }],
    ['count', 'tenant-1', { count: 3 }],
    ['tenant', 'tenant-2', {}],
  ])(
    'rejects a continuation with changed %s before the gateway',
    async (_case, tenantId, changes) => {
      const rawCursor = assetCursor()
      const list = vi.fn(async () => ({ items: [], next_cursor: rawCursor }))
      const executor = new SaraDocumentRetrievalInternalExecutor(async () => ({ list }))
      const first = await executor.execute({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        intent: executor.validateIntent(documentIntent({ query: 'contract' })),
        traceId: 'trace-mint',
        signal: new AbortController().signal,
      })
      const token = first.continuation?.token
      if (typeof token !== 'string') throw new Error('Expected a document continuation token')
      const intent = executor.validateIntent(
        documentIntent({
          query: 'contract',
          ...changes,
          document_cursor: token,
        })
      )

      const error = await executor
        .execute({
          tenantId,
          requestedBy: 'user-1',
          intent,
          traceId: 'trace-reject',
          signal: new AbortController().signal,
        })
        .then(
          () => null,
          (thrown: unknown) => thrown
        )

      expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', field: 'document_cursor' })
      expect(list).toHaveBeenCalledTimes(1)
    }
  )

  it('rejects malformed continuation and a changed canonical sort as document_cursor errors', async () => {
    const list = vi.fn()
    const executor = new SaraDocumentRetrievalInternalExecutor(async () => ({ list }))
    const malformed = executor.validateIntent(documentIntent({ document_cursor: 'not-a-token' }))
    const malformedError = await executor
      .execute({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        intent: malformed,
        traceId: 'trace-malformed',
        signal: new AbortController().signal,
      })
      .then(
        () => null,
        (thrown: unknown) => thrown
      )
    expect(malformedError).toMatchObject({ code: 'INVALID_ARGUMENT', field: 'document_cursor' })

    const changedSortError = (() => {
      try {
        executor.validateIntent(
          documentIntent({
            document_cursor: 'continued-read',
            sort: { semantic_field: 'updated_at', direction: 'desc' },
          })
        )
        return null
      } catch (error) {
        return error
      }
    })()
    expect(changedSortError).toMatchObject({ code: 'INVALID_ARGUMENT', field: 'document_cursor' })
    expect(list).not.toHaveBeenCalled()
  })

  it('reports policy-only omission as partial without fabricating a resumable token', async () => {
    const executor = new SaraDocumentRetrievalInternalExecutor(async () => ({
      list: vi.fn(async () => ({
        items: [
          {
            id: 'asset-hidden',
            original_filename: 'hidden.pdf',
            mime: 'application/pdf',
            status: 'ready',
            no_ai_usage: true,
            created_at: new Date('2026-08-22T10:00:00.000Z'),
            updated_at: new Date('2026-08-22T10:00:00.000Z'),
          },
        ],
        next_cursor: null,
      })),
    }))

    const result = await executor.execute({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      intent: executor.validateIntent(documentIntent()),
      traceId: 'trace-policy-only',
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({
      status: 'partial',
      has_more: true,
      continuation: { supported: true, token: null },
    })
  })

  it('carries document continuation on the normalized result without read-adapter fabrication', () => {
    const normalized = buildInternalReadResult({
      intent: documentIntent(),
      execution: {
        status: 'partial',
        records: [],
        source_refs: [],
        limitations: [],
        complete_for_request: false,
        returned_count: 0,
        examined_count: 0,
        omitted_count: 0,
        has_more: true,
        negative_claims_allowed: false,
        effective_query_terms: [],
        dropped_query_terms: [],
        order_by: 'created_at',
        candidate_pool_limit: 2,
        continuation: { supported: true, token: 'opaque-document-token' },
      },
      traceId: 'trace-normalized',
      adapter: { id: 'sara.asset-service', version: '1.0.0' },
      resource: 'sara.asset-service.list',
    })

    expect(normalized.continuation).toEqual({
      supported: true,
      token: 'opaque-document-token',
    })
    expect(normalized).not.toHaveProperty('read_adapter_meta')
  })

  it('refuses unbounded coverage and unsupported provider-order guesses', () => {
    const executor = new SaraDocumentRetrievalInternalExecutor(async () => ({
      list: vi.fn(),
    }))

    expect(() => executor.validateIntent(documentIntent({ coverage_goal: 'exhaustive' }))).toThrow(
      ToolBrokerError
    )
    expect(() =>
      executor.validateIntent(
        documentIntent({ sort: { semantic_field: 'updated_at', direction: 'desc' } })
      )
    ).toThrow(ToolBrokerError)
  })

  it('is registered on the canonical internal Tool Broker executor surface', () => {
    expect(
      defaultToolBrokerInternalCapabilityExecutors({}).some(
        (executor) => executor.capability_id === SARA_DOCUMENT_RETRIEVAL_CAPABILITY_ID
      )
    ).toBe(true)
  })
})


describe('Document comparison result coverage', () => {
  const limitation = 'Some exact text ranges have no stored page provenance; their page_number is null, never inferred.'
  function execution(): ToolBrokerInternalExecution {
    return { status: 'success', records: [{ ref: 'document_compare:left:right',
      representation: 'complete_source_texts', status: 'complete',
      complete_for_request: true, source_coverage_complete: true,
      comparison_pages_complete: false, limitations: [limitation] }],
      source_refs: [], limitations: [limitation], complete_for_request: true,
      returned_count: 2, examined_count: 2, omitted_count: 0, has_more: false,
      negative_claims_allowed: false, effective_query_terms: [], dropped_query_terms: [],
      order_by: 'left_version_then_right_version', candidate_pool_limit: 2 }
  }
  const intent = { operation: 'read', entity: 'document', mode: 'compare',
    capability_id: 'document.compare', count: 3, coverage_goal: 'exhaustive', result_level: 'preview' } as ToolBrokerIntent

  it('counts the two complete versions instead of the generic search default', () => {
    const result = buildInternalReadResult({ intent, execution: execution(), traceId: 'trace',
      adapter: { id: 'sara.document-compare', version: '1.0.0' }, resource: 'sara.document-compare' })
    expect(result).toMatchObject({ status: 'success', intent: { count: 2 },
      coverage: { status: 'complete_for_request', requested_count: 2, returned_count: 2,
        completeness: 'exhaustive_for_scope', has_more: false },
      records: [{ status: 'complete', limitations: [limitation], comparison_pages_complete: false }] })
    expect(result.warnings).toEqual([])
  })

  it('retains partial extraction and mechanical comparison paging semantics', () => {
    const partial = { ...execution(), status: 'partial' as const, complete_for_request: false,
      records: [{ ref: 'document_compare:left:right', status: 'partial', limitations: [limitation] }],
      returned_count: 3, examined_count: 5, omitted_count: 2, has_more: true }
    const result = buildInternalReadResult({ intent, execution: partial, traceId: 'trace',
      adapter: { id: 'sara.document-compare', version: '1.0.0' }, resource: 'sara.document-compare' })
    expect(result).toMatchObject({ status: 'partial', intent: { count: 3 },
      coverage: { status: 'partial', requested_count: 3, has_more: true } })
    expect(result.warnings).toContainEqual({ code: 'PARTIAL_RESULT', message: limitation })
  })
})


describe('5.46 document sufficient-goal discovery', () => {
  it('preserves sufficient intent through every page without claiming semantic sufficiency', async () => {
    const list = vi.fn().mockResolvedValueOnce({ items: [], next_cursor: assetCursor() })
      .mockResolvedValueOnce({ items: [], next_cursor: null })
    const executor = new SaraDocumentRetrievalInternalExecutor(async () => ({ list }))
    const intent = executor.validateIntent(documentIntent({ coverage_goal: 'sufficient', query: 'TEST phrase' }))
    expect(intent.coverage_goal).toBe('sufficient')
    const first = await executor.execute({ tenantId: 'tenant-1', requestedBy: 'user-1', intent,
      traceId: 'test-first', signal: new AbortController().signal })
    const second = await executor.execute({ tenantId: 'tenant-1', requestedBy: 'user-1',
      intent: executor.validateIntent({ ...intent, document_cursor: first.continuation!.token! }),
      traceId: 'test-next', signal: new AbortController().signal })
    expect(list).toHaveBeenCalledTimes(2)
    expect(first.has_more).toBe(true)
    expect(second.has_more).toBe(false)
    for (const execution of [first, second]) {
      expect(execution).toMatchObject({ status: 'partial', complete_for_request: false, negative_claims_allowed: false })
      const reply = buildInternalReadResult({ intent, execution, traceId: 'test',
        adapter: { id: 'sara', version: '1' }, resource: executor.resource })
      expect(reply.intent.coverage_goal).toBe('sufficient')
      expect(reply.coverage.status).toBe('partial')
      expect(execution.limitations).toEqual(expect.arrayContaining([expect.stringContaining('semantic sufficiency')]))
    }
  })
})
