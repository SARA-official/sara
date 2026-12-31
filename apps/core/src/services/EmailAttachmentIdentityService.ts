import { sql, type Insertable, type Kysely, type Selectable, type Transaction } from 'kysely'
import type { Database } from '../config/database'
import { findAttachmentReconciliationMessage } from '../db/repositories/emailMessage'

type Db = Kysely<Database> | Transaction<Database>
type Attachment = Selectable<Database['email_attachment']>
type Scope = { tenantId: string; userId?: string }
export type AttachmentIdentityValues = Pick<Attachment, 'tenant_id' | 'user_id' | 'email_message_id' |
  'source_provider' | 'source_account_id' | 'source_object_id' | 'filename' | 'mime_type' | 'size_bytes' |
  'dam_ingest_status' | 'dam_error' | 'is_inline' | 'content_id' | 'disposition' | 'provider_part_id' | 'sync_state' | 'raw'>

/** Old references remain valid aliases; resolving never grants mailbox/asset access. */
export async function resolveEmailAttachmentIdentity(db: Db, scope: Scope, id: string): Promise<Attachment | null> {
  let query = db.selectFrom('email_attachment').selectAll().where('tenant_id', '=', scope.tenantId)
    .where('id', '=', id).where('deleted_at', 'is', null)
  if (scope.userId) query = query.where('user_id', '=', scope.userId)
  const alias = await query.executeTakeFirst()
  if (!alias?.superseded_by_attachment_id) return alias ?? null
  const root = await db.selectFrom('email_attachment').selectAll().where('tenant_id', '=', alias.tenant_id)
    .where('user_id', '=', alias.user_id).where('email_message_id', '=', alias.email_message_id)
    .where('id', '=', alias.superseded_by_attachment_id).where('deleted_at', 'is', null).executeTakeFirst()
  if (!root || root.superseded_by_attachment_id || root.source_provider !== alias.source_provider ||
      root.source_account_id !== alias.source_account_id || root.provider_part_id !== alias.provider_part_id)
    throw new Error('ATTACHMENT_CANONICAL_IDENTITY_INVALID')
  return root
}

