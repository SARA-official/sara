'use client'

import { useQuery } from '@tanstack/react-query'
import { getPlatformAdminCapability } from '@/lib/api/platform-admin'
import { useAuth } from '@/lib/supabase/auth-context'

export const platformAdminCapabilityQueryKey = ['platform-admin-capability'] as const

export function usePlatformAdminCapability() {
  const { user, loading: authLoading } = useAuth()
  const query = useQuery({
    queryKey: [...platformAdminCapabilityQueryKey, user?.id ?? 'anonymous'],
    queryFn: ({ signal }) => getPlatformAdminCapability(signal),
    enabled: !authLoading && Boolean(user),
    staleTime: 60_000,
    retry: false,
  })

  return {
    isPlatformAdmin: query.data?.platformAdmin === true,
    isChecking: authLoading || (Boolean(user) && query.isPending),
    error: query.error,
    retry: query.refetch,
  }
}
