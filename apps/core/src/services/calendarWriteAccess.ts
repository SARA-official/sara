import { sql } from 'kysely'
import { calendarActiveSql } from './CalendarOwnerSettings'

/** Generic calendar edits. Participant operations require a fresh event-specific check. */
export function calendarWritableSql(container = 'ec', account = 'ia') {
  const c = sql.ref(container)
  const a = sql.ref(account)
  return sql<boolean>`coalesce(
    ${c}.sync_state <> 'tombstoned' and ${c}.deleted_at is null and ${calendarActiveSql(container)}
    and (${c}.source_provider = 'sara' or (
      ${a}.tenant_id = ${c}.tenant_id and ${a}.user_id = ${c}.user_id
      and ${a}.provider::text = ${c}.source_provider::text and ${a}.status = 'active' and ${a}.deleted_at is null
      and ${a}.enabled_products->'calendar' = 'true'::jsonb
      and (select case ${c}.source_provider
        when 'google' then ${c}.attributes->>'accessRole' in ('owner', 'writer')
          and (grant_row.scopes && array['https://www.googleapis.com/auth/calendar','https://www.googleapis.com/auth/calendar.events']
            or (${c}.attributes->>'accessRole' = 'owner' and 'https://www.googleapis.com/auth/calendar.events.owned' = any(grant_row.scopes)))
        when 'microsoft' then ${c}.attributes->'canEdit' = 'true'::jsonb and exists (
          select 1 from unnest(grant_row.scopes) scope_name
          where lower(regexp_replace(scope_name, '^https://graph.microsoft.com/', '', 'i'))
            in ('calendars.readwrite', 'calendars.readwrite.shared'))
        else false end from public.integration_secret grant_row
        where grant_row.integration_account_id = ${a}.id and grant_row.secret_kind = 'oauth2'
        order by grant_row.updated_at desc limit 1)
    )), false)`
}
