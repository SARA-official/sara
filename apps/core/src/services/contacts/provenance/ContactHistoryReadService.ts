import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import { connectorGenericRecordVisibilityPredicate } from '../../../connectors/ConnectorSourceAuthorization'
import type { ContactMailEnrichmentAudit } from '../../ContactService'
import { mailboxReadAccountPredicate, mailboxReadSourcePredicate } from '../../MailboxReadAccess'
import { readContactSourceLinkHistoryState } from '../channels/source-link-writes'
import { canWriteContacts } from '../identity/access'
import { resolveAuthorizedContactScope } from '../read/scope/AuthorizedContactScope'

type HistoryKind = 'field_observation' | 'snapshot' | 'merge' | 'audit'

interface PrincipalMailHistoryProvenance {
  kind: 'principal_mail'
  principal_user_id: string
  principal_display_name: string | null
}

/** A contact's company link change, from the stored relation audit (never the current link). */
export type CompanyLinkHistoryAction = 'added' | 'primary_changed' | 'role_changed' | 'ended' | 'updated'

export interface CompanyLinkHistory {
  action: CompanyLinkHistoryAction
  company_id: string | null
  company_name: string | null
  role: string | null
  department: string | null
  is_primary: boolean | null
  ended_at: string | null
}

export type ContactSourceLinkHistory = NonNullable<
  Awaited<ReturnType<typeof readContactSourceLinkHistoryState>>
>

interface HistoryRow {
  id: string
  kind: HistoryKind
  occurred_at: Date
  field_path: string | null
  source_type: string | null
  source_ref: string | null
  source_version: string | null
  presence: string | null
  value_raw: unknown | null
  authority: string | null
  confirmation: string | null
  extraction_locator: string | null
  valid_at: Date | null
  summary: string | null
  next_action: string | null
  related_contact_id: string | null
  principal_mail_provenance: PrincipalMailHistoryProvenance | null
  contact_mail_enrichment?: { field: ContactMailEnrichmentAudit['field']; value: string;
    source_mail_id: string | null; source_mail_date: string | null; source_available: boolean }
  undo?: { available: boolean; reason: string | null; href: string }
  company_link?: CompanyLinkHistory | null
  source_link?: ContactSourceLinkHistory | null
}

export interface ContactHistoryItem {
  id: string
  kind: HistoryKind
  occurred_at: string
  href: string
  field_path: string | null
  source: { type: string; ref: string; version: string } | null
  presence: string | null
  value_raw: unknown | null
  authority: string | null
  confirmation: string | null
  extraction_locator: string | null
  valid_at: string | null
  summary: string | null
  next_action: string | null
  related_contact_id: string | null
  principal_mail_provenance: PrincipalMailHistoryProvenance | null
  contact_mail_enrichment?: { field: ContactMailEnrichmentAudit['field']; value: string;
    source_mail_id: string | null; source_mail_date: string | null; source_available: boolean }
  undo?: { available: boolean; reason: string | null; href: string }
  company_link?: CompanyLinkHistory
  source_link?: ContactSourceLinkHistory
}

export function presentHistory(row: HistoryRow, contactId: string): ContactHistoryItem {
  const href =
    row.kind === 'audit'
      ? `/contacts/${contactId}?tab=data`
      : row.kind === 'snapshot'
        ? `/contacts/${contactId}/history?kind=snapshot&id=${row.id}`
        : row.kind === 'merge'
          ? `/contacts/${contactId}/history?kind=merge&id=${row.id}`
          : `/contacts/${contactId}/history?kind=field_observation&id=${row.id}`
  return {
    id: row.id,
    kind: row.kind,
    occurred_at: row.occurred_at.toISOString(),
    href,
    field_path: row.field_path,
    source:
      row.source_type && row.source_ref && row.source_version
        ? { type: row.source_type, ref: row.source_ref, version: row.source_version }
        : null,
    presence: row.presence,
    value_raw: row.value_raw,
    authority: row.authority ?? 'unknown_provenance',
    confirmation: row.confirmation,
    extraction_locator: row.extraction_locator,
    valid_at: row.valid_at?.toISOString() ?? null,
    summary: row.summary,
    next_action: row.next_action,
    related_contact_id: row.related_contact_id,
    principal_mail_provenance: row.principal_mail_provenance,
    ...(row.contact_mail_enrichment ? {contact_mail_enrichment: row.contact_mail_enrichment, undo: row.undo} : {}),
    ...(row.company_link ? {company_link: row.company_link} : {}),
    ...(row.source_link ? {source_link: row.source_link, undo: row.undo} : {}),
  }
}

