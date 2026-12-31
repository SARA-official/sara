/**
 * The connector-fetch lane must not report a failed provider sync as a successful fetch.
 *
 * `IntegrationSyncService.runProviderSync` never throws a per-product failure: it catches each one
 * and folds it into `{ success: false, errors: [...] }` so a dead calendar cannot cancel mail.
 * Historically, `executeConnectorFetch` read only the synced counts out of that value, so a sync
 * in which *every* product failed - the shape produced by a dead OAuth grant, where
 * `getValidAccessToken` throws `invalid_grant` before any `sync_run` is ever inserted - travelled
 * the success path. The cases below verify the current executor reports that failure and that a
 * later successful lease release clears the old account error.
 *
 * Measured on the live shared database on 2026-09-17: `connector.fetch` for the owner's Google and
 * Microsoft accounts had status `success` every 60 seconds, `processing_attempts = 0`, zero rows in
 * `user_notification`, and the newest `sync_run` was 2026-08-31 - seventeen days of a green pipeline
 * over an integration that had not moved a single row.
 *
 * Both poles are proven here against a real PostgreSQL, because the failure mode is precisely a
 * green state: a test that only asserts the failing case cannot tell "the executor now reports
 * errors" from "the executor now reports everything as an error".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { claimIntegrationLease } from '../../heartbeat/lease'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  cleanupTenant,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from './test-fixtures'

const runProviderSync = vi.fn()

vi.mock('../../services/IntegrationSyncProfileService', () => ({
  integrationSyncProfileService: {
    getProfile: async () => ({
      periodic_sync_products: ['calendar', 'email'],
      default_account_scope: 'connected_account',
      calendar_preferences: { range_mode: 'months', months_back: 6 },
      contacts_preferences: { limit_mode: 'all', limit: null },
      email_preferences: { range_mode: 'months', months_back: 6, max_results: 50 },
    }),
  },
}))

vi.mock('../../services/IntegrationSyncService', () => ({
  integrationSyncService: {
    getAccountAutoSyncProducts: () => ['calendar', 'email'],
    buildRequestFromProfile: (profile: any, options: any) => ({ ...profile, ...options }),
    runProviderSync: (input: unknown) => runProviderSync(input),
  },
}))

vi.mock('../../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    getAccountAutoSyncProducts: () => ['calendar', 'email'],
  },
}))

/** The exact shape `runProviderSync` returns when a dead OAuth grant kills every product. */
const DEAD_GRANT_RESULT = {
  success: false,
  account_scope: 'connected_account',
  accounts_scanned: 1,
  results: {
    calendar: {
      success: false,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: ['google calendar sync failed: invalid_grant'],
    },
    email: {
      success: false,
      synced_count: 0,
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: ['google email sync failed: invalid_grant'],
    },
  },
  accounts: [],
  errors: ['google calendar sync failed: invalid_grant', 'google email sync failed: invalid_grant'],
}

const HEALTHY_RESULT = {
  success: true,
  account_scope: 'connected_account',
  accounts_scanned: 1,
  results: {
    calendar: {
      success: true,
      synced_count: 3,
      created: 3,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    },
    email: {
      success: true,
      synced_count: 7,
      created: 7,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: [],
    },
  },
  accounts: [],
}

function stubJob(tenantId: string, accountId: string, workerId: string) {
  return {
    data: { tenant_id: tenantId, account_id: accountId, worker_id: workerId },
    log: async () => {},
  } as any
}

