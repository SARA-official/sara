import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { authFetch } from '@/lib/auth-utils'
import { invokePluginSurface, openPluginUiSession, PluginUiSessionError } from './plugin-ui-session'

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://app.example.test' }))
vi.mock('@/lib/auth-utils', () => ({ authFetch: vi.fn() }))

const GATEWAY = 'https://plugins.example.test'
const HASH = 'a'.repeat(64)
const SESSION_ID = '66666666-6666-4666-8666-666666666666'
const INPUT = {
  installationId: '22222222-2222-4222-8222-222222222222',
  surfaceKey: 'sessions',
  gatewayOrigin: GATEWAY,
}
const issued = (overrides: Record<string, unknown> = {}) => ({
  token: `sara-ui-session.v1.${'x'.repeat(40)}.${'y'.repeat(43)}`,
  sessionId: SESSION_ID,
  nonce: 'n'.repeat(43),
  bundleSha256: HASH,
  bootstrapUrl: `${GATEWAY}/v1/ui-sessions/bootstrap`,
  frameUrl: `${GATEWAY}/v1/ui-frame`,
  expiresAt: '2026-09-29T20:05:00.000Z',
  ...overrides,
})
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const gatewayFetch = vi.fn()

beforeEach(() => {
  vi.mocked(authFetch).mockReset()
  gatewayFetch.mockReset()
  vi.stubGlobal('fetch', gatewayFetch)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('openPluginUiSession', () => {
  it('hands the token to the gateway in a header, never a URL, and returns the frame inputs', async () => {
    vi.mocked(authFetch).mockResolvedValue(json(200, issued()))
    gatewayFetch.mockResolvedValue(
      json(200, {
        session_id: SESSION_ID,
        installation_id: INPUT.installationId,
        bundle_sha256: HASH,
        asset_url: `${GATEWAY}/sha256/${HASH}/ui/sessions.mjs`,
        expires_at: '2026-09-29T20:05:00.000Z',
      })
    )
    const opened = await openPluginUiSession(INPUT)
    expect(vi.mocked(authFetch).mock.calls[0]?.[0]).toBe(
      `https://app.example.test/api/plugins/installations/${INPUT.installationId}/surfaces/sessions/session`
    )
    const [url, init] = gatewayFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${GATEWAY}/v1/ui-sessions/bootstrap`)
    expect(url).not.toMatch(/token/iu)
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${issued().token}`)
    expect(init.credentials).toBe('omit')
    expect(JSON.parse(String(init.body))).toEqual({ bundle_sha256: HASH })
    expect(opened).toEqual({
      token: issued().token,
      sessionId: SESSION_ID,
      nonce: 'n'.repeat(43),
      assetUrl: `${GATEWAY}/sha256/${HASH}/ui/sessions.mjs`,
      frameUrl: `${GATEWAY}/v1/ui-frame`,
      expiresAt: '2026-09-29T20:05:00.000Z',
    })
  })

  it('sends no token anywhere when Core names a bootstrap URL off the configured gateway', async () => {
    vi.mocked(authFetch).mockResolvedValue(
      json(200, issued({ bootstrapUrl: 'https://evil.example.test/v1/ui-sessions/bootstrap' }))
    )
    await expect(openPluginUiSession(INPUT)).rejects.toBeInstanceOf(PluginUiSessionError)
    expect(gatewayFetch).not.toHaveBeenCalled()
  })

  it('reports an inactive installation with its state', async () => {
    vi.mocked(authFetch).mockResolvedValue(
      json(409, { code: 'installation_not_active', state: 'disabled' })
    )
    await expect(openPluginUiSession(INPUT)).rejects.toMatchObject({
      failure: { kind: 'inactive', state: 'disabled' },
    })
  })

  it('refuses an asset URL on another origin or for another bundle', async () => {
    vi.mocked(authFetch).mockResolvedValue(json(200, issued()))
    gatewayFetch.mockResolvedValue(
      json(200, {
        session_id: SESSION_ID,
        bundle_sha256: HASH,
        asset_url: `${GATEWAY}/sha256/${'b'.repeat(64)}/ui/sessions.mjs`,
        expires_at: '2026-09-29T20:05:00.000Z',
      })
    )
    await expect(openPluginUiSession(INPUT)).rejects.toMatchObject({
      failure: { kind: 'unavailable', code: 'invalid_gateway_response' },
    })
  })
})

describe('invokePluginSurface', () => {
  const REQUEST = {
    installationId: INPUT.installationId,
    surfaceKey: 'sessions',
    token: issued().token,
    handler: 'projector.status',
    input: {},
  }

  it('posts the token in the body to the surface-invoke route and returns the result', async () => {
    vi.mocked(authFetch).mockResolvedValue(
      json(200, { result: { hosts_enrolled: 0, sessions: [] } })
    )
    expect(await invokePluginSurface(REQUEST)).toEqual({
      ok: true,
      result: { hosts_enrolled: 0, sessions: [] },
    })
    const [url, init] = vi.mocked(authFetch).mock.calls[0] as [string, RequestInit]
    expect(url).toBe(
      `https://app.example.test/api/plugins/installations/${INPUT.installationId}/surfaces/sessions/invoke`
    )
    expect(url).not.toMatch(/token/iu)
    expect(JSON.parse(String(init.body))).toEqual({
      sessionToken: issued().token,
      handler: 'projector.status',
      input: {},
    })
    expect(gatewayFetch).not.toHaveBeenCalled()
  })

  it.each([
    [401, 'ui_session_expired', 'PLUGIN_UI_SESSION_EXPIRED'],
    [401, 'ui_session_invalid', 'PLUGIN_UI_SESSION_INVALID'],
    [403, 'ui_session_binding_mismatch', 'PLUGIN_UI_SESSION_BINDING_MISMATCH'],
    [403, 'handler_not_allowed_for_surface', 'PLUGIN_CAPABILITY_DENIED'],
    [404, 'installation_not_found', 'PLUGIN_NOT_FOUND'],
    [409, 'installation_not_active', 'PLUGIN_DISABLED'],
    [410, 'ui_session_stale', 'PLUGIN_UI_SESSION_REVOKED'],
    [503, 'plugin_runner_host_not_available', 'PLUGIN_RUNNER_CRASH'],
  ])('maps a %i %s refusal to %s with Core code as message', async (status, code, expected) => {
    vi.mocked(authFetch).mockResolvedValue(json(status, { error: 'refused', code }))
    expect(await invokePluginSurface(REQUEST)).toEqual({ ok: false, code: expected, message: code })
  })
})
