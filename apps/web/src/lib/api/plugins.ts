import { PluginListResponseSchema, type PluginListResponse } from '@sara/contracts'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

export class PluginListRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'PluginListRequestError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readErrorCode(payload: unknown): string {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : null
  return error && typeof error.code === 'string' ? error.code : 'PLUGIN_LIST_FAILED'
}

function errorMessage(status: number, code: string): string {
  if (code === 'ACTIVE_TENANT_REQUIRED') return 'Select an active workspace and try again.'
  if (status === 401) return 'Sign in again to view the plugin catalog.'
  if (status === 403) return 'This account cannot view the workspace plugin catalog.'
  return 'The plugin catalog could not be loaded.'
}

/** Reads the server-authoritative catalog and installation state for the active workspace. */
export async function listPlugins(
  signal?: AbortSignal,
  cursor?: string
): Promise<PluginListResponse> {
  let response: Response
  try {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
    response = await authFetch(`${getApiBaseUrl()}/api/plugins${query}`, {
      method: 'GET',
      cache: 'no-store',
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new PluginListRequestError(
      0,
      'PLUGIN_LIST_UNREACHABLE',
      'The plugin catalog could not be reached.'
    )
  }
  const payload: unknown = await response.json().catch(() => null)

  if (!response.ok) {
    const code = readErrorCode(payload)
    throw new PluginListRequestError(response.status, code, errorMessage(response.status, code))
  }

  const parsed = PluginListResponseSchema.safeParse(payload)
  if (!parsed.success) {
    throw new PluginListRequestError(
      502,
      'INVALID_PLUGIN_LIST_RESPONSE',
      'The plugin catalog returned an invalid response.'
    )
  }

  return parsed.data
}