export class HistoryCursorError extends Error {}

interface Cursor {
  at: string
  kind: HistoryKind
  id: string
}

function parseCursor(value: string | undefined): Cursor | null {
  if (!value) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object') throw new Error('invalid')
    const item = parsed as Record<string, unknown>
    if (
      typeof item.at !== 'string' ||
      Number.isNaN(Date.parse(item.at)) ||
      !['field_observation', 'snapshot', 'merge', 'audit'].includes(String(item.kind)) ||
      typeof item.id !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(item.id)
    )
      throw new Error('invalid')
    return { at: item.at, kind: item.kind as HistoryKind, id: item.id }
  } catch {
    throw new HistoryCursorError('invalid_cursor')
  }
}

/** The same current-state check powers the history button and the transactional Undo route. */
export async function readContactEnrichmentUndoState(
  db: Kysely<Database>, tenantId: string, contactId: string, historyId: string
) {
  const result = await sql<{id: string; created_at: Date; transaction_id: string; metadata: ContactMailEnrichmentAudit}>`
    SELECT r.id, r.created_at, r.xmin::text AS transaction_id, r.patch->'contact_mail_enrichment' AS metadata
    FROM audit_revisions r JOIN audit_activity a ON a.tenant_id=r.tenant_id
      AND a.id=r.activity_id AND a.created_at=r.activity_created_at
    WHERE r.tenant_id=${tenantId}::uuid AND r.id=${historyId}::uuid
      AND r.table_name='contact' AND r.record_pk=${contactId}
      AND a.entity_type='contact' AND a.entity_id=${contactId}
      AND a.source='sara.contact_mail_enrichment'
      AND r.patch->'contact_mail_enrichment'->>'version'='1'`.execute(db)
  const audit = result.rows[0]
  if (!audit) return null
  const metadata = audit.metadata
  const validKind = {formality: ['formality'], role: ['legacy_role', 'company_role'],
    company: ['company'], phone: ['phone'], address: ['address']}
  if (!metadata || !Object.hasOwn(validKind, metadata.field) ||
      !validKind[metadata.field]?.includes(metadata.target?.kind) || !metadata.mirror)
    return null
  const undone = await sql<{done: boolean}>`SELECT EXISTS(SELECT 1 FROM audit_revisions r
    JOIN audit_activity a ON a.tenant_id=r.tenant_id AND a.id=r.activity_id AND a.created_at=r.activity_created_at
    WHERE r.tenant_id=${tenantId}::uuid AND r.table_name='contact' AND r.record_pk=${contactId}
      AND a.source='sara.contact_mail_enrichment.undo'
      AND r.patch->'contact_mail_enrichment_undo'->>'historyId'=${historyId}) AS done`.execute(db)
  const alreadyUndone = undone.rows[0]?.done === true
  const person = (await sql<{formality: unknown; contacts: Record<string, unknown>; deleted_at: Date | null; merged_into: string | null}>`
    SELECT p.formality, p.contacts, p.deleted_at,
      (SELECT redirect.target_id FROM contact_merge_redirect redirect
        WHERE redirect.tenant_id=p.tenant_id AND redirect.source_id=p.id LIMIT 1) AS merged_into
    FROM contact p WHERE p.tenant_id=${tenantId}::uuid AND p.id=${contactId}::uuid`.execute(db)).rows[0]
  let matches = !!person && !person.deleted_at && !person.merged_into
  const target = metadata.target
  if (matches && person) {
    if (target.kind === 'formality') matches = sameHistoryValue(person.formality, target.after)
    else if (target.kind === 'legacy_role') matches = sameHistoryValue(person.contacts?.role, target.after)
    else {
      const table = target.kind === 'phone' ? sql`contact_channel_link` :
        target.kind === 'address' ? sql`contact_postal_address` : sql`contact_company`
      const contactColumn = target.kind === 'phone' || target.kind === 'address' ? sql`person_id` : sql`contact_id`
      const row = (await sql<{state: Record<string, unknown>}>`SELECT to_jsonb(r) AS state FROM ${table} r
        WHERE tenant_id=${tenantId}::uuid AND ${contactColumn}=${contactId}::uuid AND id=${target.id}::uuid`.execute(db)).rows[0]?.state
      // A separate SARA role fill/Undo may update the employer timestamp; it does not edit the company field.
      const withoutUpdateTime = (value: unknown) => value && typeof value === 'object' ?
        Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'updated_at')) : value
      matches = target.kind === 'company_role' ? !!row && row.is_current === true && row.ended_at === null &&
        sameHistoryValue(row.role_title, target.after) : target.kind === 'company' ?
        sameHistoryValue(withoutUpdateTime(row), withoutUpdateTime(target.after)) : sameHistoryValue(row, target.after)
    }
    if (matches && metadata.placeholders?.length) {
      const table = target.kind === 'phone' ? sql`contact_channel_link` : sql`contact_postal_address`
      for (const placeholder of metadata.placeholders) {
        const current = (await sql<{state: Record<string, unknown>}>`SELECT to_jsonb(r) AS state FROM ${table} r
          WHERE tenant_id=${tenantId}::uuid AND person_id=${contactId}::uuid
            AND id=${placeholder.ended.id as string}::uuid`.execute(db)).rows[0]?.state
        if (!sameHistoryValue(current, placeholder.ended)) { matches = false; break }
      }
    }
    if (matches) for (const [key, change] of Object.entries(metadata.mirror)) {
      if (Object.hasOwn(person.contacts ?? {}, key) !== change.afterPresent ||
          !sameHistoryValue(person.contacts?.[key] ?? null, change.after)) { matches = false; break }
    }
  }
  // An edit that changed this field and later restored its text still belongs to the person.
  const keys = Object.keys(metadata.mirror)
  const changed = await sql<{changed: boolean}>`SELECT EXISTS(SELECT 1 FROM audit_revisions r
    WHERE r.tenant_id=${tenantId}::uuid AND r.created_at>=${audit.created_at}
      AND r.xmin::text<>${audit.transaction_id}
      AND ((r.table_name='contact' AND r.record_pk=${contactId} AND (
        (${target.kind === 'formality'} AND r.patch ? 'formality') OR
        EXISTS(SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) AS keys(key)
          WHERE (r.before->'contacts'->key) IS DISTINCT FROM (r.after->'contacts'->key)))) OR
        (r.table_name=${target.kind === 'phone' ? 'contact_channel_link' : target.kind === 'address' ? 'contact_postal_address' : 'contact_company'}
          AND r.record_pk=${target.id ?? ''} AND
          (CASE WHEN ${target.kind === 'company_role'} THEN
            r.patch ? 'role_title' OR r.patch ? 'is_current' OR r.patch ? 'ended_at'
          WHEN ${target.kind === 'company'} THEN r.patch ?| ARRAY['company_id','is_primary','is_current','started_at','ended_at','is_company_primary_contact']
          ELSE true END)))) AS changed`.execute(db)
  const reason = alreadyUndone ? 'already_undone' : !person || person.deleted_at || person.merged_into ?
    'contact_unavailable' : !matches || changed.rows[0]?.changed ? 'field_changed' : null
  return {audit, metadata, alreadyUndone, available: reason === null, reason}
}

function sameHistoryValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered) :
    value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, ordered(item)])) : value
  return JSON.stringify(ordered(left)) === JSON.stringify(ordered(right))
}

export class ContactHistoryReadService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    input: { limit?: number; cursor?: string } = {}
  ) {
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId)
    const cursor = parseCursor(input.cursor)
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 30)))
    const tenantId = scope.tenantId
    const principalId = scope.principalId
    const history = sql`
      SELECT o.id, 'field_observation'::text AS kind, o.captured_at AS occurred_at,
        o.field_path, o.source_type, o.source_ref, o.source_version, o.presence,
        o.value_raw, o.authority, o.confirmation, o.extraction_locator, o.valid_at,
        NULL::text AS summary, NULL::text AS next_action, NULL::text AS related_contact_id,
        NULL::jsonb AS principal_mail_provenance, NULL::jsonb AS contact_mail_enrichment,
        NULL::jsonb AS company_link
      FROM contact_field_observation o
      WHERE o.tenant_id = ${tenantId}::uuid AND o.person_id = ${contactId}::uuid
        AND (o.source_link_id IS NULL OR EXISTS (
          SELECT 1 FROM contact_source_link s
          JOIN external_contact e ON e.id = s.external_contact_id AND e.tenant_id = s.tenant_id
          JOIN integration_account a ON a.id = e.source_account_id
            AND a.tenant_id = s.tenant_id AND a.user_id = ${principalId}::uuid
            AND ${mailboxReadAccountPredicate('a', principalId, false)}
          WHERE s.id = o.source_link_id AND s.tenant_id = o.tenant_id
            AND e.user_id = ${principalId}::uuid
        ) OR EXISTS (
          SELECT 1 FROM contact_source_link s
          WHERE s.id = o.source_link_id AND s.tenant_id = o.tenant_id
            AND ${connectorGenericRecordVisibilityPredicate({
              recordIdColumn: 's.uconnector_record_id',
              tenantIdColumn: 's.tenant_id',
              ownerUserId: principalId,
            })}
        ))
      UNION ALL
      SELECT s.id, 'snapshot', s.created_at, NULL::text, NULL::text, NULL::text,
        NULL::text, NULL::text, NULL::jsonb, NULL::text, NULL::text, NULL::text,
        NULL::timestamptz, s.summary, s.next_action, NULL::text, NULL::jsonb, NULL::jsonb, NULL::jsonb
      FROM contact_snapshot s
      WHERE s.tenant_id = ${tenantId}::uuid AND s.contact_id = ${contactId}::uuid
      UNION ALL
      SELECT r.operation_id, 'merge', r.created_at, NULL::text, NULL::text,
        NULL::text, NULL::text, NULL::text, NULL::jsonb, NULL::text,
        NULL::text, NULL::text, NULL::timestamptz, NULL::text, NULL::text,
        r.source_id::text, NULL::jsonb, NULL::jsonb, NULL::jsonb
      FROM contact_merge_redirect r
      WHERE r.tenant_id = ${tenantId}::uuid AND r.target_id = ${contactId}::uuid
      UNION ALL
      SELECT revision.id, 'audit', revision.created_at, NULL::text, NULL::text,
        NULL::text, NULL::text, NULL::text, NULL::jsonb, NULL::text,
        NULL::text, NULL::text, NULL::timestamptz, NULL::text, NULL::text,
        NULL::text,
        jsonb_build_object(
          'kind', 'principal_mail',
          'principal_user_id', revision.patch->'principal_mail_provenance'->>'principal_user_id',
          'principal_display_name', CASE
            WHEN jsonb_typeof(revision.patch->'principal_mail_provenance'->'principal_display_name') = 'string'
            THEN revision.patch->'principal_mail_provenance'->>'principal_display_name'
            ELSE NULL END
        ), NULL::jsonb, NULL::jsonb
      FROM audit_revisions revision
      WHERE revision.tenant_id = ${tenantId}::uuid
        AND revision.table_name = 'contact' AND revision.record_pk = ${contactId}
        AND revision.patch->'principal_mail_provenance'->>'kind' = 'principal_mail'
        AND jsonb_typeof(revision.patch->'principal_mail_provenance'->'principal_user_id') = 'string'
        AND NULLIF(revision.patch->'principal_mail_provenance'->>'principal_user_id', '') IS NOT NULL
        AND NOT (revision.patch ? 'contact_mail_enrichment')
      UNION ALL
      SELECT revision.id, 'audit', revision.created_at,
        'contact.' || (revision.patch->'contact_mail_enrichment'->>'field'),
        CASE WHEN message.id IS NOT NULL THEN 'email_message' END,
        CASE WHEN message.id IS NOT NULL THEN message.id::text END,
        CASE WHEN message.id IS NOT NULL THEN revision.patch->'contact_mail_enrichment'->'source'->>'sourceVersion' END,
        'value', revision.patch->'contact_mail_enrichment'->'value', 'sara', 'unknown',
        NULL::text, NULL::timestamptz, NULL::text, NULL::text, NULL::text, NULL::jsonb,
        jsonb_build_object('field', revision.patch->'contact_mail_enrichment'->>'field',
          'value', revision.patch->'contact_mail_enrichment'->>'value',
          'source_mail_id', message.id,
          'source_mail_date', CASE WHEN message.id IS NOT NULL THEN revision.patch->'contact_mail_enrichment'->'source'->>'mailDate' END,
          'source_available', message.id IS NOT NULL), NULL::jsonb
      FROM audit_revisions revision
      JOIN audit_activity activity ON activity.tenant_id=revision.tenant_id AND activity.id=revision.activity_id
        AND activity.created_at=revision.activity_created_at
      LEFT JOIN email_message message ON message.tenant_id=revision.tenant_id
        AND message.id::text=revision.patch->'contact_mail_enrichment'->'source'->>'mailId'
        AND message.deleted_at IS NULL
        AND ${mailboxReadSourcePredicate({tenantId: 'message.tenant_id', ownerUserId: 'message.user_id',
          sourceAccountId: 'message.source_account_id'}, principalId)}
      WHERE revision.tenant_id=${tenantId}::uuid AND revision.table_name='contact'
        AND revision.record_pk=${contactId} AND activity.source='sara.contact_mail_enrichment'
        AND revision.patch->'contact_mail_enrichment'->>'version'='1'
      UNION ALL
      -- M10: the native relationship change, with the persisted before/after values.
      SELECT revision.id, 'audit', revision.created_at,
        'contact.business_relationship', 'manual', activity.actor_id::text, revision.id::text,
        'value', jsonb_build_object('before', revision.before->'business_relationship',
          'after', revision.after->'business_relationship'),
        CASE WHEN activity.actor_type='user' THEN 'user_confirmed' ELSE 'unknown' END,
        CASE WHEN activity.actor_type='user' THEN 'confirmed' ELSE 'unknown' END,
        NULL::text, NULL::timestamptz,
        NULL::text, NULL::text, NULL::text, NULL::jsonb, NULL::jsonb, NULL::jsonb
      FROM audit_revisions revision
      JOIN audit_activity activity ON activity.tenant_id=revision.tenant_id
        AND activity.id=revision.activity_id AND activity.created_at=revision.activity_created_at
      WHERE revision.tenant_id=${tenantId}::uuid AND revision.table_name='contact'
        AND revision.record_pk=${contactId} AND revision.patch ? 'business_relationship'
        AND activity.source='contacts.business_relationship' AND activity.status='success'
      UNION ALL
      -- Company links (ContactRelationWriteService): only the stored activity and its revision.
      -- An update revision carries changed fields only, so the link's company comes from the
      -- stored row, then the link's own create revision, then the link (its company never changes).
      SELECT revision.id, 'audit', revision.created_at, NULL::text, NULL::text,
        NULL::text, NULL::text, NULL::text, NULL::jsonb, NULL::text,
        NULL::text, NULL::text, NULL::timestamptz, NULL::text, NULL::text,
        NULL::text, NULL::jsonb, NULL::jsonb,
        jsonb_build_object(
          'action', CASE
            WHEN activity.action = 'create' THEN 'added'
            WHEN revision.patch->>'is_current' = 'false' THEN 'ended'
            WHEN revision.patch ? 'is_primary' THEN 'primary_changed'
            WHEN revision.patch ?| ARRAY['role', 'department'] THEN 'role_changed'
            ELSE 'updated' END,
          'company_id', link_company.company_id,
          'company_name', company.name,
          'role', CASE WHEN jsonb_typeof(revision.after->'role') = 'string'
            THEN revision.after->>'role' END,
          'department', CASE WHEN jsonb_typeof(revision.after->'department') = 'string'
            THEN revision.after->>'department' END,
          'is_primary', CASE WHEN jsonb_typeof(revision.after->'is_primary') = 'boolean'
            THEN revision.after->'is_primary' END,
          'ended_at', CASE WHEN jsonb_typeof(revision.after->'ended_at') = 'string'
            THEN revision.after->>'ended_at' END)
      FROM audit_activity activity
      JOIN audit_revisions revision ON revision.tenant_id = activity.tenant_id
        AND revision.activity_id = activity.id AND revision.activity_created_at = activity.created_at
      LEFT JOIN LATERAL (
        SELECT COALESCE(
          NULLIF(revision.after->>'company_id', ''),
          NULLIF(revision.before->>'company_id', ''),
          (SELECT NULLIF(created.after->>'company_id', '') FROM audit_revisions created
            WHERE created.tenant_id = revision.tenant_id AND created.table_name = 'person_company'
              AND created.record_pk = revision.record_pk AND created.op = 'I'
            ORDER BY created.created_at LIMIT 1),
          (SELECT link.company_id::text FROM contact_company link
            WHERE link.tenant_id = revision.tenant_id AND link.contact_id = ${contactId}::uuid
              AND link.id::text = revision.record_pk)
        ) AS company_id
      ) link_company ON true
      LEFT JOIN company ON company.tenant_id = revision.tenant_id
        AND company.id::text = link_company.company_id
      WHERE activity.tenant_id = ${tenantId}::uuid
        AND activity.entity_type = 'contact_company'
        AND activity.parent_entity_type = 'contact' AND activity.parent_entity_id = ${contactId}
        AND activity.status = 'success' AND activity.action IN ('create', 'update')
        AND revision.table_name = 'person_company' AND revision.record_pk = activity.entity_id
        AND revision.op IN ('I', 'U')
      UNION ALL
      -- Source-link lifecycle events stay in history after unlinking. Evidence is hydrated below
      -- through the current principal's source ACL; value_raw deliberately carries no evidence.
      SELECT revision.id, 'audit', revision.created_at,
        'source_links', 'contact_source_link', revision.record_pk,
        revision.after->>'link_version', 'value',
        jsonb_strip_nulls(jsonb_build_object(
          'action', revision.after->'source_link_change'->>'action',
          'link_id', revision.record_pk,
          'link_version', revision.after->'link_version',
          'undo_of', revision.after->'source_link_change'->'undo_of')),
        CASE WHEN activity.actor_type='user' THEN 'user_confirmed' ELSE 'unknown' END,
        CASE WHEN activity.actor_type='user' THEN 'confirmed' ELSE 'unknown' END,
        NULL::text, NULL::timestamptz, NULL::text, NULL::text, NULL::text,
        NULL::jsonb, NULL::jsonb, NULL::jsonb
      FROM audit_activity activity
      JOIN audit_revisions revision ON revision.tenant_id = activity.tenant_id
        AND revision.activity_id = activity.id AND revision.activity_created_at = activity.created_at
      WHERE activity.tenant_id = ${tenantId}::uuid
        AND activity.source = 'contacts.source_link'
        AND activity.entity_type = 'contact_source_link'
        AND activity.parent_entity_type = 'contact' AND activity.parent_entity_id = ${contactId}
        AND activity.status = 'success'
        AND revision.table_name = 'contact_source_link'
        AND revision.record_pk = activity.entity_id AND revision.op IN ('I', 'U')
        AND revision.after->'source_link_change'->>'action' IN ('linked', 'unlinked')
    `
    const predicate = cursor
      ? sql`WHERE (occurred_at, kind, id) <
      (${cursor.at}::timestamptz, ${cursor.kind}, ${cursor.id}::uuid)`
      : sql``
    const [countResult, pageResult] = await Promise.all([
      sql<{
        total: string
      }>`WITH history AS (${history}) SELECT count(*)::text AS total FROM history`.execute(this.db),
      sql<HistoryRow>`WITH history AS (${history}) SELECT * FROM history ${predicate}
        ORDER BY occurred_at DESC, kind DESC, id DESC LIMIT ${limit + 1}`.execute(this.db),
    ])
    const rows = pageResult.rows.slice(0, limit)
    for (const row of rows) if (row.contact_mail_enrichment) {
      const state = await readContactEnrichmentUndoState(this.db, tenantId, contactId, row.id)
      row.undo = {available: canWriteContacts(request) && state?.available === true,
        reason: !canWriteContacts(request) ? 'role_read_only' : state?.reason ?? (state ? null : 'unavailable'),
        href: `/api/contacts/${contactId}/history/${row.id}/undo`}
    }
    for (const row of rows) if (row.source_type === 'contact_source_link') {
      const state = await readContactSourceLinkHistoryState(
        this.db, tenantId, principalId, contactId, row.id
      )
      if (!state) continue
      const undo = canWriteContacts(request) ? state.undo : {
        ...state.undo, available: false, reason: 'role_read_only',
      }
      row.source_link = {...state, undo}
      row.undo = undo
    }
    const hasMore = pageResult.rows.length > limit
    const last = rows.at(-1)
    return {
      items: rows.map((row) => presentHistory(row, contactId)),
      count: Number(countResult.rows[0]?.total ?? 0),
      next_cursor:
        hasMore && last
          ? Buffer.from(
              JSON.stringify({
                at: last.occurred_at.toISOString(),
                kind: last.kind,
                id: last.id,
              })
            ).toString('base64url')
          : null,
      coverage: hasMore ? ('partial' as const) : ('complete' as const),
      scope: {
        tenant_id: tenantId,
        principal_id: principalId,
        permission_revision: scope.permissionRevision,
      },
      sources: ['contact_field_observation', 'contact_snapshot', 'contact_merge_redirect', 'audit_revisions'],
    }
  }
}
