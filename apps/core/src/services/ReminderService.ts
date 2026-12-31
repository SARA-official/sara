/**
 * Event Reminders Service
 *
 * Handles event reminder notifications:
 * - Check for upcoming reminders
 * - Send browser notifications
 * - Mark reminders as sent
 *
 * Created: 2026-02-11
 */

import * as crypto from 'crypto'
import { getDatabase } from '../config/database'
import { materializeCalendarOccurrence } from './calendarOccurrenceRows'

interface Reminder {
  id: string
  calendar_event_id: string
  tenant_id: string
  user_id: string
  minutes_before: number
  sent_at: Date | null
  status: 'pending' | 'sent' | 'dismissed'
  event: {
    id: string
    title: string
    description: string | null
    start_time: Date
    end_time: Date
    location: string | null
  }
}

type ReminderNotificationPermission = 'default' | 'denied' | 'granted'

interface ReminderBrowserNotification {
  onclick: (() => void) | null
  close(): void
}

interface ReminderBrowserNotificationConstructor {
  new (
    title: string,
    options: {
      body: string
      icon: string
      tag: string
      requireInteraction: boolean
    }
  ): ReminderBrowserNotification
  requestPermission(): Promise<ReminderNotificationPermission>
}

function browserNotificationApi(): ReminderBrowserNotificationConstructor | null {
  return (
    (
      globalThis as typeof globalThis & {
        Notification?: ReminderBrowserNotificationConstructor
      }
    ).Notification ?? null
  )
}

function reminderEvent(
  event:
    | {
        id: string
        title: string | null
        description: string | null
        start_time: Date | null
        end_time: Date | null
        location: string | null
      }
    | undefined
): Reminder['event'] {
  if (!event) throw new Error('Calendar event not found for reminder')
  if (!event.start_time || !event.end_time) {
    throw new Error(`Calendar event ${event.id} has no concrete reminder time range`)
  }
  return {
    ...event,
    title: event.title ?? 'Untitled event',
    start_time: event.start_time,
    end_time: event.end_time,
  }
}

export class ReminderService {
  private db = getDatabase()
  private checkInterval: NodeJS.Timeout | null = null
  private notificationPermission: ReminderNotificationPermission = 'default'

  /**
   * Request notification permission
   */
  async requestPermission(): Promise<boolean> {
    const NotificationApi = browserNotificationApi()
    if (!NotificationApi) {
      console.warn('[ReminderService] Notifications not supported')
      return false
    }

    if (this.notificationPermission === 'granted') {
      return true
    }

    const permission = await NotificationApi.requestPermission()
    this.notificationPermission = permission

    if (permission === 'granted') {
      console.log('[ReminderService] Notification permission granted')
    } else {
      console.warn('[ReminderService] Notification permission denied')
    }

    return permission === 'granted'
  }

  /**
   * Get upcoming reminders for a user
   */
  async getUpcomingReminders(userId: string, withinMinutes: number = 15): Promise<Reminder[]> {
    const now = new Date()
    const windowStart = new Date(now.getTime() - withinMinutes * 60 * 1000)
    const windowEnd = new Date(now.getTime() + withinMinutes * 60 * 1000)

    const reminders = await this.db
      .selectFrom('calendar_event_reminders')
      .innerJoin(
        'calendar_event',
        'calendar_event_reminders.calendar_event_id',
        'calendar_event.id'
      )
      .select([
        'calendar_event_reminders.id',
        'calendar_event_reminders.calendar_event_id',
        'calendar_event_reminders.tenant_id',
        'calendar_event_reminders.user_id',
        'calendar_event_reminders.minutes_before',
        'calendar_event_reminders.sent_at',
        'calendar_event_reminders.status',
        'calendar_event.id as event_id',
        'calendar_event.title',
        'calendar_event.description',
        'calendar_event.start_time',
        'calendar_event.end_time',
        'calendar_event.location',
      ])
      .where('calendar_event_reminders.user_id', '=', userId)
      .where('calendar_event_reminders.status', '=', 'pending')
      .where('calendar_event_reminders.sent_at', 'is', null)
      .whereRef('calendar_event.tenant_id', '=', 'calendar_event_reminders.tenant_id')
      .whereRef('calendar_event.user_id', '=', 'calendar_event_reminders.user_id')
      .where('calendar_event.deleted_at', 'is', null).where('calendar_event.status', '!=', 'cancelled')
      .where('calendar_event.start_time', '>=', windowStart)
      .where('calendar_event.start_time', '<=', windowEnd)
      .execute()

    return reminders.map((r: any) => ({
      id: r.id,
      calendar_event_id: r.calendar_event_id,
      tenant_id: r.tenant_id,
      user_id: r.user_id,
      minutes_before: r.minutes_before,
      sent_at: r.sent_at,
      status: r.status,
      event: {
        id: r.event_id,
        title: r.title,
        description: r.description,
        start_time: r.start_time,
        end_time: r.end_time,
        location: r.location,
      },
    }))
  }

