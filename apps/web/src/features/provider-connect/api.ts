import { providerConnectResponseSchema, type ProviderConnectRequest, type ProviderConnectResponse } from '@sara/contracts'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export type ConnectProvider = (request: ProviderConnectRequest) => Promise<ProviderConnectResponse>

export const connectProviderThroughCore: ConnectProvider = async request => {
  const response = await fetch(`${getApiBaseUrl()}/api/integrations/connect-provider`, {
    method: 'POST', cache: 'no-store',
    headers: { ...await getAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  })
  if (!response.ok) throw new Error('PROVIDER_CONNECT_FAILED')
  return providerConnectResponseSchema.parse((await response.json() as { data: unknown }).data)
}
