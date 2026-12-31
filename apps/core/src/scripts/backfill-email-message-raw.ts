import { Client, Pool } from 'pg'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { tenantContextProof } from '../config/tenant-context-pool'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { offloadEmailMessageRaw, releaseEmailMessageRaw, restoreEmailMessageRaw } from '../services/EmailSourceObjectStore'
import { setTimeout as pause } from 'node:timers/promises'

/**
 * Resumable one-tenant cold-copy backfill for B29. This command never runs implicitly:
 * --execute is required to write, and operators may use it only after the owner’s separate
 * NIGHT GO. It refuses the shared App/Dev target (54322); the only accepted targets are the isolated Demo
 * DB for an explicitly authorized operator run or a dedicated sara_b29_* copy on test Postgres.
 * Each small batch is one RLS-enforced transaction. Resume is by missing email_message_raw row.
 */
const HELP = `Usage:
  backfill-email-message-raw.ts --tenant UUID --owner UUID --expected-database HOST:PORT/DB
    [--batch-size N] [--pause-ms N] [--max-batches N] [--offload | --restore] [--execute]

DATABASE_URL comes from the environment only. Default mode is dry-run. --execute is a manual
night operation and requires a separate owner NIGHT GO. Never run it on Demo without that GO.
Allowed targets: 127.0.0.1:55322/postgres or 127.0.0.1:25432/sara_b29_*.
--max-batches stops after N committed batches and reports the remaining population; rerun later.
`

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_BATCH_SIZE = 25
const MAX_BATCH_SIZE = 100
const DEFAULT_PAUSE_MS = 1000

type Options = {
  tenantId: string
  ownerId: string
  expectedDatabase: string
  batchSize: number
  pauseMs: number
  maxBatches: number | null
  execute: boolean
  operation: 'copy' | 'offload' | 'restore'
}

type Counts = {
  source_count: number
  cold_count: number
  missing_count: number
  tenant_mismatch_count: number
  metadata_mismatch_count: number
}

