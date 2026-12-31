import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export type OutboundGateMode = 'off' | 'own_addresses_only' | 'normal'

/**
 * Core's answer (`GET/PUT /api/settings/outbound-gate`). A missing row means `normal`; an unreadable
 * state has `mode: null` and `readable: false` and acts as `off`. `hard_off` (environment) beats all.
 */
export interface OutboundGateState {
  mode: OutboundGateMode | null
  hard_off: boolean
  readable: boolean
  updated_by: string | null
  updated_at: string | null
}

export class OutboundGateApiError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'OutboundGateApiError'
  }
}

async function request(init: RequestInit = {}): Promise<OutboundGateState> {
  const response = await fetch(`${getApiBaseUrl()}/api/settings/outbound-gate`, {
    ...init,
    headers: {
      ...(await getAuthHeaders()),
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
    cache: 'no-store',
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || !body) {
    throw new OutboundGateApiError(
      body?.error?.message ?? body?.error ?? response.statusText,
      response.status
    )
  }
  return body as OutboundGateState
}

export const outboundGateApi = {
  get: () => request(),
  /** Human session only; Core rejects every other caller. */
  set: (mode: OutboundGateMode) => request({ method: 'PUT', body: JSON.stringify({ mode }) }),
}
