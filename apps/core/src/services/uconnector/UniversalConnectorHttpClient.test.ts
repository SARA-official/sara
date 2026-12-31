import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { Agent } from 'undici'

import {
  UCONNECTOR_UPSTREAM_FAILURE_TOKEN,
  UniversalConnectorHttpClient,
} from './UniversalConnectorHttpClient'

/**
 * Regression cover for the observability gap found while diagnosing the Dolibarr 503:
 * the provider refused every API call, and that left no trace in any process log.
 * `grep -ail dolibarr` over the PM2 logs returned nothing, so the only record of the
 * failure was a chat transcript.
 */

const resolver = async () => [{ address: '93.184.216.34', family: 4 }]

function jsonResponse(status: number, body: string, contentType = 'text/html'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } })
}

describe('UniversalConnectorHttpClient upstream failure logging', () => {
  let errorSpy: MockInstance<any[], any>
  let transport: MockInstance<any[], any>
  let client: UniversalConnectorHttpClient

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    transport = vi.fn()
    client = new UniversalConnectorHttpClient(resolver as any, transport as any)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function loggedPayload(): Record<string, any> {
    const call = errorSpy.mock.calls.find((entry) =>
      String(entry[0]).includes(UCONNECTOR_UPSTREAM_FAILURE_TOKEN)
    )
    expect(call, 'expected a greppable upstream-failure log line').toBeDefined()
    return call![1] as Record<string, any>
  }

  it('redacts the actual credential even when an upstream echo uses an unknown field name', async () => {
    transport.mockResolvedValue(jsonResponse(401, '{"echo":"incident-only-test-token"}', 'application/json'))
    const result = await client.fetchUrl('https://erp.example.com/api', {
      auth: { mode: 'api_key_header', headerName: 'Authorization', apiKey: 'incident-only-test-token' },
    })
    expect(JSON.stringify(loggedPayload())).not.toContain('incident-only-test-token')
    expect(JSON.stringify(result)).not.toContain('incident-only-test-token')
  })

  it('keeps a real 401 when the provider mislabels an HTML error as JSON', async () => {
    transport.mockResolvedValue(jsonResponse(401, '<html>Authentication required</html>', 'application/json'))
    await expect(client.fetchUrl('https://erp.example.com/api')).resolves.toMatchObject({
      ok: false, status: 401, data: '<html>Authentication required</html>',
    })
    expect(loggedPayload().status).toBe(401)
  })

  it('sets one effective auth header independent of header casing', async () => {
    transport.mockResolvedValue(jsonResponse(200, '{}', 'application/json'))
    await client.fetchUrl('https://erp.example.com/api', {
      headers: { AUTHORIZATION: 'outdated-static-value' },
      auth: { mode: 'api_key_header', headerName: 'Authorization', apiKey: 'incident-only-test-token' },
    })
    const headers = new Headers(transport.mock.calls[0]![1].headers)
    expect(headers.get('authorization')).toBe('incident-only-test-token')
  })

  it('logs the greppable token with status, host, path and tenant on a provider 503', async () => {
    const detail = 'APIs are not allowed from the IP 203.0.113.7'
    transport.mockResolvedValue(jsonResponse(503, detail, 'text/plain'))

    const result = await client.fetchPath(
      'https://erp.example.com/htdocs/api/index.php',
      '/invoices',
      {
        auth: { mode: 'api_key_header', headerName: 'DOLAPIKEY', apiKey: 'super-secret-value' },
        logContext: {
          tenantId: 'tenant-123',
          connectionId: 'connection-456',
          provider: 'Dolibarr',
        },
      }
    )

    // The call still reports the failure to the caller exactly as before.
    expect(result.status).toBe(503)
    expect(result.ok).toBe(false)
    expect(result.contentType).toBe('text/plain')
    expect(result.data).toBe(detail)

    const payload = loggedPayload()
    expect(payload.status).toBe(503)
    expect(payload.method).toBe('GET')
    expect(payload.host).toBe('erp.example.com')
    expect(payload.path).toBe('/htdocs/api/index.php/invoices')
    expect(payload.tenant_id).toBe('tenant-123')
    expect(payload.connection_id).toBe('connection-456')
    expect(payload.provider).toBe('Dolibarr')
    // The upstream explanation is the whole diagnosis; it must survive into the log.
    expect(payload.upstream_detail).toContain('not allowed from the IP')
  })

  it('never writes a credential into the log line', async () => {
    transport.mockResolvedValue(
      jsonResponse(
        401,
        '{"error":{"dolapikey":"super-secret-value","message":"bad key"}}',
        'application/json'
      )
    )

    await client.fetchPath('https://erp.example.com/api', '/invoices', {
      // api_key_query puts the credential in the URL — the log must not carry the query string.
      auth: { mode: 'api_key_query', queryParamName: 'api_token', apiKey: 'super-secret-value' },
      logContext: { tenantId: 'tenant-123' },
    })

    const serialized = JSON.stringify(loggedPayload())
    expect(serialized).not.toContain('super-secret-value')
    expect(serialized).not.toContain('api_token=')
  })

  it('logs transport failures (DNS/TLS/timeout) and rethrows them unchanged', async () => {
    transport.mockRejectedValue(new Error('getaddrinfo ENOTFOUND erp.example.com'))

    await expect(
      client.fetchPath('https://erp.example.com/api', '/invoices', {
        logContext: { tenantId: 'tenant-123', provider: 'Dolibarr' },
      })
    ).rejects.toThrow('ENOTFOUND')

    const payload = loggedPayload()
    expect(payload.status).toBeNull()
    expect(payload.host).toBe('erp.example.com')
    expect(payload.upstream_detail).toContain('ENOTFOUND')
  })

  it('stays silent on a successful call', async () => {
    transport.mockResolvedValue(jsonResponse(200, '{"ok":true}', 'application/json'))

    const result = await client.fetchPath('https://erp.example.com/api', '/invoices', {
      logContext: { tenantId: 'tenant-123' },
    })

    expect(result.ok).toBe(true)
    expect(
      errorSpy.mock.calls.filter((entry) =>
        String(entry[0]).includes(UCONNECTOR_UPSTREAM_FAILURE_TOKEN)
      )
    ).toHaveLength(0)
  })

  it('dispatches through a pinned Agent and preserves the provider hostname', async () => {
    const resolve = vi.fn(async (hostname: string) => {
      expect(hostname).toBe('erp.example.com')
      return [{ address: '93.184.216.34', family: 4 }]
    })
    const dispatch = vi.fn(async (url: URL, init: RequestInit & { dispatcher: Agent }) => {
      expect(url.hostname).toBe('erp.example.com')
      expect(url.host).toBe('erp.example.com')
      expect(init.dispatcher).toBeInstanceOf(Agent)
      return jsonResponse(200, '{"ok":true}', 'application/json')
    })
    const pinnedClient = new UniversalConnectorHttpClient(resolve, dispatch as any)

    await expect(pinnedClient.fetchUrl('https://erp.example.com/api')).resolves.toMatchObject({
      status: 200,
      data: { ok: true },
    })
    expect(resolve).toHaveBeenCalledOnce()
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('rejects a blocked DNS answer before dispatch', async () => {
    const resolve = vi.fn(async () => [{ address: '169.254.169.254', family: 4 }])
    const dispatch = vi.fn()
    const pinnedClient = new UniversalConnectorHttpClient(resolve, dispatch as any)

    await expect(pinnedClient.fetchUrl('https://erp.example.com/api')).rejects.toThrow(
      /blocked address/
    )
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('keeps the request timeout active through body completion and cancels a stalled body', async () => {
    const cancel = vi.fn()
    transport.mockResolvedValue(
      new Response(new ReadableStream({ cancel }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    )

    await expect(
      client.fetchUrl('https://erp.example.com/api', { timeoutMs: 25 })
    ).rejects.toBeDefined()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('applies the request deadline while DNS validation is pending', async () => {
    const resolve = vi.fn(async () => {
      await new Promise((done) => setTimeout(done, 60))
      return [{ address: '93.184.216.34', family: 4 }]
    })
    const dispatch = vi.fn()
    const pinnedClient = new UniversalConnectorHttpClient(resolve, dispatch as any)

    await expect(
      pinnedClient.fetchUrl('https://erp.example.com/api', { timeoutMs: 15 })
    ).rejects.toBeDefined()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('rejects immediately when already aborted and observes a rejected DNS validation promise', async () => {
    const controller = new AbortController()
    const callerAbort = new Error('caller cancelled before dispatch')
    controller.abort(callerAbort)
    const resolve = vi.fn(async () => {
      throw new Error('DNS resolver failed after cancellation')
    })
    const dispatch = vi.fn()
    const pinnedClient = new UniversalConnectorHttpClient(resolve, dispatch as any)

    await expect(
      pinnedClient.fetchUrl('https://erp.example.com/api', { signal: controller.signal })
    ).rejects.toBe(callerAbort)
    expect(resolve).toHaveBeenCalledOnce()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('cancels body reading when the caller aborts after headers', async () => {
    const controller = new AbortController()
    const callerAbort = new Error('caller cancelled')
    const cancel = vi.fn()
    let bodyReadStarted!: () => void
    const reading = new Promise<void>((resolve) => {
      bodyReadStarted = resolve
    })
    transport.mockImplementation(async () => {
      let firstPull = true
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (firstPull) {
              firstPull = false
              controller.enqueue(new Uint8Array([1]))
              return
            }
            bodyReadStarted()
            return new Promise<void>(() => undefined)
          },
          cancel,
        }),
        { status: 200 }
      )
    })

    const pending = client.fetchUrl('https://erp.example.com/api', {
      signal: controller.signal,
      timeoutMs: 1_000,
    })
    await reading
    controller.abort(callerAbort)

    await expect(pending).rejects.toBe(callerAbort)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('revalidates and repins each redirect while keeping credentials on the original origin', async () => {
    const resolve = vi.fn(async (hostname: string) => [
      {
        address: hostname === 'erp.example.com' ? '93.184.216.34' : '93.184.216.35',
        family: 4,
      },
    ])
    const dispatch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://other.example.com/next' },
        })
      )
      .mockResolvedValueOnce(jsonResponse(200, '{"ok":true}', 'application/json'))
    const pinnedClient = new UniversalConnectorHttpClient(resolve, dispatch as any)

    await expect(
      pinnedClient.fetchUrl('https://erp.example.com/api', {
        auth: { mode: 'bearer', apiKey: 'test-secret' },
      })
    ).resolves.toMatchObject({ status: 200, data: { ok: true } })
    expect(resolve.mock.calls.map(([hostname]) => hostname)).toEqual([
      'erp.example.com',
      'other.example.com',
    ])
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(dispatch.mock.calls[0]?.[1].headers.authorization).toBe('Bearer test-secret')
    expect(dispatch.mock.calls[1]?.[1].headers.authorization).toBeUndefined()
    expect(dispatch.mock.calls.every((call) => call[1].dispatcher instanceof Agent)).toBe(true)
  })

  it('rejects a redirect to a blocked address before a second dispatch', async () => {
    const dispatch = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      })
    )
    const pinnedClient = new UniversalConnectorHttpClient(resolver as any, dispatch as any)

    await expect(pinnedClient.fetchUrl('https://erp.example.com/api')).rejects.toThrow(
      /blocked host/
    )
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('rejects a redirect whose DNS answer resolves to a blocked address before dispatch', async () => {
    const resolve = vi.fn(async (hostname: string) => [
      {
        address: hostname === 'erp.example.com' ? '93.184.216.34' : '10.0.0.8',
        family: 4,
      },
    ])
    const dispatch = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://internal.example.com/next' },
      })
    )
    const pinnedClient = new UniversalConnectorHttpClient(resolve, dispatch as any)

    await expect(pinnedClient.fetchUrl('https://erp.example.com/api')).rejects.toThrow(
      /blocked address/
    )
    expect(resolve.mock.calls.map(([hostname]) => hostname)).toEqual([
      'erp.example.com',
      'internal.example.com',
    ])
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('removes injected API-key query credentials from cross-origin redirect locations', async () => {
    const dispatch = vi
      .fn()
      .mockImplementationOnce(async (url: URL) => {
        expect(url.searchParams.get('api_token')).toBe('test-secret')
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://other.example.com/next?api_token=test-secret&keep=yes',
          },
        })
      })
      .mockImplementationOnce(async (url: URL, init: RequestInit) => {
        expect(url.hostname).toBe('other.example.com')
        expect(url.searchParams.has('api_token')).toBe(false)
        expect(url.searchParams.get('keep')).toBe('yes')
        expect(init.headers).toEqual({
          accept: 'application/json, application/yaml, text/yaml, text/plain;q=0.8, */*;q=0.5',
        })
        return jsonResponse(200, '{"ok":true}', 'application/json')
      })
    const pinnedClient = new UniversalConnectorHttpClient(resolver as any, dispatch as any)

    await expect(
      pinnedClient.fetchUrl('https://erp.example.com/api', {
        auth: { mode: 'api_key_query', queryParamName: 'api_token', apiKey: 'test-secret' },
      })
    ).resolves.toMatchObject({ status: 200, data: { ok: true } })
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  it('continues to reject provider mutation redirects', async () => {
    const dispatch = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: '/next' },
      })
    )
    const pinnedClient = new UniversalConnectorHttpClient(resolver as any, dispatch as any)

    await expect(
      pinnedClient.fetchUrl('https://erp.example.com/api', {
        method: 'POST',
        body: { name: 'test' },
      })
    ).rejects.toThrow('Provider mutation redirects are not followed automatically')
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('cancels and rejects a response body that exceeds the configured byte bound', async () => {
    const cancel = vi.fn()
    transport.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('12345'))
          },
          cancel,
        })
      )
    )

    await expect(client.fetchUrl('https://erp.example.com/api', { maxBytes: 4 })).rejects.toThrow(
      'Response exceeded 4 bytes'
    )
    expect(cancel).toHaveBeenCalledOnce()
  })
})
