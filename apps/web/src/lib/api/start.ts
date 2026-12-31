import { isSyntheticBrowser } from '../activity/storage'
import { getApiBaseUrl } from '../api-config'
import type { Session } from '@supabase/supabase-js'
import { getAuthHeaders, getAuthenticatedSession } from '../auth-utils'
import type {
  StartBlockKey,
  StartLayoutCatalogItem,
  StartLayoutScope,
  StartLayoutsResponse,
  StartOverviewResponse,
  StartPresetKey,
} from '../start/types'

export interface StartLayoutCreatePayload {
  scope: Exclude<StartLayoutScope, 'system'>
  name: string
  description?: string | null
  preset_key?: StartPresetKey | null
  source_layout_id?: string | null
  blocks?: Partial<
    Record<
      StartBlockKey,
      Partial<{
        enabled: boolean
        order: number
        width: 'compact' | 'standard' | 'wide'
        collapsed: boolean
      }>
    >
  >
}

export interface StartLayoutUpdatePayload {
  name?: string
  description?: string | null
  blocks?: Partial<
    Record<
      StartBlockKey,
      Partial<{
        enabled: boolean
        order: number
        width: 'compact' | 'standard' | 'wide'
        collapsed: boolean
      }>
    >
  >
}

export interface StartResumePayload {
  route?: string | null
  entity_type?: string | null
  entity_id?: string | null
  action_state?: string | null
  timestamp?: string | null
  metadata?: Record<string, unknown> | null
}

export interface StartLayoutMutationResponse extends StartLayoutsResponse {
  resolved_layout: StartLayoutCatalogItem
}

/**
 * A failed Start request, with the two things a surface needs to name it.
 *
 * The previous `parseResponse` threw a bare `Error` carrying only a status *text*, which meant a
 * permission denial and a server fault arrived at the screen indistinguishable from each other —
 * and "forbidden is not empty" is only enforceable if the denial survives the transport. This
 * mirrors `ChatApiRequestError` in `lib/chat-queries.ts` exactly, so `features/start/data/
 * api-errors.ts` can put the status and the envelope back together through `normalizeApiError`.
 *
 * It still extends `Error` and still carries the same `Failed to <label>: <statusText>` message, so
 * every existing consumer that only reads `error.message` keeps working unchanged.
 */
export class StartApiRequestError extends Error {
  constructor(
    message: string,
    /** The HTTP status of the failed response. */
    readonly status: number,
    /** The parsed `StartApiErrorEnvelope`, or null when the response carried no JSON body. */
    readonly payload: unknown
  ) {
    super(message)
    this.name = 'StartApiRequestError'
  }
}

/**
 * Reads the failure body without letting the read become the failure.
 *
 * A backend that answers 502 from a proxy sends HTML, not JSON; parsing that must not replace the
 * real status with a `SyntaxError`. A body that cannot be read is simply absent, and the status is
 * then the only statement about the failure.
 */
async function readErrorPayload(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

async function parseResponse<T>(response: Response, label: string): Promise<T> {
  if (!response.ok) {
    throw new StartApiRequestError(
      `Failed to ${label}: ${response.statusText}`,
      response.status,
      await readErrorPayload(response)
    )
  }

  return response.json() as Promise<T>
}

/**
 * Reads Today. `signal` is the query's own: when React Query supersedes or abandons the read it
 * aborts the request, and an aborted read is cancelled, never reported as a failure.
 */
export async function getStartOverview(
  options: {
    signal?: AbortSignal
    scope?: { userId: string; tenantId: string | null }
    session?: Session | null
  } = {}
): Promise<StartOverviewResponse> {
  let headers: HeadersInit
  if (options.scope) {
    const cached = options.session
    const session =
      cached?.access_token && cached.expires_at && cached.expires_at > Date.now() / 1000 + 60
        ? cached
        : await getAuthenticatedSession()
    if (!session?.access_token || session.user.id !== options.scope.userId)
      throw new DOMException('Start scope changed', 'AbortError')
    const scoped = new Headers(await getAuthHeaders({ session: async () => session }))
    if (options.scope.tenantId) scoped.set('X-SARA-Tenant-ID', options.scope.tenantId)
    else scoped.delete('X-SARA-Tenant-ID')
    headers = scoped
  } else headers = await getAuthHeaders()
  const response = await fetch(`${getApiBaseUrl()}/api/start`, {
    headers,
    signal: options.signal,
  })

  return parseResponse(response, 'fetch Start overview')
}

export async function getStartLayouts(): Promise<StartLayoutsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/start/layouts`, {
    headers: await getAuthHeaders(),
  })

  return parseResponse(response, 'fetch Start layouts')
}

export async function createStartLayout(
  payload: StartLayoutCreatePayload
): Promise<StartLayoutMutationResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/start/layouts`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(payload),
  })

  return parseResponse(response, 'create Start layout')
}

export async function updateStartLayout(
  layoutId: string,
  payload: StartLayoutUpdatePayload
): Promise<StartLayoutMutationResponse> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/start/layouts/${encodeURIComponent(layoutId)}`,
    {
      method: 'PATCH',
      headers: await getAuthHeaders(),
      body: JSON.stringify(payload),
    }
  )

  return parseResponse(response, 'update Start layout')
}

export async function deleteStartLayout(layoutId: string): Promise<StartLayoutMutationResponse> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/start/layouts/${encodeURIComponent(layoutId)}`,
    {
      method: 'DELETE',
      headers: await getAuthHeaders(),
    }
  )

  return parseResponse(response, 'delete Start layout')
}

export async function activateStartLayout(layoutId: string): Promise<StartLayoutMutationResponse> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/start/layouts/${encodeURIComponent(layoutId)}/activate`,
    {
      method: 'POST',
      headers: await getAuthHeaders(),
    }
  )

  return parseResponse(response, 'activate Start layout')
}

export async function setTenantDefaultStartLayout(
  layoutId: string
): Promise<StartLayoutMutationResponse> {
  const response = await fetch(
    `${getApiBaseUrl()}/api/start/layouts/${encodeURIComponent(layoutId)}/set-tenant-default`,
    {
      method: 'POST',
      headers: await getAuthHeaders(),
    }
  )

  return parseResponse(response, 'set tenant default Start layout')
}

export async function recordStartResume(
  payload: StartResumePayload
): Promise<StartLayoutsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/start/resume`, {
    method: 'POST',
    headers: await getAuthHeaders(),
    body: JSON.stringify(payload),
  })

  return parseResponse(response, 'record Start resume state')
}

/** Records a Today visit (N9). Core ignores it when the last visit is under 30 minutes old. */
export async function recordStartVisit(): Promise<void> {
  const headers = new Headers(await getAuthHeaders())
  if (isSyntheticBrowser()) headers.set('X-Sara-Synthetic', '1')
  const response = await fetch(`${getApiBaseUrl()}/api/start/visit`, {
    method: 'POST',
    headers,
    body: '{}',
  })
  await parseResponse(response, 'record Start visit')
}

/** Changes only one hint kind; Core atomically preserves the other preference keys. */
export async function setStartHintType(kind: string, enabled: boolean): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}/api/start/hints`, {
    method: 'PATCH',
    headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, enabled }),
  })
  await parseResponse(response, 'update hint preference')
}
