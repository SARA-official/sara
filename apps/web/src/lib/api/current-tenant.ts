import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface CurrentTenant {
  id: string
  name?: string | null
  role?: string | null
  is_platform_admin?: boolean
}

/** `onFailure` hears why there is no answer: a refusal and an outage both return null here. */
export async function getCurrentTenant(onFailure?: (cause: unknown) => void): Promise<CurrentTenant | null> {
  try {
    const response = await fetch(`${getApiBaseUrl()}/api/tenant/current`, {
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })

    if (!response.ok) {
      /* A protected route can render for one frame while Supabase finishes hydrating or clearing
         the browser session. The auth guard owns that 401 transition; reporting it as a console
         error leaves a false "Issue" in the Next dev overlay after the login redirect. */
      if (response.status !== 401) {
        console.error(`Failed to fetch current tenant (${response.status})`)
      }
      onFailure?.({ status: response.status })
      return null
    }

    const tenant = await response.json()
    return typeof tenant?.id === 'string' && tenant.id.trim().length > 0 ? tenant : null
  } catch (error) {
    console.error('Error fetching current tenant:', error)
    onFailure?.(error)
    return null
  }
}

export async function getCurrentTenantId(): Promise<string | null> {
  const tenant = await getCurrentTenant()
  return tenant?.id ?? null
}
