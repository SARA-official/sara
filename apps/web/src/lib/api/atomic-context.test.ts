import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AtomicContextApiError,
  getAtomicContextPage,
  resolveAtomicContextObjectRef,
} from './atomic-context'

vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://api.example.test' }))
vi.mock('../auth-utils', () => ({ getAuthHeaders: async () => ({ Authorization: 'Bearer test' }) }))

describe('Atomic Context API client', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('resolves only the exact server-owned object family and object id', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          objects: [
            { object_ref_id: 'wrong', object_type: 'asset', object_id: 'other' },
            { object_ref_id: 'ref-1', object_type: 'asset', object_id: 'asset-1' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    await expect(
      resolveAtomicContextObjectRef({ objectType: 'asset', objectId: 'asset-1' })
    ).resolves.toBe('ref-1')
    const requestUrl = String(fetchMock.mock.calls[0][0])
    expect(requestUrl).toContain('object_type=asset')
    expect(requestUrl).toContain('q=asset-1')
    expect(requestUrl).not.toContain('capability')
    expect(requestUrl).not.toContain('rollout')
  })

  it('fails closed when subject lookup is not an exact single match', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ objects: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )

    await expect(
      resolveAtomicContextObjectRef({ objectType: 'initiative', objectId: 'initiative-1' })
    ).rejects.toMatchObject({ code: 'ATOMIC_CONTEXT_SUBJECT_NOT_FOUND', status: 404 })
  })

  // The route returns whichever envelope its handler produced, and on origin/dev that
  // is v2. This client pinned the check to v1, so a successful read became a contract failure and
  // AtomicContextBoundary rendered its error state on every mount. These three cases fix the
  // acceptance set in place: both live versions in, everything else still out.
  it('accepts the v2 envelope the route actually returns', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'ok',
          atomic_context: {
            schema: 'sara.atomic-context-result.v2',
            current: { units: [], contradictions: [] },
            events: [],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    await expect(getAtomicContextPage('ref-1')).resolves.toMatchObject({
      schema: 'sara.atomic-context-result.v2',
    })
  })

  // v1 acceptance is kept, not replaced: Core still produces v1 from AtomicContextService.read,
  // and the same route sends it through unchanged when the handler returns it.
  it('still accepts the v1 envelope', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'ok',
          atomic_context: {
            schema: 'sara.atomic-context-result.v1',
            units: [],
            contradictions: [],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    await expect(getAtomicContextPage('ref-1')).resolves.toMatchObject({
      schema: 'sara.atomic-context-result.v1',
    })
  })

  it('still fails closed on an envelope version it does not know', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'ok',
          atomic_context: { schema: 'sara.atomic-context-result.v3' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    )

    await expect(getAtomicContextPage('ref-1')).rejects.toMatchObject({
      code: 'ATOMIC_CONTEXT_CONTRACT_FAILED',
      status: 500,
    })
  })

  it('preserves the server disabled code without exposing rollout selection', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'ATOMIC_CONTEXT_DISABLED', message: 'Atomic context is disabled.' },
        }),
        { status: 403, headers: { 'content-type': 'application/json' } }
      )
    )

    const error = await getAtomicContextPage('ref-1').catch((caught) => caught)
    expect(error).toBeInstanceOf(AtomicContextApiError)
    expect(error).toMatchObject({ code: 'ATOMIC_CONTEXT_DISABLED', disabled: true })
    const requestUrl = String(fetchMock.mock.calls[0][0])
    expect(requestUrl).toContain('/api/atomic-context/ref-1?limit=20')
    expect(requestUrl).not.toContain('capability')
    expect(requestUrl).not.toContain('rollout')
    expect(requestUrl).not.toContain('raw')
  })
})
