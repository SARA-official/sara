'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { isImportantNotificationToast, MAX_NOTIFICATION_CONTENT_TOASTS } from '@sara/contracts/src/notification-toast'
import { ToastAction, useToast } from '@/design-system'
import { useAuth } from '@/lib/supabase/auth-context'
import { subscribeToTaskEvents } from '@/lib/task-events'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import {
  getNotificationSummary,
  claimNotificationToasts,
  markNotificationRead,
  type NotificationSummary,
} from '@/lib/api/notifications'
import { localizeNotification, type NotificationTranslator } from './notification-copy'

import {
  NotificationContext,
  EMPTY_NOTIFICATION_SUMMARY as EMPTY_SUMMARY,
} from '@/lib/hooks/useNotifications'
export { useNotifications } from '@/lib/hooks/useNotifications'

/** The first sentence of a notification text, kept to about one line. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const sentence = /^.+?[.!?](?=\s|$)/.exec(flat)?.[0] ?? flat
  return sentence.length > 140 ? `${sentence.slice(0, 137).trimEnd()}…` : sentence
}

export function NotificationProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const { toast } = useToast()
  const { user, loading } = useAuth()
  // Read through a ref: the popup copy follows the app language without making the translator a
  // dependency of the refresh loop below.
  const t = useTranslations('notifications')
  const translateRef = useRef<NotificationTranslator>(t as unknown as NotificationTranslator)
  translateRef.current = t as unknown as NotificationTranslator
  const [summary, setSummary] = useState<NotificationSummary>(EMPTY_SUMMARY)
  const visibleSince = useRef<string | null>(null)
  const visibleWorkspace = useRef<string | null>(null)
  const visibilityEpoch = useRef(0)
  const pendingToasts = useRef(new Set<() => void>())
  const failureToasts = useRef(new Map<'read' | 'action', () => void>())
  const deliveryEpoch = useRef(0)
  const currentActor = useRef(user?.id)
  currentActor.current = user?.id
  useEffect(
    () => () => {
      deliveryEpoch.current++
      for (const dismiss of pendingToasts.current) dismiss()
      pendingToasts.current.clear()
      visibleSince.current = null
      failureToasts.current.clear()
    },
    [user?.id]
  )
  const refreshInFlightRef = useRef(false)
  const refreshOnVisibleAfterFlightRef = useRef(false)

  const refreshNotifications = useCallback(async () => {
    if (loading || !user || refreshInFlightRef.current) return
    refreshInFlightRef.current = true
    const epoch = deliveryEpoch.current
    const actor = user.id
    const workspace = getActiveWorkspaceId(actor)
    if (visibleWorkspace.current !== workspace) {
      visibleWorkspace.current = workspace
      visibleSince.current = null
      for (const dismiss of pendingToasts.current) dismiss()
      pendingToasts.current.clear()
    }
    const current = () => epoch === deliveryEpoch.current && currentActor.current === actor
      && getActiveWorkspaceId(actor) === workspace
    const clearFailure = (kind: 'read' | 'action') => {
      const dismiss = failureToasts.current.get(kind)
      if (dismiss) {
        dismiss()
        pendingToasts.current.delete(dismiss)
        failureToasts.current.delete(kind)
      }
    }
    const showFailure = (kind: 'read' | 'action') => {
      if (!current() || document.visibilityState !== 'visible' || failureToasts.current.has(kind))
        return
      const key = kind === 'read' ? 'bell.error' : 'page.actionError'
      const notice = toast({
        title: translateRef.current(key),
        variant: 'destructive',
        kind: 'notice',
      })
      failureToasts.current.set(kind, notice.dismiss)
      pendingToasts.current.add(notice.dismiss)
    }
    const updateSummary = async () => {
      try {
        const updated = await getNotificationSummary()
        if (current()) setSummary(updated)
      } catch (error) {
        showFailure('read')
        console.error('[Notifications] Failed to update notification summary', error)
      }
    }
    try {
      const nextSummary = await getNotificationSummary()
      if (!current()) return
      setSummary(nextSummary)
      if (document.visibilityState !== 'visible') {
        clearFailure('read')
        return
      }
      // The server receipts the ordinary visit backlog, then claims new events and deferred toasts.
      // A failed claim never renders a notification, and a competing tab gets no claimed row.
      const visit = visibilityEpoch.current
      const pending = await claimNotificationToasts(visibleSince.current)
      if (!current() || visit !== visibilityEpoch.current) return
      clearFailure('read')
      visibleSince.current = pending.visible_since
      if (document.visibilityState !== 'visible') return
      // No counter toasts: a toast carries the notification's own content (title and one line), and only
      // for important ones (warning/error, time-critical or needing a decision). The rest stays in the bell.
      const important = pending.notifications
        .filter(isImportantNotificationToast)
        .slice(0, MAX_NOTIFICATION_CONTENT_TOASTS)
      for (const notification of important) {
        const copy = localizeNotification(notification, translateRef.current)
        const result = toast({
          title: copy.title,
          description: copy.body ? oneLine(copy.body) : undefined,
          variant: notification.severity === 'error' ? 'destructive' : notification.severity,
          kind: 'notice',
          onDismiss: () => {
            pendingToasts.current.delete(result.dismiss)
          },
          action:
            notification.href ? (
              <ToastAction
                altText={translateRef.current('toast.openAlt')}
                onClick={() => {
                  if (!current()) return
                  void markNotificationRead(notification.id)
                    .then(async () => {
                      if (!current()) return
                      clearFailure('action')
                      await updateSummary()
                    })
                    .catch((error) => {
                      showFailure('action')
                      console.error('[Notifications] Failed to mark notification read', error)
                    })
                  router.push(notification.href as string)
                }}
              >
                {translateRef.current('toast.open')}
              </ToastAction>
            ) : undefined,
        })
        pendingToasts.current.add(result.dismiss)
      }
    } catch (error) {
      showFailure('read')
      console.error('[Notifications] Failed to refresh notifications', error)
    } finally {
      refreshInFlightRef.current = false
      if (refreshOnVisibleAfterFlightRef.current) {
        refreshOnVisibleAfterFlightRef.current = false
        if (document.visibilityState === 'visible') void refreshNotifications()
      }
    }
  }, [loading, router, toast, user])

  // Callback-only changes (toast/router/user object refresh) must not reopen the stream.
  const refreshRef = useRef(refreshNotifications)
  refreshRef.current = refreshNotifications
  const actorId = user?.id

  useEffect(() => {
    if (loading || !actorId) {
      setSummary(EMPTY_SUMMARY)
      return
    }

    void refreshRef.current()
    const intervalId = window.setInterval(() => void refreshRef.current(), 60_000)
    const unsubscribe = subscribeToTaskEvents({
      onEvent: () => {
        void refreshRef.current()
      },
    })
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') {
        visibleSince.current = null
        visibilityEpoch.current++
        for (const dismiss of pendingToasts.current) dismiss()
        pendingToasts.current.clear()
        return
      }
      if (refreshInFlightRef.current) {
        refreshOnVisibleAfterFlightRef.current = true
      } else {
        void refreshRef.current()
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, onVisibilityChange)

    return () => {
      window.clearInterval(intervalId)
      unsubscribe()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, onVisibilityChange)
      refreshOnVisibleAfterFlightRef.current = false
    }
  }, [loading, actorId])

  const value = useMemo(
    () => ({
      summary,
      refreshNotifications,
    }),
    [refreshNotifications, summary]
  )

  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>
}
