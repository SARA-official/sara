import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

/** Called inside the owner's existing transaction, before withdrawal changes worker visibility. */
export async function cancelWorkCaptureAssetJobs(
  trx: Kysely<Database>,
  input: { tenantId: string; assetIds: string[]; reason: 'capture_trashed' | 'consent_withdrawn' }
): Promise<void> {
  if (!input.assetIds.length) return
  // Source-before-prepared matches the extraction persistence lock order.
  const sources = await trx
    .selectFrom('asset_processing_jobs')
    .select('id')
    .where('tenant_id', '=', input.tenantId)
    .where('asset_id', 'in', input.assetIds)
    .orderBy('id')
    .forUpdate()
    .execute()
  if (!sources.length) return
  const ids = sources.map((source) => source.id)
  const now = new Date()
  await trx
    .updateTable('asset_processing_jobs')
    .set({
      status: 'failed',
      attempts: sql<number>`max_attempts`,
      last_error: { code: 'ASSET_JOB_CANCELLED_BY_USER', reason: input.reason },
      not_before: now,
      finished_at: now,
      locked_at: null,
      locked_by: null,
      updated_at: now,
    })
    .where('tenant_id', '=', input.tenantId)
    .where('id', 'in', ids)
    .where(
      sql<boolean>`(status IN ('pending', 'running')
      OR (status = 'failed' AND attempts < max_attempts))`
    )
    .execute()
  // A source may finish just before withdrawal while its prepared envelope is still running.
  // Cancel that envelope too, preserving already terminal source/prepared results.
  const prepared = await trx
    .selectFrom('prepared_job')
    .select('id')
    .where('tenant_id', '=', input.tenantId)
    .where('source_job_table', '=', 'asset_processing_jobs')
    .where('source_job_id', 'in', ids)
    .where('status', 'in', ['pending', 'retry_scheduled', 'running'])
    .orderBy('id')
    .execute()
  const ledger = new PreparedWorkLedgerService(trx)
  for (const job of prepared) {
    await ledger.cancel({ tenantId: input.tenantId, preparedJobId: job.id, reason: input.reason })
  }
}
