import { sql, type Kysely, type RawBuilder, type SqlBool } from 'kysely'
import type { Database } from '../config/database'
import { calendarEventActiveSql } from './CalendarOwnerSettings'
import { calendarOccurrenceVisibleSql } from './calendarOccurrenceRows'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { connectorContactAiVisibilityPredicate } from '../connectors/ConnectorSourceAuthorization'

/**
 * Mail content never belongs in tenant-wide knowledge (issue 1298).
 *
 * `ai_knowledge_record` is tenant-scoped: it has no owner column and its RLS is tenant-only, so
 * every record is readable by every member of the tenant. Mail, by contrast, is owned by the
 * mailbox's user. A record generated from a message body, a thread, a mail attachment's extracted
 * text, or the subjects and snippets of a contact's correspondence therefore publishes one user's
 * mail to the whole tenant.
 *
 * Two halves, one vocabulary:
 * - Generation stops producing such records (KnowledgeGenerationService).
 * - Every tenant-wide reader applies `tenantVisibleKnowledgeRecordSql`, so records generated before
 *   the fix are denied at read time. Nothing is deleted or rewritten: denial is a predicate, and the
 *   only write is the existing reversible `is_current`/`invalidated_at` flip on regeneration.
 *
 * Per-viewer rich views computed from the viewer's own mailboxes at read time are a follow-up;
 * nothing here serves mail content to anyone.
 */

/** Record types whose whole payload is a mail message, thread, or mail-derived grouping. */
export const MAIL_KNOWLEDGE_RECORD_TYPES = [
  'email_summary',
  'thread_summary',
  'cohort_summary',
  'workstream_summary',
] as const

/** Knowledge entity types that ARE mail. Generation refuses them; readers deny their records. */
export const MAIL_KNOWLEDGE_ENTITY_TYPES = [
  'email_message',
  'email_thread',
  'communication_cohort',
  'communication_workstream',
] as const

/** `asset_sources.source_parent_type` values that make an asset a mail artefact. */
export const MAIL_ASSET_SOURCE_PARENT_TYPES = [
  'email_message',
  'email_thread',
  'email_attachment',
] as const

/** Contact record types built by `collectContactContextVariant`. */
export const CONTACT_KNOWLEDGE_RECORD_TYPES = ['contact_rollup', 'contact_latest_status'] as const

/**
 * The metadata marker a contact record carries once it is built from mail AGGREGATES only (last
 * contact date, counts, direction mix) and no mail content. A contact record without it predates
 * the fix and may quote subjects, snippets and thread summaries, so readers deny it until it is
 * regenerated.
 */
export const CONTACT_MAIL_CONTENT_SCOPE_METADATA_KEY = 'mail_content_scope'
export const CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY = 'aggregates_only.v1'

export function isMailKnowledgeEntityType(entityType: string): boolean {
  return (MAIL_KNOWLEDGE_ENTITY_TYPES as readonly string[]).includes(entityType)
}

/**
 * The tenant's mail-derived asset ids as text (the type of `ai_knowledge_record.primary_entity_id`).
 * An asset is mail-derived when a mail attachment points at it, or when its DAM source is a mail
 * object. Deleted attachments count: the asset's text came from mail either way. Uncorrelated on
 * purpose, so Postgres evaluates it once per statement as a hashed subplan.
 */
export function mailDerivedAssetIdsSql(tenantId: string): RawBuilder<string> {
  return sql<string>`
    select ea.asset_id::text
    from email_attachment ea
    where ea.tenant_id = ${tenantId}
      and ea.asset_id is not null
    union
    select s.asset_id::text
    from asset_sources s
    inner join assets a on a.id = s.asset_id
    where a.tenant_id = ${tenantId}
      and s.source_parent_type in (${sql.join([...MAIL_ASSET_SOURCE_PARENT_TYPES])})
  `
}

/**
 * Provider shares are synced under the reader's own account. A workspace role
 * does not grant calendar access. Workers use the user stored with the job.
 */
export function knowledgeCalendarEventSql(alias: string, tenantId: string, userId?: string | null) {
  const actor = getDatabaseTenantContext()
  const reader = actor?.tenantId && actor.tenantId !== tenantId ? null : actor?.userId ?? userId ?? null
  const event = sql.ref(alias)
  return sql<boolean>`${event}.tenant_id = ${tenantId}::uuid and ${event}.user_id = ${reader}::uuid
    and ${event}.deleted_at is null and ${calendarEventActiveSql(alias)}
    and ${calendarOccurrenceVisibleSql(alias)}
    and not exists (
      select 1 from object_ref ref
      where ref.tenant_id = ${event}.tenant_id and ref.object_type = 'calendar_event' and ref.object_id = ${event}.id
        and (ref.no_ai_usage or ref.deleted_at is not null
          or (ref.visibility_scope <> 'tenant' and ref.owner_user_id is distinct from ${event}.user_id)))`
}

