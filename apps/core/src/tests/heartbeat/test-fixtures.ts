import { CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { randomUUID } from 'crypto'
import { createDatabase, type Database } from '../../config/database'
import { env } from '../../config/env'
import { assertTenantContextTestDatabaseEnvironment } from './tenant-context-test-database'
export { requireDraftMigrationTestDatabaseUrl } from './tenant-context-test-database'

export function createTestDb(): Kysely<Database> {
  if (process.env.SARA_INTEGRATION_TESTS !== '1') {
    throw new Error(
      'DB-backed tests require the explicit integration-test runner; use pnpm --filter @sara/core test:integration.'
    )
  }
  const connectionString = process.env.SARA_TEST_ADMIN_DATABASE_URL
  if (!connectionString) {
    throw new Error('SARA_TEST_ADMIN_DATABASE_URL is required for DB-backed tests.')
  }
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        connectionString,
        max: 4,
      }),
    }),
  })
}

/**
 * Integration database using Core's production tenant-context connection boundary.
 *
 * Use this only when the behavior under test depends on AsyncLocal worker identity becoming the
 * session GUCs consumed by forced RLS or tenant-checked SECURITY DEFINER functions.
 */
export function createTenantContextTestDb(): Kysely<Database> {
  assertTenantContextTestDatabaseEnvironment({
    integrationTests: process.env.SARA_INTEGRATION_TESTS,
    databaseIdentity: process.env.SARA_TEST_DATABASE_IDENTITY,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    adminDatabaseUrl: process.env.SARA_TEST_ADMIN_DATABASE_URL,
    // createDatabase() consumes the validated import-time value, so the guard must bind that exact
    // value rather than a mutable process.env value observed later.
    runtimeDatabaseUrl: env.DATABASE_URL,
  })
  return createDatabase()
}

export function id(): string {
  return randomUUID()
}

export async function ensureTenant(db: Kysely<Database>, tenantId: string): Promise<void> {
  await db
    .insertInto('tenant')
    .values({
      id: tenantId,
      name: `hb-${tenantId.slice(0, 8)}`,
      created_at: new Date(),
    })
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()
}

// Standalone seed writes need tenant identity until deferred source triggers fire.
// Existing transactions keep their caller's own connection and context.
export async function scopedFixtureWrite<T>(
  db: Kysely<Database>,
  tenantId: string,
  write: (trx: Kysely<Database>) => Promise<T>
): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
    return write(trx)
  })
}

/** scopedFixtureWrite for seeds written as plain SQL with positional parameters. */
export function scopedFixtureSql<T>(
  db: Kysely<Database>,
  tenantId: string,
  write: (client: { query: (text: string, values?: unknown[]) => Promise<unknown> }) => Promise<T>
): Promise<T> {
  return scopedFixtureWrite(db, tenantId, (trx) =>
    write({ query: (text, values = []) => trx.executeQuery(CompiledQuery.raw(text, values)) })
  )
}

export async function createIntegrationAccount(
  db: Kysely<Database>,
  params: {
    tenantId: string
    userId: string
    accountId?: string
    heartbeatSyncEnabled?: boolean
    nextSyncAt?: Date
    nextRetryAt?: Date | null
    provider?: Database['integration_account']['provider']
  }
): Promise<string> {
  if (!db.isTransaction) {
    return scopedFixtureWrite(db, params.tenantId, (trx) => createIntegrationAccount(trx, params))
  }
  const accountId = params.accountId ?? id()
  await db
    .insertInto('integration_account')
    .values({
      id: accountId,
      tenant_id: params.tenantId,
      user_id: params.userId,
      provider: params.provider ?? 'imap',
      account_label: 'Heartbeat Test Account',
      provider_account_id: `acct-${accountId.slice(0, 8)}`,
      status: 'active',
      enabled_products: {},
      capabilities: {},
      delta_cursor: {},
      heartbeat_sync_enabled: params.heartbeatSyncEnabled ?? true,
      next_sync_at: params.nextSyncAt ?? new Date(Date.now() - 60_000),
      next_retry_at: params.nextRetryAt ?? null,
      processing_attempts: 0,
    })
    .execute()

  return accountId
}

export async function createEmailMessage(
  db: Kysely<Database>,
  params: {
    tenantId: string
    userId: string
    accountId: string
    messageId?: string
    spamState?: Database['email_message']['spam_state']
    aiProcessingState?: Database['email_message']['ai_processing_state']
    feedState?: Database['email_message']['feed_state']
    syncState?: string
    direction?: 'inbound' | 'outbound' | null
    spamNextRetryAt?: Date | null
    enrichNextRetryAt?: Date | null
    feedNextRetryAt?: Date | null
  }
): Promise<string> {
  if (!db.isTransaction) {
    return scopedFixtureWrite(db, params.tenantId, (trx) => createEmailMessage(trx, params))
  }
  const messageId = params.messageId ?? id()

  await sql`
    INSERT INTO email_message (
      id, tenant_id, user_id, source_account_id, source_provider, source_object_id,
      subject, received_at, direction, sync_state, spam_state, ai_processing_state,
      feed_state, spam_next_retry_at, enrich_next_retry_at, feed_next_retry_at
    ) VALUES (
      ${messageId}, ${params.tenantId}, ${params.userId}, ${params.accountId}, 'imap',
      ${`msg-${messageId.slice(0, 8)}`}, 'Heartbeat test message', NOW(),
      ${params.direction ?? 'inbound'}, ${params.syncState ?? 'active'},
      ${params.spamState ?? 'pending'}, ${params.aiProcessingState ?? 'pending'},
      ${params.feedState ?? 'pending'}, ${params.spamNextRetryAt ?? null},
      ${params.enrichNextRetryAt ?? null}, ${params.feedNextRetryAt ?? null}
    )
  `.execute(db)

  return messageId
}

export async function cleanupTenant(db: Kysely<Database>, tenantId: string): Promise<void> {
  if (!db.isTransaction) {
    return scopedFixtureWrite(db, tenantId, (trx) => cleanupTenant(trx, tenantId))
  }
  await db.deleteFrom('aggregation_checkpoints').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('object_behavior_scores').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('object_behavior_profile').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('daily_user_metrics').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('activity_events').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('prepared_email_brief').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('email_message').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('integration_account').where('tenant_id', '=', tenantId).execute()
  // Admission invalidation upserts the tenant epoch. Fire it while the tenant exists.
  await db.deleteFrom('object_ref').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
}
