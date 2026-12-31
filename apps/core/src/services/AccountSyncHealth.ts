import { syncGraceMs } from '../heartbeat/config'
import { readHeartbeatTenantRolloutGate } from '../heartbeat/rollout'
import { isMailEnabled } from './IntegrationAccountService'

export interface AccountSyncHealth {
  sync_health: 'ok' | 'overdue' | 'not_scheduled'
  sync_health_reason: 'SCHEDULED' | 'SYNC_DISABLED' | 'MAIL_DISABLED' | 'TENANT_NOT_ADMITTED' | 'NEXT_SYNC_MISSING' | 'SYNC_OVERDUE'
  sync_health_since: string | null
  effective_sync_enabled: boolean
}

/** Read-only projection of the scheduler's tenant admission and the account's mail schedule. */
export function accountSyncHealth(
  account: {
    tenant_id: string
    provider?: string | null
    status?: string | null
    heartbeat_sync_enabled: boolean
    enabled_products: unknown
    next_sync_at: Date | string | null
    next_retry_at?: Date | string | null
    /** Provider scheduler cadence, in seconds: HEARTBEAT_INTERVAL_SECONDS or IMAP connector interval. */
    interval_seconds?: number
    processing_lease_until?: Date | string | null
  },
  gate = readHeartbeatTenantRolloutGate(),
  now = new Date(),
): AccountSyncHealth {
  const timestamp = (value: Date | string | null | undefined): string | null => {
    const time = value ? new Date(value).getTime() : NaN
    return Number.isFinite(time) ? new Date(time).toISOString() : null
  }
  const imap = account.provider === 'imap'
  const nextSync = timestamp(account.next_sync_at)
  const nextSyncMs = nextSync === null ? NaN : new Date(nextSync).getTime()
  const leaseUntilMs = account.processing_lease_until ? new Date(account.processing_lease_until).getTime() : NaN
  const leaseHeld = Number.isFinite(leaseUntilMs) && leaseUntilMs > now.getTime()
  // If a caller cannot provide the actual provider interval, do not assert a false outage.
  // The owner-scoped listAccount projection supplies it from the active heartbeat config.
  const intervalSeconds = account.interval_seconds
  const graceMs = typeof intervalSeconds === 'number' && Number.isFinite(intervalSeconds) && intervalSeconds > 0
    ? syncGraceMs(intervalSeconds)
    : null
  const scheduleDue = Number.isFinite(nextSyncMs) && nextSyncMs < now.getTime()
  const overdue = scheduleDue && graceMs !== null &&
    nextSyncMs < now.getTime() - graceMs && !leaseHeld
  // A due schedule is evidence of when progress stopped; updated_at is not.
  const since = scheduleDue ? nextSync : null
  const stopped = (reason: AccountSyncHealth['sync_health_reason']): AccountSyncHealth => ({
    sync_health: 'not_scheduled', sync_health_reason: reason,
    sync_health_since: reason === 'SYNC_DISABLED' ? null : since, effective_sync_enabled: false,
  })
  if (!account.heartbeat_sync_enabled) return stopped('SYNC_DISABLED')
  if (gate.defaultDenied || (gate.tenantAllowlist.size > 0 && !gate.tenantAllowlist.has(account.tenant_id))) {
    return stopped('TENANT_NOT_ADMITTED')
  }
  if (!isMailEnabled(account)) {
    return stopped('MAIL_DISABLED')
  }
  if (!nextSync) return stopped('NEXT_SYNC_MISSING')
  return {
    sync_health: overdue ? 'overdue' : 'ok',
    sync_health_reason: overdue ? 'SYNC_OVERDUE' : 'SCHEDULED',
    sync_health_since: overdue ? nextSync : null,
    // An overdue IMAP schedule is still enabled and is due for discovery, not switched off.
    effective_sync_enabled: imap || !overdue,
  }
}
