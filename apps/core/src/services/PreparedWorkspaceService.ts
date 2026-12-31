import { calendarEventActiveSql } from './CalendarOwnerSettings'
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'

export interface PreparedWorkspaceInput {
  tenant_id: string
  user_id: string
  limit?: number
}

export interface PreparedBriefInput extends PreparedWorkspaceInput {
  domains?: Array<'emails' | 'schedules'>
}

export class PreparedWorkspaceService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async getLatestPreparedEmails(input: PreparedWorkspaceInput) {
    const limit = Math.max(1, Math.min(50, input.limit ?? 5))

    return this.db
      .selectFrom('prepared_email_brief')
      .selectAll()
      .where('tenant_id', '=', input.tenant_id)
      .where('user_id', '=', input.user_id)
      .orderBy('received_at', 'desc')
      .orderBy('updated_at', 'desc')
      .limit(limit)
      .execute()
  }

  async getLatestPreparedSchedules(input: PreparedWorkspaceInput) {
    const limit = Math.max(1, Math.min(50, input.limit ?? 5))

    return this.db
      .selectFrom('prepared_schedule_brief as brief')
      .selectAll('brief')
      .where('brief.tenant_id', '=', input.tenant_id)
      .where('brief.user_id', '=', input.user_id)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('calendar_event as event')
            .select('event.id')
            .whereRef('event.id', '=', 'brief.calendar_event_id')
            .whereRef('event.tenant_id', '=', 'brief.tenant_id')
            .whereRef('event.user_id', '=', 'brief.user_id')
            .where('event.deleted_at', 'is', null)
            .where('event.sync_state', '=', 'active')
            .where(calendarEventActiveSql('event'))
        )
      )
      .orderBy('brief.start_at', 'asc')
      .orderBy('brief.updated_at', 'desc')
      .limit(limit)
      .execute()
  }

  async getLatestPreparedBrief(input: PreparedBriefInput) {
    const domains = input.domains?.length ? input.domains : (['emails', 'schedules'] as const)

    const [emails, schedules] = await Promise.all([
      domains.includes('emails') ? this.getLatestPreparedEmails(input) : Promise.resolve([]),
      domains.includes('schedules') ? this.getLatestPreparedSchedules(input) : Promise.resolve([]),
    ])

    return {
      domains,
      emails,
      schedules,
      counts: {
        emails: emails.length,
        schedules: schedules.length,
      },
      timestamps: {
        latest_email_received_at: emails[0]?.received_at ?? null,
        next_schedule_start_at: schedules[0]?.start_at ?? null,
      },
    }
  }
}

export const preparedWorkspaceService = new PreparedWorkspaceService()
