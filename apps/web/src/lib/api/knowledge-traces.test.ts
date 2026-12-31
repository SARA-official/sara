import { afterEach, describe, expect, it, vi } from 'vitest'

import { KnowledgeTraceApiError, listKnowledgeTraces } from './knowledge-traces'

/**
 * The failure taxonomy, exercised through the real client rather than a hand-built error.
 *
 * The panel's whole state machine hangs off `kind`, so a mapping bug here would show a member a
 * "this broke, retry" box for a 403 they will never be allowed past, or hide a missing route
 * behind "no traces yet". A hand-constructed `KnowledgeTraceApiError` in the panel test cannot
 * catch that; only driving the real response path can.
 */

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn(async () => ({})) }))

function respondWith(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('listKnowledgeTraces failure taxonomy', () => {
  it.each([
    [401, 'unauthenticated'],
    [403, 'blocked'],
    [404, 'not_wired'],
    [500, 'failed'],
    [503, 'failed'],
  ])('maps HTTP %i to kind %s', async (status, kind) => {
    respondWith(status, { error: 'nope', code: 'SOME_CODE' })
    await expect(listKnowledgeTraces()).rejects.toMatchObject({
      name: 'KnowledgeTraceApiError',
      status,
      kind,
      code: 'SOME_CODE',
    })
  })

  it('keeps the server message and code instead of inventing one', async () => {
    respondWith(403, {
      error: 'Workspace capability required',
      code: 'WORKSPACE_CAPABILITY_REQUIRED',
    })
    const caught = await listKnowledgeTraces().catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(KnowledgeTraceApiError)
    expect((caught as KnowledgeTraceApiError).message).toBe('Workspace capability required')
    expect((caught as KnowledgeTraceApiError).code).toBe('WORKSPACE_CAPABILITY_REQUIRED')
  })

  it('falls back to a named code when the server sends none', async () => {
    respondWith(500, null)
    await expect(listKnowledgeTraces()).rejects.toMatchObject({
      code: 'KNOWLEDGE_TRACE_READ_FAILED',
      kind: 'failed',
    })
  })

  it('rejects a 200 whose body is not a trace list rather than rendering it empty', async () => {
    respondWith(200, { schema: 'something-else' })
    await expect(listKnowledgeTraces()).rejects.toMatchObject({
      code: 'INVALID_KNOWLEDGE_TRACE_RESPONSE',
      status: 502,
      kind: 'failed',
    })
  })

  it('passes limit and cursor through to the query string', async () => {
    const fetchMock = respondWith(200, {
      schema: 'sara.knowledge-retrieval-trace-product-projection-list.v1',
      traces: [],
      returned_count: 0,
      requested_limit: 5,
      truncated: false,
      continuation_ref: null,
    })
    await listKnowledgeTraces({ limit: 5, before: '2026-09-06T03:00:00.000Z' })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://core.test/api/knowledge/traces?limit=5&before=2026-09-06T03%3A00%3A00.000Z',
      expect.objectContaining({ cache: 'no-store' })
    )
  })
})
