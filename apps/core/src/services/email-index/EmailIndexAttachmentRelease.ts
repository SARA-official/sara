import { MAIL_SOURCE_PROVIDERS } from '../contacts/read/scope/AuthorizedContactScope'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { releasedSignalMail } from './EmailIndexReleasePredicate'
import {
  assertEmailIndexReleaseOwner,
  normalizeEmailIndexReleaseSettings,
} from './EmailIndexReleaseSettings'
import type { EmailIndexScope } from './EmailIndexSource'

export type ReleasedAttachment = {
  id: string
  email_message_id: string
  filename: string | null
  mime_type: string | null
  size_bytes: number | null
  source_provider: (typeof MAIL_SOURCE_PROVIDERS)[number]
  source_account_id: string
  source_object_id: string
  provider_message_id: string
  provider_attachment_id: string
  release_source_hash: string
}
/** Exact existing metadata/source links; S-02 owns current classification/hash/folder/AI fences. */
export function releasedEmailAttachments(
  scope: EmailIndexScope,
  cutoff: Date,
  options: { id?: string; expectedHash?: string; pendingOnly?: boolean; limit?: number } = {}
) {
  return sql<ReleasedAttachment>`/* email_index_attachment_release_v1 */
    SELECT attachment.id,attachment.email_message_id,attachment.filename,attachment.mime_type,attachment.size_bytes,
      attachment.source_provider,attachment.source_account_id,attachment.source_object_id,
      source.provider_message_id,source.provider_attachment_id,approval.source_hash AS release_source_hash
    FROM public.email_attachment attachment JOIN public.email_attachment_source source
      ON source.email_attachment_id=attachment.id AND source.tenant_id=attachment.tenant_id AND source.user_id=attachment.user_id
        AND source.source_provider=attachment.source_provider AND source.source_account_id=attachment.source_account_id
    JOIN public.email_message m ON m.id=attachment.email_message_id AND m.tenant_id=attachment.tenant_id AND m.user_id=attachment.user_id
      AND m.source_account_id=source.source_account_id AND m.source_provider=source.source_provider AND m.provider_message_id=source.provider_message_id
    JOIN public.email_index_release approval ON approval.tenant_id=m.tenant_id AND approval.user_id=m.user_id AND approval.email_message_id=m.id
    WHERE attachment.tenant_id=${scope.tenantId}::uuid AND attachment.user_id=${scope.userId}::uuid
      AND attachment.deleted_at IS NULL AND attachment.sync_state='active'
      AND source.source_provider IN (${sql.join(MAIL_SOURCE_PROVIDERS.map((provider) => sql`${provider}`))})
      AND source.provider_message_id<>'' AND source.provider_attachment_id<>''
      AND NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id=attachment.tenant_id
        AND ((policy.object_type='email_attachment' AND policy.object_id=attachment.id) OR (policy.object_type='asset' AND policy.object_id=attachment.asset_id))
        AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL OR policy.visibility_scope NOT IN ('tenant','scope')))
      AND NOT EXISTS (SELECT 1 FROM public.assets asset WHERE asset.tenant_id=attachment.tenant_id AND asset.id=attachment.asset_id
        AND (asset.deleted_at IS NOT NULL OR asset.no_ai_usage OR asset.status='deleted'))
      AND ${releasedSignalMail(cutoff, 'm', sql.ref<string>('approval.source_hash'))}
      ${options.id ? sql`AND attachment.id=${options.id}::uuid` : sql``}
      ${options.expectedHash ? sql`AND approval.source_hash=${options.expectedHash}` : sql``}
      ${
        options.pendingOnly === false
          ? sql``
          : sql`AND (attachment.asset_id IS NULL
        OR (attachment.dam_ingest_status='skipped' AND attachment.dam_error->>'code'='EMAIL_INDEX_RELEASE_REVOKED'))
        AND (attachment.dam_ingest_status<>'failed' OR attachment.updated_at<=clock_timestamp()-interval '5 minutes')`
      }
    ORDER BY attachment.updated_at,attachment.id LIMIT ${options.limit ?? 20}`
}

