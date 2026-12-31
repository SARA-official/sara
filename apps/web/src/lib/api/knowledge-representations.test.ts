import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  getUnitRepresentations,
  KnowledgeRepresentationApiError,
  KNOWLEDGE_UNIT_REPRESENTATION_SCHEMA,
} from './knowledge-representations'

/**
 * The failure taxonomy and the shape guard, exercised through the real client.
 *
 * The section's whole state machine hangs off `kind`, so a mapping bug here would show a member a
 * "this broke, retry" box for a 403 they will never be allowed past. The shape guard matters for a
 * second reason: a body this client did not understand, passed through as an empty list, would be
 * indistinguishable from a Unit that genuinely has no representations -- the one confusion the
 * whole disclosure design exists to prevent.
 */

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn(async () => ({})) }))

const UNIT_ID = '44444444-4444-4444-8444-444444444441'

function respondWith(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function payload(overrides: Record<string, unknown> = {}) {
  return {
    schema: KNOWLEDGE_UNIT_REPRESENTATION_SCHEMA,
    unit_id: UNIT_ID,
    unit_status: 'found',
    capability: {
      id: 'atomic-units.representations',
      version: '1.0.0',
      cell_id: 'au5.representations.v1',
      state: 'decision_applied',
      stage: 'canary_read',
      enabled: true,
      materialization_enabled: true,
      reason: 'applied',
    },
    representations: [],
    returned_count: 0,
    empty_reason: 'no_bindings',
    omissions: [],
    reader_authority: 'workspace_manager',
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getUnitRepresentations failure taxonomy', () => {
  it.each([
    [401, 'unauthenticated'],
    [403, 'blocked'],
    [404, 'not_wired'],
    [500, 'failed'],
    [503, 'failed'],
  ])('maps HTTP %i to kind %s', async (status, kind) => {
    respondWith(status, { error: 'nope', code: 'SOME_CODE' })
    await expect(getUnitRepresentations({ unitId: UNIT_ID })).rejects.toMatchObject({
      name: 'KnowledgeRepresentationApiError',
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
    const caught = await getUnitRepresentations({ unitId: UNIT_ID }).catch(
      (error: unknown) => error
    )
    expect(caught).toBeInstanceOf(KnowledgeRepresentationApiError)
    expect((caught as KnowledgeRepresentationApiError).message).toBe(
      'Workspace capability required'
    )
    expect((caught as KnowledgeRepresentationApiError).code).toBe('WORKSPACE_CAPABILITY_REQUIRED')
  })

  it('falls back to a named code when the server sends none', async () => {
    respondWith(500, null)
    await expect(getUnitRepresentations({ unitId: UNIT_ID })).rejects.toMatchObject({
      code: 'KNOWLEDGE_REPRESENTATION_READ_FAILED',
      kind: 'failed',
    })
  })

  it('refuses a 200 whose body it does not understand instead of showing it as empty', async () => {
    respondWith(200, { schema: KNOWLEDGE_UNIT_REPRESENTATION_SCHEMA, representations: null })
    await expect(getUnitRepresentations({ unitId: UNIT_ID })).rejects.toMatchObject({
      code: 'INVALID_KNOWLEDGE_REPRESENTATION_RESPONSE',
      status: 502,
      kind: 'failed',
    })
  })
})

describe('getUnitRepresentations reads', () => {
  it('asks the unit-scoped route with the id escaped', async () => {
    const fetchMock = respondWith(200, payload())
    await getUnitRepresentations({ unitId: 'unit/../../etc' })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://core.test/api/knowledge/units/unit%2F..%2F..%2Fetc/representations',
      expect.objectContaining({ cache: 'no-store' })
    )
  })

  it('carries the empty reason and the capability through untouched', async () => {
    respondWith(200, payload())
    const result = await getUnitRepresentations({ unitId: UNIT_ID })
    expect(result.empty_reason).toBe('no_bindings')
    expect(result.returned_count).toBe(0)
    expect(result.capability.cell_id).toBe('au5.representations.v1')
    expect(result.reader_authority).toBe('workspace_manager')
  })

  it('keeps omissions rather than dropping what the server could not read', async () => {
    respondWith(
      200,
      payload({
        empty_reason: 'store_absent',
        omissions: [
          {
            code: 'representation_store_absent',
            reason: 'The representation schema is not applied on this database (SQLSTATE 42P01).',
          },
        ],
      })
    )
    const result = await getUnitRepresentations({ unitId: UNIT_ID })
    expect(result.omissions).toHaveLength(1)
    expect(result.omissions[0]?.code).toBe('representation_store_absent')
  })
})
