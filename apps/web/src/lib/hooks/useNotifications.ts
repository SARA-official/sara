'use client'

import { createContext, useContext } from 'react'
import type { NotificationSummary } from '@/lib/api/notifications'

interface NotificationContextValue {
  summary: NotificationSummary
  refreshNotifications: () => Promise<void>
}
export const EMPTY_NOTIFICATION_SUMMARY: NotificationSummary = {
  unread_count: 0,
  active_issue_count: 0,
  toast_pending_count: 0,
  open_integration_issues: [],
}
export const NotificationContext = createContext<NotificationContextValue | null>(null)

export function useNotifications() {
  return (
    useContext(NotificationContext) || {
      summary: EMPTY_NOTIFICATION_SUMMARY,
      refreshNotifications: async () => {},
    }
  )
}
