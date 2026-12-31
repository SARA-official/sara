import { describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { setImmediate as nextTick } from 'node:timers/promises'
import { PLAYER_CONTEXT, PLAYER_HEADERS } from '../youtube/contracts'
import {
  createPinnedLookup,
  isPrivateOrReservedAddress,
  normalizeProviderUrl,
  providerFetch,
  ProviderEgressError,
  type ProviderEndpointPolicy,
} from './providerEgress'
import { issueProviderBudgetEgressAdmission } from '../ai-runtime/usage/ProviderAttemptAccounting'
import type { AIBudgetReservationDecision } from '../ai-runtime/usage/budget'

const publicDns = async () => ['93.184.216.34']
const okTransport = vi.fn(async () => new Response('{"ok":true}', { status: 200 }))

function policy(overrides: Partial<ProviderEndpointPolicy> = {}): ProviderEndpointPolicy {
  return {
    id: 'policy-1',
    tenantId: 'tenant-a',
    scheme: 'https:',
    hostname: 'provider.example',
    port: '443',
    pathPrefix: '/v1',
    allowPrivateNetwork: false,
    forwardCredentials: true,
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  }
}

describe('provider egress safety', () => {
  it('cancels while DNS is pending and never sends after the resolver eventually completes', async () => {
    const controller = new AbortController()
    const reason = Object.assign(new Error('speculative Utility superseded'), {code:'PROVIDER_CANCELLED'})
    let finishDns!: (addresses: string[]) => void, entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const dns = new Promise<string[]>(resolve => { finishDns = resolve })
    const transport = vi.fn(async () => new Response('{}'))
    const pending = providerFetch('https://provider.example/v1/chat', {signal:controller.signal}, {
      tenantId:'tenant-a',policy:policy(),resolve:async () => { entered(); return dns },transport,
    })
    const rejected = expect(pending).rejects.toBe(reason)
    await started
    controller.abort(reason)
    await rejected
    expect(transport).not.toHaveBeenCalled()
    finishDns(['93.184.216.34'])
    await nextTick()
    expect(transport).not.toHaveBeenCalled()
  })


  it('rechecks demand after DNS and before each physical send', async () => {
    const transport = vi.fn(async () => new Response('{}'))
    const onTransportStarted = vi.fn()
    let authorized = true
    const send = () => providerFetch('https://provider.example/v1/chat', {}, {
      tenantId: 'tenant-a', policy: policy(), resolve: async () => ['93.184.216.34'],
      transport, onTransportStarted, beforeTransport: () => {
        if (!authorized) throw new DOMException('Window closed', 'AbortError')
      },
    })
    await send()
    authorized = false
    await expect(send()).rejects.toThrow()
    expect(transport).toHaveBeenCalledOnce()
    expect(onTransportStarted).toHaveBeenCalledOnce()
  })

  it('announces transport only after DNS and policy admission, never for denied egress', async () => {
    let finishDns!: (addresses: string[]) => void
    let entered!: () => void
    const resolving = new Promise<void>(resolve => { entered = resolve })
    const dns = new Promise<string[]>(resolve => { finishDns = resolve })
    const onTransportStarted = vi.fn()
    const transport = vi.fn(async () => {
      expect(onTransportStarted).not.toHaveBeenCalled()
      return new Response('{}')
    })
    const pending = providerFetch('https://provider.example/v1/chat', {}, {
      tenantId: 'tenant-a', policy: policy(),
      resolve: async () => { entered(); return dns }, transport, onTransportStarted,
    })
    await resolving
    expect(onTransportStarted).not.toHaveBeenCalled()
    finishDns(['93.184.216.34'])
    await pending
    expect(onTransportStarted).toHaveBeenCalledOnce()
    expect(transport).toHaveBeenCalledOnce()
    onTransportStarted.mockClear()
    await expect(providerFetch('https://provider.example/v1/chat', {}, {
      tenantId: 'tenant-a', policy: policy(), resolve: async () => ['127.0.0.1'],
      transport, onTransportStarted,
    })).rejects.toBeInstanceOf(ProviderEgressError)
    expect(onTransportStarted).not.toHaveBeenCalled()
    expect(transport).toHaveBeenCalledOnce()
  })

  it('reuses one pinned TCP connection while resolving and checking DNS on every request', async () => {
    let connections = 0
    let dnsChecks = 0
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json')
      response.end('{"ok":true}')
    })
    server.on('connection', () => { connections++ })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

    try {
      const port = (server.address() as import('node:net').AddressInfo).port
      const endpoint = `http://localhost:${port}/v1/models`
      const endpointPolicy = policy({
        scheme: 'http:', hostname: 'localhost', port: String(port),
        allowPrivateNetwork: true, pinnedAddresses: ['127.0.0.1'],
      })
      const resolveAddress = vi.fn(async () => { dnsChecks++; return ['127.0.0.1'] })
      for (let i = 0; i < 5; i++) {
        const response = await providerFetch(endpoint, {}, {
          tenantId: endpointPolicy.tenantId ?? undefined,
          policy: endpointPolicy,
          resolve: resolveAddress,
        })
        await expect(response.json()).resolves.toEqual({ ok: true })
        await nextTick()
      }

      expect(connections).toBe(1)
      expect(dnsChecks).toBe(5)
      expect(resolveAddress).toHaveBeenCalledTimes(5)
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('reuses dispatchers for the same approved address set and retires them when it changes', async () => {
    const host = 'keepalive-address-key.example'
    const captures: Array<{ dispatcher?: unknown }> = []
    const transport = vi.fn(async (_url: URL, init: Omit<RequestInit, 'dispatcher'> & { dispatcher?: unknown }) => {
      captures.push(init)
      return new Response('{"ok":true}')
    })
    const resolve = vi.fn()
      .mockResolvedValueOnce(['93.184.216.35', '93.184.216.34'])
      .mockResolvedValueOnce(['93.184.216.34', '93.184.216.35'])
    const endpointPolicy = policy({ hostname: host, tenantId: 'tenant-a' })

    for (const [path, timeoutMs] of [['first', 500], ['second', 2_000]] as const) {
      await providerFetch(`https://${host}/v1/${path}`, {}, {
        tenantId: 'tenant-a', policy: endpointPolicy, resolve, transport, timeoutMs,
      })
    }
    expect(captures[1]?.dispatcher).toBe(captures[0]?.dispatcher)
    expect(resolve).toHaveBeenCalledTimes(2)

    await providerFetch(`https://${host}/v1/changed`, {}, {
      tenantId: 'tenant-a', policy: endpointPolicy,
      resolve: async () => ['93.184.216.36'], transport, timeoutMs: 1_500,
    })
    expect(captures[2]?.dispatcher).not.toBe(captures[1]?.dispatcher)

    const previousCalls = transport.mock.calls.length
    await expect(providerFetch(`https://${host}/v1/private`, {}, {
      tenantId: 'tenant-a', policy: endpointPolicy,
      resolve: async () => ['127.0.0.1'], transport,
    })).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_BLOCKED' })
    await expect(providerFetch(`https://${host}/v1/pin-mismatch`, {}, {
      tenantId: 'tenant-a', policy: policy({ ...endpointPolicy, pinnedAddresses: ['93.184.216.37'] }),
      resolve: async () => ['93.184.216.36'], transport,
    })).rejects.toThrow(/outside approved policy/)
    await expect(providerFetch(`https://${host}/v1/expired`, {}, {
      tenantId: 'tenant-a', policy: policy({ ...endpointPolicy, expiresAt: new Date(Date.now() - 1) }),
      resolve, transport,
    })).rejects.toThrow(/policy expired/)
    expect(transport).toHaveBeenCalledTimes(previousCalls)
  })

  it('keeps concurrent calls isolated when one times out or the caller aborts', async () => {
    const host = 'keepalive-concurrent.example'
    const endpointPolicy = policy({ hostname: host, tenantId: 'tenant-a' })
    const starts: Array<() => void> = []
    const signals: AbortSignal[] = []
    let finishLong!: (response: Response) => void
    let callIndex = 0
    const transport = vi.fn((_url: URL, init: Omit<RequestInit, 'dispatcher'> & { dispatcher?: unknown }) => {
      const index = callIndex++
      if (init.signal) signals.push(init.signal)
      starts[index]?.()
      if (index === 0) return new Promise<Response>(resolve => { finishLong = resolve })
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
    })
    const ready: Array<Promise<void>> = []
    for (let i = 0; i < 3; i++) ready.push(new Promise(resolve => { starts[i] = resolve }))
    const resolve = async () => ['93.184.216.34']
    const options = { tenantId: 'tenant-a', policy: endpointPolicy, resolve, transport }

    const longRequest = providerFetch(`https://${host}/v1/long`, {}, { ...options, timeoutMs: null })
    await ready[0]
    const timedRequest = providerFetch(`https://${host}/v1/timed`, {}, { ...options, timeoutMs: 25 })
    await ready[1]
    await expect(timedRequest).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_TIMEOUT' })
    expect(signals[0]?.aborted).toBe(false)

    const caller = new AbortController()
    const reason = new Error('synthetic caller cancellation')
    const cancelledRequest = providerFetch(`https://${host}/v1/cancelled`, { signal: caller.signal }, {
      ...options, timeoutMs: 1_000,
    })
    await ready[2]
    caller.abort(reason)
    await expect(cancelledRequest).rejects.toBe(reason)
    expect(signals[0]?.aborted).toBe(false)

    finishLong(new Response('{"ok":true}'))
    await expect(longRequest.then(response => response.json())).resolves.toEqual({ ok: true })
  })

  it('requires generic budget admission before DNS or transport when enabled', async () => {
    vi.stubEnv('AI_PROVIDER_BUDGET_REQUIRED', 'true')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-worker-demo')
    vi.resetModules()
    const { providerFetch: capturedProviderFetch } = await import('./providerEgress')
    const resolve = vi.fn(publicDns)
    const transport = vi.fn(async () => new Response('should not be reached'))

    try {
      await expect(
        capturedProviderFetch('https://provider.example/v1/models', {}, { resolve, transport })
      ).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_BUDGET_REQUIRED' })
      expect(resolve).not.toHaveBeenCalled()
      expect(transport).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('consumes a complete same-tenant admission once before providerFetch egress', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const attemptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const runtimeIdentity = {
      runtimeEnvironment: 'demo',
      processName: 'sara-core-worker-demo',
    }
    vi.stubEnv('AI_PROVIDER_BUDGET_REQUIRED', 'true')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', runtimeIdentity.runtimeEnvironment)
    vi.stubEnv('SARA_PROCESS_NAME', runtimeIdentity.processName)
    vi.resetModules()
    const [{ providerFetch: capturedProviderFetch }, { issueProviderBudgetEgressAdmission }] =
      await Promise.all([
        import('./providerEgress'),
        import('../ai-runtime/usage/ProviderAttemptAccounting'),
      ])
    const providerBudgetAdmission = issueProviderBudgetEgressAdmission({
      decision: {
        configured: true,
        mode: 'enforce',
        enforcementActive: true,
        wouldBlock: false,
        quality: 'complete',
        reservations: [
          {
            budgetKey: 'ai-cost-total',
            currency: 'USD',
            policyMode: 'enforce',
            periodStart: new Date('2026-09-28T00:00:00.000Z'),
            periodEnd: new Date('2026-09-29T00:00:00.000Z'),
            estimateAmountMicros: 100n,
            estimateQuality: 'known',
            currentUnknownLiabilityCount: 0,
            wouldBlock: false,
            decisionQuality: 'complete',
          } as AIBudgetReservationDecision['reservations'][number],
        ],
      } satisfies AIBudgetReservationDecision,
      tenantId,
      attemptId,
      runtimeIdentity,
    })
    expect(providerBudgetAdmission).toBeDefined()
    const resolve = vi.fn(publicDns)
    const transport = vi.fn(async () => new Response('{"ok":true}', { status: 200 }))

    try {
      await expect(
        capturedProviderFetch(
          'https://provider.example/v1/models',
          {},
          {
            tenantId,
            attemptId,
            providerBudgetAdmission,
            resolve,
            transport,
          }
        )
      ).resolves.toMatchObject({ status: 200 })
      await expect(
        capturedProviderFetch(
          'https://provider.example/v1/models',
          {},
          {
            tenantId,
            attemptId,
            providerBudgetAdmission,
            resolve,
            transport,
          }
        )
      ).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_BUDGET_REQUIRED' })
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(transport).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('allows only the server-owned public YouTube caption requests under required budgets', async () => {
    vi.stubEnv('AI_PROVIDER_BUDGET_REQUIRED', 'true')
    vi.resetModules()
    const { providerFetch: capturedProviderFetch } = await import('./providerEgress')
    const resolve = vi.fn(publicDns)
    const transport = vi.fn(async () => new Response('{"ok":true}', { status: 200 }))
    const playerBody = JSON.stringify({
      context: PLAYER_CONTEXT,
      videoId: 'abcdefghijk',
    })

    try {
      await expect(
        capturedProviderFetch(
          'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
          { method: 'POST', headers: PLAYER_HEADERS, body: playerBody },
          { serverPurpose: 'youtube_public_caption', resolve, transport }
        )
      ).resolves.toMatchObject({ status: 200 })
      await expect(
        capturedProviderFetch(
          'https://www.youtube.com/api/timedtext?v=abcdefghijk&lang=en&fmt=json3',
          { method: 'GET' },
          { serverPurpose: 'youtube_public_caption', resolve, transport }
        )
      ).resolves.toMatchObject({ status: 200 })

      const deniedRequests: Array<[string, RequestInit]> = [
        [
          'https://attacker.example/youtubei/v1/player?prettyPrint=false',
          { method: 'POST', headers: PLAYER_HEADERS, body: playerBody },
        ],
        [
          'https://www.youtube.com/youtubei/v1/player?prettyPrint=false&other=1',
          { method: 'POST', headers: PLAYER_HEADERS, body: playerBody },
        ],
        [
          'https://www.youtube.com/api/timedtext?fmt=json3&tlang=de',
          { method: 'GET' },
        ],
        [
          'https://www.youtube.com/api/timedtext?fmt=json3',
          { method: 'POST' },
        ],
      ]
      const playerUrl = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false'
      for (const name of Object.keys(PLAYER_HEADERS)) {
        deniedRequests.push([playerUrl, { method: 'POST', headers: { ...PLAYER_HEADERS, [name]: 'wrong' }, body: playerBody }])
        const missing = { ...PLAYER_HEADERS } as Record<string, string>
        delete missing[name]
        deniedRequests.push([playerUrl, { method: 'POST', headers: missing, body: playerBody }])
      }
      for (const [name, value] of Object.entries(PLAYER_CONTEXT.client)) {
        deniedRequests.push([playerUrl, { method: 'POST', headers: PLAYER_HEADERS,
          body: JSON.stringify({ context: { client: { ...PLAYER_CONTEXT.client, [name]: typeof value === 'number' ? -1 : 'wrong' } }, videoId: 'abcdefghijk' }) }])
      }
      for (const extra of [{ tenantId: 'tenant-other' }, { userId: 'actor-other' }, { serviceIntegrityDimensions: { poToken: 'not-allowed' } }])
        deniedRequests.push([playerUrl, { method: 'POST', headers: PLAYER_HEADERS, body: JSON.stringify({ ...JSON.parse(playerBody), ...extra }) }])
      deniedRequests.push(
        [playerUrl, { method: 'POST', headers: { ...PLAYER_HEADERS, authorization: 'Bearer not-allowed' }, body: playerBody }],
        [playerUrl, { method: 'POST', headers: { ...PLAYER_HEADERS, cookie: 'not-allowed' }, body: playerBody }],
        [playerUrl, { method: 'POST', headers: PLAYER_HEADERS, body: JSON.stringify({ context: { ...PLAYER_CONTEXT, user: {} }, videoId: 'abcdefghijk' }) }],
        [playerUrl, { method: 'POST', headers: PLAYER_HEADERS, body: JSON.stringify({ context: { client: { ...PLAYER_CONTEXT.client, visitorData: 'not-allowed' } }, videoId: 'abcdefghijk' }) }],
        ['https://youtube.com/youtubei/v1/player?prettyPrint=false', { method: 'POST', headers: PLAYER_HEADERS, body: playerBody }],
      )
      for (const [url, init] of deniedRequests) {
        await expect(
          capturedProviderFetch(url, init, {
            serverPurpose: 'youtube_public_caption',
            resolve,
            transport,
          })
        ).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_BUDGET_REQUIRED' })
      }
      expect(resolve).toHaveBeenCalledTimes(2)
      expect(transport).toHaveBeenCalledTimes(2)
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('allows only matching Core-owned Microsoft OAuth and Telegram operations without an AI budget token', async () => {
    vi.stubEnv('AI_PROVIDER_BUDGET_REQUIRED', 'true')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-demo')
    vi.resetModules()
    const { providerFetch: capturedProviderFetch } = await import('./providerEgress')
    const resolve = vi.fn(publicDns)
    const transport = vi.fn(async () => new Response('{"ok":true}', { status: 200 }))

    try {
      await expect(
        capturedProviderFetch(
          'https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token',
          {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: 'app-id',
              client_secret: 'app-secret',
              grant_type: 'refresh_token',
              refresh_token: 'refresh-token',
            }),
          },
          { serverPurpose: 'microsoft_oauth_token', resolve, transport }
        )
      ).resolves.toMatchObject({ status: 200 })

      await expect(
        capturedProviderFetch(
          'https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token',
          {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: 'app-id',
              client_secret: 'app-secret',
              code: 'authorization-code',
              redirect_uri: 'https://app.example/oauth/callback',
              grant_type: 'authorization_code',
            }),
          },
          { serverPurpose: 'microsoft_oauth_token', resolve, transport }
        )
      ).resolves.toMatchObject({ status: 200 })

      await expect(
        capturedProviderFetch(
          'https://api.telegram.org/bot12345:token_value/sendMessage',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: 'chat-1', text: 'hello', parse_mode: 'HTML' }),
          },
          { serverPurpose: 'telegram_message', resolve, transport }
        )
      ).resolves.toMatchObject({ status: 200 })
      expect(resolve).toHaveBeenCalledTimes(3)
      expect(transport).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('does not let a non-AI purpose marker bypass budget admission for an AI provider URL', async () => {
    vi.stubEnv('AI_PROVIDER_BUDGET_REQUIRED', 'true')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-demo')
    vi.resetModules()
    const { providerFetch: capturedProviderFetch } = await import('./providerEgress')
    const resolve = vi.fn(publicDns)
    const transport = vi.fn(async () => new Response('should not be reached'))

    try {
      await expect(
        capturedProviderFetch(
          'https://api.openai.com/v1/chat/completions',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt-test', messages: [] }),
          },
          { serverPurpose: 'telegram_message', resolve, transport }
        )
      ).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_BUDGET_REQUIRED' })
      expect(resolve).not.toHaveBeenCalled()
      expect(transport).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it.each(['dev', 'demo', 'production'])('preserves provider transport in %s', async (environment) => {
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', environment)
    vi.stubEnv(
      'SARA_PROCESS_NAME',
      environment === 'demo'
        ? 'sara-core-demo'
        : environment === 'dev'
          ? 'sara-core-dev-preview'
          : 'sara-core-dev'
    )
    vi.resetModules()
    const { providerFetch: capturedProviderFetch } = await import('./providerEgress')
    const transport = vi.fn(async () => new Response('{"ok":true}', { status: 200 }))

    try {
      const response = await capturedProviderFetch(
        'https://provider.example/v1/models',
        {},
        {
          resolve: publicDns,
          transport,
        }
      )
      expect(response.status).toBe(200)
      expect(transport).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('returns the address-array shape requested by Undici pinned lookups', async () => {
    const lookup = createPinnedLookup(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'])

    const addresses = await new Promise<unknown>((resolve, reject) => {
      lookup('provider.example', { all: true }, (error, result) => {
        if (error) reject(error)
        else resolve(result)
      })
    })

    expect(addresses).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ])
  })

  it('normalizes encoded IPv4 and rejects URL credentials/fragments safely', () => {
    expect(normalizeProviderUrl('https://example.com/v1#secret').hash).toBe('')
    expect(normalizeProviderUrl('https://2130706433/v1').hostname).toBe('127.0.0.1')
    expect(() => normalizeProviderUrl('https://user:password@example.com')).toThrow(
      ProviderEgressError
    )
  })

  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '100.64.0.1',
    '169.254.169.254',
    '192.168.1.1',
    '198.18.0.1',
    '::1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '2001:db8::1',
  ])('classifies private/reserved address %s', (address) => {
    expect(isPrivateOrReservedAddress(address)).toBe(true)
  })

  it.each([false, true])('rejects private DNS before transport (streamResponse=%s)', async streamResponse => {
    const transport = vi.fn(async () => new Response('ok'))
    await expect(
      providerFetch(
        'https://provider.example/v1/models',
        { headers: { authorization: 'Bearer secret' } },
        { streamResponse, resolve: async () => ['93.184.216.34', '169.254.169.254'], transport }
      )
    ).rejects.toThrow(/private or reserved/)
    expect(transport).not.toHaveBeenCalled()
  })

  it('requires platform policy for HTTP, non-standard ports, and private connectors', async () => {
    await expect(
      providerFetch(
        'http://provider.example/v1',
        {},
        { resolve: publicDns, transport: okTransport }
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_POLICY_REQUIRED' })
    await expect(
      providerFetch(
        'https://provider.example:9443/v1',
        {},
        { resolve: publicDns, transport: okTransport }
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_POLICY_REQUIRED' })

    const privatePolicy = policy({
      scheme: 'http:',
      port: '8080',
      allowPrivateNetwork: true,
      pinnedAddresses: ['10.20.30.40'],
    })
    await expect(
      providerFetch(
        'http://provider.example:8080/v1/models',
        {},
        {
          tenantId: 'tenant-a',
          policy: privatePolicy,
          resolve: async () => ['10.20.30.40'],
          transport: okTransport,
        }
      )
    ).resolves.toMatchObject({ status: 200 })
  })

  it('enforces tenant, path, expiry, DNS pin, and credential-forwarding policy', async () => {
    const credentialed = { headers: { authorization: 'Bearer secret' } }
    await expect(
      providerFetch('https://provider.example/v1/models', credentialed, {
        tenantId: 'tenant-b',
        policy: policy(),
        resolve: publicDns,
        transport: okTransport,
      })
    ).rejects.toThrow(/tenant mismatch/)
    await expect(
      providerFetch(
        'https://provider.example/admin',
        {},
        {
          tenantId: 'tenant-a',
          policy: policy(),
          resolve: publicDns,
          transport: okTransport,
        }
      )
    ).rejects.toThrow(/outside approved policy/)
    await expect(
      providerFetch(
        'https://provider.example/v1/models',
        {},
        {
          tenantId: 'tenant-a',
          policy: policy({ expiresAt: new Date(0) }),
          resolve: publicDns,
          transport: okTransport,
        }
      )
    ).rejects.toThrow(/expired/)
    await expect(
      providerFetch(
        'https://provider.example/v1/models',
        {},
        {
          tenantId: 'tenant-a',
          policy: policy({ pinnedAddresses: ['93.184.216.35'] }),
          resolve: publicDns,
          transport: okTransport,
        }
      )
    ).rejects.toThrow(/address changed/)
    await expect(
      providerFetch('https://provider.example/v1/models', credentialed, {
        tenantId: 'tenant-a',
        policy: policy({ forwardCredentials: false }),
        resolve: publicDns,
        transport: okTransport,
      })
    ).rejects.toThrow(/credential forwarding/)
  })

  it.each([false, true])('rejects redirects and credentialed cross-origin redirects (streamResponse=%s)', async streamResponse => {
    const redirect = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://other.example/v1' },
        })
    )
    await expect(
      providerFetch(
        'https://provider.example/v1',
        {},
        {
          streamResponse,
          resolve: publicDns,
          transport: redirect,
        }
      )
    ).rejects.toThrow(/redirect rejected/)
    await expect(
      providerFetch(
        'https://provider.example/v1',
        {
          headers: { authorization: 'Bearer secret' },
        },
        {
          maxRedirects: 1,
          streamResponse,
          resolve: publicDns,
          transport: redirect,
        }
      )
    ).rejects.toThrow(/cross-origin/)
  })

  it('bounds decompressed response bodies and total time', async () => {
    const oversized = vi.fn(async () => new Response('1234567890', { status: 200 }))
    await expect(
      providerFetch(
        'https://provider.example/v1',
        {},
        {
          maxBytes: 4,
          resolve: publicDns,
          transport: oversized,
        }
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })

    const observedSignals: AbortSignal[] = []
    const slow = vi.fn(
      async (_url: URL, init: Omit<RequestInit, 'dispatcher'> & { dispatcher?: unknown }) => {
        if (init.signal) observedSignals.push(init.signal)
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
    )
    await expect(
      providerFetch(
        'https://provider.example/v1',
        {},
        {
          timeoutMs: 250,
          resolve: publicDns,
          transport: slow,
        }
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_TIMEOUT' })
    expect(observedSignals).toHaveLength(1)
    expect(observedSignals[0]?.aborted).toBe(true)
  })

  it('returns the first bounded chunk while provider EOF is held and releases its pinned connection only at EOF', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>
    let dispatcher: any
    const cancel = vi.fn()
    const response = await providerFetch('https://stream-first-chunk.example/v1', {}, {
      streamResponse: true, timeoutMs: 1_000, resolve: publicDns,
      transport: async (_url, init) => {
        dispatcher = init.dispatcher
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            source = controller
            controller.enqueue(new TextEncoder().encode('first'))
          },
          cancel,
        }), { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const close = vi.spyOn(dispatcher, 'close')
    // Undici's promise overload calls close(callback) internally; count Core's no-arg release.
    const outerCloseCalls = () => close.mock.calls.filter(args => args.length === 0)
    const reader = response.body!.getReader()
    expect(await reader.read()).toMatchObject({ done: false, value: new TextEncoder().encode('first') })
    // Retiring this DNS set must not close its still-consumed response.
    await providerFetch('https://stream-first-chunk.example/v1', {}, {
      resolve: async () => ['93.184.216.35'], transport: okTransport,
    })
    expect(close).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    source.enqueue(new TextEncoder().encode('tail'))
    source.close()
    expect(await reader.read()).toMatchObject({ done: false, value: new TextEncoder().encode('tail') })
    expect(await reader.read()).toMatchObject({ done: true })
    expect(outerCloseCalls()).toHaveLength(1)
    expect(cancel).not.toHaveBeenCalled()
  })

  it('enforces streamed Content-Length and cumulative byte limits without exposing an oversized chunk', async () => {
    const declaredCancel = vi.fn()
    await expect(providerFetch('https://stream-declared-size.example/v1', {}, {
      streamResponse: true, maxBytes: 4, resolve: publicDns,
      transport: async () => new Response(new ReadableStream({ cancel: declaredCancel }), {
        headers: { 'content-length': '5' },
      }),
    })).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })
    expect(declaredCancel).toHaveBeenCalledTimes(1)

    let source!: ReadableStreamDefaultController<Uint8Array>
    const cancel = vi.fn()
    const response = await providerFetch('https://stream-incremental-size.example/v1', {}, {
      streamResponse: true, maxBytes: 4, resolve: publicDns,
      transport: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { source = controller; controller.enqueue(new Uint8Array([1, 2, 3])) },
        cancel,
      })),
    })
    const reader = response.body!.getReader()
    expect(await reader.read()).toMatchObject({ done: false, value: new Uint8Array([1, 2, 3]) })
    source.enqueue(new Uint8Array([4, 5]))
    await expect(reader.read()).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it.each(['caller', 'deadline', 'consumer'] as const)(
    'keeps %s cancellation active after headers and releases streamed resources exactly once',
    async mode => {
      const caller = new AbortController()
      const reason = new Error('caller stopped streamed request')
      let dispatcher: any
      let signal!: AbortSignal
      const cancel = vi.fn()
      const host = `stream-${mode}-cleanup.example`
      const response = await providerFetch(`https://${host}/v1`, { signal: caller.signal }, {
        streamResponse: true, timeoutMs: mode === 'deadline' ? 100 : 5_000, resolve: publicDns,
        transport: async (_url, init) => {
          dispatcher = init.dispatcher
          signal = init.signal!
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(new Uint8Array([1])) }, cancel,
          }))
        },
      })
      const close = vi.spyOn(dispatcher, 'close')
      // Undici's promise overload calls close(callback) internally; count Core's no-arg release.
      const outerCloseCalls = () => close.mock.calls.filter(args => args.length === 0)
      const reader = response.body!.getReader()
      expect(await reader.read()).toMatchObject({ done: false })
      await providerFetch(`https://${host}/v1`, {}, {
        resolve: async () => ['93.184.216.35'], transport: okTransport,
      })
      expect(close).not.toHaveBeenCalled()
      if (mode === 'consumer') {
        await reader.cancel(reason)
        expect(await reader.read()).toMatchObject({ done: true })
      } else {
        const read = reader.read()
        const failed = mode === 'deadline'
          ? expect(read).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_TIMEOUT' })
          : expect(read).rejects.toBe(reason)
        if (mode === 'caller') caller.abort(reason)
        await failed
      }
      await nextTick()
      expect(signal.aborted).toBe(true)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(outerCloseCalls()).toHaveLength(1)
      caller.abort(reason)
      await nextTick()
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(outerCloseCalls()).toHaveLength(1)
    }
  )

  it('keeps a stream alive past ten minutes with chunks every 30 seconds, then stops on silence', async () => {
    vi.useFakeTimers()
    try {
      let source!: ReadableStreamDefaultController<Uint8Array>
      let signal!: AbortSignal
      const cancel = vi.fn()
      const response = await providerFetch('https://stream-silence.example/v1', {}, {
        streamResponse: true, silenceMs: 60_000, timeoutMs: 600_000, resolve: publicDns,
        transport: async (_url, init) => {
          signal = init.signal!
          return new Response(new ReadableStream<Uint8Array>({ start(controller) { source = controller }, cancel }))
        },
      })
      const reader = response.body!.getReader()
      for (let index = 0; index < 21; index++) {
        const next = reader.read()
        await vi.advanceTimersByTimeAsync(30_000)
        source.enqueue(Uint8Array.of(index))
        expect(await next).toMatchObject({ done: false, value: Uint8Array.of(index) })
        expect(signal.aborted).toBe(false)
      }
      const failed = expect(reader.read()).rejects.toMatchObject({
        code: 'PROVIDER_EGRESS_STREAM_SILENCE', message: 'Provider stream went silent',
      })
      await vi.advanceTimersByTimeAsync(59_999)
      expect(signal.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1_001)
      await failed
      expect(signal.aborted).toBe(true)
      expect(cancel).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })

  it('resets silence at headers and releases the timer at EOF', async () => {
    vi.useFakeTimers()
    try {
      let signal!: AbortSignal
      let sendHeaders!: (response: Response) => void
      let source!: ReadableStreamDefaultController<Uint8Array>
      const pending = providerFetch('https://stream-silence-headers.example/v1', {}, {
        streamResponse: true, silenceMs: 60_000, timeoutMs: null, resolve: publicDns,
        transport: async (_url, init) => {
          signal = init.signal!
          return new Promise<Response>(resolve => { sendHeaders = resolve })
        },
      })
      await vi.advanceTimersByTimeAsync(50_000)
      sendHeaders(new Response(new ReadableStream<Uint8Array>({ start(controller) { source = controller } })))
      const response = await pending
      const reader = response.body!.getReader()
      await vi.advanceTimersByTimeAsync(50_000)
      expect(signal.aborted).toBe(false)
      source.close()
      expect(await reader.read()).toMatchObject({ done: true })
      await vi.advanceTimersByTimeAsync(61_000)
      expect(signal.aborted).toBe(false)
    } finally { vi.useRealTimers() }
  })

  it('ignores silence for a buffered response and retains its total deadline', async () => {
    vi.useFakeTimers()
    try {
      const pending = providerFetch('https://buffered-silence.example/v1', {}, {
        silenceMs: 60_000, timeoutMs: 120_000, resolve: publicDns,
        transport: async (_url, init) => new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
        }),
      })
      const failed = expect(pending).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_TIMEOUT' })
      await vi.advanceTimersByTimeAsync(120_001)
      await failed
    } finally { vi.useRealTimers() }
  })

  it('expires and cancels an unconsumed streamed response instead of retaining its connection forever', async () => {
    const cancel = vi.fn()
    let aborted!: Promise<void>
    const response = await providerFetch('https://stream-unconsumed.example/v1', {}, {
      streamResponse: true, timeoutMs: 100, resolve: publicDns,
      transport: async (_url, init) => {
        aborted = new Promise(resolve => init.signal!.addEventListener('abort', () => resolve(), { once: true }))
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new Uint8Array([1])) }, cancel,
        }))
      },
    })
    await aborted
    await expect(response.text()).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_TIMEOUT' })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('propagates caller cancellation through the bounded provider transport', async () => {
    const caller = new AbortController()
    const reason = new DOMException('work cancelled', 'AbortError')
    let started!: () => void
    const transportStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    let observedSignal: AbortSignal | undefined
    const slow = vi.fn(
      async (_url: URL, init: Omit<RequestInit, 'dispatcher'> & { dispatcher?: unknown }) => {
        observedSignal = init.signal as AbortSignal | undefined
        started()
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
      }
    )
    const pending = providerFetch(
      'https://provider.example/v1/models',
      { signal: caller.signal },
      { timeoutMs: 1_000, resolve: publicDns, transport: slow }
    )
    await transportStarted
    caller.abort(reason)

    await expect(pending).rejects.toBe(reason)
    expect(observedSignal?.aborted).toBe(true)
  })

  it('allows a public HTTPS compatible endpoint and returns a bounded copy', async () => {
    const response = await providerFetch(
      'https://provider.example/v1/models',
      {},
      {
        resolve: publicDns,
        transport: okTransport,
      }
    )
    expect(await response.json()).toEqual({ ok: true })
  })
})

