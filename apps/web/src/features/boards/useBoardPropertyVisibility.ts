'use client'

import { useCallback, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'

import { updatePreferencesWithCanonicalAppearance } from '@/design-system/providers/AppearanceSynchronizer'
import { useAuth } from '@/lib/supabase/auth-context'
import {
  useUserPreferencesQuery,
  userPreferencesQueryKeys,
  type UserPreferencesDocument,
} from '@/lib/user-preferences-query'

import {
  boardPropertyOrderIds,
  boardPropertyOrderPatch,
  boardPropertyVisibilityPatch,
  hiddenBoardPropertyIds,
} from './boardPropertyVisibility'

/** One preference for every surface of this Board, scoped by the authenticated user. */
export function useBoardPropertyVisibility(boardId: string | null) {
  const { user, loading } = useAuth()
  const queryClient = useQueryClient()
  const preferences = useUserPreferencesQuery(user?.id ?? null, !loading)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const hidden = useMemo(
    () => hiddenBoardPropertyIds(preferences.data, boardId ?? ''),
    [boardId, preferences.data]
  )
  const order = useMemo(
    () => boardPropertyOrderIds(preferences.data, boardId ?? ''),
    [boardId, preferences.data]
  )

  const setVisible = useCallback(
    async (fieldId: string, visible: boolean) => {
      if (!user || !boardId || saving) return
      const current = queryClient.getQueryData<UserPreferencesDocument>(
        userPreferencesQueryKeys.subject(user.id)
      )
      setSaving(true)
      setError(false)
      try {
        const response = await updatePreferencesWithCanonicalAppearance(
          boardPropertyVisibilityPatch(current, boardId, fieldId, visible),
          user.id
        )
        if (!response.ok) setError(true)
      } catch {
        setError(true)
      } finally {
        setSaving(false)
      }
    },
    [boardId, queryClient, saving, user]
  )

  const setOrder = useCallback(
    async (fieldIds: readonly string[]) => {
      if (!user || !boardId || saving) return
      const current = queryClient.getQueryData<UserPreferencesDocument>(
        userPreferencesQueryKeys.subject(user.id)
      )
      setSaving(true)
      setError(false)
      try {
        const response = await updatePreferencesWithCanonicalAppearance(
          boardPropertyOrderPatch(current, boardId, fieldIds),
          user.id
        )
        if (!response.ok) setError(true)
      } catch {
        setError(true)
      } finally {
        setSaving(false)
      }
    },
    [boardId, queryClient, saving, user]
  )

  return {
    hidden,
    order,
    ready: Boolean(user) && preferences.isSuccess,
    saving,
    error: error || preferences.isError,
    setVisible,
    setOrder,
  }
}
