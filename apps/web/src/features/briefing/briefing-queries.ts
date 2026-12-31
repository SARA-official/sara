'use client'

import { useEffect, useSyncExternalStore } from 'react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getTenantId, useAuth } from '@/lib/supabase/auth-context'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import {
  BriefingRequestError, getBriefingInspection, getBriefingJudgments, getBriefingSettings,
  getBriefingProgress, rebuildBriefing, saveBriefingSettings,
  type BriefingReadScope, type BriefingBuildSection, type BriefingSettingsPatch,
} from '@/lib/api/briefing'

function subscribeScope(notify: () => void) {
  window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, notify)
  window.addEventListener('storage', notify)
  return () => {
    window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, notify)
    window.removeEventListener('storage', notify)
  }
}
function useBriefingScope(): BriefingReadScope | null {
  const { user, loading } = useAuth()
  const userId = !loading ? user?.id : undefined
  const workspaceId = useSyncExternalStore(subscribeScope, () => userId ? getActiveWorkspaceId(userId) : null, () => null)
  if (!userId) return null
  try { return { userId, workspaceId, tenantId: workspaceId ?? getTenantId(user) } } catch { return null }
}
export function useBriefingScopeKey(): string {
  const scope = useBriefingScope()
  return scope ? `${scope.userId}:${scope.tenantId}` : ''
}
const rootKey = (scope: BriefingReadScope | null) => ['briefing', scope?.userId ?? null, scope?.tenantId ?? null] as const
const refused = (error: unknown) => error instanceof BriefingRequestError && [401, 403, 404].includes(error.status)
const retry = (count: number, error: Error) => !refused(error) && error.name !== 'AbortError' && count < 2
const requireScope = (scope: BriefingReadScope | null) => {
  if (!scope) throw new BriefingRequestError(401)
  return scope
}
/** A later access refusal must not leave the formerly authorized private payload visible. */
function visibleRead<T extends { error: Error | null; data: unknown }>(query: T): T {
  return refused(query.error) ? { ...query, data: undefined } : query
}
export function useBriefingInspection() {
  const scope = useBriefingScope()
  return visibleRead(useQuery({
    queryKey: [...rootKey(scope), 'inspection'],
    queryFn: ({ signal }) => getBriefingInspection(requireScope(scope), signal),
    enabled: !!scope, retry, staleTime: 15_000,
  }))
}
export function useBriefingSettings() {
  const scope = useBriefingScope()
  const query = visibleRead(useQuery({
    queryKey: [...rootKey(scope), 'settings'],
    queryFn: ({ signal }) => getBriefingSettings(requireScope(scope), signal),
    enabled: !!scope, retry, staleTime: 15_000,
  }))
  return { ...query, scopeKey: scope ? `${scope.userId}:${scope.tenantId}` : '' }
}
export function useBriefingJudgments() {
  const scope = useBriefingScope()
  return visibleRead(useInfiniteQuery({
    queryKey: [...rootKey(scope), 'judgments'],
    queryFn: ({ pageParam, signal }) => getBriefingJudgments(requireScope(scope), pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.has_more ? last.next_cursor ?? undefined : undefined,
    enabled: !!scope, retry, staleTime: 15_000,
  }))
}
export function useBriefingRebuild() {
  const scope = useBriefingScope()
  return useMutation({
    mutationKey: [...rootKey(scope), 'rebuild'],
    mutationFn: (input?: { sections?: BriefingBuildSection[] }) => rebuildBriefing(requireScope(scope), input),
    retry: false,
  })
}
export function useSaveBriefingSettings() {
  const scope = useBriefingScope()
  const client = useQueryClient()
  return useMutation({
    mutationKey: [...rootKey(scope), 'save'],
    mutationFn: (input: { expected_version: number; patch: BriefingSettingsPatch }) => saveBriefingSettings(requireScope(scope), input),
    onSuccess: () => { void client.invalidateQueries({ queryKey: [...rootKey(scope), 'settings'] }) },
    retry: false,
  })
}
export function useBriefingProgress(requestId: string | null) {
  const scope = useBriefingScope()
  const client = useQueryClient()
  const query = visibleRead(useQuery({
    queryKey: [...rootKey(scope), 'progress', requestId],
    queryFn: ({ signal }) => getBriefingProgress(requireScope(scope), requestId!, signal),
    enabled: !!scope && !!requestId, retry,
    refetchInterval: (read) => refused(read.state.error) || read.state.data?.state === 'ready' || read.state.data?.state === 'failed' ? false : 2_000,
    refetchIntervalInBackground: false,
  }))
  const state = query.data?.state
  useEffect(() => {
    if (!requestId || (state !== 'ready' && state !== 'failed')) return
    void client.invalidateQueries({ queryKey: [...rootKey(scope), 'inspection'] })
    void client.invalidateQueries({ queryKey: [...rootKey(scope), 'judgments'] })
  }, [client, scope?.userId, scope?.tenantId, requestId, state])
  return query
}
