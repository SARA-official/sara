import { beforeEach, describe, expect, it, vi } from 'vitest'

const getApiBaseUrl = vi.hoisted(() => vi.fn(() => 'https://api.example.test'))
const getAuthenticatedSession = vi.hoisted(() => vi.fn())
const getAuthHeaders = vi.hoisted(() => vi.fn())
const authState = vi.hoisted(() => ({ activeTenant: 'tenant-a' }))

vi.mock('../api-config', () => ({ getApiBaseUrl }))
vi.mock('../auth-utils', () => ({ getAuthHeaders, getAuthenticatedSession }))
import { assetsAPI } from './assets'

describe('AssetsAPIClient', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    getApiBaseUrl.mockReturnValue('https://api.example.test')
    authState.activeTenant = 'tenant-a'
    getAuthenticatedSession.mockReset().mockResolvedValue({
      access_token: 'test-token',
      user: { id: 'user-a' },
    })
    getAuthHeaders.mockReset().mockImplementation(async (options) => {
      const session = await options?.session?.()
      return {
        Authorization: `Bearer ${session?.access_token ?? 'test-token'}`,
        'Content-Type': 'application/json',
        'X-SARA-Tenant-ID': authState.activeTenant,
      }
    })
  })

  it('does not label an empty DELETE request as JSON', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ status: 'cancelled' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    await assetsAPI.cancelChatUploadDraft('draft-1')

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.example.test/api/assets/chat-upload-drafts/draft-1')
    expect(request?.method).toBe('DELETE')
    const headers = new Headers(request?.headers)
    expect(headers.get('Authorization')).toBe('Bearer test-token')
    expect(headers.has('Content-Type')).toBe(false)
  })

  it('omits JSON content type from body-less asset deletes', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }))

    await assetsAPI.deleteAsset('asset-1')

    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.example.test/api/assets/asset-1')
    expect(request?.method).toBe('DELETE')
    const headers = new Headers(request?.headers)
    expect(headers.has('Content-Type')).toBe(false)
    expect(headers.get('Authorization')).toBe('Bearer test-token')
    expect(headers.get('X-SARA-Tenant-ID')).toBe('tenant-a')
  })

  it('omits JSON content type from body-less version deletes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'asset-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    await assetsAPI.deleteVersion('asset-1', 1)

    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.example.test/api/assets/asset-1/version/1')
    expect(request?.method).toBe('DELETE')
    const headers = new Headers(request?.headers)
    expect(headers.has('Content-Type')).toBe(false)
    expect(headers.get('Authorization')).toBe('Bearer test-token')
    expect(headers.get('X-SARA-Tenant-ID')).toBe('tenant-a')
  })

  it('pins the request tenant to its query scope through an A→B→A workspace race', async () => {
    let releaseHeaders!: () => void
    const headersReady = new Promise<void>((resolve) => {
      releaseHeaders = resolve
    })
    getAuthHeaders.mockImplementationOnce(async (options) => {
      const session = await options?.session?.()
      await headersReady
      return {
        Authorization: `Bearer ${session?.access_token}`,
        'Content-Type': 'application/json',
        'X-SARA-Tenant-ID': authState.activeTenant,
      }
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      authState.activeTenant = 'tenant-a'
      return new Response(JSON.stringify({ items: [], next_cursor: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const pending = assetsAPI.listAssets({}, { tenantId: 'tenant-a', userId: 'user-a' })
    authState.activeTenant = 'tenant-b'
    releaseHeaders()
    await pending

    const requestHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers)
    expect(requestHeaders.get('X-SARA-Tenant-ID')).toBe('tenant-a')
    expect(requestHeaders.get('Authorization')).toBe('Bearer test-token')
  })
  it('keeps folder create payload and tenant bound to the provided request scope', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'folder-1', name: 'User', parent_id: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    await assetsAPI.createFolder({ name: 'User' }, { tenantId: 'tenant-a', userId: 'user-a' })

    const [, request] = fetchMock.mock.calls[0]
    expect(new Headers(request?.headers).get('X-SARA-Tenant-ID')).toBe('tenant-a')
    expect(request?.body).toBe(JSON.stringify({ name: 'User' }))
  })

  it('does not send a scoped read with another user’s session', async () => {
    getAuthenticatedSession.mockResolvedValue({
      access_token: 'other-token',
      user: { id: 'user-b' },
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch')

    await expect(
      assetsAPI.listAssets({}, { tenantId: 'tenant-a', userId: 'user-a' })
    ).rejects.toThrow('The authenticated user no longer matches the DAM query scope.')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a missing object even when Core created a download URL', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: 'https://api.example.test/api/assets/asset-1/file?token=redacted',
            filename: 'document.pdf',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Asset file not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      )

    await expect(assetsAPI.fetchAssetFile('asset-1')).rejects.toThrow('Asset file not found')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('returns real PDF bytes for preview and download', async () => {
    const bytes = new Uint8Array([37, 80, 68, 70])
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: 'https://api.example.test/api/assets/asset-1/file?token=redacted',
            filename: 'document.pdf',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(bytes, {
          status: 200,
          headers: { 'Content-Type': 'application/pdf' },
        })
      )

    const file = await assetsAPI.fetchAssetFile('asset-1')
    expect(file.filename).toBe('document.pdf')
    expect(file.mime).toBe('application/pdf')
    expect(new Uint8Array(await file.blob.arrayBuffer())).toEqual(bytes)
  })
})
