import { hotPoolIdentity } from './demoHotDatabase'
import { beginCandidatePhase } from './candidate-phase-timings'
import { Kysely, PostgresDialect, type ConnectionProvider, type LogEvent } from 'kysely'
import * as pg from 'pg'
import { readFileSync } from 'node:fs'
import { dbStatementCounterPlugin, recordDbWireQuery } from './db-statement-counter'
import { loadEnv, type ValidatedEnvironment } from './env-loader'
import { installTenantContextPoolHardening, type TenantContextPoolOptions } from './tenant-context-pool'
import type { Database } from './database'
import { currentStepDatabaseScopeProducer, recordStepPoolWait, type StepPoolState } from '../ai-employees/canonical/runtime/stepTimings'
import { getCapturedRootManagedRuntimeIdentity } from './runtimeEnvironment'
import { RequestConnectionProvider } from './database-connection-scope'
import { beginLogolyticsSpan, logolyticsPostgresConnectionAttributes, watchLogolyticsQuery } from '../observability/logolytics'
import { currentDbWireQueryOrigin, ScopedQueryExecutor, withDatabaseTransactionReservations } from './database-query-access'

/** Observe checkout completion, including connection establishment, before any SQL executes. */
export function installPoolAcquisitionTimings(pool: pg.Pool): void {
  const connect = pool.connect
  const newlyConnected = new WeakSet<pg.PoolClient>()
  pool.on('connect', client => { newlyConnected.add(client) })
  const holds = new WeakMap<pg.PoolClient, (failed: boolean) => void>()
  pool.on('release', (error, client) => {
    const finish = holds.get(client)
    holds.delete(client)
    finish?.(Boolean(error))
  })
  const snapshot = (source: pg.Pool): StepPoolState => ({
    total: source.totalCount, idle: source.idleCount, waiting: source.waitingCount,
  })
  pool.connect = function (this: pg.Pool, ...args: any[]) {
    const finish = recordStepPoolWait(snapshot(this))
    const finishCandidate = beginCandidatePhase('db_acquire')
    const finishTrace = beginLogolyticsSpan('sara.db.pool.acquire')
    const callerPhase = finishTrace ? currentStepDatabaseScopeProducer() : undefined
    let requested: StepPoolState | undefined
    const settle = (client: pg.PoolClient | undefined, failed = false) => {
      finishCandidate?.(failed)
      const clientKind = failed ? 'failed' : client && newlyConnected.delete(client) ? 'new' : 'reused'
      finish({ requested, returned: snapshot(this), clientKind })
      if (finishTrace) {
        const connection = logolyticsPostgresConnectionAttributes(client, callerPhase)
        finishTrace({
          ...connection,
          'sara.db.pool.total': this.totalCount,
          'sara.db.pool.idle': this.idleCount,
          'sara.db.pool.waiting': this.waitingCount,
          'sara.db.pool.client_kind': clientKind,
        }, failed)
        const endHold = !failed && client ? beginLogolyticsSpan('sara.db.pool.hold') : undefined
        if (client && endHold) holds.set(client, failed => endHold(connection, failed))
      }
    }
    const callback = args[0]
    try {
      if (typeof callback === 'function') {
        const result = connect.call(this, function (this: unknown, ...result: any[]) {
          settle(result[1], Boolean(result[0]))
          return callback.apply(this, result)
        })
        requested = snapshot(this)
        return result
      }
      const pending = (connect as () => Promise<pg.PoolClient>).apply(this, args as [])
      requested = snapshot(this)
      // Return the original promise, retaining pg's exact fulfillment/rejection identity.
      pending.then(client => settle(client), () => settle(undefined, true))
      return pending
    } catch (error) {
      settle(undefined, true)
      throw error
    }
  } as pg.Pool['connect']
}

type DatabaseRuntimeEnvironment = Pick<ValidatedEnvironment, 'DATABASE_URL' | 'NODE_ENV' | 'SARA_WORKER_ENABLED_QUEUES'>

