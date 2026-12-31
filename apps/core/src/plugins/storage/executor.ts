import {
  MAX_INLINE_RESULT_BYTES,
  StorageQueryV1ParamsSchema,
  StorageTransactionV1ParamsSchema,
  derivePluginInstallationNames,
  sha256CanonicalJson,
  type JsonValue,
} from '@sara/plugin-contracts'
import type { BrokerVerifiedSubject, StorageExecutionPort, StorageScope } from '@sara/plugin-runner'
import pg from 'pg'

import { quoteIdentifier } from '../../../../../scripts/db-v1/plugin-installation-storage-template.mjs'
import {
  PluginSqlGuardError,
  findPluginDmlStatementFindings,
  type PluginDmlMode,
  type SqlGuardViolation,
} from '../installation/sql-guard'

import { withStorageSession, type PluginStoragePool, type StorageSession } from './pool'
import {
  assertScopeMatchesAuthority,
  resolveStorageAuthority,
  type StorageAuthority,
  type StoragePermission,
} from './scope-resolver'

/**
 * PLAT-104 S4: the storage executor behind `storage.query.v1` and `storage.transaction.v1`.
 *
 * One call is one transaction on one connection of the broker's own pool (`pool.ts`):
 *
 *   1. Before any connection: validate the statements against the contract (sql <= 100k chars,
 *      <= 1000 bound parameters, max_rows <= 10k, timeout <= 30 s, <= 100 statements) and run the
 *      DML guard against the installation schema derived from the subject.
 *   2. `BEGIN READ ONLY` (storage.query) or `BEGIN READ WRITE` (storage.transaction), then
 *      transaction-local `app.tenant_id`, statement/lock/idle-in-transaction timeouts.
 *   3. As `sara_app`, re-derive the authority inside this transaction (`scope-resolver.ts`) with
 *      the method's exact permission and refuse unless it equals the scope the runner resolved.
 *      Schema and role come from this derivation, never from the scope.
 *   4. Run the DML guard again with the live schema list, for every statement, before the first
 *      one executes.
 *   5. `SET LOCAL ROLE plugin_r_<suffix>`, `SET LOCAL search_path = plugin_i_<suffix>, pg_catalog`.
 *   6. Each statement through the extended protocol (bound parameters only; the server refuses a
 *      second command), with its own statement_timeout, fetching at most max_rows + 1 rows from
 *      the portal: more than max_rows is reported as `truncated`, never silently. The serialized
 *      result is capped at MAX_INLINE_RESULT_BYTES for the whole call.
 *   7. Before COMMIT, still as the plugin role: `current_user`, `app.tenant_id` and `search_path`
 *      must be exactly what step 2/5 set -- a statement that changed any of them is a refusal and
 *      the transaction never commits.
 *   8. COMMIT; the pool's release check (current_user = sara_app, baseline search_path, empty
 *      tenant) decides whether the connection may be reused. Every error, abort or timeout
 *      destroys the connection.
 *
 * Atomicity: a failure at statement k of a transaction rolls back statements 1..k-1 (the
 * connection is destroyed without COMMIT, so the server aborts the transaction).
 *
 * Idempotency (decision D-F): `storage.transaction` is at-least-once. Within one process a retry
 * with the same (installation, invocation key, operation tag) and the same statements replays the
 * committed result without executing again; the same key with different statements is refused
 * before execution. The map is in memory only: after a process restart a retried key executes
 * again. That is the accepted MVP semantics until the durable idempotency store (M6).
 */

export type StorageExecutionRefusalCode =
  | 'invalid_statement'
  | 'guard_refused'
  | 'result_too_large'
  | 'session_changed'
  | 'idempotency_conflict'

export class StorageExecutionRefusedError extends Error {
  readonly name = 'StorageExecutionRefusedError'

  constructor(
    readonly code: StorageExecutionRefusalCode,
    message: string,
    readonly violations: readonly SqlGuardViolation[] = []
  ) {
    super(message)
  }
}

type QueryInput = Parameters<StorageExecutionPort['query']>[0]
type TransactionInput = Parameters<StorageExecutionPort['transaction']>[0]

interface SqlStatement {
  readonly sql: string
  readonly parameters?: readonly (string | number | boolean | null)[]
  readonly max_rows?: number
  readonly timeout_ms?: number
}