describe('fixed Microsoft exact-mail egress', () => {
  const headers = { authorization: 'Bearer synthetic-token' }
  const target = 'https://graph.microsoft.com/v1.0/me/messages/target/attachments'
  it('allows only Graph GET mail scope while retaining DNS, redirects and body bounds', async () => {
    const resolve = vi.fn(publicDns)
    const transport = vi.fn(async () => new Response('{"value":[]}'))
    await providerFetch(
      `${target}?$top=100&$skiptoken=synthetic`,
      { headers },
      {
        serverPurpose: 'microsoft_mail_read',
        resolve,
        transport,
        maxBytes: 1024,
      }
    )
    expect(transport).toHaveBeenCalledOnce()
    expect(transport.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
    await expect(
      providerFetch(
        target,
        { headers },
        {
          serverPurpose: 'microsoft_mail_read',
          resolve: async () => ['127.0.0.1'],
          transport,
        }
      )
    ).rejects.toThrow('private or reserved')
    await expect(
      providerFetch(
        target,
        { headers },
        {
          serverPurpose: 'microsoft_mail_read',
          resolve,
          transport: async () =>
            new Response('', { status: 302, headers: { location: 'https://evil.example' } }),
        }
      )
    ).rejects.toThrow('redirect rejected')
    await expect(
      providerFetch(
        target,
        { headers },
        {
          serverPurpose: 'microsoft_mail_read',
          resolve,
          maxBytes: 1,
          transport: async () => new Response('oversized'),
        }
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE' })
  })
  it.each([
    ['https://evil.example/v1.0/me/messages/target', {}],
    ['https://graph.microsoft.com/v1.0/users/other/messages/target', {}],
    [target, { method: 'POST' }],
    [target, { method: 'GET', body: 'unexpected' }],
    [`${target}?$filter=anything`, {}],
  ])('denies out-of-scope purpose before DNS: %s %j', async (url, init) => {
    const resolve = vi.fn(publicDns)
    await expect(
      providerFetch(
        url,
        { headers, ...init },
        { serverPurpose: 'microsoft_mail_read', resolve, transport: okTransport }
      )
    ).rejects.toThrow('fixed provider scope')
    expect(resolve).not.toHaveBeenCalled()
  })
  it('pins SDK continuation to the authorized message and carries tenant, deadline, bounded response and cancellation', async () => {
    const egress = await import('./providerEgress')
    const spy = vi
      .spyOn(egress, 'providerFetch')
      .mockImplementation(
        async () =>
          new Response('{"value":[]}', { headers: { 'content-type': 'application/json' } })
      )
    try {
      const { createProtectedMicrosoftMailClient } = await import('./MicrosoftEmailService')
      const deadlineAt = Date.now() + 20_000
      const client = createProtectedMicrosoftMailClient({
        accessToken: 'synthetic-token',
        tenantId: 'synthetic-tenant',
        messageId: 'target',
        maxBytes: 2048,
        deadlineAt,
      })
      const controller = new AbortController()
      await client
        .api('/me/messages/target/attachments')
        .options({ signal: controller.signal })
        .top(100)
        .get()
      expect(spy).toHaveBeenCalledOnce()
      const forwardedSignal = spy.mock.calls[0][1]?.signal
      expect(forwardedSignal?.aborted).toBe(false)
      controller.abort(new Error('owner cancelled'))
      expect(forwardedSignal?.aborted).toBe(true)
      expect(spy.mock.calls[0][2]).toMatchObject({
        tenantId: 'synthetic-tenant',
        serverPurpose: 'microsoft_mail_read',
        maxBytes: 2048,
        maxRedirects: 0,
      })
      expect(new Headers(spy.mock.calls[0][1]?.headers).get('authorization')).toBe(
        'Bearer synthetic-token'
      )
      await expect(client.api('/me/messages/other/attachments').get()).rejects.toThrow(
        'target changed'
      )
      await expect(
        client
          .api('https://graph.microsoft.com/v1.0/me/messages/other/attachments?$skiptoken=x')
          .get()
      ).rejects.toThrow('target changed')
      expect(spy).toHaveBeenCalledOnce()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('heartbeat-governed provider generation', () => {
  it('has no implicit total clock and still honours caller cancellation', async () => {
    vi.useFakeTimers()
    const caller = new AbortController()
    let signal: AbortSignal | null | undefined
    const reason = new Error('owner stopped the work')
    try {
      const pending = providerFetch('https://provider.example/v1/chat/completions',
        { signal: caller.signal }, {
          timeoutMs: null, resolve: publicDns,
          transport: async (_url, init) => {
            signal = init.signal
            return new Promise<Response>((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(signal?.reason), { once: true })
            })
          },
        })
      // Attach the rejection handler before aborting so it cannot become unhandled.
      const stopped = pending.catch(error => error)
      await vi.advanceTimersByTimeAsync(600_001)
      expect(signal).toBeDefined()
      expect(signal?.aborted).toBe(false)
      caller.abort(reason)
      expect(await stopped).toBe(reason)
    } finally { vi.useRealTimers() }
  })
})

describe('11.8 HubSpot OAuth egress', () => {
  it('admits only the fixed token POST with form credentials and a recognized grant', async () => {
    vi.stubEnv('AI_PROVIDER_BUDGET_REQUIRED', 'true')
    vi.resetModules()
    const { providerFetch: fetch } = await import('./providerEgress')
    const transport = vi.fn(async () => new Response('{}'))
    const options = { serverPurpose: 'hubspot_oauth_token' as const, resolve: publicDns, transport }
    const form = new URLSearchParams({ client_id: 'TEST-client', client_secret: 'TEST-secret',
      grant_type: 'refresh_token', refresh_token: 'TEST-refresh' })
    const init = { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form }
    try {
      await expect(fetch('https://api.hubapi.com/oauth/v1/token', init, options)).resolves.toMatchObject({ status: 200 })
      expect(transport).toHaveBeenCalledTimes(1)
      transport.mockClear()
      for (const url of ['https://api.hubapi.com.evil.example/oauth/v1/token', 'https://api.hubapi.com/crm/v3/objects/contacts',
        'https://api.hubapi.com/oauth/v1/token?access_token=TEST-access', 'http://api.hubapi.com/oauth/v1/token']) {
        await expect(fetch(url, init, options)).rejects.toThrow()
      }
      for (const body of [new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'TEST-refresh' }),
        new URLSearchParams({ client_id: 'TEST-client', client_secret: 'TEST-secret', grant_type: 'client_credentials' })]) {
        await expect(fetch('https://api.hubapi.com/oauth/v1/token', { ...init, body }, options)).rejects.toThrow()
      }
      expect(transport).not.toHaveBeenCalled()
    } finally { vi.unstubAllEnvs() }
  })
})
