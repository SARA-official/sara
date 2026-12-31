'use client'

import { useContext, useState, useSyncExternalStore } from 'react'
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query'
import { AuthContext } from '@/lib/supabase/auth-context'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { fetchChatRunDetails } from '@/lib/api/chat-run-details'

const subscribe = (notify: () => void) => {
  window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, notify)
  window.addEventListener('storage', notify)
  return () => {
    window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, notify)
    window.removeEventListener('storage', notify)
  }
}

/** The chip and disclosure share one authenticated, workspace-scoped run read. */
export function useRunDetails(runId: string | null | undefined, enabled: boolean) {
  const sharedClient = useContext(QueryClientContext)
  const [isolatedClient] = useState(() => sharedClient ?? new QueryClient())
  const auth = useContext(AuthContext)
  const tenantId = useSyncExternalStore(subscribe, () =>
    auth?.user ? getActiveWorkspaceId(auth.user.id) ?? '' : '', () => '')
  return useQuery({
    queryKey: ['chat', 'run-details', auth?.user?.id ?? '', tenantId, runId],
    queryFn: () => fetchChatRunDetails(runId!),
    enabled: Boolean(runId && enabled && (!auth || auth.user)),
    staleTime: Infinity,
    refetchInterval: query => query.state.data?.run?.finished_at == null ||
      ['queued', 'running'].includes(query.state.data?.memory_pass?.status ?? '') ? 2_000 : false,
    refetchOnWindowFocus: false,
    retry: 1,
  }, sharedClient ?? isolatedClient)
}
