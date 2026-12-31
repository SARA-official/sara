import type { DatabaseSync } from 'node:sqlite'

import type {
  CommandApplicationState,
  DeliveryAdmission,
  CommandResultRecord,
  CommandResultStore,
  CommandTerminalOutcome,
  TerminalCommandResultSource,
} from './command-results.js'
import {
  openProtectedSqliteDatabase,
  ProtectedSqliteCorruptionError,
  type ProtectedSqliteDatabase,
} from './sqlite-spool.js'
import type { Clock } from './types.js'

const APPLICATION_ID = 0x53415243
const SCHEMA_VERSION = 1
const SHA256 = /^[0-9a-f]{64}$/u
const STATES = new Set<CommandApplicationState>([
  'unapplied',
  'acknowledged',
  'applied',
  'waived',
  'failed',
])
const TERMINAL_OUTCOMES = new Set<CommandTerminalOutcome>(['applied', 'waived', 'failed'])

const TABLE_SCHEMA_SQL = `CREATE TABLE command_results (
  command_id TEXT PRIMARY KEY NOT NULL CHECK (length(command_id) BETWEEN 1 AND 300),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 300),
  payload_sha256 TEXT NOT NULL CHECK (
    length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  host_id TEXT NOT NULL CHECK (length(host_id) BETWEEN 1 AND 300),
  delivered_at_ms INTEGER NOT NULL CHECK (delivered_at_ms >= 0),
  application_state TEXT NOT NULL CHECK (
    application_state IN ('unapplied','acknowledged','applied','waived','failed')
  ),
  delivery_attempts INTEGER NOT NULL CHECK (delivery_attempts >= 1),
  retry_count INTEGER NOT NULL CHECK (retry_count >= 0),
  terminal_outcome TEXT CHECK (terminal_outcome IN ('applied','waived','failed')),
  acknowledged_at_ms INTEGER CHECK (acknowledged_at_ms IS NULL OR acknowledged_at_ms >= 0),
  applied_at_ms INTEGER CHECK (applied_at_ms IS NULL OR applied_at_ms >= 0),
  failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 200),
  waiver_reason TEXT CHECK (waiver_reason IS NULL OR length(waiver_reason) BETWEEN 1 AND 2000),
  waiver_actor TEXT CHECK (waiver_actor IS NULL OR length(waiver_actor) BETWEEN 1 AND 300),
  CHECK (retry_count < delivery_attempts),
  CHECK (
    (application_state = 'applied' AND terminal_outcome = 'applied' AND applied_at_ms IS NOT NULL) OR
    (application_state = 'waived' AND terminal_outcome = 'waived' AND waiver_reason IS NOT NULL AND waiver_actor IS NOT NULL) OR
    (application_state = 'failed' AND failure_code IS NOT NULL AND (terminal_outcome IS NULL OR terminal_outcome = 'failed')) OR
    (application_state IN ('unapplied','acknowledged') AND terminal_outcome IS NULL)
  )
) STRICT`

interface StoredCommandResult {
  readonly command_id: unknown
  readonly idempotency_key: unknown
  readonly payload_sha256: unknown
  readonly host_id: unknown
  readonly delivered_at_ms: unknown
  readonly application_state: unknown
  readonly delivery_attempts: unknown
  readonly retry_count: unknown
  readonly terminal_outcome: unknown
  readonly acknowledged_at_ms: unknown
  readonly applied_at_ms: unknown
  readonly failure_code: unknown
  readonly waiver_reason: unknown
  readonly waiver_actor: unknown
}

export interface SqliteCommandResultStoreOptions {
  /** Dedicated absolute directory; it must not be shared with the outbound spool. */
  readonly rootDirectory: string
  readonly clock: Clock
  readonly maximumDatabaseBytes?: number
}

export interface SqliteCommandResultStore extends CommandResultStore, TerminalCommandResultSource {
  close(): Promise<void>
}

const selectColumns = `
  command_id, idempotency_key, payload_sha256, host_id, delivered_at_ms, application_state,
  delivery_attempts, retry_count, terminal_outcome, acknowledged_at_ms, applied_at_ms,
  failure_code, waiver_reason, waiver_actor
`

const isCounter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const optionalCounter = (value: unknown): value is number | null =>
  value === null || isCounter(value)

const optionalBoundedText = (value: unknown, maximum: number): value is string | null =>
  value === null || (typeof value === 'string' && value.length >= 1 && value.length <= maximum)

