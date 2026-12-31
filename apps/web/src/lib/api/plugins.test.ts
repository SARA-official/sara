import { beforeEach, describe, expect, it, vi } from 'vitest'
import { authFetch } from '@/lib/auth-utils'
import { listPlugins, PluginListRequestError } from './plugins'

vi.mock('@/lib/api-config', () => ({
  getApiBaseUrl: () => 'https://core.example.test',
}))
vi.mock('@/lib/auth-utils', () => ({
  authFetch: vi.fn(),
}))

const validResponse = {
  schema: 'sara.plugins.list.v1',
  state: 'available',
  scope: { kind: 'tenant', tenant_id: '11111111-1111-4111-8111-111111111111' },
  items: [],
  page: { limit: 50, next_cursor: null },
}

describe('Plugins API client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses the exact tenant-authoritative endpoint without client-supplied scope', async () => {
    const signal = new AbortController().signal
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => validResponse,
    } as Response)

    await expect(listPlugins(signal)).resolves.toEqual(validResponse)
    expect(authFetch).toHaveBeenCalledWith('https://core.example.test/api/plugins', {
      method: 'GET',
      cache: 'no-store',
      signal,
    })

    await listPlugins(signal, 'next/page+2=')
    expect(authFetch).toHaveBeenLastCalledWith(
      'https://core.example.test/api/plugins?cursor=next%2Fpage%2B2%3D',
      { method: 'GET', cache: 'no-store', signal }
    )
  })

  it('fails closed when a successful response does not match the shared contract', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ...validResponse, unexpected_authority: true }),
    } as Response)

    await expect(listPlugins()).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_PLUGIN_LIST_RESPONSE',
    })
  })

  it('preserves error classification without exposing an untrusted server message', async () => {
    vi.mocked(authFetch)
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          error: { code: 'ACTIVE_TENANT_REQUIRED', message: 'secret-server-sentinel' },
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => 'not-an-error-envelope',
      } as Response)

    await expect(listPlugins()).rejects.toEqual(
      new PluginListRequestError(
        400,
        'ACTIVE_TENANT_REQUIRED',
        'Select an active workspace and try again.'
      )
    )
    await expect(listPlugins()).rejects.toEqual(
      new PluginListRequestError(
        500,
        'PLUGIN_LIST_FAILED',
        'The plugin catalog could not be loaded.'
      )
    )
  })

  it('maps a thrown network failure to a bounded client-owned error', async () => {
    vi.mocked(authFetch).mockRejectedValue(new Error('secret-network-sentinel'))

    await expect(listPlugins()).rejects.toEqual(
      new PluginListRequestError(
        0,
        'PLUGIN_LIST_UNREACHABLE',
        'The plugin catalog could not be reached.'
      )
    )
  })
})
