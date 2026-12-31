// pnpm test-db run --mode schema-v1 --timeout 180 -- pnpm exec tsx scripts/test-db/prove-workbench-request.ts
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import type { Database } from '../../apps/core/src/config/database'
import { installTenantContextPoolHardening } from '../../apps/core/src/config/tenant-context-pool'
import { runWithDatabaseTenantContext } from '../../apps/core/src/services/DatabaseTenantContext'
import { runPreparedWorkbenchRead } from '../../apps/core/src/services/prepared-metadata/PreparedObjectWorkbenchRequest'
import { assertSafeIntegrationDatabase, verifyIntegrationDatabaseIdentity } from '../validation/integration-database'

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'
const context = (tenantId: string) => ({ tenantId, userId: randomUUID(), tenantRole: 'admin', isPlatformAdmin: false })
const isPgError = (message: RegExp) => (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === '57014' && message.test(error.message)

async function main() {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const target = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(target, environment)
  const admin = new pg.Client({ connectionString: target.url })
  await admin.connect()
  // A disposable login uses exactly the runtime role's policies and owns both backends.
  // No superuser or pg_signal_backend grant is available to the cancellation connection.
  const role = `sara_test_workbench_${randomBytes(8).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  let roleCreated = false
  let db: Kysely<Database> | undefined
  try {
    const index = await admin.query(`SELECT pg_get_indexdef(indexrelid) AS definition,
      pg_get_expr(indpred, indrelid) AS predicate, indisvalid, indisready
      FROM pg_index WHERE indexrelid = 'public.idx_object_ref_workbench_recent'::regclass`)
    assert.equal(index.rowCount, 1)
    assert.match(index.rows[0].definition, /\(tenant_id, updated_at DESC, id DESC\)/)
    assert.equal(index.rows[0].predicate, '(deleted_at IS NULL)')
    assert.equal(index.rows[0].indisvalid, true)
    assert.equal(index.rows[0].indisready, true)
    const history = await admin.query(`SELECT count(*)::int AS count
      FROM sara_migrations.flyway_schema_history WHERE version = '20261027133800' AND success`)
    assert.equal(history.rows[0].count, 1)

    await admin.query(`CREATE ROLE ${role} LOGIN INHERIT NOSUPERUSER NOBYPASSRLS
      NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${password}'`)
    roleCreated = true
    await admin.query(`GRANT sara_app TO ${role}`)
    const runtimeUrl = new URL(target.url)
    runtimeUrl.username = role
    runtimeUrl.password = password
    const connectionString = runtimeUrl.toString()
    const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 2_000 })
    installTenantContextPoolHardening(pool)
    db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
    const runtimeDb = db
    const cancellationErrors: unknown[] = []
    const onCancelError = (error: unknown) => { cancellationErrors.push(error) }
    const baseline = await sql<{ timeout: string }>`SELECT current_setting('statement_timeout') AS timeout`.execute(runtimeDb)
    let backendPid = 0
    const controller = new AbortController()
    let abortStartedAt = 0
    await runWithDatabaseTenantContext(context(tenantA), async () => {
      await assert.rejects(runPreparedWorkbenchRead(runtimeDb, connectionString, controller.signal,
        async (transaction) => {
          const settings = await sql<{ timeout: string; pid: number; tenant: string; superuser: boolean; bypass: boolean }>`
            SELECT current_setting('statement_timeout') AS timeout, pg_backend_pid() AS pid,
              public.app_current_tenant_id()::text AS tenant, rolsuper AS superuser, rolbypassrls AS bypass
            FROM pg_roles WHERE rolname = current_user
          `.execute(transaction)
          assert.equal(settings.rows[0]!.timeout, '30s')
          assert.equal(settings.rows[0]!.tenant, tenantA)
          assert.equal(settings.rows[0]!.superuser, false)
          assert.equal(settings.rows[0]!.bypass, false)
          backendPid = settings.rows[0]!.pid
          const timer = setTimeout(() => { abortStartedAt = performance.now(); controller.abort() }, 100)
          try { return await sql`SELECT pg_sleep(20)`.execute(transaction) }
          finally { clearTimeout(timer) }
        }, onCancelError), isPgError(/canceling statement due to user request/))
    })
    const cancellationMs = performance.now() - abortStartedAt
    assert.ok(abortStartedAt > 0 && cancellationMs < 3_000, `cancellation took ${cancellationMs}ms`)
    assert.deepEqual(cancellationErrors, [])
    // A single physical connection is reused: late cancellation must not hit this next request.
    await runWithDatabaseTenantContext(context(tenantB), async () => {
      const result = await sql<{ pid: number; tenant: string; can_access_a: boolean; timeout: string }>`
        SELECT pg_backend_pid() AS pid, public.app_current_tenant_id()::text AS tenant,
          coalesce(public.app_can_access_tenant(${tenantA}::uuid), false) AS can_access_a,
          current_setting('statement_timeout') AS timeout, pg_sleep(0.2)
      `.execute(runtimeDb)
      assert.equal(result.rows[0]!.pid, backendPid)
      assert.equal(result.rows[0]!.tenant, tenantB)
      assert.equal(result.rows[0]!.can_access_a, false)
      assert.equal(result.rows[0]!.timeout, baseline.rows[0]!.timeout)
    })
    const cleared = await sql<{ tenant: string; elevated: boolean }>`
      SELECT coalesce(public.app_current_tenant_id()::text, '') AS tenant,
        public.app_is_platform_admin() AS elevated
    `.execute(runtimeDb)
    assert.deepEqual(cleared.rows, [{ tenant: '', elevated: false }])
    // Exercise the independent SQL deadline without a client abort.
    await runWithDatabaseTenantContext(context(tenantA), async () => {
      await assert.rejects(runPreparedWorkbenchRead(runtimeDb, connectionString, new AbortController().signal,
        transaction => sql`SELECT pg_sleep(31)`.execute(transaction), onCancelError),
      isPgError(/canceling statement due to statement timeout/))
    })
    const afterTimeout = await sql<{ timeout: string; healthy: number }>`
      SELECT current_setting('statement_timeout') AS timeout, 1 AS healthy
    `.execute(runtimeDb)
    assert.deepEqual(afterTimeout.rows, [{ timeout: baseline.rows[0]!.timeout, healthy: 1 }])
    assert.deepEqual(cancellationErrors, [])
    console.log(JSON.stringify({ result: 'PASS', index: 'idx_object_ref_workbench_recent',
      migration_count: 1, cancellation_ms: Math.round(cancellationMs),
      role: 'non-superuser runtime role', statement_timeout: '30s; restored after rollback',
      pool_reuse: 'same backend healthy; tenant context cleared and isolated' }))
  } finally {
    await db?.destroy()
    if (roleCreated) await admin.query(`DROP ROLE ${role}`)
    await admin.end()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
