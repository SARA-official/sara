import pg from 'pg'

import { tenantContextProof } from '../../config/tenant-context-pool'

/**
 * PLAT-104 S4: the storage broker's own connection pool and the one way to use a connection of it.
 *
 * Why a separate pool. Core's application pool is patched by `config/tenant-context-pool.ts`: it
 * writes the request's tenant context as SESSION GUCs before every query and clears them on
 * release. Plugin SQL must never run on such a connection -- a session GUC is exactly what plugin
 * SQL would inherit or disturb for the next checkout. This pool is plain `pg.Pool` (no patch):
 * every setting the broker needs is `SET LOCAL`/`set_config(..., true)` inside one transaction,
 * so it ends with the transaction.
 *
 * Why every session is verified and destroyed on doubt. Plugin SQL runs as `plugin_r_<suffix>`
 * inside the transaction; the narrow guard refuses the known ways to leave that identity, but it
 * is a token rule (see sql-guard.ts). So the connection is checked instead of trusted:
 *   - baseline: on first checkout, the connection must be `current_user = expectedRole` and its
 *     `search_path`, `statement_timeout` and `role` settings are recorded;
 *   - release: after COMMIT the same four facts must equal the baseline and both `app.tenant_id` and `app.tenant_proof` must
 *     be empty. A connection is returned to the pool ONLY when that check passes. On any error,
 *     abort, timeout or mismatch it is destroyed (`release(true)`), never rolled back and reused:
 *     a backend that ended in an unknown state is not worth the round trip that would prove it.
 */

export const PLUGIN_STORAGE_APPLICATION_NAME = 'sara-plugin-storage-broker'

export interface PluginStoragePoolOptions {
  readonly connectionString: string
  /** The role every connection must present as `current_user` (production: `sara_app`). */
  readonly expectedRole?: string
  readonly max?: number
  readonly idleTimeoutMillis?: number
  readonly connectionTimeoutMillis?: number
  /**
   * Runs once per new connection, before the baseline is recorded. For a test database whose
   * login role is the administrator, this is where `SET SESSION AUTHORIZATION sara_app` goes; the
   * baseline then proves the result. Production connects as `sara_app` directly and passes none.
   */
  readonly initializeConnection?: (client: pg.PoolClient) => Promise<void>
}

export interface PluginStoragePool {
  readonly pool: pg.Pool
  readonly expectedRole: string
  readonly initializeConnection: ((client: pg.PoolClient) => Promise<void>) | null
  end(): Promise<void>
}

export const createPluginStoragePool = (options: PluginStoragePoolOptions): PluginStoragePool => {
  if (typeof options.connectionString !== 'string' || options.connectionString.length === 0) {
    throw new TypeError('plugin storage pool needs a connection string')
  }
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 4,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
    application_name: PLUGIN_STORAGE_APPLICATION_NAME,
  })
  // An idle client error (backend terminated) must not crash the process; the client is dropped.
  pool.on('error', () => undefined)
  return {
    pool,
    expectedRole: options.expectedRole ?? 'sara_app',
    initializeConnection: options.initializeConnection ?? null,
    end: () => pool.end(),
  }
}

export class PluginStorageSessionError extends Error {
  readonly name = 'PluginStorageSessionError'

  constructor(
    readonly code:
      | 'baseline_mismatch'
      | 'session_contaminated'
      | 'aborted'
      | 'deadline_exceeded'
      | 'invalid_input',
    message: string
  ) {
    super(message)
  }
}

interface ConnectionBaseline {
  readonly role: string
  readonly searchPath: string
  readonly statementTimeout: string
  readonly roleSetting: string
  readonly readOnly: string
}

const baselines = new WeakMap<pg.PoolClient, ConnectionBaseline>()

const SESSION_FACTS_SQL = `SELECT current_user::text AS role,
       pg_catalog.current_setting('search_path') AS search_path,
       pg_catalog.current_setting('statement_timeout') AS statement_timeout,
       pg_catalog.current_setting('role') AS role_setting,
       COALESCE(pg_catalog.current_setting('app.tenant_id', true), '') AS tenant_id,
       COALESCE(pg_catalog.current_setting('app.tenant_proof', true), '') <> '' AS has_tenant_proof,
       COALESCE(pg_catalog.current_setting('app.is_platform_admin', true), '') AS platform_admin,
       pg_catalog.current_setting('transaction_read_only') AS read_only`