const rowToRecord = (row: StoredCommandResult): CommandResultRecord => {
  if (
    typeof row.command_id !== 'string' ||
    row.command_id.length < 1 ||
    row.command_id.length > 300 ||
    typeof row.idempotency_key !== 'string' ||
    row.idempotency_key.length < 1 ||
    row.idempotency_key.length > 300 ||
    typeof row.payload_sha256 !== 'string' ||
    !SHA256.test(row.payload_sha256) ||
    typeof row.host_id !== 'string' ||
    row.host_id.length < 1 ||
    row.host_id.length > 300 ||
    !isCounter(row.delivered_at_ms) ||
    !STATES.has(row.application_state as CommandApplicationState) ||
    !isCounter(row.delivery_attempts) ||
    row.delivery_attempts < 1 ||
    !isCounter(row.retry_count) ||
    row.retry_count >= row.delivery_attempts ||
    (row.terminal_outcome !== null &&
      !TERMINAL_OUTCOMES.has(row.terminal_outcome as CommandTerminalOutcome)) ||
    !optionalCounter(row.acknowledged_at_ms) ||
    !optionalCounter(row.applied_at_ms) ||
    !optionalBoundedText(row.failure_code, 200) ||
    !optionalBoundedText(row.waiver_reason, 2000) ||
    !optionalBoundedText(row.waiver_actor, 300)
  )
    throw new ProtectedSqliteCorruptionError('Durable command-result record is malformed.')

  const state = row.application_state as CommandApplicationState
  const outcome = row.terminal_outcome as CommandTerminalOutcome | null
  if (
    (state === 'applied' && (outcome !== 'applied' || row.applied_at_ms === null)) ||
    (state === 'waived' &&
      (outcome !== 'waived' || row.waiver_reason === null || row.waiver_actor === null)) ||
    (state === 'failed' &&
      (row.failure_code === null || (outcome !== null && outcome !== 'failed'))) ||
    ((state === 'unapplied' || state === 'acknowledged') && outcome !== null)
  )
    throw new ProtectedSqliteCorruptionError('Durable command-result state is inconsistent.')

  return Object.freeze({
    commandId: row.command_id,
    idempotencyKey: row.idempotency_key,
    payloadSha256: row.payload_sha256,
    hostId: row.host_id,
    deliveredAtMs: row.delivered_at_ms,
    applicationState: state,
    deliveryAttempts: row.delivery_attempts,
    retryCount: row.retry_count,
    terminalOutcome: outcome,
    acknowledgedAtMs: row.acknowledged_at_ms,
    appliedAtMs: row.applied_at_ms,
    failureCode: row.failure_code,
    waiverReason: row.waiver_reason,
    waiverActor: row.waiver_actor,
  })
}

const validateRecord = (record: CommandResultRecord): CommandResultRecord =>
  rowToRecord({
    command_id: record.commandId,
    idempotency_key: record.idempotencyKey,
    payload_sha256: record.payloadSha256,
    host_id: record.hostId,
    delivered_at_ms: record.deliveredAtMs,
    application_state: record.applicationState,
    delivery_attempts: record.deliveryAttempts,
    retry_count: record.retryCount,
    terminal_outcome: record.terminalOutcome,
    acknowledged_at_ms: record.acknowledgedAtMs,
    applied_at_ms: record.appliedAtMs,
    failure_code: record.failureCode,
    waiver_reason: record.waiverReason,
    waiver_actor: record.waiverActor,
  })

const pragmaNumber = (database: DatabaseSync, statement: string, key: string): number => {
  const value = (database.prepare(statement).get() as Record<string, unknown> | undefined)?.[key]
  if (!isCounter(value))
    throw new ProtectedSqliteCorruptionError(`Command-result SQLite ${key} is malformed.`)
  return value
}

const schema = {
  applicationId: APPLICATION_ID,
  userVersion: SCHEMA_VERSION,
  exists: (database: DatabaseSync): boolean => {
    const count = database
      .prepare(
        "SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table' AND name = 'command_results'"
      )
      .get() as { readonly count?: unknown } | undefined
    if (!isCounter(count?.count) || count.count > 1)
      throw new ProtectedSqliteCorruptionError(
        'Command-result SQLite schema catalogue is malformed.'
      )
    return count.count === 1
  },
  create: (database: DatabaseSync): void => {
    database.exec(`
      BEGIN IMMEDIATE;
      ${TABLE_SCHEMA_SQL};
      PRAGMA application_id = ${APPLICATION_ID};
      PRAGMA user_version = ${SCHEMA_VERSION};
      COMMIT;
    `)
  },
  validate: (database: DatabaseSync): void => {
    if (
      pragmaNumber(database, 'PRAGMA application_id', 'application_id') !== APPLICATION_ID ||
      pragmaNumber(database, 'PRAGMA user_version', 'user_version') !== SCHEMA_VERSION
    )
      throw new ProtectedSqliteCorruptionError('Command-result SQLite schema identity is invalid.')
    const table = database
      .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'command_results'")
      .get() as { readonly sql?: unknown } | undefined
    const normalize = (value: string): string => value.replace(/\s+/gu, ' ').trim()
    if (typeof table?.sql !== 'string' || normalize(table.sql) !== normalize(TABLE_SCHEMA_SQL))
      throw new ProtectedSqliteCorruptionError('Command-result SQLite table shape is invalid.')
    const rows = database
      .prepare(`SELECT ${selectColumns} FROM command_results`)
      .iterate() as Iterable<StoredCommandResult>
    for (const row of rows) rowToRecord(row)
  },
} as const

