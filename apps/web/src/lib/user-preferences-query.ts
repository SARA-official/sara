'use client'

import { useQuery, type QueryClient } from '@tanstack/react-query'
import { getApiBaseUrl } from './api-config'
import { authFetch } from './auth-utils'

export type UserPreferencesDocument = Record<string, unknown>

export const USER_PREFERENCES_CACHE_GC_MS = 30 * 60 * 1000

export const userPreferencesQueryKeys = {
  all: ['user-preferences'] as const,
  subject: (userId: string) => ['user-preferences', 'subject', userId] as const,
}

async function getUserPreferences(): Promise<UserPreferencesDocument> {
  const response = await authFetch(`${getApiBaseUrl()}/api/user/preferences`, {
    cache: 'no-store',
  })

  if (!response.ok) {
    throw new Error(`Failed to fetch user preferences (${response.status})`)
  }

  const payload = (await response.json()) as { data?: unknown }
  return payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
    ? (payload.data as UserPreferencesDocument)
    : {}
}

/**
 * The canonical browser read for the authenticated subject's preference document.
 * Appearance and locale subscribe to this same key, so TanStack coalesces the request and retains
 * its stable result until the subject-scoped cache entry is collected or explicitly invalidated.
 */
export function useUserPreferencesQuery(userId: string | null, enabled = true, client?: QueryClient) {
  return useQuery({
    queryKey: userPreferencesQueryKeys.subject(userId ?? 'anonymous'),
    queryFn: getUserPreferences,
    enabled: enabled && Boolean(userId),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: USER_PREFERENCES_CACHE_GC_MS,
    retry: false,
  }, client)
}
