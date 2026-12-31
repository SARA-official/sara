import { calendarOccurrenceRows } from './calendarOccurrenceRows'
import type { TodayCalendarEventSource, TodayCalendarOwnResponseStatus } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { readInDatabaseTransaction } from '../config/database-query-access'
import { getEvidenceResearchStatementTimeoutMs } from '../config/searchTimeouts'
import { effectiveCalendarSettings } from './CalendarOwnerSettings'
import { ownIdentityService } from './OwnIdentityService'

export interface CalendarEventContext {
  source: TodayCalendarEventSource
  own_response_status: TodayCalendarOwnResponseStatus | null
  own_response_changed_at: string | null
  display?: Record<string,unknown>
}

const responseOrder: readonly TodayCalendarOwnResponseStatus[] = ['accepted', 'tentative', 'needsAction', 'declined', 'unknown']

/** A null response is reserved for a verified absence of self-attendee rows. */
export function strongestCalendarOwnResponse(
  statuses: readonly (TodayCalendarOwnResponseStatus | null | undefined)[],
): TodayCalendarOwnResponseStatus | null {
  return responseOrder.find(status => statuses.includes(status)) ?? null
}

export function calendarOwnResponse(
  attendees: readonly { is_self?: boolean; response_status?: string | null; email?: string | null }[],
  ownAddresses: readonly string[] = [],
): TodayCalendarOwnResponseStatus | null {
  // Exact owner addresses are authority; provider is_self may identify a group calendar.
  const addresses = new Set(ownAddresses.map(address => address.trim().toLowerCase())
    .filter(address=>!address.endsWith('@group.calendar.google.com')))
  const self = attendees.filter(attendee => addresses.has(attendee.email?.trim().toLowerCase() ?? ''))
  if (!self.length) return null
  return strongestCalendarOwnResponse(self.map(attendee => {
    const status = attendee.response_status === 'needs_action' ? 'needsAction' : attendee.response_status
    return responseOrder.includes(status as TodayCalendarOwnResponseStatus)
      ? status as TodayCalendarOwnResponseStatus : 'unknown'
  }))
}

export function unknownCalendarEventContext(source: Partial<TodayCalendarEventSource> = {}): CalendarEventContext {
  return { source: { provider: null, account_id: null, account_label: null, account_email: null,
    calendar_id: null, calendar_name: null, provider_calendar_id: null, ...source }, own_response_status: 'unknown', own_response_changed_at: null }
}

type ContextRow = {
  id: string; source_provider: string | null; source_account_id: string | null
  calendar_container_id: string | null; account_label: string | null; account_email: string | null
  calendar_name: string | null; calendar_owner_settings: unknown; provider_calendar_id: string | null
  display:Record<string,unknown>
  self_responses: Array<{response_status:string|null;changed_at:string|null}>
  copy_responses?: Array<{response_status:string|null;changed_at:string|null}>
}

/**
 * Stored metadata only, for the caller's already-selected event identities; no event selection or sync.
 * The own addresses have their own connection. A caller inside a transaction asks for them before it opens
 * the transaction and hands them over.
 */
