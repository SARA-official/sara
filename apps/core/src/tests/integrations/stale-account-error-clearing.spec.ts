/**
 * A stored account error must not outlive the credential it was raised against.
 *
 * Owner report 2026-10-01: Microsoft 365 was reconnected and "Sync now" succeeded, yet the
 * account row on Connections still showed an August "Failed to refresh access token ... 401"
 * in red. `integration_account.last_heartbeat_error` was only ever written, never cleared:
 * the OAuth upsert left it untouched on conflict, manual/connect-time sync runs never touch it,
 * and the heartbeat lease release keeps it via COALESCE(p_error, last_heartbeat_error).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
// getDatabase() is read per construction, so the static import is safe with the lazy mock below.
import { IntegrationAccountService } from '../../services/IntegrationAccountService'
import { notificationService } from '../../services/NotificationService'

const recorded = vi.hoisted(() => ({
  queries: [] as Array<{ sql: string; parameters: unknown[] }>,
}))

const row = {
  id: 'acc-1',
  tenant_id: 'tenant-1',
  user_id: 'user-1',
  provider: 'microsoft',
  account_email: 'owner@example.com',
  account_label: 'owner@example.com',
  provider_account_id: 'ms-user-1',
  provider_tenant_id: null,
  oauth_client_config_id: 'cfg-1',
  is_primary: true,
  status: 'active',
  enabled_products: { mail: true, contacts: true, calendar: true },
  capabilities: {},
  delta_cursor: {},
  last_full_sync_at: null,
  last_delta_sync_at: null,
  heartbeat_sync_enabled: false,
  next_sync_at: null,
  processing_lease_until: null,
  processing_lease_owner: null,
  processing_attempts: 0,
  next_retry_at: null,
  last_heartbeat_error: null,
  created_at: new Date(),
  updated_at: new Date(),
  // sync_run columns, for completeSyncRun's lookup
  integration_account_id: 'acc-1',
  product: 'calendar',
}

const db = vi.hoisted(() => ({ instance: null as unknown }))

vi.mock('../../config/database', () => ({ getDatabase: () => db.instance }))
vi.mock('../../services/EncryptionService', () => ({
  encryptionService: { encrypt: vi.fn(async (value: string) => `enc:${value.length}`) },
}))
vi.mock('../../services/NotificationService', () => ({
  notificationService: {
    resolveIntegrationIssue: vi.fn(async () => undefined),
    upsertIntegrationIssue: vi.fn(async () => undefined),
  },
}))

class RecordingConnection implements DatabaseConnection {
  async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
    recorded.queries.push({ sql: query.sql, parameters: [...query.parameters] })
    const isRead = /^\s*select/i.test(query.sql) || /returning/i.test(query.sql)
    // upsertOAuthSecret looks for an existing secret first; report none so it inserts.
    if (/from "integration_secret"/i.test(query.sql)) return { rows: [] }
    return { rows: (isRead ? [row] : []) as R[] }
  }
  // eslint-disable-next-line require-yield
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error('not supported')
  }
}

class RecordingDriver implements Driver {
  async init() {}
  async acquireConnection() {
    return new RecordingConnection()
  }
  async beginTransaction() {}
  async commitTransaction() {}
  async rollbackTransaction() {}
  async releaseConnection() {}
  async destroy() {}
}

db.instance = new Kysely<any>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new RecordingDriver(),
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

const clearingUpdates = () =>
  recorded.queries.filter(
    (q) =>
      /^update "integration_account"/i.test(q.sql) && /"last_heartbeat_error" = \$\d+/.test(q.sql)
  )

describe('stale account error clearing', () => {
  beforeEach(() => {
    recorded.queries.length = 0
  })

  it('an OAuth reconnect clears the stored error of the existing account', async () => {
    const service = new IntegrationAccountService()
    await service.upsertOAuthAccount({
      tenantId: 'tenant-1',
      userId: 'user-1',
      provider: 'microsoft',
      providerAccountId: 'ms-user-1',
      accountEmail: 'owner@example.com',
      accountLabel: 'owner@example.com',
      providerTenantId: null,
      oauthClientConfigId: 'cfg-1',
      accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh',
      scopes: ['Mail.Read'],
      expiresAt: new Date(Date.now() + 3600_000),
      enabledProducts: { calendar: true, contacts: true, mail: true },
      metadata: {},
    } as any)

    const upsert = recorded.queries.find((q) => /^insert into "integration_account"/i.test(q.sql))
    expect(upsert).toBeDefined()
    const conflictClause = upsert!.sql.slice(upsert!.sql.search(/on conflict/i))
    expect(conflictClause).toMatch(/"last_heartbeat_error" = \$\d+/)
    const index = Number(conflictClause.match(/"last_heartbeat_error" = \$(\d+)/)![1]) - 1
    expect(upsert!.parameters[index]).toBeNull()
  })

  it('a successful sync run clears the stored error; a failed one does not', async () => {
    const service = new IntegrationAccountService()

    await service.completeSyncRun('run-1', 'success', { synced: 3 })
    expect(clearingUpdates()).toHaveLength(1)
    expect(clearingUpdates()[0].parameters).toContain('acc-1')

    recorded.queries.length = 0
    await service.completeSyncRun('run-2', 'error', {}, { message: 'boom' })
    expect(clearingUpdates()).toHaveLength(0)
  })
})

describe('reconnect resolves the account issue', () => {
  it('an OAuth reconnect resolves open integration issues for that account', async () => {
    const service = new IntegrationAccountService()
    await service.upsertOAuthAccount({
      tenantId: 'tenant-1',
      userId: 'user-1',
      provider: 'google',
      providerAccountId: 'g-user-1',
      accountEmail: 'owner@example.com',
      accessToken: 'fresh-access',
      scopes: [],
      enabledProducts: { calendar: true, contacts: true, mail: true },
      metadata: {},
    } as any)
    expect(notificationService.resolveIntegrationIssue).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      accountId: 'acc-1',
    })
  })
})
