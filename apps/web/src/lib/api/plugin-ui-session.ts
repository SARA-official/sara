import { z } from 'zod'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

/**
 * The two requests that open a plugin surface (PLG-L03/L05):
 *
 * 1. Core issues a short-lived UI session for one surface of an active installation
 *    (`POST /api/plugins/installations/:id/surfaces/:key/session`,
 *    `apps/core/src/routes/plugins-ui-sessions.ts`).
 * 2. The host hands that token to the plugin gateway's bootstrap
 *    (`POST <gateway>/v1/ui-sessions/bootstrap`, `apps/plugin-gateway/src/server.ts`): bearer in
 *    the `Authorization` header, the bundle hash in the body, never in a URL. The gateway answers
 *    the tokenless, content-addressed module URL the frame will load.
 *
 * Both URLs Core returns must sit on the gateway origin this build is configured with; anything
 * else is refused before a token is sent anywhere.
 */
const IssuedSessionSchema = z.object({
  token: z.string().min(16).max(8192),
  sessionId: z.string().uuid(),
  nonce: z.string().min(32).max(300),
  bundleSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  bootstrapUrl: z.string().url(),
  frameUrl: z.string().url(),
  expiresAt: z.string().datetime({ offset: true }),
})
export type IssuedPluginUiSession = z.infer<typeof IssuedSessionSchema>

const BootstrapResponseSchema = z.object({
  session_id: z.string().uuid(),
  bundle_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  asset_url: z.string().url(),
  expires_at: z.string().datetime({ offset: true }),
})

export interface OpenedPluginUiSession {
  /**
   * The bearer token Core issued. Held in memory by the host only: it goes to the gateway
   * bootstrap and to Core's surface-invoke route in request bodies/headers, never into a URL and
   * never into the frame.
   */
  readonly token: string
  readonly sessionId: string
  readonly nonce: string
  readonly assetUrl: string
  readonly frameUrl: string
  readonly expiresAt: string
}

/**
 * Why a surface could not be opened. `inactive` carries the installation state Core reported;
 * the others are the honest states the host renders instead of an empty frame.
 */
export type PluginUiSessionFailure =
  | { readonly kind: 'inactive'; readonly state: string | null }
  | { readonly kind: 'refused'; readonly code: string }
  | { readonly kind: 'unavailable'; readonly code: string }

export class PluginUiSessionError extends Error {
  constructor(readonly failure: PluginUiSessionFailure) {
    super(`plugin UI session: ${failure.kind}`)
    this.name = 'PluginUiSessionError'
  }
}

const readCode = (payload: unknown, fallback: string): string =>
  typeof payload === 'object' &&
  payload !== null &&
  typeof (payload as { code?: unknown }).code === 'string'
    ? (payload as { code: string }).code
    : fallback

const onOrigin = (value: string, origin: string, path: string): boolean => {
  try {
    const url = new URL(value)
    return url.origin === origin && url.pathname === path && url.search === '' && url.hash === ''
  } catch {
    return false
  }
}

async function requestSession(
  installationId: string,
  surfaceKey: string,
  gatewayOrigin: string,
  signal?: AbortSignal
): Promise<IssuedPluginUiSession> {
  let response: Response
  try {
    response = await authFetch(
      `${getApiBaseUrl()}/api/plugins/installations/${encodeURIComponent(installationId)}/surfaces/${encodeURIComponent(surfaceKey)}/session`,
      { method: 'POST', cache: 'no-store', signal }
    )
  } catch (error) {
    if (signal?.aborted) throw error
    throw new PluginUiSessionError({ kind: 'unavailable', code: 'core_unreachable' })
  }
  const payload: unknown = await response.json().catch(() => null)
  if (response.status === 409 && readCode(payload, '') === 'installation_not_active') {
    const state = (payload as { state?: unknown }).state
    throw new PluginUiSessionError({
      kind: 'inactive',
      state: typeof state === 'string' ? state : null,
    })
  }
  if (!response.ok) {
    const code = readCode(payload, `http_${response.status}`)
    throw new PluginUiSessionError(
      response.status >= 500 ? { kind: 'unavailable', code } : { kind: 'refused', code }
    )
  }
  const parsed = IssuedSessionSchema.safeParse(payload)
  if (
    !parsed.success ||
    !onOrigin(parsed.data.bootstrapUrl, gatewayOrigin, '/v1/ui-sessions/bootstrap') ||
    !onOrigin(parsed.data.frameUrl, gatewayOrigin, '/v1/ui-frame')
  ) {
    throw new PluginUiSessionError({ kind: 'unavailable', code: 'invalid_session_response' })
  }
  return parsed.data
}

