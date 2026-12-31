import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { isTransientProviderSyncError } from '../heartbeat/backoff'
import { accountNeedsOAuthReconnect, isOAuthGrantRevoked } from './OAuthReconnectRequired'

export type IntegrationSyncProduct = 'mail' | 'contacts' | 'calendar'
export const INTEGRATION_SYNC_SILENCE_DEFAULT_MINUTES = 120
export function integrationSyncSilenceMinutes(): number {
  const value = Number(process.env.INTEGRATION_SYNC_SILENCE_THRESHOLD_MINUTES)
  return Number.isInteger(value) && value >= 1 && value <= 10080
    ? value : INTEGRATION_SYNC_SILENCE_DEFAULT_MINUTES
}
export interface IntegrationProductHealth {
  state: 'ok' | 'behind' | 'sign_in_needed' | 'provider_slow' | 'broken'
  enabled: boolean
  since: string | null
  last_success_at: string | null
  last_error_at: string | null
  error_code: string | null
  alarm_after_minutes: number
  alarm_due_at: string | null
  alarm_active: boolean
}
export interface SyncHealthRow {
  integration_account_id: string
  provider: string
  account_label: string | null
  account_email: string | null
  account_status: string
  heartbeat_sync_enabled: boolean
  product: IntegrationSyncProduct
  run_id: string | null
  status: 'success' | 'partial' | 'error' | null
  mode: string | null
  run_trigger: string | null
  started_at: Date | null
  finished_at: Date | null
  counters: Record<string, unknown> | null
  error: Record<string, unknown> | null
  user_id: string
  account_created_at: Date | string
  account_error: Record<string, unknown> | null
  capabilities: Record<string, unknown> | null
  last_success_at: Date | string | null
  first_failure_at: Date | string | null
  last_error_at: Date | string | null
  last_error: Record<string, unknown> | null
  health?: IntegrationProductHealth
}
function iso(value: Date | string | null | undefined): string | null {
  const time = value ? new Date(value).getTime() : NaN
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

/** One measured product projection feeds both the account card and the existing monitor. */
export function integrationProductHealth(row: SyncHealthRow, enabled: boolean,
  now = new Date(), minutes = integrationSyncSilenceMinutes()): IntegrationProductHealth {
  const lastSuccess = iso(row.last_success_at)
  const error = row.last_error
  const reconnect = accountNeedsOAuthReconnect({status:row.account_status,last_heartbeat_error:row.account_error}) || isOAuthGrantRevoked(error)
  const message = error ? JSON.stringify(error) : ''
  const since = iso(row.first_failure_at) ?? lastSuccess ?? iso(row.account_created_at)
  const boundary = lastSuccess ?? iso(row.account_created_at)
  const due = boundary ? new Date(Date.parse(boundary) + minutes * 60000).toISOString() : null
  const behind = !lastSuccess || (due !== null && Date.parse(due) <= now.getTime())
  const state = reconnect ? 'sign_in_needed' : row.last_error_at
    ? isTransientProviderSyncError(new Error(message)) || /HTTP[ :]+429|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN/i.test(message)
      ? 'provider_slow' : 'broken'
    : behind ? 'behind' : 'ok'
  return {state,enabled,since:state==='ok'?null:since,last_success_at:lastSuccess,
    last_error_at:iso(row.last_error_at),error_code:typeof error?.code==='string'?error.code:null,
    alarm_after_minutes:minutes,alarm_due_at:due,
    alarm_active:enabled && !reconnect && due!==null && Date.parse(due)<=now.getTime()}
}

export async function readIntegrationProductSyncHealth(db: Kysely<Database>, scope: {
  tenantId: string; userId?: string; products?: readonly IntegrationSyncProduct[]; includeDisconnected?: boolean
}, now = new Date()): Promise<SyncHealthRow[]> {
  const products = scope.products ?? ['mail','contacts','calendar']
  const result = await sql<SyncHealthRow>`
    SELECT ia.id::text AS integration_account_id,ia.user_id::text AS user_id,
      ia.provider::text AS provider,ia.account_label,ia.account_email,
      ia.status::text AS account_status,ia.heartbeat_sync_enabled,
      ia.created_at AS account_created_at,ia.last_heartbeat_error AS account_error,ia.capabilities,
      p.product::text AS product,latest.id::text AS run_id,latest.status,
      latest.mode::text AS mode,latest.run_trigger::text AS run_trigger,
      latest.started_at,latest.finished_at,latest.counters,latest.error,
      successful.finished_at AS last_success_at,failed.first_failure_at,
      recent_error.started_at AS last_error_at,recent_error.error AS last_error
    FROM integration_account ia
    CROSS JOIN unnest(${sql.val(products)}::text[]) p(product)
    LEFT JOIN LATERAL (
      SELECT sr.id,sr.status,sr.mode,sr.run_trigger,sr.started_at,sr.finished_at,sr.counters,sr.error
      FROM sync_run sr WHERE sr.integration_account_id=ia.id AND sr.tenant_id=ia.tenant_id
        AND sr.user_id=ia.user_id AND sr.product=p.product
      ORDER BY sr.started_at DESC,sr.id DESC LIMIT 1
    ) latest ON TRUE
    LEFT JOIN LATERAL (
      SELECT sr.finished_at FROM sync_run sr WHERE sr.integration_account_id=ia.id AND sr.tenant_id=ia.tenant_id
        AND sr.user_id=ia.user_id AND sr.product=p.product AND sr.status='success'
        AND sr.error IS NULL AND sr.finished_at IS NOT NULL
      ORDER BY sr.finished_at DESC LIMIT 1
    ) successful ON TRUE
    -- Scalar cutoff lets PostgreSQL use the failure index range under RLS.
    LEFT JOIN LATERAL (
      SELECT min(sr.started_at) AS first_failure_at FROM sync_run sr
      WHERE sr.integration_account_id=ia.id AND sr.tenant_id=ia.tenant_id AND sr.user_id=ia.user_id
        AND sr.product=p.product AND (sr.status='error' OR sr.error IS NOT NULL)
        AND sr.started_at>(SELECT coalesce(successful.finished_at,ia.created_at))
    ) failed ON TRUE
    LEFT JOIN LATERAL (
      SELECT sr.error,sr.started_at FROM sync_run sr WHERE sr.integration_account_id=ia.id
        AND sr.tenant_id=ia.tenant_id AND sr.user_id=ia.user_id AND sr.product=p.product
        AND (sr.status='error' OR sr.error IS NOT NULL)
        AND sr.started_at>(SELECT coalesce(successful.finished_at,ia.created_at))
      ORDER BY sr.started_at DESC,sr.id DESC LIMIT 1
    ) recent_error ON TRUE
    WHERE ia.tenant_id::text=${scope.tenantId}
      ${scope.userId ? sql`AND ia.user_id::text=${scope.userId}` : sql``}
      AND ia.provider<>'sara' AND ia.deleted_at IS NULL
      ${scope.includeDisconnected ? sql`` : sql`AND ia.status<>'revoked'`}
    ORDER BY ia.provider,ia.account_label,ia.id,p.product
  `.execute(db)
  const {integrationAccountService} = await import('./IntegrationAccountService')
  const {integrationSyncProfileService} = await import('./IntegrationSyncProfileService')
  const enabledByAccount = new Map<string, Set<string>>()
  for (const row of result.rows) {
    let enabled = enabledByAccount.get(row.integration_account_id)
    if (!enabled) {
      const provider = row.provider
      if (provider==='google'||provider==='microsoft'||provider==='imap') {
        const profile=await integrationSyncProfileService.getProfile(scope.tenantId,row.user_id,provider)
        enabled=new Set(integrationAccountService.getAccountAutoSyncProducts({capabilities:row.capabilities},profile.periodic_sync_products))
      } else enabled=new Set()
      enabledByAccount.set(row.integration_account_id,enabled)
    }
    const active=row.heartbeat_sync_enabled && (row.account_status==='active'||row.account_status==='error')
    row.health=integrationProductHealth(row,active && enabled.has(row.product==='mail'?'email':row.product),now)
  }
  return result.rows
}