function parseOptions(argv: string[]): Options | null {
  if (argv.includes('--help') || argv.includes('-h')) return null
  const allowed = new Set(['--tenant', '--owner', '--expected-database', '--batch-size', '--pause-ms', '--max-batches', '--execute', '--offload', '--restore'])
  const values = new Map<string, string>()
  let execute = false
  let operation: Options['operation'] = 'copy'
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index]!
    if (!allowed.has(name)) throw new Error(`Unknown argument: ${name}`)
    if (name === '--offload' || name === '--restore') {
      if (operation !== 'copy') throw new Error('Choose only one object operation')
      operation = name === '--offload' ? 'offload' : 'restore'
      continue
    }
    if (name === '--execute') {
      if (execute) throw new Error('--execute may be supplied only once')
      execute = true
      continue
    }
    const value = argv[++index]
    if (!value || value.startsWith('--') || values.has(name)) throw new Error(`${name} requires one value and may be supplied only once`)
    values.set(name, value)
  }

  const tenantId = values.get('--tenant') ?? ''
  const ownerId = values.get('--owner') ?? ''
  const expectedDatabase = values.get('--expected-database') ?? ''
  if (!UUID.test(tenantId) || !UUID.test(ownerId)) throw new Error('--tenant and --owner must be UUIDs')
  if (!expectedDatabase) throw new Error('--expected-database is required')

  const positiveInteger = (flag: string, fallback: number, minimum: number, maximum: number) => {
    const raw = values.get(flag)
    if (raw === undefined) return fallback
    if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be an integer`)
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      throw new Error(`${flag} must be between ${minimum} and ${maximum}`)
    }
    return value
  }

  if (operation !== 'copy' && values.has('--batch-size')) throw new Error('Object operations use a fixed batch size of 25')
  return {
    operation,
    tenantId,
    ownerId,
    expectedDatabase,
    batchSize: positiveInteger('--batch-size', DEFAULT_BATCH_SIZE, 1, MAX_BATCH_SIZE),
    pauseMs: positiveInteger('--pause-ms', DEFAULT_PAUSE_MS, 1000, 60000),
    maxBatches: values.has('--max-batches') ? positiveInteger('--max-batches', 1, 1, 1_000_000) : null,
    execute,
  }
}

function targetFor(databaseUrl: string): string {
  let url: URL
  try { url = new URL(databaseUrl) } catch { throw new Error('DATABASE_URL is missing or invalid') }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('DATABASE_URL must use PostgreSQL')
  // pg connection-string query keys can override URI host/port/database. Validate one target only.
  if (url.search || url.hash) throw new Error('DATABASE_URL query/fragment overrides are not allowed')
  if (url.username.length === 0 || url.pathname.length <= 1) throw new Error('DATABASE_URL must identify a database and role')
  const database = decodeURIComponent(url.pathname.slice(1))
  const host = url.hostname
  const port = Number(url.port || '5432')
  const target = `${host}:${port}/${database}`
  const allowed = target === '127.0.0.1:55322/postgres' ||
    host === '127.0.0.1' && port === 25432 && /^sara_b29_[a-z0-9_]+$/i.test(database)
  if (!allowed) throw new Error(`Refusing database target ${host}:${port}/${database}; target is outside the isolated B29 allowlist`)
  return target
}

async function scopedTransaction<T>(client: Client, options: Options, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN')
  try {
    await client.query("SET LOCAL ROLE sara_migration_admin")
    await client.query("SET LOCAL row_security = 'on'")
    await client.query("SET LOCAL statement_timeout = '60s'")
    await client.query("SET LOCAL lock_timeout = '5s'")
    await client.query(
      `SELECT set_config('app.tenant_id', $1, true),
              set_config('app.user_id', $2, true),
              set_config('app.tenant_role', 'admin', true),
              set_config('app.is_platform_admin', 'false', true),
              set_config('app.tenant_proof', $3, true),
              set_config('sara.email_raw_backfill', 'on', true)`,
      [options.tenantId, options.ownerId, tenantContextProof(options.tenantId, options.ownerId, 'admin')],
    )
    await assertRlsIdentity(client, options)
    const result = await work()
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  }
}

async function assertRlsIdentity(client: Client, options: Options): Promise<void> {
  const result = await client.query<{
    role_name: string
    is_superuser: boolean
    bypass_rls: boolean
    row_security: string
    tenant_allowed: boolean
    message_force_rls: boolean
    raw_force_rls: boolean
    raw_table_exists: boolean
    meta_function_exists: boolean
  }>(
    `SELECT current_user AS role_name,
            role.rolsuper AS is_superuser,
            role.rolbypassrls AS bypass_rls,
            current_setting('row_security') AS row_security,
            public.app_can_access_tenant($1::uuid) AS tenant_allowed,
            COALESCE((SELECT c.relforcerowsecurity FROM pg_class c
              WHERE c.oid = 'public.email_message'::regclass), false) AS message_force_rls,
            COALESCE((SELECT c.relforcerowsecurity FROM pg_class c
              WHERE c.oid = to_regclass('public.email_message_raw')), false) AS raw_force_rls,
            to_regclass('public.email_message_raw') IS NOT NULL AS raw_table_exists,
            to_regprocedure('public.email_message_raw_meta_v1(jsonb)') IS NOT NULL AS meta_function_exists
       FROM pg_roles role WHERE role.rolname = current_user`,
    [options.tenantId],
  )
  const row = result.rows[0]
  if (!row || row.role_name !== 'sara_migration_admin' || row.is_superuser || row.bypass_rls ||
      row.row_security !== 'on' || !row.tenant_allowed || !row.message_force_rls || !row.raw_force_rls ||
      !row.raw_table_exists || !row.meta_function_exists) {
    throw new Error('RLS identity/schema check failed; expected forced-RLS sara_migration_admin scoped to the selected tenant')
  }
}

async function readCounts(client: Client, options: Options): Promise<Counts> {
  return scopedTransaction(client, options, async () => {
    const result = await client.query<Counts>(
      `SELECT count(message.id)::int AS source_count,
              count(raw.email_message_id)::int AS cold_count,
              count(*) FILTER (WHERE raw.email_message_id IS NULL)::int AS missing_count,
              count(*) FILTER (WHERE raw.email_message_id IS NOT NULL
                AND raw.tenant_id IS DISTINCT FROM message.tenant_id)::int AS tenant_mismatch_count,
              count(*) FILTER (WHERE raw.email_message_id IS NOT NULL
                AND raw.tenant_id = message.tenant_id
                AND message.raw IS DISTINCT FROM public.email_message_raw_meta_v1(raw.raw))::int AS metadata_mismatch_count
         FROM public.email_message message
         LEFT JOIN public.email_message_raw raw
           ON raw.email_message_id = message.id
        WHERE message.tenant_id = $1::uuid AND message.user_id = $2::uuid`,
      [options.tenantId, options.ownerId],
    )
    return result.rows[0]!
  })
}

async function moveBatch(client: Client, options: Options): Promise<number> {
  return scopedTransaction(client, options, async () => {
    const candidates = await client.query<{ id: string }>(
      `SELECT message.id
         FROM public.email_message message
        WHERE message.tenant_id = $1::uuid AND message.user_id = $2::uuid
          AND NOT EXISTS (SELECT 1 FROM public.email_message_raw raw
            WHERE raw.email_message_id = message.id AND raw.tenant_id = message.tenant_id)
        ORDER BY message.id
        LIMIT $3
        FOR UPDATE OF message SKIP LOCKED`,
      [options.tenantId, options.ownerId, options.batchSize],
    )
    const ids = candidates.rows.map(row => row.id)
    if (ids.length === 0) return 0

    // Copy the complete provider response before replacing the hot JSON with its typed metadata.
    // Re-encode JSONB through text so PostgreSQL cannot retain the source pglz TOAST value.
    // Keep both statements under the same locks and transaction; a crash commits neither half.
    const copied = await client.query(
      `INSERT INTO public.email_message_raw (email_message_id, tenant_id, raw, source_updated_at)
       SELECT message.id, message.tenant_id, message.raw::text::jsonb, message.updated_at
         FROM public.email_message message
        WHERE message.tenant_id = $1::uuid AND message.user_id = $2::uuid
          AND message.id = ANY($3::uuid[])
       ON CONFLICT (email_message_id) DO NOTHING`,
      [options.tenantId, options.ownerId, ids],
    )
    if (copied.rowCount !== ids.length) {
      throw new Error(`Batch copy mismatch: selected ${ids.length}, inserted ${copied.rowCount ?? 0}; rolled back`)
    }

    const updated = await client.query(
      `UPDATE public.email_message message
          SET raw = public.email_message_raw_meta_v1(message.raw)
        WHERE message.tenant_id = $1::uuid AND message.user_id = $2::uuid
          AND message.id = ANY($3::uuid[])
          AND EXISTS (SELECT 1 FROM public.email_message_raw raw
            WHERE raw.email_message_id = message.id AND raw.tenant_id = message.tenant_id
              AND raw.raw IS NOT DISTINCT FROM message.raw)`,
      [options.tenantId, options.ownerId, ids],
    )
    if (updated.rowCount !== ids.length) {
      throw new Error(`Batch move mismatch: selected ${ids.length}, updated ${updated.rowCount ?? 0}; rolled back`)
    }
    return ids.length
  })
}

// Reuse the same forced-RLS identity checks for every object operation transaction.
async function objectOperation(client: Client, options: Options, connectionString: string, isStopped: () => boolean): Promise<void> {
  const predicate = options.operation === 'offload' ? 'r.raw IS NOT NULL' : 'r.raw IS NULL AND r.raw_object_key IS NOT NULL'
  const remaining = async () => scopedTransaction(client, options, async () => {
    const result = await client.query<{ count: string }>(`SELECT count(*)::text AS count
      FROM public.email_message_raw r JOIN public.email_message m ON m.id=r.email_message_id AND m.tenant_id=r.tenant_id
      WHERE r.tenant_id=$1::uuid AND m.user_id=$2::uuid AND ${predicate}`, [options.tenantId, options.ownerId])
    return Number(result.rows[0]!.count)
  })
  const initial = await remaining()
  process.stdout.write(`${JSON.stringify({ phase: 'before', operation: options.operation, mode: options.execute ? 'execute' : 'dry-run', remaining: initial, batch_size: 25 })}\n`)
  if (!options.execute) return
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString, max: 1 }) }) })
  let cursor = '00000000-0000-0000-0000-000000000000'
  let batch = 0
  let failures = 0
  try {
    while (!isStopped() && (options.maxBatches === null || batch < options.maxBatches)) {
      const rows = await scopedTransaction(client, options, async () => (await client.query<{ id: string }>(
        `SELECT r.email_message_id AS id FROM public.email_message_raw r
         JOIN public.email_message m ON m.id=r.email_message_id AND m.tenant_id=r.tenant_id
         WHERE r.tenant_id=$1::uuid AND m.user_id=$2::uuid AND ${predicate} AND r.email_message_id > $3::uuid
         ORDER BY r.email_message_id LIMIT 25`, [options.tenantId, options.ownerId, cursor])).rows)
      if (!rows.length) break
      let copied = 0, released = 0, restored = 0, shaErrors = 0
      for (const row of rows) {
        cursor = row.id
        try {
          const result = await runWithDatabaseTenantContext({ tenantId: options.tenantId, userId: options.ownerId, tenantRole: 'admin' }, () =>
            db.transaction().execute(async tx => {
              await sql`SET LOCAL ROLE sara_migration_admin`.execute(tx)
              await sql`SET LOCAL row_security = 'on'`.execute(tx)
              await sql`SET LOCAL statement_timeout = '60s'`.execute(tx)
              await sql`SET LOCAL lock_timeout = '5s'`.execute(tx)
              await sql`SELECT set_config('app.tenant_id', ${options.tenantId}, true), set_config('app.user_id', ${options.ownerId}, true), set_config('app.tenant_role', 'admin', true), set_config('app.is_platform_admin', 'false', true),
                        set_config('app.tenant_proof', ${tenantContextProof(options.tenantId, options.ownerId, 'admin')}, true),
                        set_config('sara.email_raw_backfill', 'on', true)`.execute(tx)
              const check = await sql<{ allowed: boolean }>`SELECT (current_user = 'sara_migration_admin' AND NOT rol.rolsuper AND NOT rol.rolbypassrls AND current_setting('row_security') = 'on' AND public.app_can_access_tenant(${options.tenantId}::uuid) AND (SELECT relforcerowsecurity FROM pg_class WHERE oid='public.email_message'::regclass) AND (SELECT relforcerowsecurity FROM pg_class WHERE oid='public.email_message_raw'::regclass) AND EXISTS (SELECT 1 FROM public.email_message WHERE tenant_id=${options.tenantId}::uuid AND user_id=${options.ownerId}::uuid AND id=${row.id}::uuid)) AS allowed FROM pg_roles rol WHERE rol.rolname=current_user`.execute(tx)
              if (!check.rows[0]?.allowed) throw new Error('RLS identity or mail ownership check failed')
              if (options.operation === 'restore') {
                return { copied: 0, released: 0, restored: Number(await restoreEmailMessageRaw(tx, options.tenantId, row.id)) }
              } else {
                const current = await sql<{ raw_object_key: string | null }>`SELECT raw_object_key FROM public.email_message_raw WHERE tenant_id=${options.tenantId}::uuid AND email_message_id=${row.id}::uuid FOR UPDATE`.execute(tx)
                const wasCopied = Boolean(current.rows[0] && !current.rows[0].raw_object_key && await offloadEmailMessageRaw(tx, options.tenantId, row.id))
                const wasReleased = await releaseEmailMessageRaw(tx, options.tenantId, row.id)
                return { copied: Number(wasCopied), released: Number(wasReleased), restored: 0 }
              }
            }))
          copied += result.copied
          released += result.released
          restored += result.restored
        } catch (error) {
          failures++
          if (error instanceof Error && error.message === 'EMAIL_RAW_OBJECT_INTEGRITY_MISMATCH') shaErrors++
          process.stderr.write(`${JSON.stringify({ phase: 'item_failed', id: row.id, error: error instanceof Error && error.message.startsWith('EMAIL_RAW_') ? error.message : 'OBJECT_OPERATION_FAILED' })}\n`)
        }
      }
      batch++
      process.stdout.write(`${JSON.stringify({ phase: 'batch', operation: options.operation, batch, copied, released, restored, sha_errors: shaErrors, remaining: await remaining() })}\n`)
      if (!isStopped() && (options.maxBatches === null || batch < options.maxBatches)) await pause(options.pauseMs)
    }
  } finally { await db.destroy() }
  const left = await remaining()
  process.stdout.write(`${JSON.stringify({ phase: 'after', operation: options.operation, batches: batch, remaining: left, failures })}\n`)
  if (left || failures) process.exitCode = 1
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2))
  if (!options) { process.stdout.write(HELP); return }
  const connectionString = process.env.DATABASE_URL ?? ''
  const target = targetFor(connectionString)
  if (options.expectedDatabase !== target) throw new Error('--expected-database does not match DATABASE_URL target')

  const client = new Client({ connectionString, application_name: 'b29-email-message-raw-backfill' })
  let stopped = false
  const stop = () => { stopped = true }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let connected = false
  try {
    await client.connect()
    connected = true
    const identity = await scopedTransaction(client, options, async () => {
      const result = await client.query<{ database_name: string }>(
        `SELECT current_database() AS database_name`,
      )
      return result.rows[0]!
    })
    const expectedName = target.slice(target.indexOf('/') + 1)
    if (identity.database_name !== expectedName) {
      throw new Error('Connected PostgreSQL database differs from the explicitly allowed target')
    }

    if (options.operation !== 'copy') {
      await objectOperation(client, options, connectionString, () => stopped)
      return
    }

    const before = await readCounts(client, options)
    process.stdout.write(`${JSON.stringify({ phase: 'before', mode: options.execute ? 'execute' : 'dry-run',
      target, tenant_id: options.tenantId, owner_user_id: options.ownerId, batch_size: options.batchSize,
      pause_ms: options.pauseMs, ...before })}\n`)

    let batches = 0
    let moved = 0
    if (options.execute) {
      while (!stopped && (options.maxBatches === null || batches < options.maxBatches)) {
        const count = await moveBatch(client, options)
        if (count === 0) break
        batches++
        moved += count
        process.stdout.write(`${JSON.stringify({ phase: 'batch', batch: batches, moved_in_batch: count,
          moved_total: moved, tenant_id: options.tenantId })}\n`)
        if (!stopped && (options.maxBatches === null || batches < options.maxBatches)) await pause(options.pauseMs)
      }
    }

    const after = await readCounts(client, options)
    const complete = after.missing_count === 0 && after.tenant_mismatch_count === 0 && after.metadata_mismatch_count === 0 &&
      after.source_count === after.cold_count
    const stoppedEarly = stopped || options.maxBatches !== null && batches >= options.maxBatches && !complete
    process.stdout.write(`${JSON.stringify({ phase: 'after', mode: options.execute ? 'execute' : 'dry-run',
      target, tenant_id: options.tenantId, owner_user_id: options.ownerId,
      batches, moved, stopped: stoppedEarly, backfill_complete: options.execute && complete,
      ...after })}\n`)
    if (options.execute && !complete) process.exitCode = 1
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    if (connected) await client.end()
  }
}

main().catch(error => {
  const message = error instanceof Error ? error.message : 'Unknown backfill error'
  process.stderr.write(`${JSON.stringify({ phase: 'failed', error: message })}\n`)
  process.exitCode = 1
})