/** Install before tenant hardening, so context queries reach this boundary too. */
export function installPoolStatementCounting(pool: pg.Pool): void {
  pool.on('connect', client => watchLogolyticsQuery(client, query => {
    const finishWire = recordDbWireQuery(query, currentDbWireQueryOrigin())
    const finishPhase = beginCandidatePhase('sql')
    if (!finishWire) return finishPhase
    return failed => {
      finishWire()
      finishPhase?.(failed)
    }
  }, currentStepDatabaseScopeProducer, currentStatementSite))
}

/** The place captured for exactly this statement. A driver statement inside the same scope has none. */
function currentStatementSite(sql: unknown): string | undefined {
  const origin = currentDbWireQueryOrigin()
  if (!origin || origin.sql !== sql) return undefined
  return [origin.site, origin.querySite].find(site => site !== 'unknown')
}

/**
 * Load validated runtime configuration only when a real database client is requested.
 *
 * `database.ts` is both the schema owner and the compatibility export for the runtime helpers.
 * Pure unit tests therefore import this module even when they never open a connection. Keeping
 * the env import behind this synchronous boundary lets those imports stay pure while preserving
 * the existing fail-fast validation for every real database construction.
 */
function loadDatabaseRuntimeEnvironment(): DatabaseRuntimeEnvironment {
  // A static import of the loader, not of `./env`. Importing `./env` would run its
  // `export const env = loadEnv()` at import time and reinstate the eager validation this
  // deferral exists to avoid; importing the loader runs no validation until it is called.
  //
  // This replaces a lazy `require('./env')`. That require was correct for the CommonJS build this
  // package emits and unresolvable under the vitest/tsx runner, which cannot resolve a relative
  // TypeScript specifier through `require` - every core integration test that constructed a
  // database failed with "Cannot find module './env'". A static import works in both.
  return loadEnv()
}

/**
 * Query-log suppression for machine-readable command output.
 *
 * Outside production the Kysely logger writes every query to stdout. That is
 * harmless for a human operator and fatal for a caller parsing one line of JSON
 * off the same stream. A deployment CLI in `--json` mode calls this before the
 * pool is created, so its output contract holds without the caller having to set
 * NODE_ENV=production, which would change unrelated runtime behaviour just to
 * get quiet output.
 */
let databaseQueryLogSuppressed = false

export function suppressDatabaseQueryLog(): void {
  databaseQueryLogSuppressed = true
}

export function isDatabaseQueryLogSuppressed(): boolean {
  return databaseQueryLogSuppressed
}

/** Read the effective setting per event: the settings row is loaded through an existing pool. */
export function createDatabaseQueryLogger(isProduction: boolean): (event: LogEvent) => void {
  const identity = getCapturedRootManagedRuntimeIdentity()
  const isCoreRuntime = identity.processName?.startsWith('sara-core-') === true
  return (event) => {
    if (event.level === 'query') {
      // Keep the persisted/env key compatible: this one setting covers Core and its workers.
      const configured = process.env.WORKER_DATABASE_QUERY_LOG_ENABLED?.trim().toLowerCase()
      const enabled = ['1', 'true', 'yes', 'on'].includes(configured ?? '')
        ? true
        : ['0', 'false', 'no', 'off'].includes(configured ?? '')
          ? false
          : identity.runtimeEnvironment !== 'demo'
      if (databaseQueryLogSuppressed || isProduction || (isCoreRuntime && !enabled)) return
      // Preserve Kysely's existing SQL/duration format, without serializing query parameters.
      const prefix = `kysely:query:${event.isStream ? 'stream:' : ''}`
      console.log(`${prefix} ${event.query.sql}`)
      console.log(`${prefix} duration: ${event.queryDurationMillis.toFixed(1)}ms`)
    } else if (event.error instanceof Error) {
      console.error(`kysely:error: ${event.error.stack ?? event.error.message}`)
    } else {
      console.error(`kysely:error: ${JSON.stringify({
        error: event.error,
        query: event.query.sql,
        queryDurationMillis: event.queryDurationMillis,
      })}`)
    }
  }
}

