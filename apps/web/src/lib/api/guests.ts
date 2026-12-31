import type { Guest, GuestContent, GuestKey, GuestList, GuestUpdateInput } from '@sara/contracts'

import { getApiBaseUrl } from '../api-config'
import { authFetch } from '../auth-utils'

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await authFetch(`${getApiBaseUrl()}/api/guests${path}`, { cache: 'no-store', ...init })
  if (!response.ok) throw new Error(`Guests: ${response.status}`)
  return response.json()
}
const body = (value: object) => ({ body: JSON.stringify(value), headers: { 'Content-Type': 'application/json' } })

/** Gäste: employees with an external program who sign in with an account of their own. */
export const guestsApi = {
  list: () => request<GuestList>(''),
  create: (agentId: string) => request<GuestKey>('', { method: 'POST', ...body({ agent_id: agentId }) }),
  update: (id: string, change: GuestUpdateInput) => request<Guest>(`/${id}`, { method: 'PATCH', ...body(change) }),
  renewKey: (id: string) => request<GuestKey>(`/${id}/key`, { method: 'POST' }),
  revokeKey: (id: string) => request<Guest>(`/${id}/key`, { method: 'DELETE' }),
  content: (id: string, cursor: string | null) =>
    request<GuestContent>(`/${id}/content${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`),
}