/** Serializes only the exact observed Gmail MIME part; filename/size never select a winner. */
export async function upsertEmailAttachmentIdentity(db: Db, values: AttachmentIdentityValues): Promise<{ id: string }> {
  const apply = async (tx: Db): Promise<{ id: string }> => {
    if (values.source_provider !== 'google' || !values.provider_part_id) {
      if (values.source_provider === 'google') {
        const prior = await tx.selectFrom('email_attachment').select(['id', 'provider_part_id'])
          .where('tenant_id', '=', values.tenant_id).where('user_id', '=', values.user_id)
          .where('email_message_id', '=', values.email_message_id).where('source_provider', '=', 'google')
          .where('source_account_id', '=', values.source_account_id).where('source_object_id', '=', values.source_object_id)
          .executeTakeFirst()
        if (prior?.provider_part_id) {
          const root = await resolveEmailAttachmentIdentity(tx, { tenantId: values.tenant_id, userId: values.user_id }, prior.id)
          if (!root) throw new Error('ATTACHMENT_CANONICAL_IDENTITY_UNAVAILABLE')
          return upsertEmailAttachmentIdentity(tx, { ...values, source_object_id: root.source_object_id,
            provider_part_id: root.provider_part_id })
        }
      }
      return tx.insertInto('email_attachment').values(values as Insertable<Database['email_attachment']>)
        .onConflict(oc => oc.columns(['tenant_id', 'user_id', 'source_provider', 'source_account_id', 'source_object_id'])
          .doUpdateSet({ ...values, updated_at: new Date(), deleted_at: null,
            // A provider sends the same mail again. A part whose file is stored stays ready, as for Gmail below.
            dam_ingest_status: sql`CASE WHEN EXCLUDED.dam_ingest_status = 'pending' AND EXISTS (
              SELECT 1 FROM public.assets AS asset JOIN public.asset_versions AS version ON version.asset_id = asset.id
              WHERE asset.id = email_attachment.asset_id AND version.id = email_attachment.asset_version_id
                AND asset.tenant_id = email_attachment.tenant_id AND asset.owner_id = email_attachment.user_id
                AND asset.status = 'ready' AND asset.deleted_at IS NULL
                AND version.status = 'ready' AND version.deleted_at IS NULL)
              THEN 'ready' ELSE EXCLUDED.dam_ingest_status END` }))
        .returning('id').executeTakeFirstOrThrow()
    }
    const identity = JSON.stringify([values.tenant_id, values.user_id, values.source_provider,
      values.source_account_id, values.email_message_id, values.provider_part_id])
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${identity}, 0))`.execute(tx)
    const members = await tx.selectFrom('email_attachment').selectAll()
      .where('tenant_id', '=', values.tenant_id).where('user_id', '=', values.user_id)
      .where('source_provider', '=', values.source_provider).where('source_account_id', '=', values.source_account_id)
      .where('email_message_id', '=', values.email_message_id)
      .where(eb => eb.or([eb('provider_part_id', '=', values.provider_part_id), eb('source_object_id', '=', values.source_object_id)]))
      .orderBy('created_at').orderBy('id').forUpdate().execute()
    if (!members.length) return tx.insertInto('email_attachment').values(values as Insertable<Database['email_attachment']>)
      .returning('id').executeTakeFirstOrThrow()
    const ready = await tx.selectFrom('email_attachment as attachment')
      .innerJoin('assets as asset', join => join.onRef('asset.id', '=', 'attachment.asset_id')
        .onRef('asset.tenant_id', '=', 'attachment.tenant_id').onRef('asset.owner_id', '=', 'attachment.user_id'))
      .innerJoin('asset_versions as version', join => join.onRef('version.id', '=', 'attachment.asset_version_id')
        .onRef('version.asset_id', '=', 'asset.id'))
      .select(['attachment.id']).where('attachment.id', 'in', members.map(row => row.id))
      .where('asset.status', '=', 'ready').where('asset.deleted_at', 'is', null)
      .where('version.status', '=', 'ready').where('version.deleted_at', 'is', null).execute()
    const readyIds = new Set(ready.map(row => row.id))
    const root = members.find(row => row.source_object_id === values.source_object_id) ??
      members.find(row => !row.superseded_by_attachment_id && readyIds.has(row.id)) ??
      members.find(row => !row.superseded_by_attachment_id)
    if (!root || root.superseded_by_attachment_id) throw new Error('ATTACHMENT_CANONICAL_ROOT_UNAVAILABLE')
    const aliases = members.filter(row => row.id !== root.id)
    // Preserve already issued root IDs and asset/version pointers. An unlinked stable-key
    // row may adopt an existing ready part's asset; an in-flight asset is never replaced.
    const donor = !root.asset_id ? members.find(row => readyIds.has(row.id)) : undefined
    const reuse = donor ? { asset_id: donor.asset_id, asset_version_id: donor.asset_version_id } : {}
    await tx.updateTable('email_attachment').set({ ...values, ...reuse, updated_at: new Date(),
      dam_ingest_status: readyIds.has(root.id) || donor ? 'ready' : values.dam_ingest_status,
      superseded_by_attachment_id: null, superseded_at: null, deleted_at: null })
      .where('id', '=', root.id).where('tenant_id', '=', values.tenant_id).where('user_id', '=', values.user_id).execute()
    if (aliases.length) await tx.updateTable('email_attachment').set({
      superseded_by_attachment_id: root.id, superseded_at: sql`COALESCE(superseded_at, clock_timestamp())`,
      // Supersession is represented by the dedicated link columns; preserve the sync enum.
      updated_at: new Date(),
    }).where('id', 'in', aliases.map(row => row.id)).where('tenant_id', '=', values.tenant_id)
      .where('user_id', '=', values.user_id).where('email_message_id', '=', values.email_message_id).execute()
    return { id: root.id }
  }
  return db.isTransaction ? apply(db) : db.transaction().execute(apply)
}

/** Explicit bounded repair for one owned message. No bulk scan or automatic tenant backfill. */
export async function reconcileEmailAttachmentMessage(db: Db, scope: Required<Scope>, messageId: string): Promise<{ parts: number }> {
  const message = await findAttachmentReconciliationMessage(db, scope.tenantId, scope.userId, messageId)
  if (!message || message.source_provider !== 'google' || !message.provider_message_id)
    throw new Error('ATTACHMENT_RECONCILIATION_SOURCE_UNAVAILABLE')
  const rows = await db.selectFrom('email_attachment').selectAll().where('tenant_id', '=', scope.tenantId)
    .where('user_id', '=', scope.userId).where('email_message_id', '=', message.id)
    .where('source_provider', '=', 'google').where('source_account_id', '=', message.source_account_id)
    .where('deleted_at', 'is', null).where('provider_part_id', 'is not', null)
    .orderBy('created_at').orderBy('id').limit(1001).execute()
  if (rows.length > 1000) throw new Error('ATTACHMENT_RECONCILIATION_BOUND_EXCEEDED')
  const parts = new Map(rows.filter(row => row.provider_part_id).map(row => [row.provider_part_id!, row]))
  for (const [part, row] of parts) await upsertEmailAttachmentIdentity(db, {
    tenant_id: row.tenant_id, user_id: row.user_id, email_message_id: row.email_message_id,
    source_provider: row.source_provider, source_account_id: row.source_account_id,
    source_object_id: `${message.provider_message_id}::${part}`, provider_part_id: part,
    filename: row.filename, mime_type: row.mime_type, size_bytes: row.size_bytes,
    dam_ingest_status: row.dam_ingest_status, dam_error: row.dam_error, is_inline: row.is_inline,
    content_id: row.content_id, disposition: row.disposition, sync_state: 'active', raw: row.raw,
  })
  return { parts: parts.size }
}
