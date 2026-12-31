import type { TodayPreparation, TodayPreparationUpdate } from '@sara/contracts'

import { getApiBaseUrl } from '../api-config'
import { authFetch } from '../auth-utils'

async function request(init: RequestInit = {}): Promise<TodayPreparation> {
  const response = await authFetch(`${getApiBaseUrl()}/api/settings/today-preparation`, { cache: 'no-store', ...init })
  if (!response.ok) throw new Error(`Today preparation: ${response.status}`)
  return response.json()
}

/** For whom SARA keeps "Heute" ready in the background. */
export const todayPreparationApi = {
  read: () => request(),
  update: (change: TodayPreparationUpdate) =>
    request({ method: 'PATCH', body: JSON.stringify(change), headers: { 'Content-Type': 'application/json' } }),
}
