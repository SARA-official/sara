import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { privateCalendarEvent } from './privateCalendarEvents'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import { activeContactPredicate } from '../../services/contacts/read/selection/predicate'
import { extractContactContactAddresses } from '../../services/retrieval/EmailRetrievalGatewayService'
import { calendarEventActiveSql } from '../../services/CalendarOwnerSettings'
import { emailMessageCorrespondencePredicate, emailMessageKindSql, emailMessageOwnedReplySenderPredicate } from '../../services/MailIdentityService'
import { mailboxReadAccountPredicate } from '../../services/MailboxReadAccess'

type Scope = { tenantId: string; userId: string }

/** What the address book of the workspace says about addresses. A calendar often knows the address only. */
export type KnownPeople = Map<string, { names: string[]; companies: string[] }>

/** One statement for any number of addresses, with the rules of the contact reader. The contact of the user himself is
 * left out, and so is a company he belongs to: neither says anything about another person. */
export async function readKnownPeople(db: Kysely<Database>, scope: Scope, addresses: readonly string[]): Promise<KnownPeople> {
  const people: KnownPeople = new Map()
  if (!addresses.length) return people
  const { rows } = await sql<{ contacts: unknown; name: string; companies: string[]; own: string[] }>`
    WITH own AS MATERIALIZED (
      SELECT DISTINCT lower(ia.account_email) AS address FROM public.integration_account ia
      WHERE ia.tenant_id = ${scope.tenantId}::uuid AND ia.user_id = ${scope.userId}::uuid AND ia.account_email LIKE '%@%'
    ), pattern AS MATERIALIZED (
      SELECT array_agg('%' || replace(replace(address, '\\', '\\\\'), '_', '\\_') || '%') AS list
      FROM (SELECT unnest(${[...addresses]}::text[]) AS address UNION SELECT own.address FROM own) wanted
    )
    SELECT p.contacts, btrim(concat_ws(' ', p.first_name, p.last_name)) AS name, ARRAY(SELECT own.address FROM own) AS own,
      ARRAY(SELECT c.name FROM public.contact_company cc JOIN public.company c ON c.id = cc.company_id AND c.tenant_id = cc.tenant_id AND c.deleted_at IS NULL
        WHERE cc.contact_id = p.id AND cc.tenant_id = p.tenant_id AND cc.is_current AND NOT EXISTS (SELECT 1 FROM public.object_ref policy
          WHERE policy.tenant_id = c.tenant_id AND policy.object_type = 'company' AND policy.object_id = c.id
            AND (policy.no_ai_usage = TRUE OR policy.deleted_at IS NOT NULL)) ORDER BY c.name) AS companies
    FROM public.contact p WHERE p.tenant_id = ${scope.tenantId}::uuid AND lower(p.contacts::text) LIKE ANY((SELECT pattern.list FROM pattern)::text[])
      AND ${activeContactPredicate('p')} AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id' })}
      AND NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id = p.tenant_id AND policy.object_type IN ('contact', 'person') AND policy.object_id = p.id
        AND (policy.no_ai_usage = TRUE OR policy.deleted_at IS NOT NULL OR policy.visibility_scope IN ('restricted', 'audit_only')))
    ORDER BY p.id`.execute(db)
  const found = rows.map(row => ({ ...row, addresses: extractContactContactAddresses(row.contacts, true) }))
  const mine = new Set(found.filter(row => row.addresses.some(address => row.own.includes(address))).flatMap(row => row.companies))
  for (const address of addresses) {
    const entries = found.filter(row => row.addresses.includes(address) && !row.addresses.some(own => row.own.includes(own)))
    if (entries.length) people.set(address, { names: [...new Set(entries.map(row => row.name).filter(Boolean))],
      companies: [...new Set(entries.flatMap(row => row.companies))].filter(name => !mine.has(name)) })
  }
  return people
}

export type LastContact = { by: 'mail' | 'appointment'; ref: string; title: string | null; at: string }

/** The last mail the user wrote to one of these addresses, or the end of the last appointment that took place with
 * them in his own calendars, whichever is later. `mail` is false where this read may not see any. */
export async function readLastContact(db: Kysely<Database>, scope: Scope, addresses: readonly string[], mail: boolean): Promise<LastContact | undefined> {
  const { tenantId, userId } = scope
  const free = (alias: string, type: string) => sql`NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id = ${tenantId}::uuid
    AND policy.object_type = ${sql.lit(type)} AND policy.object_id = ${sql.ref(alias + '.id')} AND (policy.no_ai_usage = TRUE OR policy.deleted_at IS NOT NULL))`
  // The index over the recipients is only searched with the finished list, never with an address from a join.
  const recipients = sql`ARRAY(SELECT jsonb_build_array(address) FROM unnest(${[...addresses]}::text[]) AS given(address))`
  const { rows } = await sql<{ kind: LastContact['by']; id: string; title: string | null; at: Date }>`
    WITH received AS MATERIALIZED (
      SELECT em.id FROM public.email_message em WHERE ${mail}::boolean AND em.tenant_id = ${tenantId}::uuid AND em.deleted_at IS NULL
        AND (em.to_emails_norm @> ANY(${recipients}) OR em.cc_emails_norm @> ANY(${recipients}))
    ), account AS MATERIALIZED (
      SELECT ia.id, ia.tenant_id, ia.user_id, ia.status, ia.capabilities FROM public.integration_account ia
      WHERE ia.tenant_id = ${tenantId}::uuid AND ${mailboxReadAccountPredicate('ia', userId)}
    ), sent AS (
      -- The same moment as in the mail lists, so that this mail is not new against itself.
      SELECT 'mail' AS kind, em.id, em.subject AS title, coalesce(em.received_at, em.sent_at, em.ingested_at) AS at
      FROM public.email_message em JOIN account ON account.id = em.source_account_id AND account.user_id = em.user_id
      WHERE em.id = ANY(ARRAY(SELECT received.id FROM received)) AND em.tenant_id = ${tenantId}::uuid AND em.user_id = ${userId}::uuid
        AND ${emailMessageKindSql('em')} = 'sent' AND ${emailMessageOwnedReplySenderPredicate('em')}
        AND ${emailMessageCorrespondencePredicate('em', { boundActiveAccountAlias: 'account' })} AND ${free('em', 'email_message')}
      ORDER BY at DESC, em.id LIMIT 1
    ), met AS (
      SELECT 'appointment' AS kind, ce.id, ce.title, ce.end_time AS at FROM public.calendar_event ce
      WHERE ce.tenant_id = ${tenantId}::uuid AND ce.user_id = ${userId}::uuid
        AND ce.id = ANY(ARRAY(SELECT ca.calendar_event_id FROM public.calendar_attendee ca WHERE ca.email_norm = ANY(${[...addresses]}::text[])))
        AND ce.deleted_at IS NULL AND ce.status <> 'cancelled' AND NOT ${privateCalendarEvent('ce')} AND NOT ce.is_all_day AND ce.end_time <= now() AND ${calendarEventActiveSql('ce')} AND ${free('ce', 'calendar_event')}
      ORDER BY ce.end_time DESC, ce.id LIMIT 1
    )
    SELECT * FROM (SELECT * FROM sent UNION ALL SELECT * FROM met) contact ORDER BY at DESC LIMIT 1`.execute(db)
  const [last] = rows
  return last && { by: last.kind, ref: (last.kind === 'mail' ? 'email_message:' : 'calendar_event:') + last.id, title: last.title, at: new Date(last.at).toISOString() }
}