interface SessionFacts {
  readonly role: string
  readonly search_path: string
  readonly statement_timeout: string
  readonly role_setting: string
  readonly tenant_id: string
  readonly has_tenant_proof: boolean
  readonly platform_admin: string
  readonly read_only: string
}

const readFacts = async (client: pg.PoolClient): Promise<SessionFacts> => {
  const result = await client.query<SessionFacts>(SESSION_FACTS_SQL)
  const facts = result.rows[0]
  if (facts === undefined) {
    throw new PluginStorageSessionError('session_contaminated', 'session facts are unreadable')
  }
  return facts
}

const ensureBaseline = async (
  storage: PluginStoragePool,
  client: pg.PoolClient
): Promise<ConnectionBaseline> => {
  const known = baselines.get(client)
  if (known !== undefined) return known
  if (storage.initializeConnection !== null) await storage.initializeConnection(client)
  const facts = await readFacts(client)
  if (
    facts.role !== storage.expectedRole ||
    facts.tenant_id !== '' ||
    facts.has_tenant_proof ||
    facts.role_setting !== 'none'
  ) {
    throw new PluginStorageSessionError(
      'baseline_mismatch',
      `a new storage connection is ${facts.role} (role setting ${facts.role_setting}), expected ${storage.expectedRole} with no tenant`
    )
  }
  const baseline = Object.freeze({
    role: facts.role,
    searchPath: facts.search_path,
    statementTimeout: facts.statement_timeout,
    roleSetting: facts.role_setting,
    readOnly: facts.read_only,
  })
  baselines.set(client, baseline)
  return baseline
}

/** Throws unless the connection is back to exactly its baseline, with no tenant context. */
const verifyReleasable = async (
  client: pg.PoolClient,
  baseline: ConnectionBaseline
): Promise<void> => {
  const facts = await readFacts(client)
  const drift: string[] = []
  if (facts.role !== baseline.role) drift.push(`current_user ${facts.role}`)
  if (facts.role_setting !== baseline.roleSetting) drift.push(`role ${facts.role_setting}`)
  if (facts.search_path !== baseline.searchPath) drift.push(`search_path ${facts.search_path}`)
  if (facts.statement_timeout !== baseline.statementTimeout) {
    drift.push(`statement_timeout ${facts.statement_timeout}`)
  }
  if (facts.tenant_id !== '') drift.push('app.tenant_id is set')
  if (facts.has_tenant_proof) drift.push('app.tenant_proof is set')
  if (facts.platform_admin !== '' && facts.platform_admin !== 'false') {
    drift.push('app.is_platform_admin is set')
  }
  if (facts.read_only !== baseline.readOnly) drift.push(`transaction_read_only ${facts.read_only}`)
  if (drift.length > 0) {
    throw new PluginStorageSessionError(
      'session_contaminated',
      `storage connection did not return to its baseline: ${drift.join(', ')}`
    )
  }
}

export interface StorageConnectionProbe {
  readonly backendPid: number
  readonly role: string
  readonly searchPath: string
  readonly tenantId: string
}

/**
 * Check out one connection the way a session does (baseline included), read what a fresh
 * checkout sees, and return it to the pool. An operational and test probe: after a destroyed
 * session the next checkout is a different backend with the baseline identity and no tenant.
 */
export const probeStorageConnection = async (
  storage: PluginStoragePool
): Promise<StorageConnectionProbe> => {
  const client = await storage.pool.connect()
  try {
    await ensureBaseline(storage, client)
    const facts = await readFacts(client)
    const pid = await client.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')
    client.release()
    return Object.freeze({
      backendPid: Number(pid.rows[0]?.pid),
      role: facts.role,
      searchPath: facts.search_path,
      tenantId: facts.tenant_id,
    })
  } catch (error) {
    client.release(true)
    throw error
  }
}

export interface StorageSessionOptions {
  readonly tenantId: string
  readonly readOnly: boolean
  readonly statementTimeoutMs: number
  readonly lockTimeoutMs: number
  readonly idleInTransactionTimeoutMs: number
  /** JS-side backstop: the connection is destroyed when this elapses, whatever it is doing. */
  readonly deadlineMs: number
  readonly signal?: AbortSignal
}