export async function readCalendarEventContexts(
  db: Kysely<Database>, scope: { tenantId: string; userId: string }, eventIds: readonly string[],
  own?: Promise<ReadonlySet<string>>,
): Promise<Map<string, CalendarEventContext>> {
  const ids = [...new Set(eventIds)]
  if (!ids.length) return new Map()
  const ownAddresses = own ? [...await own] : [...await ownIdentityService.getAddressRoles(scope.tenantId, scope.userId)]
    .filter(([, role]) => role === 'own').map(([address]) => address.trim().toLowerCase())
  return readInDatabaseTransaction(db, async (trx, owned) => {
    if (owned) await sql`SELECT set_config('statement_timeout', ${String(Math.min(getEvidenceResearchStatementTimeoutMs(), 30_000))}, true)`.execute(trx)
    const result = await sql<ContextRow>`
      SELECT jsonb_build_object('title',context_event.title,'start_at',context_event.start_time,'end_at',context_event.end_time,
          'location',context_event.location,'source_updated_at',context_event.source_last_modified_at) AS display,
        context_event.id, context_event.source_provider, context_event.source_account_id,
        context_event.calendar_container_id, account.account_label, account.account_email,
        container.name AS calendar_name, container.owner_settings AS calendar_owner_settings,
        container.source_container_id AS provider_calendar_id,
        CASE WHEN context_event.source_provider='google' THEN COALESCE((
          SELECT jsonb_agg(jsonb_build_object('response_status',copy_attendee.response_status,
            'changed_at',copy_clock.response_changed_at) ORDER BY copy_attendee.id)
          FROM calendar_attendee copy_attendee
          LEFT JOIN calendar_attendee_response_clock copy_clock ON copy_clock.calendar_event_id=copy_attendee.calendar_event_id
            AND copy_clock.email_norm=lower(trim(copy_attendee.email))
            AND copy_clock.response_status IS NOT DISTINCT FROM copy_attendee.response_status
          WHERE copy_attendee.calendar_event_id=context_event.id AND copy_attendee.is_self=true
            AND lower(trim(copy_attendee.email))=lower(trim(container.source_container_id))
        ),'[]'::jsonb)
        WHEN context_event.source_provider='microsoft' AND container.id IS NOT NULL THEN
          jsonb_build_array(jsonb_build_object('response_status',context_event.raw#>>'{responseStatus,response}',
            'changed_at',context_event.raw#>>'{responseStatus,time}'))
        ELSE '[]'::jsonb END AS copy_responses,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('response_status',attendee.response_status,
            'changed_at',clock.response_changed_at) ORDER BY attendee.id)
          FROM calendar_attendee attendee
          LEFT JOIN calendar_attendee_response_clock clock ON clock.calendar_event_id=attendee.calendar_event_id
            AND clock.email_norm=lower(trim(attendee.email))
            AND clock.response_status IS NOT DISTINCT FROM attendee.response_status
          WHERE attendee.calendar_event_id = context_event.id
            AND lower(trim(attendee.email)) NOT LIKE '%@group.calendar.google.com'
            AND (lower(trim(attendee.email))=lower(trim(account.account_email)) OR (
              lower(trim(attendee.email)) = ANY(${ownAddresses}::text[])
              AND NOT EXISTS (SELECT 1 FROM calendar_attendee account_attendee
                WHERE account_attendee.calendar_event_id=context_event.id
                  AND lower(trim(account_attendee.email))=lower(trim(account.account_email)))
            ))), '[]'::jsonb) AS self_responses
      FROM ${calendarOccurrenceRows(scope,{ids})} context_event
      LEFT JOIN integration_account account ON account.id = context_event.source_account_id
        AND account.tenant_id = context_event.tenant_id
        AND (account.user_id = context_event.user_id OR (account.scope_type = 'tenant' AND account.user_id IS NULL))
      LEFT JOIN external_container container ON container.id = context_event.calendar_container_id
        AND container.tenant_id = context_event.tenant_id AND container.user_id = context_event.user_id
        AND container.source_account_id = context_event.source_account_id
        AND container.product = 'calendar' AND container.container_type = 'calendar'
      WHERE context_event.tenant_id = ${scope.tenantId}::uuid AND context_event.user_id = ${scope.userId}::uuid
        AND context_event.id = ANY(${ids}::uuid[])
      ORDER BY context_event.id
    `.execute(trx)
    return new Map<string, CalendarEventContext>(result.rows.map((row): [string, CalendarEventContext] => {
      const normalizeResponse=(value:string|null):TodayCalendarOwnResponseStatus => {
        const normalized=value==='needs_action'||value==='notResponded'?'needsAction'
          :value==='tentativelyAccepted'?'tentative':value==='organizer'?'accepted':value
        return responseOrder.includes(normalized as TodayCalendarOwnResponseStatus)
          ? normalized as TodayCalendarOwnResponseStatus:'unknown'
      }
      const own=Array.isArray(row.self_responses)?row.self_responses:[]
      const copy=Array.isArray(row.copy_responses)?row.copy_responses:[]
      // An actual owner answer wins. Otherwise only THIS calendar copy's response can stand in.
      // Its own response clock travels with it; provider modification is never a decline clock.
      const responses=own.some(response=>['accepted','tentative','declined'].includes(normalizeResponse(response.response_status)))
        ? own:copy.some(response=>normalizeResponse(response.response_status)!=='unknown')?copy:own
      const status=strongestCalendarOwnResponse(responses.map(response=>normalizeResponse(response.response_status)))
      const changed=responses.filter(response=>normalizeResponse(response.response_status)===status)
        .map(response=>response.changed_at).filter((value):value is string=>!!value&&Number.isFinite(Date.parse(value)))
        .sort((a,b)=>Date.parse(b)-Date.parse(a))[0]??null
      return [row.id, {
      source: { provider: row.source_provider, account_id: row.source_account_id,
        account_label: row.account_label, account_email: row.account_email,
        calendar_id: row.calendar_container_id,
        calendar_name: row.calendar_name === null ? null : effectiveCalendarSettings({
          name: row.calendar_name, owner_settings: row.calendar_owner_settings ?? {},
        }).display_name,
        provider_calendar_id: row.provider_calendar_id },
      own_response_status: status, own_response_changed_at: changed,display:row.display,
    }]
    }))
  }, 'read committed')
}
