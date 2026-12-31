import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { isMailEnabled } from './IntegrationAccountService'
import { mailboxSendPathUnavailable } from './outbound/capabilities/OutboundCapabilityService'
import deSettings from '../../../web/messages/de/settings.json'
import enSettings from '../../../web/messages/en/settings.json'
import type { NotificationOrigin } from './NotificationService'

export interface MailboxNoticeInput {
  tenantId: string
  accountId: string
  episodeId?: string
  reason?: 'TENANT_NOT_ADMITTED'
  origin?: NotificationOrigin
}

/** Read only account status and capabilities. Credentials and provider error details stay at source. */
export async function readMailboxNotice(trx: Kysely<Database>, input: MailboxNoticeInput) {
  const account = await trx.selectFrom('integration_account').select([
    'id', 'user_id', 'provider', 'account_label', 'account_email', 'status', 'deleted_at',
    'heartbeat_sync_enabled', 'enabled_products', 'capabilities', 'last_heartbeat_error',
    'last_delta_sync_at', 'last_full_sync_at', 'next_retry_at',
  ]).where('tenant_id', '=', input.tenantId).where('id', '=', input.accountId)
    .where('provider', 'in', ['google', 'microsoft', 'imap']).forUpdate().executeTakeFirst()
  if (!account?.user_id) return null

  const failure = account.last_heartbeat_error
  if (input.episodeId && failure?.sync_failure_episode_id !== input.episodeId) return null
  const excluded = failure?.code === 'TENANT_NOT_ADMITTED'
  if (input.reason === 'TENANT_NOT_ADMITTED' && !excluded) return null
  const origin = input.origin ?? (failure?.origin === 'acceptance' || failure?.origin === 'lane_test' ? failure.origin : undefined)
  if (origin === 'lane_test') return null

  const recipient = (await sql<{ id: string; language: string | null }>`SELECT p.id, p.language FROM user_profiles p
    WHERE p.user_id=${account.user_id}::uuid AND EXISTS (
      SELECT 1 FROM user_roles r WHERE r.tenant_id=${input.tenantId}::uuid
        AND r.user_id=p.user_id AND r.role IN ('admin','user'))`.execute(trx)).rows[0]
  if (!recipient) return null

  const active = account.status === 'active' && !account.deleted_at && account.heartbeat_sync_enabled && isMailEnabled(account)
  const readFailed = failure?.mail_sync_failed === true
  const started = excluded ? failure?.occurred_at : failure?.sync_failure_started_at
  const read = active && typeof started === 'string' &&
    Number.isFinite(Date.parse(started)) && (excluded || readFailed && Date.now() - Date.parse(started) > 2 * 60 * 60 * 1000)
  const send = active && mailboxSendPathUnavailable(account)
  const syncCopy = (recipient.language?.toLowerCase().startsWith('en') ? enSettings : deSettings).integrationsPage.integration.syncInfo
  const label = account.account_email || account.account_label || account.provider || syncCopy.tenantExcludedNotification.account
  const copy = syncCopy.mailboxNotice
  const importConfirmed = account.provider === 'imap' && !excluded && !readFailed &&
    Boolean(account.last_delta_sync_at || account.last_full_sync_at)
  const messages = [
    ...(read && excluded ? [syncCopy.tenantExcludedNotification.message] : []),
    ...(read && !excluded ? [copy.read] : []),
    ...(send ? [copy.send] : []),
    ...(send && importConfirmed ? [copy.importWorks] : []),
  ]
  return {
    account, recipient, origin, label, read, send,
    readEpisode: read ? failure?.sync_failure_episode_id ?? null : null,
    failedSince: read ? started as string : null,
    reason: read && excluded ? 'TENANT_NOT_ADMITTED' as const : undefined,
    title: read && send ? copy.bothTitle : send ? copy.sendTitle
      : excluded ? syncCopy.tenantExcludedNotification.title : copy.readTitle,
    message: messages.map(message => message.replace('{account}', () => label)).join(' '),
  }
}

/** One shared notice for the current problem on this mailbox. */
export async function notifyIntegrationSyncFailureInfo(db: Kysely<Database>, input: MailboxNoticeInput): Promise<void> {
  const { NotificationService } = await import('./NotificationService')
  await new NotificationService(db).notifySaraInfo(input)
}