  /**
   * Send notification for a reminder
   */
  private sendNotification(reminder: Reminder): void {
    const NotificationApi = browserNotificationApi()
    if (this.notificationPermission !== 'granted' || !NotificationApi) {
      console.warn('[ReminderService] No notification permission')
      return
    }

    const { event } = reminder
    const timeUntilEvent = event.start_time.getTime() - Date.now()
    const minutesUntil = Math.round(timeUntilEvent / 60000)

    let title = event.title
    let body = ''

    if (minutesUntil === 0) {
      body = 'Starting now!'
    } else if (minutesUntil < 60) {
      body = `Starting in ${minutesUntil} minute${minutesUntil > 1 ? 's' : ''}`
    } else {
      const hoursUntil = Math.floor(minutesUntil / 60)
      body = `Starting in ${hoursUntil} hour${hoursUntil > 1 ? 's' : ''}`
    }

    if (event.location) {
      body += ` at ${event.location}`
    }

    const notification = new NotificationApi(title, {
      body,
      icon: '/favicon.ico',
      tag: reminder.calendar_event_id,
      requireInteraction: true,
    })

    // Click on notification to open event
    notification.onclick = () => {
      ;(globalThis as typeof globalThis & { focus?: () => void }).focus?.()
      notification.close()
      // TODO: Open event detail dialog
    }

    console.log(`[ReminderService] Sent reminder for "${event.title}"`)
  }

  /**
   * Mark reminder as sent
   */
  async markAsSent(reminderId: string): Promise<void> {
    await this.db
      .updateTable('calendar_event_reminders')
      .set({
        status: 'sent',
        sent_at: new Date(),
      })
      .where('id', '=', reminderId)
      .execute()
  }

  /**
   * Check and send pending reminders
   */
  async checkReminders(userId: string): Promise<number> {
    const upcoming = await this.getUpcomingReminders(userId, 60)

    let sentCount = 0

    for (const reminder of upcoming) {
      const { event, minutes_before } = reminder
      const reminderTime = new Date(event.start_time.getTime() - minutes_before * 60 * 1000)
      const now = new Date()

      // Send if reminder time has passed
      if (reminderTime <= now) {
        // A dismissal and delivery compete for the same pending row. Do not send
        // a notification selected earlier if the owner dismissed it meanwhile.
        const sent = await this.db.transaction().execute(async trx => {
          const pending = await trx.selectFrom('calendar_event_reminders').select('id')
            .where('id', '=', reminder.id).where('tenant_id', '=', reminder.tenant_id)
            .where('user_id', '=', userId).where('status', '=', 'pending').where('sent_at', 'is', null)
            .forUpdate().executeTakeFirst()
          if (!pending || this.notificationPermission !== 'granted' || !browserNotificationApi()) return false
          this.sendNotification(reminder)
          await trx.updateTable('calendar_event_reminders').set({ status: 'sent', sent_at: new Date() })
            .where('id', '=', pending.id).where('tenant_id', '=', reminder.tenant_id).where('user_id','=',userId).execute()
          return true
        })
        if (sent) sentCount++
      }
    }

    return sentCount
  }

  /**
   * Start automatic reminder checking
   */
  startReminderChecker(userId: string, checkIntervalMinutes: number = 5): void {
    if (this.checkInterval) {
      console.warn('[ReminderService] Reminder checker already running')
      return
    }

    console.log(
      `[ReminderService] Starting reminder checker (every ${checkIntervalMinutes} minutes)`
    )

    this.checkInterval = setInterval(
      async () => {
        try {
          const sent = await this.checkReminders(userId)
          if (sent > 0) {
            console.log(`[ReminderService] Sent ${sent} reminder(s)`)
          }
        } catch (error) {
          console.error('[ReminderService] Error checking reminders:', error)
        }
      },
      checkIntervalMinutes * 60 * 1000
    )

    // Initial check
    this.checkReminders(userId)
  }

  /**
   * Stop reminder checker
   */
  stopReminderChecker(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval)
      this.checkInterval = null
      console.log('[ReminderService] Stopped reminder checker')
    }
  }

  /**
   * Create reminder for an event
   */
  async createReminder(
    calendarEventId: string,
    tenantId: string,
    userId: string,
    minutesBefore: number
  ): Promise<Reminder> {
    return this.db.transaction().execute(async tx => {
      await materializeCalendarOccurrence(tx, { tenantId, userId }, calendarEventId)
      const reminder = await tx
        .insertInto('calendar_event_reminders')
        .values({
          id: crypto.randomUUID(),
          calendar_event_id: calendarEventId,
          tenant_id: tenantId,
          user_id: userId,
          minutes_before: minutesBefore,
          status: 'pending',
          created_at: new Date(),
        })
        .returning([
          'id',
          'calendar_event_id',
          'tenant_id',
          'user_id',
          'minutes_before',
          'sent_at',
          'status',
        ])
        .executeTakeFirst()

      // Fetch event details
      const event = await tx
        .selectFrom('calendar_event')
        .select(['id', 'title', 'description', 'start_time', 'end_time', 'location'])
        .where('id', '=', calendarEventId)
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .executeTakeFirst()

      if (!reminder) throw new Error('Failed to create calendar event reminder')
      return { ...reminder, event: reminderEvent(event) }
    })
  }

  /**
   * Delete reminder
   */
  async deleteReminder(reminderId: string): Promise<void> {
    await this.db.deleteFrom('calendar_event_reminders').where('id', '=', reminderId).execute()
  }

  /**
   * Get all reminders for an event
   */
  async getEventReminders(calendarEventId: string): Promise<Reminder[]> {
    const reminders = await this.db
      .selectFrom('calendar_event_reminders')
      .selectAll()
      .where('calendar_event_id', '=', calendarEventId)
      .execute()

    // Fetch event details
    const event = await this.db
      .selectFrom('calendar_event')
      .select(['id', 'title', 'description', 'start_time', 'end_time', 'location'])
      .where('id', '=', calendarEventId)
      .executeTakeFirst()

    const normalizedEvent = reminderEvent(event)
    return reminders.map((r: any) => ({ ...r, event: normalizedEvent }))
  }
}

export const reminderService = new ReminderService()
