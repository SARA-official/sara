import { calendarEventActiveSql } from '../CalendarOwnerSettings'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { TenantAccessService } from '../TenantAccessService'
import { NotificationService } from '../NotificationService'
import { EmailRetrievalGatewayService, MAX_PARTICIPANT_SELECTORS, ProcessingEmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import type { EmailSenderRecencyInput, EmailParticipantRecencyResult } from '../retrieval/EmailRetrievalGatewayService'
import { BriefingSettingsService } from './BriefingSettingsService'
import { withInheritedAllDay } from '../calendarAllDayInheritance'
import { briefingPrepText } from './BriefingPrepTexts'
import type { NotificationOrigin } from '../NotificationService'
import type { LagebildScope } from './types'

export interface BriefingPrepJob extends LagebildScope {
  eventId: string
  startAt: string
}

export async function latestMailAcrossGroups(
  input: EmailSenderRecencyInput,
  participantRecency: (input: EmailSenderRecencyInput) => Promise<EmailParticipantRecencyResult>,
): Promise<Pick<EmailParticipantRecencyResult, 'messages'> & {coverage: {negative_claims_allowed: boolean}}> {
  let latest: EmailParticipantRecencyResult['messages'][number] | undefined
  let complete = true
  for (let i = 0; i < input.participants.length; i += MAX_PARTICIPANT_SELECTORS) {
    const result = await participantRecency({...input, participants: input.participants.slice(i, i + MAX_PARTICIPANT_SELECTORS)})
    complete = complete && result.coverage.negative_claims_allowed
    const candidate = result.messages[0]
    if (candidate && (!latest || (candidate.effective_at ?? '') > (latest.effective_at ?? ''))) latest = candidate
  }
  return {messages: latest ? [latest] : [], coverage: {negative_claims_allowed: complete}}
}

/** The minute dispatcher discovers only IDs; mail reads run in its existing durable queue. */
export class BriefingPrepService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async due(tenants: readonly string[], now = new Date()): Promise<BriefingPrepJob[]> {
    const rows = await sql<{tenant_id: string; user_id: string; id: string; start_time: Date}>`
      WITH scoped AS (
        SELECT e.*, p.additional_preferences->'briefing'->(e.tenant_id::text) AS config
        FROM public.calendar_event e
        LEFT JOIN public.user_preferences p ON p.user_id=e.user_id
        WHERE (${tenants.length === 0} OR e.tenant_id::text=ANY(${[...tenants]}::text[]))
          AND ${calendarEventActiveSql('e')}
          AND e.deleted_at IS NULL AND e.status<>'cancelled' AND NOT e.is_cancelled_instance
          AND NOT e.is_all_day AND e.visibility NOT IN ('private','confidential')
          AND e.start_time <= ${new Date(now.getTime()+61*60000)}
          AND EXISTS (SELECT 1 FROM public.calendar_attendee a WHERE a.calendar_event_id=e.id AND a.is_self=false)
          AND NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=e.tenant_id
            AND r.object_type='calendar_event' AND r.object_id=e.id AND (r.no_ai_usage OR r.deleted_at IS NOT NULL))
      ), due AS (
        SELECT *, CASE WHEN jsonb_typeof(config->'prep_lead_minutes')='number'
          AND (config->>'prep_lead_minutes')::numeric BETWEEN 5 AND 60
          THEN (config->>'prep_lead_minutes')::numeric ELSE 15 END AS lead_minutes FROM scoped
      )
      SELECT tenant_id,user_id,id,start_time FROM due
      WHERE config->'sections'->>'prep' IS DISTINCT FROM 'false'
        AND config->'sections'->>'calendar' IS DISTINCT FROM 'false'
        AND (config->'sources'->'calendars' IS NULL OR config->'sources'->'calendars'='null'::jsonb
          OR config->'sources'->'calendars' ? calendar_container_id::text)
        AND start_time > ${now}::timestamptz
        AND start_time <= ${now}::timestamptz + (lead_minutes+1)*interval '1 minute'
        AND NOT EXISTS (SELECT 1 FROM public.user_notification n WHERE n.tenant_id=due.tenant_id
          AND n.user_id=due.user_id AND n.type='calendar.prep'
          AND n.entity_id=due.id AND n.metadata->>'start_at'=to_char(due.start_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      ORDER BY start_time,id`.execute(this.db)
    return rows.rows.map(row => ({tenantId: row.tenant_id, userId: row.user_id,
      eventId: row.id, startAt: new Date(row.start_time).toISOString()}))
  }

  async prepare(job: BriefingPrepJob, origin?: NotificationOrigin): Promise<{sent: boolean}> {
    if (origin === 'acceptance' || origin === 'lane_test') return {sent:false}
    const access = await new TenantAccessService({db: this.db}).resolveTenantContextFresh({
      requestedTenantId: job.tenantId, userId: job.userId,
    })
    if (!access.memberships.some(member => member.tenant_id === job.tenantId))
      throw new Error('BRIEFING_PREP_MEMBERSHIP_REVOKED')
    return runWithDatabaseTenantContext({...job, tenantRole: access.tenantRole, isPlatformAdmin: false}, async () => {
      const settings = await new BriefingSettingsService(this.db).load(job)
      if (!settings.sections.prep || !settings.sections.calendar) return {sent: false}
      const eligible = async (db: Kysely<Database>, lock = false) => {
        let query = db.selectFrom('calendar_event').selectAll()
          .select(sql<boolean | null>`(SELECT master.is_all_day FROM public.calendar_event master
            WHERE master.tenant_id=${job.tenantId}::uuid AND master.user_id=${job.userId}::uuid
              AND master.source_provider=calendar_event.source_provider
              AND master.source_account_id=calendar_event.source_account_id
              AND master.source_object_id=calendar_event.series_master_source_object_id
              AND master.deleted_at IS NULL LIMIT 1)`.as('series_master_is_all_day'))
          .where('tenant_id', '=', job.tenantId).where('user_id', '=', job.userId)
          .where('id', '=', job.eventId).where('start_time', '=', new Date(job.startAt))
          .where(calendarEventActiveSql('calendar_event'))
          .where('deleted_at', 'is', null).where('status', '!=', 'cancelled')
          .where('is_cancelled_instance', '=', false).where('is_all_day', '=', false)
          .where('visibility', 'not in', ['private', 'confidential'])
          .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=${job.tenantId}::uuid
            AND r.object_type='calendar_event' AND r.object_id=${job.eventId}::uuid AND (r.no_ai_usage OR r.deleted_at IS NOT NULL))`)
        if (lock) query = query.forShare()
        const row = await query.executeTakeFirst()
        const event = row ? withInheritedAllDay(row) : null
        if (!event || event.is_all_day || !event.start_time || (settings.sources.calendars !== null &&
          (!event.calendar_container_id || !settings.sources.calendars.includes(event.calendar_container_id)))) return null
        const remaining = event.start_time.getTime()-Date.now()
        if (remaining <= 0 || remaining > (settings.prep_lead_minutes+1)*60000) return null
        const attendees = await db.selectFrom('calendar_attendee').select(['name', 'email'])
          .where('calendar_event_id', '=', event.id).where('is_self', '=', false).orderBy('id').execute()
        return attendees.length ? {event, attendees, remaining} : null
      }
      const candidate = await eligible(this.db)
      if (!candidate) return {sent: false}
      const participants = [...new Set(candidate.attendees.map(person => person.email?.trim().toLowerCase())
        .filter((value): value is string => typeof value === 'string' && value.length > 0))]
      const now = new Date()
      // A selection of zero mailboxes must not turn into the reader's default of all mailboxes.
      const mail = participants.length && settings.sources.mailboxes?.length !== 0
        ? await latestMailAcrossGroups({
          tenantId: job.tenantId, userId: job.userId,
          participants: participants.map(email => ({email, role: 'any' as const})),
          dateRange: {from: new Date(now.getTime()-30*86400000).toISOString(), to: now.toISOString()},
          sourceAccountIds: settings.sources.mailboxes ?? undefined, count: 1, direction: 'all', orderBy: 'newest_first',
        }, input => new ProcessingEmailRetrievalGatewayService(this.db).participantRecency(input)) : null
      const latest = mail?.messages[0]
      const preference = await this.db.selectFrom('user_preferences').select(['additional_preferences', 'ui_locale'])
        .where('user_id', '=', job.userId).executeTakeFirst()
      const zone = preference?.additional_preferences?.locale?.time_zone ?? 'Europe/Vienna'
      const locale = preference?.ui_locale || 'en'
      const names = candidate.attendees.map(person => person.name?.trim() || briefingPrepText('unnamedParticipant', locale))
      const participantText = names.slice(0,3).join(', ') + (names.length > 3 ? ` +${names.length-3}` : '')
      const mailText = latest ? briefingPrepText('latestMail', locale, {subject:latest.subject,
        date:latest.effective_at ? new Intl.DateTimeFormat(locale, {day:'2-digit',month:'2-digit',timeZone:zone})
          .format(new Date(latest.effective_at)) : briefingPrepText('unknownDate', locale),
        sender:latest.from_name || latest.from_email_norm || briefingPrepText('unknownSender', locale)})
        : briefingPrepText(settings.sources.mailboxes?.length === 0 ? 'noMailbox' : !participants.length ? 'noAddress'
          : mail && !mail.coverage.negative_claims_allowed ? 'incompleteMail' : 'noMail', locale)
      const points = Array.isArray(candidate.event.ai_action_items) ? candidate.event.ai_action_items
        .flatMap((value: unknown) => {
          if (typeof value === 'string') return value.trim() ? [value] : []
          if (!value || typeof value !== 'object') return []
          const item = value as {text?: unknown; title?: unknown; completed?: boolean; status?: string}
          if (item.completed || item.status === 'done' || item.status === 'completed') return []
          const text = item.text ?? item.title
          return typeof text === 'string' && text.trim() ? [text] : []
        }) : []
      const openText = points.length ? briefingPrepText('openPoints', locale, {points:points.slice(0,2).join('; '),
        more:points.length>2 ? briefingPrepText('morePoints', locale, {count:points.length-2}) : ''}) : ''
      // No connection is held while reading mail. Recheck authoritative event/settings immediately before delivery.
      return this.db.transaction().execute(async trx => {
        const freshSettings = await new BriefingSettingsService(trx).load(job)
        if (JSON.stringify(freshSettings) !== JSON.stringify(settings)) return {sent:false}
        const current = await eligible(trx, true)
        if (!current || current.event.updated_at.getTime() !== candidate.event.updated_at.getTime() ||
          JSON.stringify(current.attendees) !== JSON.stringify(candidate.attendees)) return {sent:false}
        await new NotificationService(trx).notifyCalendarPrep({tenantId:job.tenantId, userId:job.userId,
          eventId:job.eventId, startAt:job.startAt,
          title:briefingPrepText('title', locale, {minutes:Math.max(1, Math.round(current.remaining/60000)),
            title:candidate.event.title || briefingPrepText('appointment', locale)}),
          body:[briefingPrepText('participants', locale, {names:participantText}), mailText, openText].filter(Boolean).join(' '),
          sourceRefs:[`calendar_event:${job.eventId}`,...(latest ? [latest.ref] : [])],
          leadMinutes:settings.prep_lead_minutes,
          origin,
        })
        return {sent:true}
      })
    })
  }
}