/** Also check mixed summaries. Older contact recipes stored more event IDs than evidence rows. */
export function knowledgeCalendarSourcesSql(alias: string, tenantId: string, userId?: string | null) {
  const r = sql.ref(alias)
  return sql<boolean>`not exists (
    select 1 from (
      select ${r}.primary_entity_id as event_id where ${r}.primary_entity_type = 'calendar_event'
      union all select l.entity_id from ai_knowledge_link l
        where l.tenant_id = ${r}.tenant_id and l.knowledge_record_id = ${r}.id and l.entity_type = 'calendar_event'
      union all select e.source_entity_id from ai_knowledge_evidence e
        where e.tenant_id = ${r}.tenant_id and e.knowledge_record_id = ${r}.id and e.source_entity_type = 'calendar_event'
      union all select jsonb_array_elements_text(case
        when jsonb_typeof(${r}.metadata_json->'top_calendar_event_ids') = 'array'
        then ${r}.metadata_json->'top_calendar_event_ids' end)
    ) source where not exists (
      select 1 from calendar_event ce
      where ce.id = case when source.event_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then source.event_id::uuid end and ${knowledgeCalendarEventSql('ce', tenantId, userId)}
    )
  )`
}

/**
 * The one read predicate: true when the record at `alias` may be shown to this reader. It denies
 * - records whose calendar sources are not readable by this user;
 * - mail record types (message/thread/cohort/workstream summaries), whatever their primary entity;
 * - any record whose primary entity is a mail message, thread, cohort, or workstream;
 * - any record whose primary entity is a mail-derived asset (the `asset_digest` of an attachment);
 * - contact rollups (`contact_rollup`, `contact_latest_status` on a `contact`) that do not carry
 *   the aggregates-only marker, i.e. every one generated before the fix; and
 * - any Contact-backed record while one of its linked generic sources is no longer eligible for
 *   AI use, including older knowledge records whose Contact cache has no source-provider marker.
 *
 * Callers put it in the WHERE clause, before ORDER BY/LIMIT, so a denied record neither appears nor
 * displaces an allowed one, and no caller-supplied filter (record types, entity filters) can widen
 * it: it is ANDed with them.
 */
export function tenantVisibleKnowledgeRecordSql(
  alias: string,
  tenantId: string,
  userId?: string | null
): RawBuilder<SqlBool> {
  const column = (name: string) => sql.ref(`${alias}.${name}`)
  return sql<SqlBool>`not coalesce((
    ${column('record_type')} in (${sql.join([...MAIL_KNOWLEDGE_RECORD_TYPES])})
    or ${column('primary_entity_type')} in (${sql.join([...MAIL_KNOWLEDGE_ENTITY_TYPES])})
    or (
      ${column('primary_entity_type')} = 'asset'
      and ${column('primary_entity_id')} in (${mailDerivedAssetIdsSql(tenantId)})
    )
    or (
      ${column('record_type')} in (${sql.join([...CONTACT_KNOWLEDGE_RECORD_TYPES])})
      and ${column('primary_entity_type')} = 'contact'
      and coalesce(${column('metadata_json')} ->> ${CONTACT_MAIL_CONTENT_SCOPE_METADATA_KEY}, '')
        <> ${CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY}
    )
    or (
      ${column('primary_entity_type')} = 'contact'
      and not ${connectorContactAiVisibilityPredicate({
        tenantIdColumn: `${alias}.tenant_id`,
        // primary_entity_id is text; the shared predicate compares Contact UUIDs as text so a
        // stale or malformed identifier cannot raise a cast error during a tenant-wide read.
        contactIdColumn: `${alias}.primary_entity_id`,
      })}
    )
  ), false) and ${knowledgeCalendarSourcesSql(alias, tenantId, userId)}`
}

/** Whether generation must refuse this asset: same definition the read predicate uses. */
export async function isMailDerivedAsset(
  db: Kysely<Database>,
  tenantId: string,
  assetId: string
): Promise<boolean> {
  const result = await sql<{ mail_derived: boolean }>`
    select ${assetId} in (${mailDerivedAssetIdsSql(tenantId)}) as mail_derived
  `.execute(db)
  return result.rows[0]?.mail_derived === true
}