export interface StorageStatementResult {
  readonly rows: readonly Record<string, JsonValue>[]
  readonly row_count: number
  readonly truncated: boolean
}

const DEFAULT_MAX_ROWS = 10_000
const DEFAULT_TIMEOUT_MS = 30_000
const DEADLINE_MARGIN_MS = 15_000

// ---------------------------------------------------------------------------------------------
// Row-limited portal execution.

interface PgConnectionLike {
  sync(): void
}

/**
 * Executes one statement through the extended protocol and fetches at most `limit` rows from its
 * portal. pg's own Query keeps fetching after PortalSuspended; this one sends Sync instead, which
 * ends the execution with the rows fetched so far. A DML portal still runs to completion on the
 * server (PostgreSQL executes it fully and holds the RETURNING rows); only the rows returned to
 * Core are limited.
 */
const runLimited = (
  client: pg.PoolClient,
  text: string,
  values: readonly unknown[],
  limit: number
): Promise<{ rows: Record<string, unknown>[]; suspended: boolean }> =>
  new Promise((resolve, reject) => {
    let suspended = false
    let syncSent = false
    const query = new pg.Query(
      {
        text,
        values: [...values],
        rows: limit,
        queryMode: 'extended',
      } as unknown as pg.QueryConfig,
      (error: Error | undefined, result: unknown) => {
        if (error) reject(error)
        else resolve({ rows: (result as { rows: Record<string, unknown>[] }).rows, suspended })
      }
    )
    const internal = query as unknown as {
      handlePortalSuspended(connection: PgConnectionLike): void
      handleCommandComplete(message: unknown, connection: PgConnectionLike): void
      handleEmptyQuery(connection: PgConnectionLike): void
      handleError(error: Error, connection: PgConnectionLike): void
    }
    internal.handlePortalSuspended = (connection) => {
      suspended = true
      syncSent = true
      connection.sync()
    }
    const commandComplete = internal.handleCommandComplete.bind(query)
    internal.handleCommandComplete = (message, connection) => {
      syncSent = true // pg sends Sync itself after CommandComplete when `rows` is set
      commandComplete(message, connection)
    }
    const emptyQuery = internal.handleEmptyQuery.bind(query)
    internal.handleEmptyQuery = (connection) => {
      syncSent = true
      emptyQuery(connection)
    }
    const handleError = internal.handleError.bind(query)
    internal.handleError = (error, connection) => {
      // With a row limit pg sent Flush, not Sync; the server discards input until a Sync.
      if (!syncSent && connection && typeof connection.sync === 'function') {
        syncSent = true
        connection.sync()
      }
      handleError(error, connection)
    }
    client.query(query as unknown as pg.Submittable)
  })

// ---------------------------------------------------------------------------------------------
// JSON conversion and limits.

const toJsonValue = (value: unknown): JsonValue => {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString()
  }
  if (Buffer.isBuffer(value)) return `\\x${value.toString('hex')}`
  if (Array.isArray(value)) return value.map(toJsonValue)
  if (typeof value === 'object') {
    const record: Record<string, JsonValue> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      record[key] = toJsonValue(child)
    }
    return record
  }
  return String(value)
}

const parseStatements = (
  statements: unknown,
  kind: 'query' | 'transaction'
): readonly SqlStatement[] => {
  if (kind === 'query') {
    const parsed = StorageQueryV1ParamsSchema.safeParse(statements)
    if (!parsed.success) {
      throw new StorageExecutionRefusedError('invalid_statement', 'storage.query params invalid')
    }
    return [parsed.data]
  }
  const parsed = StorageTransactionV1ParamsSchema.safeParse(statements)
  if (!parsed.success) {
    throw new StorageExecutionRefusedError(
      'invalid_statement',
      'storage.transaction params invalid'
    )
  }
  return parsed.data.statements
}

const guardAll = (
  statements: readonly SqlStatement[],
  mode: PluginDmlMode,
  ownSchema: string,
  knownSchemas: readonly string[]
): void => {
  const violations: SqlGuardViolation[] = []
  for (const statement of statements) {
    violations.push(
      ...findPluginDmlStatementFindings(statement.sql, { mode, ownSchema, knownSchemas })
    )
  }
  if (violations.length > 0) {
    throw new StorageExecutionRefusedError(
      'guard_refused',
      new PluginSqlGuardError(violations.slice(0, 20)).message,
      violations.slice(0, 20)
    )
  }
}