async function bootstrapAtGateway(
  issued: IssuedPluginUiSession,
  gatewayOrigin: string,
  signal?: AbortSignal
): Promise<OpenedPluginUiSession> {
  let response: Response
  try {
    response = await fetch(issued.bootstrapUrl, {
      method: 'POST',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: {
        authorization: `Bearer ${issued.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ bundle_sha256: issued.bundleSha256 }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new PluginUiSessionError({ kind: 'unavailable', code: 'gateway_unreachable' })
  }
  if (!response.ok) {
    throw new PluginUiSessionError(
      response.status >= 500 || response.status === 429
        ? { kind: 'unavailable', code: `gateway_${response.status}` }
        : { kind: 'refused', code: `gateway_${response.status}` }
    )
  }
  const parsed = BootstrapResponseSchema.safeParse(await response.json().catch(() => null))
  const assetUrl = parsed.success ? new URL(parsed.data.asset_url) : null
  if (
    !parsed.success ||
    assetUrl === null ||
    assetUrl.origin !== gatewayOrigin ||
    !assetUrl.pathname.startsWith(`/sha256/${issued.bundleSha256}/`) ||
    parsed.data.session_id !== issued.sessionId
  ) {
    throw new PluginUiSessionError({ kind: 'unavailable', code: 'invalid_gateway_response' })
  }
  return {
    token: issued.token,
    sessionId: issued.sessionId,
    nonce: issued.nonce,
    assetUrl: parsed.data.asset_url,
    frameUrl: issued.frameUrl,
    expiresAt: parsed.data.expires_at,
  }
}

/** Issues a UI session at Core and bootstraps it at the gateway. Throws `PluginUiSessionError`. */
export async function openPluginUiSession(
  input: {
    readonly installationId: string
    readonly surfaceKey: string
    readonly gatewayOrigin: string
  },
  signal?: AbortSignal
): Promise<OpenedPluginUiSession> {
  const issued = await requestSession(
    input.installationId,
    input.surfaceKey,
    input.gatewayOrigin,
    signal
  )
  return bootstrapAtGateway(issued, input.gatewayOrigin, signal)
}

/**
 * The contract error codes (`PluginErrorCodeSchema` in `@sara/plugin-contracts`) the host answers a
 * frame's `ui_request` with. Core's own bounded code travels in the message.
 */
export type PluginSurfaceErrorCode =
  | 'PLUGIN_VALIDATION_FAILED'
  | 'PLUGIN_NOT_FOUND'
  | 'PLUGIN_DISABLED'
  | 'PLUGIN_HANDLER_MISSING'
  | 'PLUGIN_CAPABILITY_DENIED'
  | 'PLUGIN_RATE_LIMITED'
  | 'PLUGIN_RUNNER_CRASH'
  | 'PLUGIN_UI_SESSION_INVALID'
  | 'PLUGIN_UI_SESSION_EXPIRED'
  | 'PLUGIN_UI_SESSION_REVOKED'
  | 'PLUGIN_UI_SESSION_BINDING_MISMATCH'

export type PluginSurfaceInvokeResult =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly code: PluginSurfaceErrorCode; readonly message: string }

const contractCodeFor = (status: number, code: string): PluginSurfaceErrorCode => {
  if (status === 401) {
    return code === 'ui_session_expired' ? 'PLUGIN_UI_SESSION_EXPIRED' : 'PLUGIN_UI_SESSION_INVALID'
  }
  if (status === 403) {
    return code === 'ui_session_binding_mismatch'
      ? 'PLUGIN_UI_SESSION_BINDING_MISMATCH'
      : 'PLUGIN_CAPABILITY_DENIED'
  }
  if (status === 404) return 'PLUGIN_NOT_FOUND'
  if (status === 409) {
    if (code === 'installation_not_active') return 'PLUGIN_DISABLED'
    if (code === 'unknown_handler') return 'PLUGIN_HANDLER_MISSING'
    return 'PLUGIN_VALIDATION_FAILED'
  }
  if (status === 410) return 'PLUGIN_UI_SESSION_REVOKED'
  if (status === 400) return 'PLUGIN_VALIDATION_FAILED'
  if (status === 429) return 'PLUGIN_RATE_LIMITED'
  if (status === 502 && code === 'PLUGIN_CAPABILITY_DENIED') return 'PLUGIN_CAPABILITY_DENIED'
  return 'PLUGIN_RUNNER_CRASH'
}

/**
 * Forwards one surface `ui_request` (`method: 'invoke'`) to Core's surface-invoke route
 * (`apps/core/src/routes/plugins-ui-surface-invoke.ts`) with the session's token in the body.
 * Never throws for a refusal: the frame gets a contract error code and Core's bounded code.
 */
export async function invokePluginSurface(
  input: {
    readonly installationId: string
    readonly surfaceKey: string
    readonly token: string
    readonly handler: string
    readonly input: Record<string, unknown>
  },
  signal?: AbortSignal
): Promise<PluginSurfaceInvokeResult> {
  let response: Response
  try {
    response = await authFetch(
      `${getApiBaseUrl()}/api/plugins/installations/${encodeURIComponent(input.installationId)}/surfaces/${encodeURIComponent(input.surfaceKey)}/invoke`,
      {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionToken: input.token,
          handler: input.handler,
          input: input.input,
        }),
        signal,
      }
    )
  } catch (error) {
    if (signal?.aborted) throw error
    return { ok: false, code: 'PLUGIN_RUNNER_CRASH', message: 'core_unreachable' }
  }
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const code = readCode(payload, `http_${response.status}`).slice(0, 80)
    return { ok: false, code: contractCodeFor(response.status, code), message: code }
  }
  if (typeof payload !== 'object' || payload === null || !('result' in payload)) {
    return { ok: false, code: 'PLUGIN_RUNNER_CRASH', message: 'invalid_invoke_response' }
  }
  return { ok: true, result: (payload as { result: unknown }).result }
}
