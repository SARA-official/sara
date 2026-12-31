import { randomUUID } from 'node:crypto'
import type { Job } from 'bullmq'
import { getDatabase } from '../config/database'
import { getHeartbeatConnectorQueue } from '../queues'
import { heartbeatJobOptions } from '../heartbeat/jobOptions'
import { integrationAccountService } from './IntegrationAccountService'
import { integrationSyncService, type ProviderSyncRequest } from './IntegrationSyncService'
import type { LaneExecutorJobData } from '../heartbeat/lanes/types'
import type { ConnectorFetchResult } from '../heartbeat/executors/connectorFetchExecutor'
import { notificationService } from './NotificationService'

export type ImapBackgroundSyncJob = LaneExecutorJobData & {
  user_id: string
  manual_imap_import: { request: ProviderSyncRequest }
}

/** Manual imports use the existing durable connector worker without enabling periodic sync. */
export async function enqueueImapBackgroundSync(input: {
  tenantId: string
  userId: string
  request: ProviderSyncRequest
}): Promise<string[]> {
  const accounts = input.request.account_scope === 'selected'
    ? (await integrationAccountService.getActiveAccounts(input.tenantId, input.userId, 'imap'))
        .filter((account) => account.id === input.request.selected_account_id)
    : await integrationAccountService.getSyncAccounts(
        input.tenantId, input.userId, 'imap', input.request.account_scope === 'all' ? 'all' : 'primary'
      )
  if (!accounts.length) throw new Error('IMAP integration not connected')
  const ids: string[] = []
  for (const account of accounts) {
    const now = new Date().toISOString()
    const jobId = `imap-import-${account.id}-${randomUUID()}`
    const data: ImapBackgroundSyncJob = {
      tenant_id: input.tenantId,
      user_id: input.userId,
      lane: 'connector.fetch',
      item_id: account.id,
      item_type: 'integration_account',
      worker_id: 'manual-imap-import',
      claimed_at: now,
      // No heartbeat lease is claimed by a manual import. The canonical IMAP lock owns execution.
      lease_until: now,
      manual_imap_import: {
        request: { ...input.request, account_scope: 'selected', selected_account_id: account.id,
          products: ['email'], dry_run: false, background_job_id: jobId },
      },
    }
    const activity = { tenantId: input.tenantId, userId: input.userId,
      accountId: account.id, accountLabel: account.account_label, jobId, origin: input.request.origin,
      groupKey: input.request.notification_group }
    await notificationService.recordMailImportActivity({ ...activity, phase: 'queued' })
      .catch(() => console.warn('[IMAP import] Could not record queued import activity', { accountId: account.id }))
    try {
      await getHeartbeatConnectorQueue().add('imap.import', data, heartbeatJobOptions({
        jobId, attempts: 3, backoff: { type: 'exponential', delay: 30_000 },
      }))
    } catch (error) {
      await notificationService.recordMailImportActivity({ ...activity, phase: 'failed' })
        .catch(() => console.warn('[IMAP import] Could not record queue failure', { accountId: account.id }))
      throw error
    }
    ids.push(jobId)
  }
  return ids
}

export async function executeImapBackgroundSync(job: Job<ImapBackgroundSyncJob>): Promise<ConnectorFetchResult> {
  const account = await getDatabase().selectFrom('integration_account').select(['id'])
    .where('id', '=', job.data.item_id).where('tenant_id', '=', job.data.tenant_id)
    .where('user_id', '=', job.data.user_id).where('provider', '=', 'imap')
    .where('status', '=', 'active').where('deleted_at', 'is', null).executeTakeFirst()
  if (!account || !job.data.user_id) throw new Error('IMAP import account is no longer available to its owner')
  const request = job.data.manual_imap_import.request
  if (request.background_job_id !== job.id || request.selected_account_id !== account.id ||
      request.products.length !== 1 || request.products[0] !== 'email' || request.dry_run)
    throw new Error('Invalid durable IMAP import scope')
  const startedAt = Date.now()
  try {
    const result = await integrationSyncService.runProviderSync({
      tenantId: job.data.tenant_id, userId: job.data.user_id, provider: 'imap',
      request: { ...request, account_scope: 'selected' },
      trigger: 'manual', connectedAccountId: account.id,
    })
    if (!result.success) throw new Error(result.errors?.join('; ') || 'IMAP background import failed')
    if (result.accounts[0]?.email?.paused_for_worker_drain) {
      // A deterministic successor makes retrying this handoff safe if the worker exits after add.
      const continuationId = `${job.id}-resume`
      const continuation: ImapBackgroundSyncJob = {
        ...job.data,
        manual_imap_import: { request: { ...request, background_job_id: continuationId,
          email_preferences: { ...request.email_preferences, resume_mode: 'continue' } } },
      }
      await getHeartbeatConnectorQueue().add('imap.import', continuation, heartbeatJobOptions({
        jobId: continuationId, attempts: 3, backoff: { type: 'exponential', delay: 30_000 },
      }))
      return { success: true, messages_processed: Number(result.results.email?.synced_count || 0),
        duration_ms: Date.now() - startedAt, sync_status: 'partial', continuation_required: true }
    }
    return { success: true, messages_processed: Number(result.results.email?.synced_count || 0), duration_ms: Date.now() - startedAt }
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'IMAP_IMPORT_ALREADY_RUNNING') throw error
    // The tenant/account IMAP lock confirms another import owns execution. Complete only this
    // queue attempt: do not claim the requested import finished or overwrite its partial/error run.
    return { success: true, messages_processed: 0, duration_ms: Date.now() - startedAt,
      sync_status: 'partial', continuation_required: true, deferred_reason: 'IMAP_IMPORT_ALREADY_RUNNING' }
  }
}