// ---------------------------------------------------------------------------------------------
// In-memory transaction idempotency (decision D-F).

interface IdempotencyEntry {
  readonly digest: string
  readonly outcome: Promise<unknown>
  settled: boolean
}

/**
 * Bounded, process-lifetime replay map for `storage.transaction`. A failed execution is removed
 * (it rolled back, so a retry must execute); a committed one stays until evicted. When full, the
 * oldest settled entries are evicted first -- an evicted key executes again on retry, which is the
 * same at-least-once edge a restart has.
 */
export class StorageTransactionIdempotency {
  private readonly entries = new Map<string, IdempotencyEntry>()

  constructor(private readonly maxEntries = 10_000) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new TypeError('idempotency capacity must be a positive integer')
    }
  }

  get size(): number {
    return this.entries.size
  }

  async run<T>(key: string, digest: string, operation: () => Promise<T>): Promise<T> {
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      if (existing.digest !== digest) {
        throw new StorageExecutionRefusedError(
          'idempotency_conflict',
          'the idempotency key was reused for different statements'
        )
      }
      return existing.outcome as Promise<T>
    }
    this.evict()
    const entry: IdempotencyEntry = { digest, outcome: Promise.resolve(), settled: false }
    const outcome = operation().then(
      (value) => {
        entry.settled = true
        return value
      },
      (error: unknown) => {
        if (this.entries.get(key) === entry) this.entries.delete(key)
        throw error
      }
    )
    ;(entry as { outcome: Promise<unknown> }).outcome = outcome
    this.entries.set(key, entry)
    return outcome
  }

  private evict(): void {
    if (this.entries.size < this.maxEntries) return
    for (const [key, entry] of this.entries) {
      if (this.entries.size < this.maxEntries) return
      if (entry.settled) this.entries.delete(key)
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The executor.

export interface StorageExecutorOptions {
  readonly storage: PluginStoragePool
  readonly lockTimeoutMs?: number
  readonly idleInTransactionTimeoutMs?: number
  readonly maxResultBytes?: number
  readonly idempotency?: StorageTransactionIdempotency
  /** A connection that failed its release check after COMMIT (destroyed, result still returned). */
  readonly onContamination?: (error: Error) => void
}

export interface StorageExecutor extends StorageExecutionPort {
  readonly idempotency: StorageTransactionIdempotency
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export const createStorageExecutor = (options: StorageExecutorOptions): StorageExecutor => {
  const lockTimeoutMs = options.lockTimeoutMs ?? 5_000
  const idleInTransactionTimeoutMs = options.idleInTransactionTimeoutMs ?? 60_000
  const maxResultBytes = options.maxResultBytes ?? MAX_INLINE_RESULT_BYTES
  const idempotency = options.idempotency ?? new StorageTransactionIdempotency()

  const execute = async (
    subject: BrokerVerifiedSubject,
    scope: StorageScope,
    statements: readonly SqlStatement[],
    mode: PluginDmlMode,
    permission: StoragePermission,
    signal: AbortSignal
  ): Promise<StorageStatementResult[]> => {
    if (!CANONICAL_UUID.test(subject?.installationId) || !CANONICAL_UUID.test(subject?.tenantId)) {
      throw new StorageExecutionRefusedError('invalid_statement', 'storage subject is malformed')
    }
    // Refuse before any connection: the derivation is a pure function of the installation id.
    const ownSchema = derivePluginInstallationNames(subject.installationId).schemaName
    guardAll(statements, mode, ownSchema, [])
    const timeouts = statements.map((statement) => statement.timeout_ms ?? DEFAULT_TIMEOUT_MS)
    return withStorageSession(
      options.storage,
      {
        tenantId: subject.tenantId,
        readOnly: mode === 'read',
        statementTimeoutMs: Math.max(...timeouts),
        lockTimeoutMs,
        idleInTransactionTimeoutMs,
        deadlineMs: timeouts.reduce((sum, value) => sum + value, 0) + DEADLINE_MARGIN_MS,
        signal,
      },
      (session) => executeInScope(session, subject, scope, statements, mode, permission),
      options.onContamination
    )
  }

  const executeInScope = async (
    session: StorageSession,
    subject: BrokerVerifiedSubject,
    scope: StorageScope,
    statements: readonly SqlStatement[],
    mode: PluginDmlMode,
    permission: StoragePermission
  ): Promise<StorageStatementResult[]> => {
    const authority: StorageAuthority = await resolveStorageAuthority(session, subject, permission)
    assertScopeMatchesAuthority(scope, authority)
    const knownSchemas = (
      await session.query<{ name: string }>(
        'SELECT nspname::text AS name FROM pg_catalog.pg_namespace'
      )
    ).rows.map((row) => row.name)
    guardAll(statements, mode, authority.schemaName, knownSchemas)

    await session.query(`SET LOCAL ROLE ${quoteIdentifier(authority.roleName)}`)
    await session.query(
      `SET LOCAL search_path = ${quoteIdentifier(authority.schemaName)}, pg_catalog`
    )
    const [expected] = (
      await session.query<{ search_path: string }>(
        "SELECT pg_catalog.current_setting('search_path') AS search_path"
      )
    ).rows

    const results: StorageStatementResult[] = []
    let bytes = 0
    for (const statement of statements) {
      await session.query("SELECT pg_catalog.set_config('statement_timeout', $1, true)", [
        String(statement.timeout_ms ?? DEFAULT_TIMEOUT_MS),
      ])
      const maxRows = statement.max_rows ?? DEFAULT_MAX_ROWS
      const fetched = await runLimited(
        session.client,
        statement.sql,
        statement.parameters ?? [],
        maxRows + 1
      )
      const truncated = fetched.rows.length > maxRows
      const rows = fetched.rows
        .slice(0, maxRows)
        .map((row) => toJsonValue(row) as Record<string, JsonValue>)
      bytes += Buffer.byteLength(JSON.stringify(rows), 'utf8')
      if (bytes > maxResultBytes) {
        throw new StorageExecutionRefusedError(
          'result_too_large',
          `storage result exceeds ${maxResultBytes} bytes`
        )
      }
      results.push(Object.freeze({ rows, row_count: rows.length, truncated }))
    }

    // Still inside the transaction, as the plugin role: nothing may have moved the identity,
    // the tenant or the search path. A change refuses the COMMIT.
    const [facts] = (
      await session.query<{ role: string; tenant: string | null; search_path: string }>(
        `SELECT current_user::text AS role,
                pg_catalog.current_setting('app.tenant_id', true) AS tenant,
                pg_catalog.current_setting('search_path') AS search_path`
      )
    ).rows
    if (
      facts?.role !== authority.roleName ||
      facts.tenant !== subject.tenantId ||
      facts.search_path !== expected?.search_path
    ) {
      throw new StorageExecutionRefusedError(
        'session_changed',
        'plugin SQL changed the session identity, tenant or search path'
      )
    }
    return results
  }

  const idempotencyKey = (input: TransactionInput): string =>
    JSON.stringify([
      input.subject.tenantId,
      input.subject.installationId,
      input.idempotencyKey,
      input.operationSequence ?? null,
    ])

  const port: StorageExecutor = {
    idempotency,
    query: async (input: QueryInput) => {
      const [statement] = parseStatements(input.statement, 'query')
      const [result] = await execute(
        input.subject,
        input.scope,
        [statement!],
        'read',
        'storage.query',
        input.signal
      )
      return result
    },
    transaction: async (input: TransactionInput) => {
      const statements = parseStatements(input.transaction, 'transaction')
      if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
        throw new StorageExecutionRefusedError('invalid_statement', 'idempotency key is required')
      }
      const digest = sha256CanonicalJson({
        tenant_id: input.subject.tenantId,
        installation_id: input.subject.installationId,
        statements: statements.map((statement) => ({
          sql: statement.sql,
          parameters: [...(statement.parameters ?? [])],
          max_rows: statement.max_rows ?? DEFAULT_MAX_ROWS,
          timeout_ms: statement.timeout_ms ?? DEFAULT_TIMEOUT_MS,
        })),
      })
      return idempotency.run(idempotencyKey(input), digest, async () => ({
        statements: await execute(
          input.subject,
          input.scope,
          statements,
          'write',
          'storage.transaction',
          input.signal
        ),
      }))
    },
  }
  return port
}
