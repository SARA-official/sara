import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { isMailEnabled } from '../services/IntegrationAccountService'

const providers = ['google', 'microsoft', 'imap', 'caldav'] as const
const products = ['mail', 'calendar'] as const
type Provider = typeof providers[number]
type Product = typeof products[number]
type Connection = 'connected' | 'pending' | 'unknown'
type InitialSync = 'pending' | 'syncing' | 'synced' | 'failed' | 'unknown'
type Scope = { tenantId: string; userId: string }

interface ProviderStatus {
  account: Connection
  mailbox: Connection
  calendar: Connection
  initialSync: InitialSync
}

interface AccountEvidence {
  id: string
  provider: Provider
  provider_account_id: string
  status: 'active' | 'revoked' | 'error' | 'paused'
  enabled_products: unknown
  heartbeat_sync_enabled: boolean | null
  next_sync_at: Date | null
  processing_lease_until: Date | null
  /** The mailbox belongs to iCloud; its card covers mail and calendar together. */
  icloud_mailbox?: boolean
}

interface SyncEvidence {
  account_id: string
  product: Product
  has_success: boolean
  latest_status: 'success' | 'error' | 'partial' | null
  latest_finished_at: Date | null
}

function productConnection(account: AccountEvidence, product: Product): Connection {
  if ((account.provider === 'imap' && product === 'calendar') ||
    (account.provider === 'caldav' && product === 'mail')) return 'pending'
  if (account.status === 'revoked') return 'pending'
  if (account.status !== 'active') return 'unknown'
  if (account.provider === 'imap' && product === 'mail') {
    return account.heartbeat_sync_enabled === null ? 'unknown' : isMailEnabled(account) ? 'connected' : 'pending'
  }
  const enabled = (account.enabled_products as Partial<Record<Product, unknown>> | null)?.[product]
  return typeof enabled !== 'boolean' ? 'unknown' : enabled ? 'connected' : 'pending'
}

function aggregateConnection(states: readonly Connection[]): Connection {
  if (states.includes('connected')) return 'connected'
  return states.includes('unknown') ? 'unknown' : 'pending'
}

function initialSync(account: AccountEvidence, evidence: SyncEvidence | undefined, now: number): InitialSync {
  if (evidence?.has_success) return 'synced'
  if (evidence?.latest_status === 'error') return 'failed'
  if (evidence && !evidence.latest_finished_at) {
    return account.processing_lease_until && new Date(account.processing_lease_until).getTime() > now
      ? 'syncing' : 'unknown'
  }
  if (evidence) return 'unknown'
  return account.heartbeat_sync_enabled && account.next_sync_at ? 'pending' : 'unknown'
}

function aggregateSync(states: readonly InitialSync[]): InitialSync {
  if (states.includes('failed')) return 'failed'
  if (states.includes('unknown')) return 'unknown'
  if (states.includes('syncing')) return 'syncing'
  if (states.includes('pending') || !states.length) return 'pending'
  return 'synced'
}

/** Read-only, tenant/user-scoped facts for the welcome replay. No account repair or credentials. */
export async function readIntegrationOnboardingStatus(
  db: Kysely<Database>, scope: Scope,
): Promise<Record<Provider | 'icloud', ProviderStatus>> {
  const accountRows = await sql<AccountEvidence>`
    SELECT id, provider, provider_account_id, status, enabled_products, heartbeat_sync_enabled,
           next_sync_at, processing_lease_until,
           coalesce(capabilities->'connection'->>'host' ILIKE '%.mail.me.com', false) AS icloud_mailbox
    FROM public.integration_account
    WHERE tenant_id = ${scope.tenantId} AND user_id = ${scope.userId}
      AND scope_type = 'user' AND deleted_at IS NULL
      AND provider IN ('google', 'microsoft', 'imap', 'caldav')
  `.execute(db)
  const accounts = accountRows.rows
  const activeIds = accounts.filter(account => account.status === 'active').map(account => account.id)
  const syncRows = activeIds.length ? await sql<SyncEvidence>`
    SELECT DISTINCT ON (integration_account_id, product)
      integration_account_id AS account_id, product,
      bool_or(status = 'success' AND finished_at IS NOT NULL)
        OVER (PARTITION BY integration_account_id, product) AS has_success,
      status AS latest_status, finished_at AS latest_finished_at
    FROM public.sync_run
    WHERE tenant_id = ${scope.tenantId} AND user_id = ${scope.userId}
      AND integration_account_id = ANY(${activeIds}::uuid[]) AND product IN ('mail', 'calendar')
    ORDER BY integration_account_id, product, started_at DESC, id
  `.execute(db) : { rows: [] }
  const runs = new Map(syncRows.rows.map(row => [`${row.account_id}:${row.product}`, row]))
  const now = Date.now()
  const providerStatus = (provider: Provider, appleOnly = false): ProviderStatus => {
    // iCloud is one card: its mailbox (an IMAP account) and the Apple calendar account.
    const records = accounts.filter(account => appleOnly
      ? account.icloud_mailbox || (account.provider === provider && !account.provider_account_id?.startsWith('dav:'))
      : account.provider === provider && !account.icloud_mailbox)
    const account = aggregateConnection(records.map(record =>
      record.status === 'active' ? 'connected' : record.status === 'revoked' ? 'pending' : 'unknown'))
    const sync = records.flatMap(record => products.flatMap(product => {
      const connection = productConnection(record, product)
      if (connection === 'pending') return []
      if (connection === 'unknown') return ['unknown' as const]
      return [initialSync(record, runs.get(`${record.id}:${product}`), now)]
    }))
    return {
      account,
      mailbox: aggregateConnection(records.map(record => productConnection(record, 'mail'))),
      calendar: aggregateConnection(records.map(record => productConnection(record, 'calendar'))),
      initialSync: aggregateSync(sync),
    }
  }
  return {
    google: providerStatus(providers[0]),
    microsoft: providerStatus(providers[1]),
    imap: providerStatus(providers[2]),
    caldav: providerStatus(providers[3]),
    icloud: providerStatus(providers[3], true),
  }
}
