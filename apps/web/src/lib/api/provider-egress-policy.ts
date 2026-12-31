import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface ProviderEgressException {
  id: string
  scheme: 'https:' | 'http:'
  hostname: string
  port: string
  path_prefix: string
  allow_private_network: boolean
  forward_credentials: boolean
  pinned_addresses: string[]
  expires_at: string
  enabled: boolean
  status: 'active' | 'expired' | 'disabled'
  created_by: { id: string; name: string | null } | null
  created_at: string
  updated_at: string
}

export interface ProviderEgressPolicyRead {
  schema: 'sara.provider-egress-policy.read.v1'
  tenant_id: string
  fixed_protection: string[]
  exceptions: ProviderEgressException[]
  mutation: { available_in_app: boolean; authority: string }
}

export class ProviderEgressPolicyRequestError extends Error {
  constructor(readonly status: number) {
    super(`Provider egress policy request failed (${status})`)
    this.name = 'ProviderEgressPolicyRequestError'
  }
}

/** Read-only: the policy has no in-app write path (see the route's own comment in Core). */
export async function getProviderEgressPolicy(): Promise<ProviderEgressPolicyRead> {
  const response = await fetch(`${getApiBaseUrl()}/api/settings/provider-egress-policy`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  if (!response.ok) throw new ProviderEgressPolicyRequestError(response.status)
  const body = (await response.json()) as ProviderEgressPolicyRead
  if (!Array.isArray(body?.exceptions) || !Array.isArray(body?.fixed_protection)) {
    // A body without the two lists is not "no exceptions"; it is an answer we cannot read.
    throw new ProviderEgressPolicyRequestError(502)
  }
  return body
}
