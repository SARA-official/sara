import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'
import { artifactRenderBackingExclusionPredicate } from '../../artifacts/assetBackingScope'
import { internalToolBrokerResultExclusionPredicate } from '../../toolbroker/ToolBrokerPersistenceBudget'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { chatThreadReadableBy } from '../../services/ProactivePrivacy'

/** One file may be attached in several conversations. Downloads and scoped queries use the same sources. */
export function chatFileThreads(assetId: RawBuilder<unknown>, tenantId: string) {
  return sql<{ thread_id: string }>`
    SELECT d.thread_id FROM chat_upload_draft d
      WHERE d.asset_id = ${assetId} AND d.tenant_id = ${tenantId}::uuid
    UNION
    SELECT l.entity_id AS thread_id FROM asset_entity_links l
      JOIN chat_threads t ON t.id = l.entity_id AND t.tenant_id = ${tenantId}::uuid
      WHERE l.asset_id = ${assetId} AND l.entity_type = 'chat_thread'
    UNION
    SELECT m.thread_id FROM chat_message_attachments attachment
      JOIN chat_messages m ON m.id = attachment.message_id
      WHERE attachment.ref_id = ${assetId} AND attachment.type = 'asset'
        AND attachment.tenant_id = ${tenantId}::uuid
  `
}

/** As for downloads, a linked file needs one readable conversation. Other workspace files stay shared. */
export function chatFileAccessPredicate(alias: string, tenantId: string, userId: string | null) {
  return sql<boolean>`(
    SELECT count(*) = 0 OR bool_or(${userId ? chatThreadReadableBy('file_thread', userId) : sql`false`})
    FROM (${chatFileThreads(sql.ref(`${alias}.id`), tenantId)}) source_chat
    LEFT JOIN public.chat_threads file_thread
      ON file_thread.id = source_chat.thread_id AND file_thread.tenant_id = ${tenantId}::uuid
  )`
}

/** The DAM's backing-asset and capture privacy rules also protect derived file counts. */
export function workspaceAssetVisibility(
  alias: string,
  userId: string | null,
  allowHumanAttachmentRead: boolean
) {
  const assetId = `${alias}.id`
  return sql<boolean>`(
    ${internalToolBrokerResultExclusionPredicate(assetId)}
    AND ${artifactRenderBackingExclusionPredicate(assetId)}
    AND (
      ${sql.ref(`${alias}.work_capture_id`)} IS NULL
      OR ${sql.ref(`${alias}.owner_id`)} = ${userId}::uuid
      OR (${allowHumanAttachmentRead} AND public.can_read_work_capture_attachment_v1(${sql.ref(assetId)}, NULL))
    )
  )`
}

/** Resolve the exact version used for an artifact template page. */
export function getTemplatePage(tenantId: string, assetId: string, versionId?: string) {
  return resolveTenantConnection(tenantId)
    .selectFrom('assets as a')
    .innerJoin('asset_versions as v', (join) =>
      versionId ? join.onRef('v.asset_id', '=', 'a.id').on('v.id', '=', versionId)
        : join.onRef('v.asset_id', '=', 'a.id').onRef('v.version_number', '=', 'a.current_version')
    )
    .select([
      'v.storage_bucket', 'v.storage_path', 'v.mime',
      'v.deleted_at as version_deleted_at', 'a.deleted_at as asset_deleted_at',
    ])
    .where('a.tenant_id', '=', tenantId)
    .where('a.id', '=', assetId)
    .executeTakeFirst()
}

/** Keep the caller's connection so its transaction and authorization context survive. */
export function getFolderId(db: Kysely<Database>, tenantId: string, folderId: string) {
  return db.selectFrom('asset_folders')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', folderId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

/** Retain the injected connection used by the template service. */
export function getCurrentTemplateLogo(db: Kysely<Database>, tenantId: string, assetId: string) {
  return db.selectFrom('assets as a')
    .innerJoin('asset_versions as av', 'av.asset_id', 'a.id')
    .select(['av.id as asset_version_id', 'av.mime as mime'])
    .where('a.tenant_id', '=', tenantId)
    .where('a.id', '=', assetId)
    .where('a.deleted_at', 'is', null)
    .where('a.status', '!=', 'deleted')
    .where('a.work_capture_id', 'is', null)
    .where('av.deleted_at', 'is', null)
    .where('av.status', '!=', 'deleted')
    .whereRef('av.version_number', '=', 'a.current_version')
    .executeTakeFirst()
}

export function getVersionByteBindings(db: Kysely<Database>, tenantId: string, versionId: string) {
  return db.selectFrom('asset_versions')
    .select(['checksum', 'mime', 'size_bytes'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', versionId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export function setWorkCaptureProcessingAuthorization(
  trx: Transaction<Database>,
  tenantId: string,
  assetId: string,
  authorizedAt: Date | null
) {
  return trx.updateTable('assets')
    .set({ processing_authorized_at: authorizedAt })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', assetId)
    .execute()
}
