'use client'

import { useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'

import { updatePreferencesWithCanonicalAppearance } from '@/design-system/providers/AppearanceSynchronizer'
import { useAuth } from '@/lib/supabase/auth-context'
import { useUserPreferencesQuery } from '@/lib/user-preferences-query'
import { readTaskBoardLayout, type TaskBoardLayout } from '../model/board-layout'

/** Board choices share the authenticated user's existing preferences document and write queue. */
export function useTaskBoardPreferences(onFailure: () => void, boardId: string | null = null) {
  const { user } = useAuth()
  const query = useUserPreferencesQuery(user?.id ?? null)
  const additional = query.data?.additional_preferences
  const bag =
    additional && typeof additional === 'object' && !Array.isArray(additional)
      ? (additional as Record<string, unknown>)
      : {}
  const lastBoardId = typeof bag.tasks_last_board_id === 'string' ? bag.tasks_last_board_id : null
  const favoriteBoardIds = Array.isArray(bag.tasks_favorite_board_ids)
    ? bag.tasks_favorite_board_ids.filter((id): id is string => typeof id === 'string')
    : []
  const save = useMutation({
    mutationFn: async (patch: Record<string, unknown>) => {
      const response = await updatePreferencesWithCanonicalAppearance(
        { additional_preferences: patch },
        user?.id ?? null
      )
      if (!response.ok) throw new Error('Task board preferences could not be saved')
    },
    onError: onFailure,
  })
  const layoutKey = `tasks_board_layout:${boardId ?? 'all'}`
  const identityKey = `${user?.id ?? 'anonymous'}:${layoutKey}`
  const storedLayout = useMemo(() => readTaskBoardLayout(bag[layoutKey]), [bag, layoutKey])
  // Optimistic component state only; the existing preference document is the persisted authority.
  const [pendingLayouts, setPendingLayouts] = useState<Record<string, TaskBoardLayout>>({})
  const layout = pendingLayouts[identityKey] ?? storedLayout
  const updateLayout = (patch: Partial<TaskBoardLayout>) => {
    if (!user) return
    const next = { ...layout, ...patch }
    setPendingLayouts((current) => ({ ...current, [identityKey]: next }))
    if (!query.isSuccess) {
      onFailure()
      return
    }
    save.mutate({ [layoutKey]: next })
  }

  return {
    layout,
    getLayout: (id: string) => {
      const key = `tasks_board_layout:${id}`
      return pendingLayouts[`${user?.id ?? 'anonymous'}:${key}`] ?? readTaskBoardLayout(bag[key])
    },
    updateLayout,
    userId: user?.id ?? null,
    ready: query.isSuccess,
    readError: query.isError,
    /** One silent re-read before a failure is shown. */
    refetch: query.refetch,
    lastBoardId,
    favoriteBoardIds,
    save: save.mutate,
    saving: save.isPending,
  }
}
