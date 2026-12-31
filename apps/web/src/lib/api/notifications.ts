import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export type NotificationSeverity = 'info' | 'success' | 'warning' | 'error'
export type NotificationListState = 'active' | 'unread' | 'all' | 'toast_pending' | 'issues' | 'test' | 'new'

export interface UserNotification {
  approvals?: import('@sara/contracts').PreparedApproval[]
  is_test?: boolean
  test_marker_reason?: string
  id: string
  tenant_id: string
  user_id: string
  user_profile_id: string | null
  type: string
  severity: NotificationSeverity
  title: string
  body: string | null
  href: string | null
  entity_type: string | null
  entity_id: string | null
  metadata: Record<string, any>
  dedupe_key: string
  read_at: string | null
  dismissed_at: string | null
  resolved_at: string | null
  toast_shown_at: string | null
  created_at: string
  updated_at: string
}

/**
 * One integration account that has stopped syncing, as facts rather than prose.
 *
 * The core writes notification `title`/`body` in English and translates them nowhere, so a
 * localised surface must never render them. It gets the provider and the account instead and
 * composes its own sentence from the catalogue.
 */
export interface OpenIntegrationIssue {
  id: string
  account_id: string | null
  provider: string | null
  account_email: string | null
  error_class: string | null
  href: string | null
  read_at: string | null
  created_at: string
}

export interface NotificationSummary {
  unread_count: number
  new_count?: number
  test_count?: number
  active_issue_count: number
  toast_pending_count: number
  /** Absent on a core older than this field — read it as "nothing to state", never as an error. */
  open_integration_issues?: OpenIntegrationIssue[]
}

export interface NotificationDeliveryPause {
  pause_until: string | null
  active: boolean
}

export interface NotificationQuietHoursSchedule {
  timezone: string
  start_local: string
  end_local: string
  /** Sunday = 0; an overnight interval belongs to its start day. */
  days_of_week: number[]
}

export interface NotificationQuietHours {
  quiet_hours: NotificationQuietHoursSchedule | null
  active: boolean
  invalid: boolean
}

export interface NotificationListResponse {
  notifications: UserNotification[]
  next_cursor: string | null
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const authHeaders = await getAuthHeaders()
  const headers = {
    ...authHeaders,
    ...(init?.headers || {}),
  } as Record<string, string>

  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  })

  if (!response.ok) {
    let message = 'Notification request failed'
    try {
      const body = await response.json()
      message =
        typeof body?.error === 'string'
          ? body.error
          : typeof body?.error?.message === 'string'
            ? body.error.message
            : message
    } catch {
      message = response.statusText || message
    }
    throw new Error(message)
  }

  return response.json()
}

export function listNotifications(
  input: {
    state?: NotificationListState
    type?: string
    limit?: number
    cursor?: string | null
    locale?: string
  } = {}
): Promise<NotificationListResponse> {
  const params = new URLSearchParams()
  if (input.state) params.set('state', input.state)
  if (input.type) params.set('type', input.type)
  if (input.limit) params.set('limit', String(input.limit))
  if (input.cursor) params.set('cursor', input.cursor)
  const query = params.toString()
  return requestJson(
    `/api/user/notifications${query ? `?${query}` : ''}`,
    input.locale ? { headers: { 'X-Sara-Locale': input.locale } } : undefined,
  )
}

export function getNotificationSummary(): Promise<NotificationSummary> {
  return requestJson('/api/user/notifications/summary')
}

export function getNotificationDeliveryPause(): Promise<NotificationDeliveryPause> {
  return requestJson('/api/user/notifications/delivery-pause')
}

export function setNotificationDeliveryPause(
  pauseUntil: string | null
): Promise<NotificationDeliveryPause> {
  return requestJson('/api/user/notifications/delivery-pause', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pause_until: pauseUntil }),
  })
}

export function getNotificationQuietHours(): Promise<NotificationQuietHours> {
  return requestJson('/api/user/notifications/quiet-hours')
}

export function setNotificationQuietHours(
  quietHours: NotificationQuietHoursSchedule | null
): Promise<NotificationQuietHours> {
  return requestJson('/api/user/notifications/quiet-hours', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ quiet_hours: quietHours }),
  })
}

export function markNotificationRead(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/user/notifications/${id}/read`, { method: 'PATCH' })
}

export function markNotificationUnread(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/user/notifications/${id}/unread`, { method: 'PATCH' })
}

export function markAllNotificationsRead(): Promise<{ ok: true }> {
  return requestJson('/api/user/notifications/read-all', { method: 'PATCH' })
}

export type NotificationBriefAction =
  | { action: 'done' | 'hide' }
  | { action: 'defer'; defer_until: string }

/** Existing notification writer; omitted action preserves the bell's legacy hide command. */
export function dismissNotification(id: string, action?: NotificationBriefAction): Promise<{ ok: true; undo_token?: string }> {
  return requestJson(`/api/user/notifications/${id}/dismiss`, {
    method: 'PATCH',
    ...(action ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action) } : {}),
  })
}

export function reopenNotification(id: string, undoToken: string): Promise<{ ok: true }> {
  return requestJson(`/api/user/notifications/${id}/dismiss`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'reopen', undo_token: undoToken }),
  })
}

export function markNotificationsToastShown(ids: string[]): Promise<{ ok: true }> {
  return requestJson('/api/user/notifications/toast-shown', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  })
}

export function claimNotificationToasts(visibleSince: string | null): Promise<{
  notifications: UserNotification[]; visible_since: string; missed_count: number
}> {
  return requestJson('/api/user/notifications/toast-claim', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ visible_since: visibleSince }),
  })
}
