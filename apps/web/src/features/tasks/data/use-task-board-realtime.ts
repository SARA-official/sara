'use client'

import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'

import { subscribeToTaskEvents } from '@/lib/task-events'

import { taskKeys } from '../model/query-keys'

/** Both task board readers share one refresh policy and the existing task event channel. */
export function useTaskBoardRealtime(enabled: boolean, reload?: () => void) {
  const queryClient = useQueryClient()
  useEffect(() => {
    if (!enabled) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const clearTimer = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    }
    const refresh = () => {
      clearTimer()
      if (document.visibilityState === 'hidden') return
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
      reload?.()
    }
    const unsubscribe = subscribeToTaskEvents({
      onEvent: () => {
        if (document.visibilityState === 'hidden' || timer !== undefined) return
        // Flush once per second even when events keep arriving.
        timer = setTimeout(refresh, 1000)
      },
    })
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') clearTimer()
      else refresh()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      unsubscribe()
      clearTimer()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [enabled, queryClient, reload])
}
