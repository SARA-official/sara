import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import {
  assertSafeResolvedHttpUrl,
  isBlockedIpAddress,
  joinBasePath,
  parseSafeHttpUrl,
  type ResolvedAddress,
} from '../../services/uconnector/urlSafety'
import { UniversalConnectorHttpClient } from '../../services/uconnector/UniversalConnectorHttpClient'

function publicResolver(): Promise<ResolvedAddress[]> {
  return Promise.resolve([{ address: '93.184.216.34', family: 4 }])
}

describe('uConnector URL safety', () => {
  it('blocks literal private and local addresses', () => {
    expect(() => parseSafeHttpUrl('http://localhost/openapi.json')).toThrow(/blocked host/)
    expect(() => parseSafeHttpUrl('http://127.0.0.1/openapi.json')).toThrow(/blocked host/)
    expect(() => parseSafeHttpUrl('http://10.0.0.5/openapi.json')).toThrow(/blocked host/)
    expect(() => parseSafeHttpUrl('http://192.168.1.10/openapi.json')).toThrow(/blocked host/)
    expect(() => parseSafeHttpUrl('http://[::1]/openapi.json')).toThrow(/blocked host/)
  })

  it('blocks embedded credentials and unsupported protocols', () => {
    expect(() => parseSafeHttpUrl('ftp://api.example.test/spec')).toThrow(/http or https/)
    expect(() => parseSafeHttpUrl('https://user:pass@api.example.test/spec')).toThrow(
      /embedded credentials/
    )
  })

  it('classifies reserved network addresses as blocked', () => {
    expect(isBlockedIpAddress('100.64.0.1')).toBe(true)
    expect(isBlockedIpAddress('172.16.0.1')).toBe(true)
    expect(isBlockedIpAddress('198.18.0.1')).toBe(true)
    expect(isBlockedIpAddress('224.0.0.1')).toBe(true)
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false)
  })

  it('blocks hostnames that resolve to private addresses', async () => {
    await expect(
      assertSafeResolvedHttpUrl('https://api.example.test/spec', 'Spec URL', async () => [
        { address: '10.0.0.5', family: 4 },
      ])
    ).rejects.toThrow(/blocked address/)
  })

  it('allows hostnames that resolve to public addresses', async () => {
    const url = await assertSafeResolvedHttpUrl(
      'https://api.example.test/spec',
      'Spec URL',
      publicResolver
    )
    expect(url.toString()).toBe('https://api.example.test/spec')
  })

  it('joins operation paths below the configured API base path', () => {
    expect(joinBasePath('https://api.example.test/v1', '/deals')).toBe(
      'https://api.example.test/v1/deals'
    )
    expect(joinBasePath('https://api.example.test/v1/', 'deals?limit=10')).toBe(
      'https://api.example.test/v1/deals?limit=10'
    )
  })

  it('allows same-origin absolute resource URLs without inheriting the base path', () => {
    expect(joinBasePath('https://api.example.test/v1', 'https://api.example.test/deals')).toBe(
      'https://api.example.test/deals'
    )
  })

  it('rejects cross-origin absolute resource URLs before authentication can be attached', () => {
    expect(() =>
      joinBasePath('https://api.example.test/v1', 'https://cdn.example.test/deals')
    ).toThrow(/configured API origin/)
  })
})