/** What a session body may do: run Core-authored or guard-checked SQL on the open transaction. */
export interface StorageSession {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[]
  ): Promise<{ readonly rows: Row[] }>
  readonly client: pg.PoolClient
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const positiveInteger = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 1 && value <= 600_000

/**
 * One transaction on one broker connection: BEGIN [READ ONLY], transaction-local tenant context
 * and timeouts, `body`, COMMIT, release check. The connection returns to the pool only when every
 * step succeeded and the release check passed; otherwise it is destroyed and the error rethrown
 * (the transaction then never committed, except for a failed release check, see below).
 *
 * A release check that fails AFTER a successful COMMIT still destroys the connection but does not
 * turn the committed result into an error: the effect happened, and a rejection must mean "no
 * effect" to the broker. The mismatch is reported through `onContamination`.
 */
export const withStorageSession = async <T>(
  storage: PluginStoragePool,
  options: StorageSessionOptions,
  body: (session: StorageSession) => Promise<T>,
  onContamination: (error: Error) => void = () => undefined
): Promise<T> => {
  if (!CANONICAL_UUID.test(options.tenantId)) {
    throw new PluginStorageSessionError('invalid_input', 'tenant id must be a canonical UUID')
  }
  for (const value of [
    options.statementTimeoutMs,
    options.lockTimeoutMs,
    options.idleInTransactionTimeoutMs,
    options.deadlineMs,
  ]) {
    if (!positiveInteger(value)) {
      throw new PluginStorageSessionError('invalid_input', 'session timeouts must be positive')
    }
  }
  if (options.signal?.aborted) {
    throw new PluginStorageSessionError('aborted', 'the invocation was aborted')
  }

  const client = await storage.pool.connect()
  let released = false
  let interruption: PluginStorageSessionError | null = null
  const destroy = (reason?: PluginStorageSessionError): void => {
    if (reason !== undefined && interruption === null) interruption = reason
    if (released) return
    released = true
    client.release(true)
  }
  const onAbort = (): void =>
    destroy(new PluginStorageSessionError('aborted', 'the invocation was aborted'))
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const deadline = setTimeout(
    () =>
      destroy(
        new PluginStorageSessionError(
          'deadline_exceeded',
          `storage session exceeded ${options.deadlineMs} ms`
        )
      ),
    options.deadlineMs
  )
  deadline.unref?.()

  const session: StorageSession = {
    client,
    query: async <Row extends Record<string, unknown>>(
      text: string,
      values: readonly unknown[] = []
    ) => {
      if (interruption !== null) throw interruption
      const result = await client.query<Row>(text, [...values])
      return { rows: result.rows }
    },
  }

  try {
    const baseline = await ensureBaseline(storage, client)
    await client.query(options.readOnly ? 'BEGIN READ ONLY' : 'BEGIN READ WRITE')
    await client.query(
      `SELECT pg_catalog.set_config('app.tenant_id', $1, true),
              pg_catalog.set_config('app.is_platform_admin', 'false', true),
              pg_catalog.set_config('app.user_id', '', true),
              pg_catalog.set_config('app.tenant_role', '', true),
              pg_catalog.set_config('app.tenant_proof', $5, true),
              pg_catalog.set_config('statement_timeout', $2, true),
              pg_catalog.set_config('lock_timeout', $3, true),
              pg_catalog.set_config('idle_in_transaction_session_timeout', $4, true)`,
      [
        options.tenantId,
        String(options.statementTimeoutMs),
        String(options.lockTimeoutMs),
        String(options.idleInTransactionTimeoutMs),
        tenantContextProof(options.tenantId, '', ''),
      ]
    )
    const value = await body(session)
    if (interruption !== null) throw interruption
    await client.query('COMMIT')
    try {
      await verifyReleasable(client, baseline)
    } catch (error) {
      destroy()
      onContamination(error as Error)
      return value
    }
    clearTimeout(deadline)
    options.signal?.removeEventListener('abort', onAbort)
    if (!released) {
      released = true
      client.release()
    }
    return value
  } catch (error) {
    destroy()
    throw interruption ?? error
  } finally {
    clearTimeout(deadline)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
