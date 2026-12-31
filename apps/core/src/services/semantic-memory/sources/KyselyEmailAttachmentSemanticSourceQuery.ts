import { sql, type Kysely, type RawBuilder, type Selectable } from 'kysely'

import type { Database } from '../../../config/database'
import { millisecondDiscoveryCursor } from './EmailSemanticSourceDiscoveryCursor'
import { emailAttachmentEnabledIncludePredicate } from './EmailSemanticSourcePolicyMatcher'

function attachmentSourceRelations(db: Kysely<Database>, fromCandidateSets = false) {
  const prefix = fromCandidateSets ? 'candidate_' : ''
  const relation = <Table extends keyof Database>(table: Table) =>
    sql<Selectable<Database[Table]>>`${sql.table(prefix + table)}`
  return db
    .selectFrom(relation('email_attachment').as('attachment'))
    .innerJoin(relation('email_message').as('message'), (join) =>
      join
        .onRef('message.id', '=', 'attachment.email_message_id')
        .onRef('message.tenant_id', '=', 'attachment.tenant_id')
        .onRef('message.source_account_id', '=', 'attachment.source_account_id')
    )
    .leftJoin(relation('assets').as('asset'), (join) =>
      join
        .onRef('asset.id', '=', 'attachment.asset_id')
        .onRef('asset.tenant_id', '=', 'attachment.tenant_id')
    )
    .leftJoin(relation('asset_versions').as('version'), (join) =>
      join
        .onRef('version.id', '=', 'attachment.asset_version_id')
        .onRef('version.asset_id', '=', 'asset.id')
    )
    .leftJoin(relation('asset_text').as('text'), 'text.asset_version_id', 'version.id')
    .leftJoin(relation('object_ref').as('parent_object'), (join) =>
      join
        .onRef('parent_object.tenant_id', '=', 'message.tenant_id')
        .on('parent_object.object_type', '=', 'email_message')
        .onRef('parent_object.object_id', '=', 'message.id')
    )
    .leftJoin(relation('object_ref').as('attachment_object'), (join) =>
      join
        .onRef('attachment_object.tenant_id', '=', 'attachment.tenant_id')
        .on('attachment_object.object_type', '=', 'email_attachment')
        .onRef('attachment_object.object_id', '=', 'attachment.id')
    )
}

function attachmentSourceProjection(cursor: RawBuilder<Date>) {
  return [
    'attachment.id',
    'attachment.tenant_id',
    'attachment.user_id as attachment_user_id',
    'attachment.source_provider',
    'attachment.source_account_id',
    'attachment.source_object_id as attachment_source_object_id',
    'attachment.mime_type',
    sql<number | string | bigint | null>`attachment.size_bytes`.as('attachment_size_bytes'),
    'attachment.updated_at',
    'attachment.deleted_at',
    'attachment.sync_state',
    'message.id as message_id',
    'message.from_email_norm',
    'message.to_emails_norm',
    'message.cc_emails_norm',
    'message.bcc_emails_norm',
    'message.direction',
    'message.received_at',
    'message.sent_at',
    'message.ingested_at',
    'message.deleted_at as message_deleted_at',
    'message.sync_state as message_sync_state',
    'parent_object.id as parent_object_id',
    'parent_object.no_ai_usage as parent_no_ai_usage',
    'parent_object.deleted_at as parent_deleted_at',
    'asset.id as asset_id',
    'asset.updated_at as asset_updated_at',
    'asset.no_ai_usage as asset_no_ai_usage',
    'asset.deleted_at as asset_deleted_at',
    'version.id as version_id',
    'version.version_number',
    'version.checksum',
    'version.updated_at as version_updated_at',
    'version.deleted_at as version_deleted_at',
    'text.content_hash',
    'text.text_source',
    'text.coverage_status',
    'text.updated_at as text_updated_at',
    cursor.as('discovery_cursor_at'),
    'attachment_object.id as attachment_object_id',
    'attachment_object.source_hash as attachment_object_source_hash',
    'attachment_object.source_version as attachment_object_source_version',
    'attachment_object.no_ai_usage as attachment_object_no_ai_usage',
    'attachment_object.deleted_at as attachment_object_deleted_at',
  ] as const
}

