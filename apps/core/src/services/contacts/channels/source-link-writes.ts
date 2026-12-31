import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { connectorGenericRecordVisibilityPredicate } from '../../../connectors/ConnectorSourceAuthorization'
import { auditLogService } from '../../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../../logging/types'
import { ChannelWriteError } from './errors'

type Db = Kysely<Database> | Transaction<Database>
export interface ContactSourceLinkContext {
  tenantId: string
  principalId: string
  actor: RequestActorContext
}
export interface ContactSourceEvidence {
  ref: string
  quote: string
  version?: string
}
export interface ContactSourceLinkInput {
  action: 'link' | 'unlink' | 'restore'
  expected_version: number
  expected_link_version?: number
  source?: { kind: 'external_contact' | 'uconnector_record'; id: string }
  linkId?: string
  evidence: { quote: string; ref?: string; version?: string }
}
interface SourceLinkRow extends Record<string, unknown> {
  id: string
  tenant_id: string
  person_id: string
  external_contact_id: string | null
  uconnector_record_id: string | null
  source_account_id: string
  source_object_id: string
  source_provider: string
  unlinked_at: Date | null
  link_version: number
}
interface SourceDescriptor {
  ref: string
  version: string
  live: boolean
  provider: string
}
interface SourceChange {
  action: 'linked' | 'unlinked'
  evidence: ContactSourceEvidence
  undo_of?: string
  before: SourceLinkRow | null
  after: SourceLinkRow
}
interface SourceAudit {
  id: string
  before: SourceLinkRow | null
  after: SourceLinkRow & { source_link_change: SourceChange }
}
export interface ContactSourceLinkHistoryState {
  link_id: string
  action: 'linked' | 'unlinked'
  source_available: boolean
  evidence: ContactSourceEvidence | null
  provider: string | null
  link_version: number
  undo: { available: boolean; reason: string | null; href: string }
}

/** Metadata ownership remains checkable after revoke; only a live source can be linked again. */
async function sourceDescriptor(
  db: Db,
  tenantId: string,
  principalId: string,
  row: SourceLinkRow
): Promise<SourceDescriptor | null> {
  if (row.external_contact_id) {
    const source = (
      await sql<{ source_etag: string | null; ingested_at: Date; live: boolean }>`
      SELECT e.source_etag, e.ingested_at,
        (e.deleted_at IS NULL AND a.status='active' AND a.deleted_at IS NULL) AS live
      FROM external_contact e JOIN integration_account a
        ON a.tenant_id=e.tenant_id AND a.id=e.source_account_id AND a.user_id=e.user_id
          AND a.provider=e.source_provider::text
      WHERE e.tenant_id=${tenantId}::uuid AND e.id=${row.external_contact_id}::uuid
        AND e.user_id=${principalId}::uuid AND a.user_id=${principalId}::uuid
        AND e.source_account_id=${row.source_account_id}::uuid
        AND e.source_object_id=${row.source_object_id} AND e.source_provider::text=${row.source_provider}
    `.execute(db)
    ).rows[0]
    return source
      ? {
          ref: `external_contact:${row.external_contact_id}`,
          version: source.source_etag ?? new Date(source.ingested_at).toISOString(),
          live: source.live,
          provider: row.source_provider,
        }
      : null
  }
  const source = (
    await sql<{ payload_hash: string; resource_key: string; live: boolean }>`
    SELECT r.payload_hash, r.resource_key, (${connectorGenericRecordVisibilityPredicate({
      recordIdColumn: 'r.id',
      tenantIdColumn: 'r.tenant_id',
      ownerUserId: principalId,
    })} AND (r.object_ref_id IS NULL OR EXISTS (SELECT 1 FROM object_ref o
      WHERE o.tenant_id=r.tenant_id AND o.id=r.object_ref_id AND o.deleted_at IS NULL AND o.no_ai_usage=FALSE))) AS live
    FROM uconnector_record r
    JOIN uconnector_connection c ON c.tenant_id=r.tenant_id AND c.id=r.connection_id
    JOIN integration_account a ON a.tenant_id=c.tenant_id AND a.id=c.canonical_account_id
    WHERE r.tenant_id=${tenantId}::uuid AND r.id=${row.uconnector_record_id}::uuid
      AND a.id=${row.source_account_id}::uuid AND r.external_id=${row.source_object_id}
      AND COALESCE(a.connector_key,'uconnector')=${row.source_provider}
      AND ((a.scope_type='tenant' AND a.user_id IS NULL) OR (a.scope_type='user' AND a.user_id=${principalId}::uuid))
  `.execute(db)
  ).rows[0]
  return source
    ? {
        ref: `connector:${row.source_provider}:${row.source_account_id}:${source.resource_key}:${row.source_object_id}`,
        version: source.payload_hash,
        live: source.live,
        provider: row.source_provider,
      }
    : null
}