/** Stamp pg's startup parameter; URL values override Pool/Client options. */
export function withGovernedApplicationName(connectionString: string, role?: string): string {
  const url = new URL(connectionString)
  const processName = getCapturedRootManagedRuntimeIdentity().processName?.trim() || 'sara-core-unmanaged'
  url.searchParams.set('application_name', role ? `${processName}:${role}` : processName)
  return url.toString()
}

/**
 * TLS options for a Postgres connection string. `sslmode=require` verifies the server certificate:
 * against the file named by `sslrootcert` when present, otherwise against the system CAs.
 * Connections without `sslmode=require` (local sockets, 127.0.0.1) get no TLS options, as before.
 */
export function databaseSslOptions(connectionString: string): pg.ClientConfig['ssl'] {
  const params = new URL(connectionString).searchParams
  if (params.get('sslmode') !== 'require') return undefined
  const rootCert = params.get('sslrootcert')
  return rootCert
    ? { rejectUnauthorized: true, ca: readFileSync(rootCert, 'utf8') }
    : { rejectUnauthorized: true }
}

export interface CreateDatabaseOptions {
  /** Connect here instead of `DATABASE_URL` (the sara_platform_admin pool, 24.3). */
  databaseUrl?: string
  /** Upper bound for this pool, instead of `DATABASE_POOL_MAX`. */
  poolMax?: number
  tenantContext?: TenantContextPoolOptions
}

/**
 * Create and configure the Kysely database instance
 */
export function createDatabase(options: CreateDatabaseOptions = {}): Kysely<Database> {
  return createDatabasePool(options, true).db
}