/** Background workers may bind only to the metadata row's actual owner; user actors cannot cross scope. */
export async function isEmailIndexAttachmentReleased(
  db: Kysely<Database>,
  scope: EmailIndexScope,
  id: string,
  hash: string,
  cutoff: Date,
  expected?: Partial<Omit<ReleasedAttachment, 'source_provider'>> & { source_provider?: string }
): Promise<boolean> {
  const actor = getDatabaseTenantContext()
  if (
    !/^[a-f0-9]{64}$/.test(hash) ||
    !actor ||
    (actor.tenantId && actor.tenantId !== scope.tenantId) ||
    (actor.userId && actor.userId !== scope.userId)
  )
    return false
  if (!actor.userId && !['worker', 'platform_worker'].includes(actor.tenantRole ?? '')) return false
  return runWithDatabaseTenantContext({ ...actor, ...scope, isPlatformAdmin: false }, async () => {
    const row = (
      await releasedEmailAttachments(scope, cutoff, {
        id,
        expectedHash: hash,
        pendingOnly: false,
        limit: 1,
      }).execute(db)
    ).rows[0]
    if (!row) return false
    return (
      !expected ||
      (
        [
          'email_message_id',
          'source_provider',
          'source_account_id',
          'source_object_id',
          'provider_message_id',
          'provider_attachment_id',
        ] as const
      ).every((key) => expected[key] === undefined || expected[key] === row[key])
    )
  })
}

/** Standalone S-02 maintenance, not import. Canonical ingest owns storage/jobs/idempotency. */
export async function catchUpReleasedEmailAttachments(
  db: Kysely<Database>,
  scope: EmailIndexScope,
  cutoff: Date
) {
  assertEmailIndexReleaseOwner(scope)
  const stored = await db
    .selectFrom('user_settings')
    .select('value')
    .where('tenant_id', '=', scope.tenantId)
    .where('user_id', '=', scope.userId)
    .where('key', '=', 'email_index_release')
    .executeTakeFirst()
  const settings = normalizeEmailIndexReleaseSettings(stored?.value)
  if (!settings.enabled || !settings.folders.length || !settings.max_per_day) {
    const probe = await sql`SELECT 1 FROM public.email_index_release
      WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
        AND approval_origin='probe' LIMIT 1`.execute(db)
    if (!probe.rows.length) return { selected: 0, queued: 0, failed: 0, withheld: 0 }
  }
  return db.transaction().execute(async (trx) => {
    const lock = (
      await sql<{
        locked: boolean
      }>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`email.index.attachments:${scope.tenantId}:${scope.userId}`},0)) AS locked`.execute(
        trx
      )
    ).rows[0]
    if (!lock?.locked) return { selected: 0, queued: 0, failed: 0, withheld: 0 }
    const rows = (await releasedEmailAttachments(scope, cutoff).execute(trx)).rows
    const result = { selected: rows.length, queued: 0, failed: 0, withheld: 0 }
    if (!rows.length) return result
    const { AssetService } = await import('../AssetService')
    const assets = new AssetService(db)
    for (const row of rows) {
      try {
        await assets.prepareEmailAttachmentIngest({
          tenant_id: scope.tenantId,
          user_id: scope.userId,
          email_attachment_id: row.id,
          email_message_id: row.email_message_id,
          filename: row.filename,
          mime: row.mime_type,
          size_bytes: row.size_bytes,
          source_provider: row.source_provider,
          source_account_id: row.source_account_id,
          source_object_id: row.source_object_id,
          provider_message_id: row.provider_message_id,
          provider_attachment_id: row.provider_attachment_id,
          index_release_source_hash: row.release_source_hash,
        })
        result.queued++
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'EMAIL_INDEX_RELEASE_REVOKED'
        ) {
          result.withheld++
          continue
        }
        result.failed++
        await db
          .updateTable('email_attachment')
          .set({
            dam_ingest_status: 'failed',
            dam_error: {
              code: 'EMAIL_INDEX_ATTACHMENT_PREPARE_FAILED',
              message: 'Released attachment preparation failed; retry after five minutes.',
            },
            updated_at: new Date(),
          })
          .where('tenant_id', '=', scope.tenantId)
          .where('user_id', '=', scope.userId)
          .where('id', '=', row.id)
          .execute()
      }
    }
    return result
  })
}