function admittedAttachmentSources(query: ReturnType<typeof attachmentSourceRelations>) {
  return query
    .where('attachment.deleted_at', 'is', null)
    .where('attachment.sync_state', '!=', 'tombstoned')
    .where('message.deleted_at', 'is', null)
    .where('message.sync_state', '!=', 'tombstoned')
    .where('parent_object.deleted_at', 'is', null)
    .where('attachment_object.deleted_at', 'is', null)
    .where('asset.deleted_at', 'is', null)
    .where('version.deleted_at', 'is', null)
    .where(sql<boolean>`parent_object.no_ai_usage IS DISTINCT FROM TRUE`)
    .where(sql<boolean>`attachment_object.no_ai_usage IS DISTINCT FROM TRUE`)
    .where(sql<boolean>`asset.no_ai_usage IS DISTINCT FROM TRUE`)
}

export function emailAttachmentSemanticSourceBaseQuery(db: Kysely<Database>) {
  return admittedAttachmentSources(attachmentSourceRelations(db))
    .select(attachmentSourceProjection(attachmentDiscoveryCursor()))
}

export type EmailAttachmentSemanticSourceRow = NonNullable<
  Awaited<ReturnType<ReturnType<typeof emailAttachmentSemanticSourceBaseQuery>['executeTakeFirst']>>
>

function attachmentDiscoveryCursor(
  latestSegment = sql<Date>`(
      SELECT max(policy_segment.updated_at)
      FROM public.asset_text_segment AS policy_segment
      WHERE policy_segment.tenant_id = attachment.tenant_id
        AND policy_segment.asset_id = attachment.asset_id
        AND policy_segment.asset_version_id = attachment.asset_version_id
    )`
): RawBuilder<Date> {
  return millisecondDiscoveryCursor(sql<Date>`GREATEST(
    attachment.updated_at,
    COALESCE(asset.updated_at, attachment.updated_at),
    COALESCE(version.updated_at, attachment.updated_at),
    COALESCE(text.updated_at, attachment.updated_at),
    COALESCE(${latestSegment}, attachment.updated_at)
  )`)
}

function recentAttachmentChanges(tenantId: string, floor: Date) {
  // Each cursor component can qualify an attachment. Read the changed keys independently
  // so the planner can build membership sets once and scan the tenant's attachments once.
  return sql`AND (
    a.updated_at >= ${floor}
    OR a.asset_id IN (
      SELECT id FROM public.assets WHERE tenant_id = ${tenantId}::uuid AND updated_at >= ${floor}
    )
    OR a.asset_version_id IN (
      SELECT id FROM public.asset_versions WHERE updated_at >= ${floor}
      UNION ALL
      SELECT asset_version_id FROM public.asset_text WHERE updated_at >= ${floor}
    )
    OR (a.asset_id, a.asset_version_id) IN (
      SELECT asset_id, asset_version_id FROM public.asset_text_segment
      WHERE tenant_id = ${tenantId}::uuid AND updated_at >= ${floor}
    )
  )`
}

