import type { Kysely } from 'kysely'
import type { Database } from '../config/database'

export type GoogleGuestChange = {
  kind: 'google_guest'
  eventId: string
  changes: {
    title?: string
    description?: string | null
    location?: string | null
    start_time?: string
    end_time?: string
    all_day?: boolean
  } | null
}

export type CalendarDecisionInput = {
  db: Kysely<Database>
  tenantId: string
  userId: string
  eventId: string
  edit?: GoogleGuestChange['changes']
  action: 'edit' | 'inspect' | 'remove_copy' | 'decline' | 'cancel' | 'move' | 'end' | 'silence' | 'hide' | 'stop_reminders'
  scope: 'occurrence' | 'series' | 'from'
  start?: string
  end?: string
  sendResponse?: boolean
}

export type CalendarDecisionEvidence = {
  provider: 'google' | 'microsoft' | 'caldav' | 'sara'
  accountId: string
  calendarId: string
  masterId: string
  eventId: string
  revision: string
  role: 'organizer' | 'invitee' | 'independent' | 'local'
  organizer: string | null
  participants: string[]
  notifications: 'none' | 'organizer' | 'guests' | 'possible'
  reminders: number
  inheritsDefaults?: boolean
  reminderMinutes?: number[]
  response?: string
  masterStart?: string
  original: string
  actual: string
  ends: string
  zone: string | null
  recurrence: string[]
  exceptions: { original: string; start: string | null; end: string | null }[]
  /** Provider-specific binding data only. No credentials or raw response bodies. */
  changes?: NonNullable<import('@sara/contracts').PreparedApproval['effects'][number]['decision']>['changes']
  details: Record<string, unknown>
  account: string
  calendar: string
  title: string
}
export type CalendarDecisionWrite = CalendarDecisionInput & {
  evidence: CalendarDecisionEvidence
  idempotencyKey: string
}