class SqliteCommandResultStoreImplementation implements SqliteCommandResultStore {
  constructor(private readonly database: ProtectedSqliteDatabase) {}

  private getByCommand(database: DatabaseSync, commandId: string): CommandResultRecord | null {
    const row = database
      .prepare(`SELECT ${selectColumns} FROM command_results WHERE command_id = ?`)
      .get(commandId) as StoredCommandResult | undefined
    return row === undefined ? null : rowToRecord(row)
  }

  private getByIdempotency(
    database: DatabaseSync,
    idempotencyKey: string
  ): CommandResultRecord | null {
    const row = database
      .prepare(`SELECT ${selectColumns} FROM command_results WHERE idempotency_key = ?`)
      .get(idempotencyKey) as StoredCommandResult | undefined
    return row === undefined ? null : rowToRecord(row)
  }

  private replace(database: DatabaseSync, record: CommandResultRecord): void {
    database
      .prepare(
        `INSERT INTO command_results (
           command_id, idempotency_key, payload_sha256, host_id, delivered_at_ms,
           application_state, delivery_attempts, retry_count, terminal_outcome,
           acknowledged_at_ms, applied_at_ms, failure_code, waiver_reason, waiver_actor
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(command_id) DO UPDATE SET
           idempotency_key = excluded.idempotency_key,
           payload_sha256 = excluded.payload_sha256,
           host_id = excluded.host_id,
           delivered_at_ms = excluded.delivered_at_ms,
           application_state = excluded.application_state,
           delivery_attempts = excluded.delivery_attempts,
           retry_count = excluded.retry_count,
           terminal_outcome = excluded.terminal_outcome,
           acknowledged_at_ms = excluded.acknowledged_at_ms,
           applied_at_ms = excluded.applied_at_ms,
           failure_code = excluded.failure_code,
           waiver_reason = excluded.waiver_reason,
           waiver_actor = excluded.waiver_actor`
      )
      .run(
        record.commandId,
        record.idempotencyKey,
        record.payloadSha256,
        record.hostId,
        record.deliveredAtMs,
        record.applicationState,
        record.deliveryAttempts,
        record.retryCount,
        record.terminalOutcome,
        record.acknowledgedAtMs,
        record.appliedAtMs,
        record.failureCode,
        record.waiverReason,
        record.waiverActor
      )
  }

  async get(commandId: string): Promise<CommandResultRecord | null> {
    return this.database.read((database) => this.getByCommand(database, commandId))
  }

  async listTerminal(limit: number): Promise<readonly CommandResultRecord[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000)
      throw new TypeError('Terminal command listing limit must be between 1 and 10000.')
    return this.database.read((database) =>
      (
        database
          .prepare(
            `SELECT ${selectColumns} FROM command_results
             WHERE terminal_outcome IS NOT NULL
             ORDER BY delivered_at_ms DESC, command_id ASC LIMIT ?`
          )
          .all(limit) as unknown as StoredCommandResult[]
      ).map(rowToRecord)
    )
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<CommandResultRecord | null> {
    return this.database.read((database) => this.getByIdempotency(database, idempotencyKey))
  }

  async admit(unvalidated: CommandResultRecord): Promise<DeliveryAdmission> {
    const record = validateRecord(unvalidated)
    return this.database.transaction((database) => {
      const byCommand = this.getByCommand(database, record.commandId)
      if (byCommand !== null) {
        return byCommand.idempotencyKey === record.idempotencyKey &&
          byCommand.payloadSha256 === record.payloadSha256
          ? 'duplicate'
          : 'idempotency_conflict'
      }
      const byIdempotency = this.getByIdempotency(database, record.idempotencyKey)
      if (byIdempotency !== null) {
        return byIdempotency.payloadSha256 === record.payloadSha256
          ? 'duplicate'
          : 'idempotency_conflict'
      }
      this.replace(database, record)
      return 'created'
    })
  }

  async mutate(
    commandId: string,
    mutation: (current: CommandResultRecord | null) => CommandResultRecord
  ): Promise<CommandResultRecord> {
    return this.database.transaction((database) => {
      const next = validateRecord(mutation(this.getByCommand(database, commandId)))
      if (next.commandId !== commandId) {
        throw new TypeError('Command-result mutation cannot change commandId.')
      }
      this.replace(database, next)
      return next
    })
  }

  async close(): Promise<void> {
    this.database.close()
  }
}

export const openSqliteCommandResultStore = async (
  options: SqliteCommandResultStoreOptions
): Promise<SqliteCommandResultStore> =>
  new SqliteCommandResultStoreImplementation(
    await openProtectedSqliteDatabase({
      rootDirectory: options.rootDirectory,
      clock: options.clock,
      schema,
      maximumDatabaseBytes: options.maximumDatabaseBytes,
    })
  )