async function lockContact(
  db: Db,
  ctx: ContactSourceLinkContext,
  contactId: string,
  expectedVersion?: number
) {
  const row = (
    await sql<{
      id: string
      record_version: number
      deleted_at: Date | null
      merged_into: string | null
    }>`
    SELECT p.id, p.record_version, p.deleted_at,
      (SELECT r.target_id FROM contact_merge_redirect r WHERE r.tenant_id=p.tenant_id AND r.source_id=p.id LIMIT 1) AS merged_into
    FROM contact p WHERE p.tenant_id=${ctx.tenantId}::uuid AND p.id=${contactId}::uuid FOR UPDATE OF p
  `.execute(db)
  ).rows[0]
  if (!row) throw new ChannelWriteError('not_found', 'Contact not found')
  if (row.deleted_at)
    throw new ChannelWriteError('CONTACT_IN_TRASH', 'Restore the contact before changing its links')
  if (row.merged_into)
    throw new ChannelWriteError(
      'contact_merged',
      'Open the surviving contact before changing its links'
    )
  if (expectedVersion !== undefined && row.record_version !== expectedVersion)
    throw new ChannelWriteError(
      'stale',
      'The contact changed; reload before changing its source links'
    )
  return row
}
function requireHuman(ctx: ContactSourceLinkContext) {
  if (ctx.actor.actorType !== 'user' || ctx.actor.actorId !== ctx.principalId)
    throw new ChannelWriteError(
      'forbidden',
      'A signed-in human must explicitly confirm source identity changes'
    )
}
async function readLink(db: Db, tenantId: string, contactId: string, linkId: string, lock = false) {
  return (
    (
      await sql<SourceLinkRow>`SELECT * FROM contact_source_link
    WHERE tenant_id=${tenantId}::uuid AND person_id=${contactId}::uuid AND id=${linkId}::uuid
    ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)
    ).rows[0] ?? null
  )
}
/** Source → contact → link is the existing import lock order. Ownership precedes conflict hints. */
async function lockSourceIdentity(
  db: Db,
  ctx: ContactSourceLinkContext,
  source: { kind: 'external_contact' | 'uconnector_record'; id: string }
) {
  const row =
    source.kind === 'external_contact'
      ? (
          await sql<{ id: string }>`SELECT e.id FROM external_contact e JOIN integration_account a
        ON a.tenant_id=e.tenant_id AND a.id=e.source_account_id AND a.user_id=e.user_id AND a.provider=e.source_provider::text
        WHERE e.tenant_id=${ctx.tenantId}::uuid AND e.id=${source.id}::uuid AND e.user_id=${ctx.principalId}::uuid FOR UPDATE OF e`.execute(
            db
          )
        ).rows[0]
      : (
          await sql<{
            id: string
          }>`SELECT r.id FROM uconnector_record r JOIN uconnector_connection c ON c.tenant_id=r.tenant_id AND c.id=r.connection_id
        JOIN integration_account a ON a.tenant_id=c.tenant_id AND a.id=c.canonical_account_id
        WHERE r.tenant_id=${ctx.tenantId}::uuid AND r.id=${source.id}::uuid
          AND ((a.scope_type='tenant' AND a.user_id IS NULL) OR (a.scope_type='user' AND a.user_id=${ctx.principalId}::uuid))
        FOR UPDATE OF r`.execute(db)
        ).rows[0]
  if (!row) throw new ChannelWriteError('not_found', 'Source record not found or inaccessible')
}
function identityOf(row: SourceLinkRow) {
  return row.external_contact_id
    ? { kind: 'external_contact' as const, id: row.external_contact_id }
    : { kind: 'uconnector_record' as const, id: row.uconnector_record_id! }
}
async function nativeMappingConflict(
  db: Db,
  tenantId: string,
  contactId: string,
  externalId: string | null
) {
  if (!externalId) return false
  return (
    (
      await sql<{ present: boolean }>`SELECT EXISTS(SELECT 1 FROM contact_source_link s
    JOIN contact p ON p.tenant_id=s.tenant_id AND p.id=s.person_id AND p.deleted_at IS NULL
    WHERE s.tenant_id=${tenantId}::uuid AND s.external_contact_id=${externalId}::uuid
      AND s.person_id<>${contactId}::uuid AND s.unlinked_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM contact_merge_redirect r WHERE r.tenant_id=p.tenant_id AND r.source_id=p.id)) AS present`.execute(
        db
      )
    ).rows[0]?.present ?? false
  )
}
async function readAudit(
  db: Db,
  tenantId: string,
  contactId: string,
  historyId: string
): Promise<SourceAudit | null> {
  // Audit revisions store changed columns, so immutable complete snapshots live in the event.
  const row = (
    await sql<SourceAudit>`SELECT r.id,
      r.after->'source_link_change'->'before' AS before,
      (r.after->'source_link_change'->'after') || jsonb_build_object('source_link_change',r.after->'source_link_change') AS after
    FROM audit_revisions r
    JOIN audit_activity a ON a.tenant_id=r.tenant_id AND a.id=r.activity_id AND a.created_at=r.activity_created_at
    WHERE r.tenant_id=${tenantId}::uuid AND r.id=${historyId}::uuid
      AND r.table_name='contact_source_link' AND r.op IN ('I','U')
      AND a.source='contacts.source_link' AND a.entity_type='contact_source_link'
      AND a.entity_id=r.record_pk AND a.parent_entity_type='contact' AND a.parent_entity_id=${contactId}
      AND a.status='success' AND a.actor_type='user' AND r.after ? 'source_link_change'
  `.execute(db)
  ).rows[0]
  return row && row.after?.person_id === contactId && row.after.tenant_id === tenantId ? row : null
}
function sameState(row: SourceLinkRow, snapshot: SourceLinkRow) {
  return (
    row.id === snapshot.id &&
    row.person_id === snapshot.person_id &&
    row.tenant_id === snapshot.tenant_id &&
    row.link_version === snapshot.link_version &&
    row.external_contact_id === snapshot.external_contact_id &&
    row.uconnector_record_id === snapshot.uconnector_record_id &&
    row.source_account_id === snapshot.source_account_id &&
    row.source_object_id === snapshot.source_object_id &&
    row.source_provider === snapshot.source_provider &&
    (row.unlinked_at ? new Date(row.unlinked_at).toISOString() : null) ===
      (snapshot.unlinked_at ? new Date(snapshot.unlinked_at).toISOString() : null)
  )
}

/** Public history never returns evidence from a source the current human cannot read now. */
export async function readContactSourceLinkHistoryState(
  db: Db,
  tenantId: string,
  principalId: string,
  contactId: string,
  historyId: string
): Promise<ContactSourceLinkHistoryState | null> {
  const audit = await readAudit(db, tenantId, contactId, historyId)
  if (!audit) return null
  const row = await readLink(db, tenantId, contactId, audit.after.id)
  const descriptor = await sourceDescriptor(db, tenantId, principalId, row ?? audit.after)
  const person = (
    await sql<{ deleted_at: Date | null; merged_into: string | null }>`SELECT p.deleted_at,
    (SELECT r.target_id FROM contact_merge_redirect r WHERE r.tenant_id=p.tenant_id AND r.source_id=p.id LIMIT 1) AS merged_into
    FROM contact p WHERE p.tenant_id=${tenantId}::uuid AND p.id=${contactId}::uuid`.execute(db)
  ).rows[0]
  const undoAlready = (
    await sql<{ id: string }>`SELECT r.id FROM audit_revisions r
    JOIN audit_activity a ON a.tenant_id=r.tenant_id AND a.id=r.activity_id AND a.created_at=r.activity_created_at
    WHERE r.tenant_id=${tenantId}::uuid AND r.table_name='contact_source_link' AND r.record_pk=${audit.after.id}
      AND a.source='contacts.source_link' AND a.parent_entity_id=${contactId} AND a.status='success'
      AND r.after->'source_link_change'->>'undo_of'=${historyId} LIMIT 1`.execute(db)
  ).rows[0]
  const restoreActive = audit.before ? audit.before.unlinked_at === null : false
  const conflict =
    restoreActive &&
    (await nativeMappingConflict(db, tenantId, contactId, audit.after.external_contact_id))
  const reason = undoAlready
    ? 'already_undone'
    : !person || person.deleted_at || person.merged_into
      ? 'contact_unavailable'
      : !row || !sameState(row, audit.after) || conflict
        ? 'source_link_changed'
        : !descriptor
          ? 'source_unavailable'
          : restoreActive && !descriptor.live
            ? 'source_unavailable'
            : null
  return {
    link_id: audit.after.id,
    action: audit.after.source_link_change.action,
    source_available: descriptor?.live === true,
    evidence: descriptor?.live ? audit.after.source_link_change.evidence : null,
    provider: descriptor?.live ? descriptor.provider : null,
    link_version: audit.after.link_version,
    undo: {
      available: reason === null,
      reason,
      href: `/api/contacts/${contactId}/source-links/${audit.after.id}/undo?history_id=${historyId}`,
    },
  }
}

async function auditChange(
  db: Transaction<Database>,
  ctx: ContactSourceLinkContext,
  contactId: string,
  before: SourceLinkRow | null,
  after: SourceLinkRow,
  evidence: ContactSourceEvidence,
  undoOf?: string
) {
  const traceId = randomUUID()
  const change: SourceChange = {
    action: after.unlinked_at ? 'unlinked' : 'linked',
    evidence,
    before,
    after,
    ...(undoOf ? { undo_of: undoOf } : {}),
  }
  await auditLogService.logMutation(
    db,
    resolveMutationContext(ctx.tenantId, { ...ctx.actor, traceId, source: 'contacts.source_link' }),
    {
      action: before ? 'update' : 'create',
      entityType: 'contact_source_link',
      entityId: after.id,
      parentEntityType: 'contact',
      parentEntityId: contactId,
      revisions: [
        {
          tableName: 'contact_source_link',
          recordPk: after.id,
          op: before ? 'U' : 'I',
          before,
          after: { ...after, source_link_change: change },
        },
      ],
    }
  )
  const history = (
    await sql<{ id: string }>`SELECT r.id FROM audit_revisions r JOIN audit_activity a
    ON a.tenant_id=r.tenant_id AND a.id=r.activity_id AND a.created_at=r.activity_created_at
    WHERE r.tenant_id=${ctx.tenantId}::uuid AND r.table_name='contact_source_link' AND r.record_pk=${after.id}
      AND a.trace_id=${traceId}::uuid AND a.source='contacts.source_link'`.execute(db)
  ).rows[0]
  if (!history) throw new Error('Source link audit was not persisted')
  const person = (
    await sql<{
      record_version: number
    }>`UPDATE contact SET record_version=record_version+1,updated_at=now()
    WHERE tenant_id=${ctx.tenantId}::uuid AND id=${contactId}::uuid RETURNING record_version`.execute(
      db
    )
  ).rows[0]!
  return {
    contact_id: contactId,
    link_id: after.id,
    history_id: history.id,
    record_version: person.record_version,
    link_version: after.link_version,
    active: after.unlinked_at === null,
    state: 'changed' as const,
  }
}

/** The existing Contacts owner executes an explicit human choice, never a knowledge suggestion. */
export async function writeContactSourceLink(
  db: Transaction<Database>,
  ctx: ContactSourceLinkContext,
  contactId: string,
  input: ContactSourceLinkInput,
  create: () => Promise<string>
) {
  requireHuman(ctx)
  if (input.action === 'link' && input.source) await lockSourceIdentity(db, ctx, input.source)
  else if (input.linkId) {
    const existing = await readLink(db, ctx.tenantId, contactId, input.linkId)
    if (!existing) throw new ChannelWriteError('not_found', 'Source link not found')
    await lockSourceIdentity(db, ctx, identityOf(existing))
  }
  const person = await lockContact(db, ctx, contactId, input.expected_version)
  let row: SourceLinkRow | null = null
  let before: SourceLinkRow | null = null
  if (input.action === 'link') {
    if (!input.source)
      throw new ChannelWriteError('invalid_request', 'An exact source record is required')
    if (
      input.source.kind === 'external_contact' &&
      (await nativeMappingConflict(db, ctx.tenantId, contactId, input.source.id))
    )
      throw new ChannelWriteError(
        'already_linked',
        'The source belongs to another contact; use the existing merge review'
      )
    row =
      (
        await sql<SourceLinkRow>`SELECT * FROM contact_source_link WHERE tenant_id=${ctx.tenantId}::uuid AND
      ${
        input.source.kind === 'external_contact'
          ? sql`external_contact_id=${input.source.id}::uuid AND person_id=${contactId}::uuid`
          : sql`uconnector_record_id=${input.source.id}::uuid`
      } FOR UPDATE`.execute(db)
      ).rows[0] ?? null
    if (row && row.person_id !== contactId)
      throw new ChannelWriteError(
        'already_linked',
        'The source belongs to another contact; use the existing merge review'
      )
    before = row
    if (!row) row = await readLink(db, ctx.tenantId, contactId, await create(), true)
  } else if (input.linkId) {
    row = await readLink(db, ctx.tenantId, contactId, input.linkId, true)
    before = row
  }
  if (!row) throw new ChannelWriteError('not_found', 'Source link not found')
  const source = await sourceDescriptor(db, ctx.tenantId, ctx.principalId, row)
  if (!source)
    throw new ChannelWriteError('not_found', 'Source link not found or not owned by this principal')
  if (input.action !== 'unlink' && !source.live)
    throw new ChannelWriteError('forbidden', 'The source is unavailable; it cannot be linked again')
  if (
    (input.evidence.ref && input.evidence.ref !== source.ref) ||
    (input.evidence.version && input.evidence.version !== source.version)
  )
    throw new ChannelWriteError('stale', 'The evidence no longer matches the exact source record')
  const evidence = { ref: source.ref, version: source.version, quote: input.evidence.quote.trim() }
  if (!evidence.quote || evidence.quote.length > 2000)
    throw new ChannelWriteError(
      'invalid_value',
      'A bounded human-confirmed source identity explanation is required'
    )
  const nextActive = input.action !== 'unlink'
  if (
    nextActive &&
    (await nativeMappingConflict(db, ctx.tenantId, contactId, row.external_contact_id))
  )
    throw new ChannelWriteError(
      'already_linked',
      'Another contact already has this source; review the existing contact identity'
    )
  if (before && (before.unlinked_at === null) === nextActive)
    return {
      contact_id: contactId,
      link_id: row.id,
      history_id: null,
      record_version: person.record_version,
      link_version: row.link_version,
      active: nextActive,
      state: 'unchanged' as const,
    }
  if (before && input.expected_link_version !== row.link_version)
    throw new ChannelWriteError('stale', 'The source link changed; reload before changing it')
  const after = before
    ? (
        await sql<SourceLinkRow>`UPDATE contact_source_link SET unlinked_at=${nextActive ? null : new Date()},link_version=link_version+1
    WHERE tenant_id=${ctx.tenantId}::uuid AND person_id=${contactId}::uuid AND id=${row.id}::uuid AND link_version=${row.link_version}
    RETURNING *`.execute(db)
      ).rows[0]
    : row
  if (!after) throw new ChannelWriteError('stale', 'The source link changed')
  return auditChange(db, ctx, contactId, before, after, evidence)
}

export async function undoContactSourceLink(
  db: Transaction<Database>,
  ctx: ContactSourceLinkContext,
  contactId: string,
  linkId: string,
  historyId: string
) {
  requireHuman(ctx)
  const existing = await readLink(db, ctx.tenantId, contactId, linkId)
  if (!existing) throw new ChannelWriteError('not_found', 'Source link not found')
  await lockSourceIdentity(db, ctx, identityOf(existing))
  const person = await lockContact(db, ctx, contactId)
  const row = await readLink(db, ctx.tenantId, contactId, linkId, true)
  const audit = await readAudit(db, ctx.tenantId, contactId, historyId)
  if (!row || !audit || audit.after.id !== linkId)
    throw new ChannelWriteError('not_found', 'Source link history not found')
  const state = await readContactSourceLinkHistoryState(
    db,
    ctx.tenantId,
    ctx.principalId,
    contactId,
    historyId
  )
  if (state?.undo.reason === 'already_undone')
    return {
      contact_id: contactId,
      link_id: linkId,
      history_id: historyId,
      record_version: person.record_version,
      link_version: row.link_version,
      active: row.unlinked_at === null,
      state: 'already_undone' as const,
    }
  if (!state?.undo.available)
    throw new ChannelWriteError(
      'undo_not_allowed',
      'The source link changed or its source is no longer accessible'
    )
  const source = await sourceDescriptor(db, ctx.tenantId, ctx.principalId, row)
  if (!source) throw new ChannelWriteError('forbidden', 'The source is unavailable')
  const targetActive = audit.before ? audit.before.unlinked_at === null : false
  if (
    targetActive &&
    (await nativeMappingConflict(db, ctx.tenantId, contactId, row.external_contact_id))
  )
    throw new ChannelWriteError('undo_not_allowed', 'Another contact now has this source')
  const after = (
    await sql<SourceLinkRow>`UPDATE contact_source_link SET unlinked_at=${targetActive ? null : new Date()},link_version=link_version+1
    WHERE tenant_id=${ctx.tenantId}::uuid AND person_id=${contactId}::uuid AND id=${linkId}::uuid AND link_version=${audit.after.link_version}
    RETURNING *`.execute(db)
  ).rows[0]
  if (!after) throw new ChannelWriteError('stale', 'The source link changed')
  return auditChange(
    db,
    ctx,
    contactId,
    row,
    after,
    {
      ref: source.ref,
      version: source.version,
      quote: audit.after.source_link_change.evidence.quote,
    },
    historyId
  )
}

/** Explicitly paged source metadata, including ended rows; no provider bodies or hidden total. */
export async function readContactSourceLinks(
  db: Db,
  tenantId: string,
  principalId: string,
  contactId: string,
  afterId?: string,
  limit = 50
) {
  const person = (
    await sql<{
      record_version: number
      deleted_at: Date | null
      merged_into: string | null
    }>`SELECT p.record_version,p.deleted_at,
    (SELECT r.target_id FROM contact_merge_redirect r WHERE r.tenant_id=p.tenant_id AND r.source_id=p.id LIMIT 1) AS merged_into
    FROM contact p WHERE p.tenant_id=${tenantId}::uuid AND p.id=${contactId}::uuid`.execute(db)
  ).rows[0]
  if (!person || person.deleted_at || person.merged_into)
    throw new ChannelWriteError('not_found', 'Contact not found')
  const owned = sql`(EXISTS(SELECT 1 FROM external_contact e WHERE e.tenant_id=s.tenant_id AND e.id=s.external_contact_id AND e.user_id=${principalId}::uuid)
    OR EXISTS(SELECT 1 FROM uconnector_record r JOIN uconnector_connection c ON c.tenant_id=r.tenant_id AND c.id=r.connection_id
      JOIN integration_account a ON a.tenant_id=c.tenant_id AND a.id=c.canonical_account_id WHERE r.tenant_id=s.tenant_id AND r.id=s.uconnector_record_id
      AND ((a.scope_type='tenant' AND a.user_id IS NULL) OR (a.scope_type='user' AND a.user_id=${principalId}::uuid))))`
  const total = (
    await sql<{
      count: string
    }>`SELECT count(*)::text AS count FROM contact_source_link s WHERE s.tenant_id=${tenantId}::uuid
    AND s.person_id=${contactId}::uuid AND ${owned}`.execute(db)
  ).rows[0]!
  const rows = (
    await sql<SourceLinkRow>`SELECT s.* FROM contact_source_link s WHERE s.tenant_id=${tenantId}::uuid
    AND s.person_id=${contactId}::uuid AND ${owned} ${afterId ? sql`AND s.id>${afterId}::uuid` : sql``}
    ORDER BY s.id LIMIT ${limit + 1}`.execute(db)
  ).rows
  const visible = rows.slice(0, limit)
  const items = await Promise.all(
    visible.map(async (row) => {
      const source = await sourceDescriptor(db, tenantId, principalId, row)
      return {
        id: row.id,
        active: row.unlinked_at === null,
        link_version: row.link_version,
        unlinked_at: row.unlinked_at,
        source_provider: source?.provider ?? null,
        source_available: source?.live === true,
        source: source?.live ? { ref: source.ref, version: source.version } : null,
      }
    })
  )
  return {
    contact_id: contactId,
    record_version: person.record_version,
    items,
    total: Number(total.count),
    next_cursor: rows.length > limit ? visible.at(-1)!.id : null,
    coverage: rows.length > limit ? 'partial' : 'complete',
    scope: { tenant_id: tenantId, principal_id: principalId },
    scope_description: 'sources_accessible_to_current_principal',
  }
}
