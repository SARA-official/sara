import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface DefaultIntegrationAccountOption {
  id: string
  provider: 'google' | 'microsoft'
  label: string
  email: string | null
}

export interface DefaultIntegrationAccountSettings {
  schema: 'sara.integration-default-accounts.v1'
  defaults: {
    calendar: { account_id: string | null; state: 'unset' | 'available' | 'unavailable' }
    mail: { account_id: string | null; state: 'unset' | 'available' | 'unavailable' }
    board: { board_id: string | null; state: 'unset' | 'available' | 'unavailable' }
  }
  accounts: {
    calendar: DefaultIntegrationAccountOption[]
    mail: DefaultIntegrationAccountOption[]
  }
  boards: Array<{
    id: string
    name: string
    owner_type: 'none' | 'initiative' | 'goal'
    initiative_name: string | null
    goal_title: string | null
  }>
}

export interface DefaultIntegrationAccountPatch {
  calendar_account_id?: string | null
  mail_account_id?: string | null
  default_board_id?: string | null
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...(await getAuthHeaders()),
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
    cache: 'no-store',
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw Object.assign(new Error(
      typeof body?.error?.message === 'string'
        ? body.error.message
        : `Default account settings failed (${response.status})`
    ), { code: body?.error?.code })
  }
  return (await response.json()) as T
}

export const defaultIntegrationAccountsApi = {
  get: () => request<DefaultIntegrationAccountSettings>('/api/integrations/default-accounts'),
  update: (patch: DefaultIntegrationAccountPatch) =>
    request<DefaultIntegrationAccountSettings>('/api/integrations/default-accounts', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
}