function createDatabasePool(
  options: CreateDatabaseOptions,
  routePlatformAdmin: boolean
): { db: Kysely<Database>; provider: ConnectionProvider } {
  const unitTestDatabaseBlocked =
    process.env.SARA_UNIT_TESTS === '1' && process.env.SARA_INTEGRATION_TESTS !== '1'
  const runtimeEnvironment = unitTestDatabaseBlocked ? null : loadDatabaseRuntimeEnvironment()
  const databaseUrl =
    (runtimeEnvironment ? options.databaseUrl : undefined) ??
    runtimeEnvironment?.DATABASE_URL ??
    'postgresql://unit-test-blocked:unit-test-blocked@127.0.0.1:1/sara_unit_blocked'
  const isProduction = runtimeEnvironment?.NODE_ENV === 'production'

  // Parse connection string to extract SSL settings
  const url = new URL(withGovernedApplicationName(databaseUrl))
  const readPoolInteger = (name: string, fallback: number, max: number): number => {
    const parsed = Number.parseInt(process.env[name] || '', 10)
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return fallback
    }
    return Math.min(parsed, max)
  }
  const poolMax = options.poolMax ?? readPoolInteger('DATABASE_POOL_MAX', isProduction ? 30 : 10, 50)
  // Not 2 s outside production: Demo and Dev run NODE_ENV=development on a shared, sometimes
  // swapping VPS, and 2 s pool-acquire/handshake budgets produced "timeout exceeded when trying to
  // connect" on ordinary routes (2026-10-01). Unit tests keep their fast-fail 100 ms.
  const connectionTimeoutMillis = readPoolInteger(
    'DATABASE_CONNECTION_TIMEOUT_MS',
    unitTestDatabaseBlocked ? 100 : 10000,
    30000
  )
  // The dedicated chat worker exhausted all twelve clients, including the failed-job
  // listener. Partition its existing app-role budget, using the same tenant hardening.
  const queues = runtimeEnvironment?.SARA_WORKER_ENABLED_QUEUES
  const lifecycle = routePlatformAdmin && poolMax > 1 && queues?.length === 1 && queues[0] === 'ai_employee_chat'
    ? createDatabasePool({ ...options, poolMax: 1 }, false) : undefined
  const pool = new pg.Pool({
    connectionString: url.toString(),
    ...hotPoolIdentity(url, options.tenantContext?.privilegedPool === true),
    ssl: databaseSslOptions(url.toString()),
    max: lifecycle ? poolMax - 1 : poolMax,
    idleTimeoutMillis: 300000, // Close idle clients after 300 seconds
    connectionTimeoutMillis,
  })

  installPoolAcquisitionTimings(pool)
  installPoolStatementCounting(pool)
  installTenantContextPoolHardening(pool, options.tenantContext)

  pool.on('error', (error) => {
    console.error('[database] Idle Postgres client error:', error)
  })

  const dialect = new PostgresDialect({
    pool,
  })

  // Retain Kysely's original driver initialization, query logging and pool counters.
  // The public Props constructor only replaces the connection provider, not the pool.
  const nativeDriver = dialect.createDriver()
  dialect.createDriver = () => nativeDriver
  const config = {
    dialect,
    // Counts statements per span for callers that opened a measurement scope,
    // and is a no-op for every other caller. It does not transform any query.
    plugins: [dbStatementCounterPlugin],
    log: createDatabaseQueryLogger(isProduction),
  }
  const root = new Kysely<Database>(config)
  const driver = new Proxy(nativeDriver, {
    get(target, property) {
      if (property === 'destroy') return async () => {
        await Promise.all([root.destroy(), lifecycle?.db.destroy()])
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const provider = root.getExecutor()
  const requestProvider = new RequestConnectionProvider(
    provider,
    routePlatformAdmin && !unitTestDatabaseBlocked
      ? () => getPlatformAdminPool().provider
      : undefined,
    lifecycle?.provider
  )
  const db = withDatabaseTransactionReservations(new Kysely<Database>({
    config, dialect, driver,
    executor: new ScopedQueryExecutor(provider.withConnectionProvider(requestProvider)),
  }))

  databaseCapacity.set(db, () => !pool.waitingCount && (pool.idleCount > 0 || pool.totalCount < pool.options.max))
  return { db, provider }
}

/**
 * Database singleton instance
 */
const databaseCapacity = new WeakMap<Kysely<Database>, () => boolean>()

export function databaseHasFreeCapacity(db: Kysely<Database>): boolean {
  return databaseCapacity.get(db)?.() ?? false
}

let dbInstance: Kysely<Database> | null = null

export function getDatabase(): Kysely<Database> {
  if (!dbInstance) {
    dbInstance = createDatabase()
  }
  return dbInstance
}

/**
 * Close database connections
 */
export async function closeDatabase(): Promise<void> {
  if (dbInstance) {
    await dbInstance.destroy()
    dbInstance = null
  }
  await closePlatformAdminRoleDatabase()
}

/** One lazy LOGIN-role pool shared by context routing and explicit admin callers. */
export const PLATFORM_ADMIN_POOL_MAX_CONNECTIONS = 20

export class PlatformAdminPoolUnavailableError extends Error {
  readonly code = 'PLATFORM_ADMIN_POOL_UNAVAILABLE'
  readonly statusCode = 503
  constructor() {
    super('The platform administrator database pool is required but PLATFORM_ADMIN_DATABASE_URL is not set')
    this.name = 'PlatformAdminPoolUnavailableError'
  }
}

let platformAdminPool: ReturnType<typeof createDatabasePool> | null = null

function getPlatformAdminPool(env: NodeJS.ProcessEnv = process.env) {
  const url = env.PLATFORM_ADMIN_DATABASE_URL?.trim()
  if (!url) throw new PlatformAdminPoolUnavailableError()
  return platformAdminPool ??= createDatabasePool({
    databaseUrl: url,
    poolMax: PLATFORM_ADMIN_POOL_MAX_CONNECTIONS,
    tenantContext: { platformAdminSetting: 'never', privilegedPool: true },
  }, false)
}

export function getPlatformAdminRoleDatabase(env: NodeJS.ProcessEnv = process.env): Kysely<Database> {
  return getPlatformAdminPool(env).db
}

export async function closePlatformAdminRoleDatabase(): Promise<void> {
  const pool = platformAdminPool
  platformAdminPool = null
  if (pool) await pool.db.destroy()
}
