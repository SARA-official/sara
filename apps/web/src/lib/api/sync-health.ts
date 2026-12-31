import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/** Mirrors `SYNC_HEALTH_SCHEMA` in `apps/core/src/routes/integrations-sync-health.ts`. */
export const SYNC_HEALTH_SCHEMA = 'sara.integration-sync-health.v1'

export type SyncRunState = 'running' | 'success' | 'partial' | 'error' | 'never_run'
export type SyncProduct = 'mail' | 'contacts' | 'calendar'

export interface SyncHealthCounters {
  expected_total: number | null
  discovered_total: number | null
  fetched: number | null
  upserted: number | null
  deleted: number | null
  skipped_existing: number | null
  errors: number | null
  progress_percent: number | null
  phase: string | null
  resumable: boolean
  stopped_by_operator: boolean
}

export interface SyncHealthError {
  message: string | null
  code: string | null
  samples: string[]
  stopped_by_operator: boolean
}

export interface SyncProductHealth {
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

export interface SyncHealthProduct {
  product: SyncProduct
  run_id: string | null
  state: SyncRunState
  status: 'success' | 'partial' | 'error' | null
  mode: string | null
  run_trigger: string | null
  started_at: string | null
  finished_at: string | null
  duration_ms: number | null
  counters: SyncHealthCounters
  error: SyncHealthError | null
  /** Optional while Core and Web are being published independently. */
  health?: SyncProductHealth
}

export interface SyncHealthAccount {
  integration_account_id: string
  provider: string
  account_label: string | null
  account_email: string | null
  account_status: string
  heartbeat_sync_enabled: boolean
  products: SyncHealthProduct[]
}

export interface SyncHealthResponse {
  schema: string
  generated_at: string
  totals: {
    accounts: number
    products: number
    running: number
    success: number
    partial: number
    error: number
    never_run: number
    with_error_payload: number
  }
  accounts: SyncHealthAccount[]
}

export async function getSyncHealth(options?: {
  product?: SyncProduct | SyncProduct[]
  includeDisconnected?: boolean
}): Promise<SyncHealthResponse> {
  const params = new URLSearchParams()
  if (options?.product) {
    const products = Array.isArray(options.product) ? options.product : [options.product]
    if (products.length > 0) params.set('product', products.join(','))
  }
  if (options?.includeDisconnected) params.set('include_disconnected', 'true')

  const query = params.toString()
  const url = `${getApiBaseUrl()}/api/integrations/sync-health${query ? `?${query}` : ''}`
  const response = await fetch(url, { headers: await getAuthHeaders(), cache: 'no-store' })
  if (!response.ok) {
    throw new Error(`Failed to fetch sync health: ${response.status} ${response.statusText}`)
  }
  return response.json()
}