async function executeConnectorFetchAsWorker(
  tenantId: string,
  accountId: string,
  workerId: string
) {
  const { executeConnectorFetch } = await import('../../heartbeat/executors/connectorFetchExecutor')
  return runWithDatabaseTenantContext(
    { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
    () => executeConnectorFetch(stubJob(tenantId, accountId, workerId))
  )
}

describe('connector fetch failure reporting', () => {
  let db: Kysely<Database>
  let tenantId: string
  let userId: string
  let accountId: string
  const workerId = 'connector-failure-reporting-worker'

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    userId = id()
    await ensureTenant(db, tenantId)
    accountId = await createIntegrationAccount(db, { tenantId, userId, provider: 'google' })
    runProviderSync.mockReset()
  })

  afterEach(async () => {
    await db.deleteFrom('user_notification').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('pipeline_run').where('tenant_id', '=', tenantId).execute()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  async function claim(): Promise<void> {
    const claimed = await claimIntegrationLease(db, tenantId, accountId, {
      worker_id: workerId,
      lease_duration_seconds: 120,
    })
    expect(claimed.claimed).toBe(true)
  }

  async function readAccount() {
    return db
      .selectFrom('integration_account')
      .select(['processing_attempts', 'next_retry_at', 'last_heartbeat_error'])
      .where('id', '=', accountId)
      .executeTakeFirstOrThrow()
  }

  async function readConnectorRun() {
    return db
      .selectFrom('pipeline_run')
      .select(['status', 'last_error_code', 'last_error_message'])
      .where('tenant_id', '=', tenantId)
      .where('object_id', '=', accountId)
      .where('lane', '=', 'connector.fetch')
      .orderBy('updated_at', 'desc')
      .executeTakeFirstOrThrow()
  }

  /** The notification write is fire-and-forget inside `releaseIntegrationLease`. */
  async function waitForIntegrationIssue(timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const row = await db
        .selectFrom('user_notification')
        .select(['type', 'severity', 'title', 'metadata', 'resolved_at'])
        .where('tenant_id', '=', tenantId)
        .where('entity_id', '=', accountId)
        .where('type', '=', 'integration.issue')
        .executeTakeFirst()
      if (row) return row
      if (Date.now() > deadline) return null
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }

  it('records a provider sync in which every product failed as a failed fetch', async () => {
    runProviderSync.mockResolvedValue(DEAD_GRANT_RESULT)

    await claim()
    const result = await executeConnectorFetchAsWorker(tenantId, accountId, workerId)

    expect(result.success).toBe(false)
    expect(result.error).toContain('invalid_grant')

    const run = await readConnectorRun()
    expect(run.status).toBe('error')
    expect(run.last_error_code).toBe('SYNC_ERROR')
    expect(run.last_error_message).toContain('invalid_grant')

    const account = await readAccount()
    // The error release is the only writer that leaves the *current* cause on the account row:
    // `heartbeat_release_integration_lease` stores `COALESCE(p_error, last_heartbeat_error)`, so a
    // success release can never replace a stale error with the truth.
    expect((account.last_heartbeat_error as any)?.message).toContain('invalid_grant')
    expect(account.processing_attempts).toBe(1)
    expect(account.next_retry_at).not.toBeNull()

    const notification = await waitForIntegrationIssue()
    expect(notification).not.toBeNull()
    expect(notification?.resolved_at).toBeNull()
    expect((notification?.metadata as any)?.error_class).toBe('invalid_grant')
  })

  it('still records a fully successful provider sync as a successful fetch', async () => {
    await sql`
      UPDATE integration_account
      SET connector_key = 'google'
      WHERE tenant_id = ${tenantId} AND id = ${accountId}
    `.execute(db)
    runProviderSync.mockResolvedValue(HEALTHY_RESULT)

    await claim()
    const result = await executeConnectorFetchAsWorker(tenantId, accountId, workerId)

    expect(result.success).toBe(true)
    expect(result.messages_processed).toBe(10)

    const run = await readConnectorRun()
    expect(run.status).toBe('success')

    const account = await readAccount()
    expect(account.processing_attempts).toBe(0)

    expect(await waitForIntegrationIssue(1_500)).toBeNull()
  })

  it('denies generic and unsupported stale jobs before pipeline or provider work', async () => {
    await claim()
    const before = await db
      .selectFrom('integration_account')
      .select(['processing_attempts', 'processing_lease_until', 'processing_lease_owner'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', accountId)
      .executeTakeFirstOrThrow()

    await sql`
      UPDATE integration_account
      SET provider = NULL,
          connector_key = 'pipedrive',
          is_primary = false,
          heartbeat_sync_enabled = false,
          enabled_products = '{"mail":false,"contacts":false,"calendar":false}'::jsonb
      WHERE tenant_id = ${tenantId} AND id = ${accountId}
    `.execute(db)
    const genericResult = await executeConnectorFetchAsWorker(tenantId, accountId, workerId)
    expect(genericResult).toMatchObject({
      success: false,
      messages_processed: 0,
      error: expect.stringContaining('Unsupported native sync account'),
    })

    await sql`
      UPDATE integration_account
      SET provider = 'sara', connector_key = NULL
      WHERE tenant_id = ${tenantId} AND id = ${accountId}
    `.execute(db)
    const invalidResult = await executeConnectorFetchAsWorker(tenantId, accountId, workerId)

    expect(invalidResult).toMatchObject({
      success: false,
      messages_processed: 0,
      error: expect.stringContaining('Unsupported native sync account'),
    })
    expect(runProviderSync).not.toHaveBeenCalled()
    expect(
      await db
        .selectFrom('pipeline_run')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('object_id', '=', accountId)
        .where('lane', '=', 'connector.fetch')
        .execute()
    ).toEqual([])

    const after = await db
      .selectFrom('integration_account')
      .select(['processing_attempts', 'processing_lease_until', 'processing_lease_owner'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', accountId)
      .executeTakeFirstOrThrow()
    expect(after).toEqual(before)
  })

  it('clears a prior sync failure after a successful lease release', async () => {
    // A failed release must preserve the provider error and retry state. After a later successful
    // release, the account error and processing attempt count must clear together.
    const { releaseIntegrationLease } = await import('../../heartbeat/lease')

    await claim()
    await releaseIntegrationLease(db, tenantId, accountId, workerId, false, {
      next_retry_at: new Date(Date.now() + 120_000),
      error: { code: 'SYNC_ERROR', message: 'could not determine data type of parameter $1' },
    })
    const afterFailure = await readAccount()
    expect(afterFailure.processing_attempts).toBe(1)
    expect(afterFailure.last_heartbeat_error).toMatchObject({
      message: 'could not determine data type of parameter $1',
    })

    await claim()
    await releaseIntegrationLease(db, tenantId, accountId, workerId, true, {
      next_sync_at: new Date(Date.now() + 60_000),
    })

    const afterSuccess = await readAccount()
    expect(afterSuccess.processing_attempts).toBe(0)
    expect(afterSuccess.last_heartbeat_error).toBeNull()
  })
})
