/**
 * Forum API Client
 *
 * Provides methods for interacting with forum functionality.
 */

import { getAuthHeaders } from '../auth-utils'
import { getApiBaseUrl } from '../api-config'
import { getCurrentTenantId } from './current-tenant'

async function getTenantId(): Promise<string | null> {
  return getCurrentTenantId()
}

export interface ForumStats {
  total_threads: number
  total_posts: number
  active_users: number
  categories_count: number
  recent_activity?: {
    date: string
    posts: number
  }[]
}

/**
 * Get forum statistics
 */
export async function getForumStats(): Promise<ForumStats> {
  // Auto-fetch tenant_id
  const tenantId = await getTenantId()
  if (!tenantId) {
    throw new Error('Failed to fetch forum stats: No tenant available')
  }

  const response = await fetch(`${getApiBaseUrl()}/api/forum/stats?tenant_id=${tenantId}`, {
    headers: await getAuthHeaders(),
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch forum stats: ${response.statusText}`)
  }

  return response.json()
}