describe('UniversalConnectorHttpClient safety', () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    global.fetch = originalFetch
  })

  it('blocks redirects to private resolved addresses', async () => {
    global.fetch = vi.fn(async () => {
      return new Response('', {
        status: 302,
        headers: {
          location: 'https://internal.example.test/spec',
        },
      })
    }) as any

    const client = new UniversalConnectorHttpClient(async (hostname) => {
      if (hostname === 'internal.example.test') {
        return [{ address: '10.0.0.5', family: 4 }]
      }
      return [{ address: '93.184.216.34', family: 4 }]
    })

    await expect(client.fetchUrl('https://api.example.test/spec')).rejects.toThrow(
      /blocked address/
    )
  })

  it('does not forward auth headers across origins after redirect', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('', {
          status: 302,
          headers: {
            location: 'https://cdn.example.test/spec',
          },
        })
      )
      .mockResolvedValueOnce(
        new Response('{"ok":true}', {
          status: 200,
          headers: {
            'content-type': 'application/json',
          },
        })
      ) as any

    const client = new UniversalConnectorHttpClient(publicResolver)
    const result = await client.fetchUrl('https://api.example.test/spec', {
      auth: { mode: 'bearer', apiKey: 'secret-token' },
    })

    const firstHeaders = (global.fetch as any).mock.calls[0][1].headers
    const secondHeaders = (global.fetch as any).mock.calls[1][1].headers

    expect(result.data).toEqual({ ok: true })
    expect(result.bodyBytes).toBe(new TextEncoder().encode('{"ok":true}').byteLength)
    expect(firstHeaders.authorization).toBe('Bearer secret-token')
    expect(secondHeaders.authorization).toBeUndefined()
  })

  it('applies a documented header value template without exposing it in URLs', async () => {
    global.fetch = vi.fn(
      async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    ) as any

    const client = new UniversalConnectorHttpClient(publicResolver)
    await client.fetchUrl('https://api.example.test/invoices', {
      auth: {
        mode: 'api_key_header',
        headerName: 'Authorization',
        valueTemplate: 'Token token={api_key}',
        apiKey: 'secret-token',
      },
    })

    const headers = (global.fetch as any).mock.calls[0][1].headers
    expect(headers.Authorization).toBe('Token token=secret-token')
  })

  it('sends a bodyless HTTP DELETE to the exact resolved provider URL', async () => {
    global.fetch = vi.fn(async () => new Response(null, { status: 204 })) as any

    const client = new UniversalConnectorHttpClient(publicResolver)
    const result = await client.requestPath('https://api.example.test/v1', '/deals/deal-42', {
      method: 'DELETE',
      auth: { mode: 'bearer', apiKey: 'secret-token' },
    })

    const [requestedUrl, request] = (global.fetch as any).mock.calls[0]
    expect(String(requestedUrl)).toBe('https://api.example.test/v1/deals/deal-42')
    expect(request.method).toBe('DELETE')
    expect(request.body).toBeUndefined()
    expect(request.headers.authorization).toBe('Bearer secret-token')
    expect(request.headers['content-type']).toBeUndefined()
    expect(result).toMatchObject({ status: 204, ok: true, data: null })
  })

  it('does not replay a DELETE across a provider redirect', async () => {
    global.fetch = vi.fn(
      async () =>
        new Response('', {
          status: 307,
          headers: { location: 'https://api.example.test/v1/deals/deal-42' },
        })
    ) as any

    const client = new UniversalConnectorHttpClient(publicResolver)
    await expect(
      client.requestPath('https://api.example.test/v1', '/legacy/deals/deal-42', {
        method: 'DELETE',
      })
    ).rejects.toThrow(/mutation redirects are not followed/i)
    expect(global.fetch).toHaveBeenCalledOnce()
  })

  it('forwards non-secret static headers only on the original origin', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('', {
          status: 302,
          headers: {
            location: 'https://cdn.example.test/spec',
          },
        })
      )
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 })) as any

    const client = new UniversalConnectorHttpClient(publicResolver)
    await client.fetchUrl('https://api.example.test/spec', {
      headers: { DOLAPIENTITY: '1' },
    })

    const firstHeaders = (global.fetch as any).mock.calls[0][1].headers
    const secondHeaders = (global.fetch as any).mock.calls[1][1].headers
    expect(firstHeaders.DOLAPIENTITY).toBe('1')
    expect(secondHeaders.DOLAPIENTITY).toBeUndefined()
  })

  it('adds query auth without exposing the token in the returned URL', async () => {
    const response = new Response('{"ok":true}', {
      status: 200,
      headers: {
        'content-type': 'application/json',
      },
    })
    Object.defineProperty(response, 'url', {
      value: 'https://api.example.test/deals?limit=1&api_token=secret-token',
    })
    global.fetch = vi.fn(async () => response) as any

    const client = new UniversalConnectorHttpClient(publicResolver)
    const result = await client.fetchUrl('https://api.example.test/deals?limit=1', {
      auth: { mode: 'api_key_query', queryParamName: 'api_token', apiKey: 'secret-token' },
    })

    const requestedUrl = new URL(String((global.fetch as any).mock.calls[0][0]))
    expect(requestedUrl.searchParams.get('limit')).toBe('1')
    expect(requestedUrl.searchParams.get('api_token')).toBe('secret-token')
    expect(result.url).toBe('https://api.example.test/deals?limit=1&api_token=%5BREDACTED%5D')
  })

  it('does not forward query auth across origins after redirect', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('', {
          status: 302,
          headers: {
            location: 'https://cdn.example.test/spec',
          },
        })
      )
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 })) as any

    const client = new UniversalConnectorHttpClient(publicResolver)
    await client.fetchUrl('https://api.example.test/spec', {
      auth: { mode: 'api_key_query', queryParamName: 'api_token', apiKey: 'secret-token' },
    })

    const firstUrl = new URL(String((global.fetch as any).mock.calls[0][0]))
    const secondUrl = new URL(String((global.fetch as any).mock.calls[1][0]))
    expect(firstUrl.searchParams.get('api_token')).toBe('secret-token')
    expect(secondUrl.searchParams.has('api_token')).toBe(false)
  })

  it('rejects responses larger than the configured cap', async () => {
    global.fetch = vi.fn(async () => {
      return new Response('too-large', { status: 200 })
    }) as any

    const client = new UniversalConnectorHttpClient(publicResolver)
    await expect(client.fetchUrl('https://api.example.test/spec', { maxBytes: 3 })).rejects.toThrow(
      /exceeded/
    )
  })

  it('aborts an active provider fetch when the Broker cancellation signal fires', async () => {
    let observedSignal: AbortSignal | undefined
    global.fetch = vi.fn(
      async (_url: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          observedSignal = init?.signal as AbortSignal | undefined
          observedSignal?.addEventListener('abort', () => reject(observedSignal?.reason), {
            once: true,
          })
        })
    ) as any

    const controller = new AbortController()
    const client = new UniversalConnectorHttpClient(publicResolver)
    const request = client.fetchUrl('https://api.example.test/spec', {
      signal: controller.signal,
      timeoutMs: 10_000,
    })
    await vi.waitFor(() => expect(observedSignal).toBeDefined())

    controller.abort(new Error('Broker run cancelled.'))

    await expect(request).rejects.toThrow('Broker run cancelled.')
    expect(observedSignal?.aborted).toBe(true)
  })

  it('cancels a stalled response stream when the Broker cancellation signal fires', async () => {
    let streamCancelled = false
    const encoder = new TextEncoder()
    global.fetch = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"partial":'))
        },
        cancel() {
          streamCancelled = true
        },
      })
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as any

    const controller = new AbortController()
    const client = new UniversalConnectorHttpClient(publicResolver)
    const request = client.fetchUrl('https://api.example.test/spec', {
      signal: controller.signal,
      timeoutMs: 10_000,
    })
    await vi.waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1))

    controller.abort(new Error('Broker stream cancelled.'))

    await expect(request).rejects.toThrow('Broker stream cancelled.')
    expect(streamCancelled).toBe(true)
  })
})
