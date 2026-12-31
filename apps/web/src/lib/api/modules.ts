import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import type { ModuleKey, ModuleState } from '../modules/catalog'

export interface ModulesSettingsResponse {
  version: 'v1'
  modules: Record<ModuleKey, ModuleState>
  order: ModuleKey[]
  catalog: Array<{
    key: ModuleKey
    label: string
    href: string
    description: string
  }>
}

// The saved module keeps its existing Core key. Briefing replaces its Web destination only.
// Preserve its position, visibility and write contract instead of creating a second module.
const webKey = (key: string) => key === 'feed' ? 'briefing' : key
const coreKey = (key: string) => key === 'briefing' ? 'feed' : key
function briefingDestination(response: ModulesSettingsResponse): ModulesSettingsResponse {
  return {
    ...response,
    modules: Object.fromEntries(Object.entries(response.modules).map(([key, state]) => [webKey(key), state])),
    order: response.order.map(webKey),
    catalog: response.catalog.map(item => item.key === 'feed'
      ? { ...item, key: 'briefing', label: 'Briefing', href: '/briefing' } : item),
  }
}

export type ModulePatch = Partial<ModuleState>

export async function getModulesSettings(): Promise<ModulesSettingsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/settings/modules`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch modules settings: ${response.statusText}`)
  }

  return briefingDestination(await response.json())
}

export async function updateModulesSettings(payload: {
  modules?: Record<string, ModulePatch>
  order?: ModuleKey[]
}): Promise<ModulesSettingsResponse> {
  const response = await fetch(`${getApiBaseUrl()}/api/settings/modules`, {
    method: 'PATCH',
    headers: await getAuthHeaders(),
    body: JSON.stringify({
      ...payload,
      ...(payload.modules ? { modules: Object.fromEntries(Object.entries(payload.modules).map(([key, patch]) => [coreKey(key), patch])) } : {}),
      ...(payload.order ? { order: payload.order.map(coreKey) } : {}),
    }),
  })

  if (!response.ok) {
    throw new Error(`Failed to update modules settings: ${response.statusText}`)
  }

  return briefingDestination(await response.json())
}