export async function readEmailAttachmentSemanticCandidatePage(
  db: Kysely<Database>,
  input: {
    tenantId: string
    scanFloorAt: Date
    cursorAt: Date | null
    cursorSourceId: string | null
    limit: number
  },
  changeFloorAt: Date | null
): Promise<EmailAttachmentSemanticSourceRow[]> {
  const candidateSources = attachmentSourceRelations(db, true)
  const eligibleKeys = admittedAttachmentSources(candidateSources)
    .leftJoin(
      sql<{ asset_id: string; asset_version_id: string; updated_at: Date }>`segment_updates`.as('segment'),
      (join) =>
        join
          .onRef('segment.asset_id', '=', 'attachment.asset_id')
          .onRef('segment.asset_version_id', '=', 'attachment.asset_version_id')
    )
    .select('attachment.id')
    .select(attachmentDiscoveryCursor(sql<Date>`segment.updated_at`).as('discovery_cursor_at'))
    .where(emailAttachmentEnabledIncludePredicate())
  const afterCursor =
    input.cursorAt === null
      ? sql``
      : sql`AND (discovery_cursor_at, id) > (${input.cursorAt}::timestamptz, ${input.cursorSourceId}::uuid)`
  const pageRows = candidateSources
    .innerJoin(sql<{ id: string; discovery_cursor_at: Date }>`page`.as('page'), 'page.id', 'attachment.id')
    .select(attachmentSourceProjection(sql<Date>`page.discovery_cursor_at`))

  // Evaluate the source and ownership policies on tenant-scoped sets. The page uses
  // those same visible rows for admission, and only its IDs need the full projection.
  const { rows } = await sql<EmailAttachmentSemanticSourceRow>`
    /* prepared_attachment_backfill_v3 */
    WITH candidate_email_attachment AS MATERIALIZED (
      SELECT a.id, a.tenant_id, a.user_id, a.source_provider, a.source_account_id,
        a.source_object_id, a.mime_type, a.size_bytes, a.updated_at, a.deleted_at,
        a.sync_state, a.email_message_id, a.asset_id, a.asset_version_id
      FROM public.email_attachment AS a
      WHERE a.tenant_id = ${input.tenantId}::uuid
        AND a.deleted_at IS NULL
        AND a.sync_state <> 'tombstoned'
        ${changeFloorAt === null ? sql`` : recentAttachmentChanges(input.tenantId, changeFloorAt)}
    ), candidate_email_message AS MATERIALIZED (
      SELECT m.id, m.tenant_id, m.source_account_id, m.from_email_norm, m.to_emails_norm,
        m.cc_emails_norm, m.bcc_emails_norm, m.direction, m.received_at, m.sent_at,
        m.ingested_at, m.deleted_at, m.sync_state
      FROM public.email_message AS m
      WHERE m.tenant_id = ${input.tenantId}::uuid
        AND m.id IN (SELECT email_message_id FROM candidate_email_attachment)
    ), candidate_assets AS MATERIALIZED (
      SELECT a.id, a.tenant_id, a.updated_at, a.deleted_at, a.no_ai_usage
      FROM public.assets AS a
      WHERE a.tenant_id = ${input.tenantId}::uuid
        AND a.id IN (SELECT asset_id FROM candidate_email_attachment)
    ), candidate_asset_versions AS MATERIALIZED (
      SELECT v.id, v.asset_id, v.version_number, v.checksum, v.updated_at, v.deleted_at
      FROM public.asset_versions AS v
      WHERE v.id IN (SELECT asset_version_id FROM candidate_email_attachment)
    ), candidate_asset_text AS MATERIALIZED (
      SELECT t.asset_version_id, t.content_hash, t.text_source, t.coverage_status, t.updated_at
      FROM public.asset_text AS t
      WHERE t.asset_version_id IN (SELECT id FROM candidate_asset_versions)
    ), candidate_object_ref AS MATERIALIZED (
      SELECT o.id, o.tenant_id, o.object_type, o.object_id, o.no_ai_usage, o.deleted_at,
        o.source_hash, o.source_version
      FROM public.object_ref AS o
      JOIN (
        SELECT 'email_attachment'::text AS object_type, id AS object_id FROM candidate_email_attachment
        UNION
        SELECT 'email_message'::text, id FROM candidate_email_message
      ) AS requested ON requested.object_type = o.object_type AND requested.object_id = o.object_id
      WHERE o.tenant_id = ${input.tenantId}::uuid
    ), segment_updates AS MATERIALIZED (
      SELECT s.asset_id, s.asset_version_id, max(s.updated_at) AS updated_at
      FROM public.asset_text_segment AS s
      JOIN (
        SELECT DISTINCT asset_id, asset_version_id FROM candidate_email_attachment
      ) AS requested USING (asset_id, asset_version_id)
      WHERE s.tenant_id = ${input.tenantId}::uuid
      GROUP BY s.asset_id, s.asset_version_id
    ), eligible_keys AS MATERIALIZED (
      SELECT eligible.* FROM ${eligibleKeys.as('eligible')}
    ), page AS MATERIALIZED (
      SELECT id, discovery_cursor_at
      FROM eligible_keys
      WHERE discovery_cursor_at >= ${input.scanFloorAt}::timestamptz
        ${afterCursor}
      ORDER BY discovery_cursor_at ASC, id ASC
      LIMIT ${input.limit}
    )
    SELECT hydrated.* FROM ${pageRows.as('hydrated')}
    ORDER BY hydrated.discovery_cursor_at ASC, hydrated.id ASC
  `.execute(db)
  return rows
}
