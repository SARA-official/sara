import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'

import type { DatabaseSync } from 'node:sqlite'

import { canonicalizeBridgeJson } from './protocol-contract-adapter.js'
import {
  InvalidSpoolTransition,
  durableSpoolRecordIsValid,
  transitionSpoolRecord,
  type DurableSpool,
  type SequencedSpoolRecord,
  type SpoolRecord,
  type SpoolState,
  type SpoolTransition,
} from './spool.js'
import type { Clock } from './types.js'

const DATABASE_FILE_NAME = 'spool.sqlite3'
const INITIALIZING_FILE_NAME = '.spool-initializing'
const QUARANTINE_MARKER_NAME = 'QUARANTINED'
const QUARANTINE_DIRECTORY_NAME = 'quarantine'
const APPLICATION_ID = 0x53415241
const SCHEMA_VERSION = 1
const MINIMUM_DATABASE_BYTES = 64 * 1024
const DEFAULT_MAXIMUM_DATABASE_BYTES = 64 * 1024 * 1024
const DEFAULT_MAXIMUM_PAYLOAD_BYTES = 128 * 1024
const DEFAULT_MAXIMUM_CLAIM_BYTES = 1024 * 1024
const DEFAULT_MAXIMUM_RECORDS = 100_000
const DEFAULT_RETRY_BASE_MS = 1_000
const DEFAULT_RETRY_MAX_MS = 5 * 60 * 1_000
const MAXIMUM_CLAIM_LIMIT = 100
const MAXIMUM_PAYLOAD_DEPTH = 64
const MAXIMUM_PAYLOAD_NODES = 100_000
const SHA256 = /^[0-9a-f]{64}$/u
const STATES = new Set<SpoolState>(['pending', 'in_flight', 'acknowledged', 'dead_letter'])

export type DurableSpoolStorageErrorCode =
  | 'DURABLE_SPOOL_UNAVAILABLE'
  | 'DURABLE_SPOOL_SECURITY_INVALID'
  | 'DURABLE_SPOOL_CORRUPT'
  | 'DURABLE_SPOOL_CAPACITY_EXCEEDED'
  | 'DURABLE_SPOOL_CLOSED'
  | 'DURABLE_SPOOL_RECORD_MISSING'
  | 'DURABLE_SPOOL_OUTCOME_INDETERMINATE'

export class DurableSpoolStorageError extends Error {
  override readonly name: string = 'DurableSpoolStorageError'

  constructor(
    readonly code: DurableSpoolStorageErrorCode,
    message: string,
    options?: { readonly cause?: unknown }
  ) {
    super(message)
    this.cause = options?.cause
  }

  readonly cause: unknown
}

export type DurableSpoolMutation = 'enqueue' | 'claim' | 'transition'

/**
 * SQLite may have made the mutation durable, but a COMMIT or required post-COMMIT identity check
 * did not produce a trustworthy acknowledgement. The connection is closed before this error is
 * exposed. Reopen the same protected store and call `reconcile` for every `recordIds` entry before
 * deciding whether the mutation needs to be retried.
 */
export class DurableSpoolOutcomeIndeterminateError extends DurableSpoolStorageError {
  override readonly name: string = 'DurableSpoolOutcomeIndeterminateError'

  constructor(
    readonly operation: DurableSpoolMutation,
    readonly recordIds: readonly string[],
    cause: unknown
  ) {
    super(
      'DURABLE_SPOOL_OUTCOME_INDETERMINATE',
      'Durable spool mutation outcome is indeterminate; reopen and reconcile before retrying.',
      { cause }
    )
    this.recordIds = Object.freeze([...recordIds])
  }
}

export interface SqliteDurableSpoolOptions {
  /** Dedicated absolute directory. Existing directories must already be owned and mode 0700. */
  readonly rootDirectory: string
  /** Trusted deterministic clock used for durable creation and quarantine metadata. */
  readonly clock: Clock
  readonly maximumRecords?: number
  readonly maximumPayloadBytes?: number
  readonly maximumClaimBytes?: number
  readonly maximumDatabaseBytes?: number
  readonly retryBaseMilliseconds?: number
  readonly retryMaximumMilliseconds?: number
}

interface ResolvedOptions {
  readonly rootDirectory: string
  readonly clock: Clock
  readonly maximumRecords: number
  readonly maximumPayloadBytes: number
  readonly maximumClaimBytes: number
  readonly maximumDatabaseBytes: number
  readonly retryBaseMilliseconds: number
  readonly retryMaximumMilliseconds: number
}

interface FileIdentity {
  readonly device: number
  readonly inode: number
  readonly uid: number
}

interface DirectoryIdentity extends FileIdentity {
  readonly path: string
  readonly mode: number
}

interface PreparedRoot {
  readonly rootIdentity: FileIdentity
  readonly protectedAncestors: readonly DirectoryIdentity[]
}

export interface ProtectedSqliteSchema {
  readonly applicationId: number
  readonly userVersion: number
  readonly exists: (database: DatabaseSync) => boolean
  readonly create: (database: DatabaseSync) => void
  readonly validate: (database: DatabaseSync) => void
}

export interface ProtectedSqliteOptions {
  /** Dedicated absolute directory. Existing directories must already be owned and mode 0700. */
  readonly rootDirectory: string
  readonly clock: Clock
  readonly schema: ProtectedSqliteSchema
  readonly maximumDatabaseBytes?: number
}

export interface ProtectedSqliteDatabase {
  read<TResult>(operation: (database: DatabaseSync) => TResult): TResult
  transaction<TResult>(operation: (database: DatabaseSync) => TResult): TResult
  close(): void
}

interface StoredRow {
  readonly sequence: unknown
  readonly id: unknown
  readonly idempotency_key: unknown
  readonly payload_sha256: unknown
  readonly payload_json: unknown
  readonly payload_bytes: unknown
  readonly state: unknown
  readonly attempts: unknown
  readonly available_at: unknown
  readonly lease_id: unknown
  readonly lease_expires_at: unknown
  readonly fencing_token: unknown
  readonly failure_code: unknown
  readonly created_at: unknown
}

interface SchemaRow {
  readonly name?: unknown
  readonly type?: unknown
  readonly notnull?: unknown
  readonly pk?: unknown
}

interface SchemaCatalogRow {
  readonly type?: unknown
  readonly name?: unknown
  readonly table_name?: unknown
  readonly sql?: unknown
}

class CorruptSpoolStateError extends Error {
  readonly name = 'CorruptSpoolStateError'

  constructor(
    message: string,
    readonly cause?: unknown
  ) {
    super(message)
  }
}

export class ProtectedSqliteCorruptionError extends Error {
  override readonly name = 'ProtectedSqliteCorruptionError'
}

const safeCounter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const boundedInteger = (
  value: unknown,
  minimum: number,
  maximum: number,
  label: string
): number => {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  )
    throw new TypeError(`${label} is outside its supported range.`)
  return value
}

const resolveOptions = (options: SqliteDurableSpoolOptions): ResolvedOptions => {
  if (
    typeof options !== 'object' ||
    options === null ||
    typeof options.rootDirectory !== 'string' ||
    typeof options.clock !== 'object' ||
    options.clock === null ||
    typeof options.clock.now !== 'function'
  )
    throw new TypeError('Durable spool options are malformed.')
  const retryBaseMilliseconds = boundedInteger(
    options.retryBaseMilliseconds ?? DEFAULT_RETRY_BASE_MS,
    1,
    24 * 60 * 60 * 1_000,
    'Retry base'
  )
  const retryMaximumMilliseconds = boundedInteger(
    options.retryMaximumMilliseconds ?? DEFAULT_RETRY_MAX_MS,
    retryBaseMilliseconds,
    7 * 24 * 60 * 60 * 1_000,
    'Retry maximum'
  )
  const maximumPayloadBytes = boundedInteger(
    options.maximumPayloadBytes ?? DEFAULT_MAXIMUM_PAYLOAD_BYTES,
    1,
    1024 * 1024,
    'Maximum payload bytes'
  )
  return Object.freeze({
    rootDirectory: options.rootDirectory,
    clock: options.clock,
    maximumRecords: boundedInteger(
      options.maximumRecords ?? DEFAULT_MAXIMUM_RECORDS,
      1,
      1_000_000,
      'Maximum record count'
    ),
    maximumPayloadBytes,
    maximumClaimBytes: boundedInteger(
      options.maximumClaimBytes ?? DEFAULT_MAXIMUM_CLAIM_BYTES,
      maximumPayloadBytes,
      16 * 1024 * 1024,
      'Maximum claim bytes'
    ),
    maximumDatabaseBytes: boundedInteger(
      options.maximumDatabaseBytes ?? DEFAULT_MAXIMUM_DATABASE_BYTES,
      MINIMUM_DATABASE_BYTES,
      1024 * 1024 * 1024,
      'Maximum database bytes'
    ),
    retryBaseMilliseconds,
    retryMaximumMilliseconds,
  })
}

const currentUid = (): number => {
  const uid = process.getuid?.()
  if (uid === undefined)
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_UNAVAILABLE',
      'Durable spool storage requires a runtime with POSIX ownership support.'
    )
  return uid
}

const mode = (stats: Stats): number => stats.mode & 0o777
const permissionMode = (stats: Stats): number => stats.mode & 0o7777

const inspectProtectedDirectory = (
  path: string,
  expected?: DirectoryIdentity
): DirectoryIdentity => {
  const stats = lstatSync(path)
  const uid = currentUid()
  const actualMode = permissionMode(stats)
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    (stats.uid !== uid && stats.uid !== 0) ||
    (actualMode & 0o022) !== 0 ||
    realpathSync(path) !== path
  )
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_SECURITY_INVALID',
      'Durable spool ancestor is not a canonical protected directory.'
    )
  const identity = {
    path,
    device: stats.dev,
    inode: stats.ino,
    uid: stats.uid,
    mode: actualMode,
  }
  if (
    expected !== undefined &&
    (identity.path !== expected.path ||
      identity.device !== expected.device ||
      identity.inode !== expected.inode ||
      identity.uid !== expected.uid ||
      identity.mode !== expected.mode)
  )
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_SECURITY_INVALID',
      'Durable spool ancestor identity or permissions changed.'
    )
  return Object.freeze(identity)
}

const protectedAncestorChain = (rootDirectory: string): readonly DirectoryIdentity[] => {
  const ancestors: DirectoryIdentity[] = []
  let candidate = dirname(rootDirectory)
  for (;;) {
    ancestors.push(inspectProtectedDirectory(candidate))
    const parent = dirname(candidate)
    if (parent === candidate) break
    candidate = parent
  }
  return Object.freeze(ancestors)
}

const assertProtectedAncestors = (ancestors: readonly DirectoryIdentity[]): void => {
  for (const identity of ancestors) inspectProtectedDirectory(identity.path, identity)
}

const assertOwnedDirectory = (path: string, expected?: FileIdentity): FileIdentity => {
  const stats = lstatSync(path)
  const uid = currentUid()
  if (
    !stats.isDirectory() ||
    stats.isSymbolicLink() ||
    stats.uid !== uid ||
    mode(stats) !== 0o700 ||
    realpathSync(path) !== path
  )
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_SECURITY_INVALID',
      'Durable spool directory identity or owner-only permissions are invalid.'
    )
  const identity = { device: stats.dev, inode: stats.ino, uid }
  if (
    expected !== undefined &&
    (identity.device !== expected.device ||
      identity.inode !== expected.inode ||
      identity.uid !== expected.uid)
  )
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_SECURITY_INVALID',
      'Durable spool directory identity changed.'
    )
  return identity
}

const prepareRootDirectory = (rootDirectory: string): PreparedRoot => {
  if (
    !isAbsolute(rootDirectory) ||
    resolve(rootDirectory) !== rootDirectory ||
    rootDirectory === parse(rootDirectory).root
  )
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_SECURITY_INVALID',
      'Durable spool root must be a dedicated canonical absolute directory.'
    )
  const protectedAncestors = protectedAncestorChain(rootDirectory)
  try {
    mkdirSync(rootDirectory, { mode: 0o700 })
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'EEXIST') throw error
  }
  const rootIdentity = assertOwnedDirectory(rootDirectory)
  assertProtectedAncestors(protectedAncestors)
  return Object.freeze({ rootIdentity, protectedAncestors })
}

const assertOwnedRegularFile = (
  path: string,
  expectedMode: number,
  expected?: FileIdentity
): FileIdentity => {
  let before: Stats
  try {
    before = lstatSync(path)
  } catch (error) {
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_SECURITY_INVALID',
      'Durable spool file cannot be inspected safely.',
      { cause: error }
    )
  }
  if (!before.isFile() || before.isSymbolicLink())
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_SECURITY_INVALID',
      'Durable spool path is not a regular no-follow file.'
    )
  const noFollow = fsConstants.O_NOFOLLOW
  if (typeof noFollow !== 'number')
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_UNAVAILABLE',
      'Durable spool storage requires no-follow file opens.'
    )
  let descriptor: number
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY | noFollow)
  } catch (error) {
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_SECURITY_INVALID',
      'Durable spool file cannot be opened without following links.',
      { cause: error }
    )
  }
  try {
    const opened = fstatSync(descriptor)
    const uid = currentUid()
    if (
      !opened.isFile() ||
      before.dev !== opened.dev ||
      before.ino !== opened.ino ||
      before.uid !== uid ||
      opened.uid !== uid ||
      mode(before) !== expectedMode ||
      mode(opened) !== expectedMode ||
      before.nlink !== 1 ||
      opened.nlink !== 1
    )
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_SECURITY_INVALID',
        'Durable spool file identity or owner-only permissions are invalid.'
      )
    const identity = { device: opened.dev, inode: opened.ino, uid }
    if (
      expected !== undefined &&
      (identity.device !== expected.device ||
        identity.inode !== expected.inode ||
        identity.uid !== expected.uid)
    )
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_SECURITY_INVALID',
        'Durable spool database identity changed.'
      )
    return identity
  } finally {
    closeSync(descriptor)
  }
}

const fsyncDirectory = (path: string, expected: FileIdentity): void => {
  const descriptor = openSync(
    path,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW
  )
  try {
    const stats = fstatSync(descriptor)
    if (stats.dev !== expected.device || stats.ino !== expected.inode || !stats.isDirectory())
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_SECURITY_INVALID',
        'Durable spool directory changed before synchronization.'
      )
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}

const writeExclusiveFile = (
  path: string,
  bytes: string,
  rootDirectory: string,
  rootIdentity: FileIdentity
): FileIdentity => {
  const descriptor = openSync(
    path,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
    0o600
  )
  try {
    writeFileSync(descriptor, bytes, { encoding: 'utf8' })
    fsyncSync(descriptor)
    chmodSync(path, 0o600)
  } finally {
    closeSync(descriptor)
  }
  const identity = assertOwnedRegularFile(path, 0o600)
  assertOwnedDirectory(rootDirectory, rootIdentity)
  fsyncDirectory(rootDirectory, rootIdentity)
  return identity
}

const isNodeError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && 'code' in error

const pathExists = (path: string): boolean => {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return false
    throw error
  }
}

const validateRootEntries = (rootDirectory: string): void => {
  const allowed = new Set([
    DATABASE_FILE_NAME,
    `${DATABASE_FILE_NAME}-journal`,
    INITIALIZING_FILE_NAME,
    QUARANTINE_MARKER_NAME,
    QUARANTINE_DIRECTORY_NAME,
  ])
  for (const entry of readdirSync(rootDirectory)) {
    if (!allowed.has(entry))
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_SECURITY_INVALID',
        'Durable spool root contains an unexpected entry.'
      )
  }
  const journalPath = join(rootDirectory, `${DATABASE_FILE_NAME}-journal`)
  if (pathExists(journalPath)) assertOwnedRegularFile(journalPath, 0o600)
  const quarantinePath = join(rootDirectory, QUARANTINE_DIRECTORY_NAME)
  if (pathExists(quarantinePath)) assertOwnedDirectory(quarantinePath)
}

const prepareDatabaseFile = (
  rootDirectory: string,
  rootIdentity: FileIdentity
): { readonly path: string; readonly identity: FileIdentity; readonly initializing: boolean } => {
  validateRootEntries(rootDirectory)
  const quarantineMarker = join(rootDirectory, QUARANTINE_MARKER_NAME)
  if (pathExists(quarantineMarker)) {
    assertOwnedRegularFile(quarantineMarker, 0o600)
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_CORRUPT',
      'Durable spool state is quarantined and requires operator recovery.'
    )
  }
  const databasePath = join(rootDirectory, DATABASE_FILE_NAME)
  const initializingPath = join(rootDirectory, INITIALIZING_FILE_NAME)
  let initializing = pathExists(initializingPath)
  if (initializing) assertOwnedRegularFile(initializingPath, 0o600)
  if (!pathExists(databasePath)) {
    if (!initializing) {
      writeExclusiveFile(
        initializingPath,
        '{"schema":"sara.dev-control.spool.initializing.v1"}\n',
        rootDirectory,
        rootIdentity
      )
      initializing = true
    }
    const descriptor = openSync(
      databasePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW,
      0o600
    )
    try {
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    chmodSync(databasePath, 0o600)
    fsyncDirectory(rootDirectory, rootIdentity)
  }
  const identity = assertOwnedRegularFile(databasePath, 0o600)
  return { path: databasePath, identity, initializing }
}

const TABLE_SCHEMA_SQL = `CREATE TABLE spool_records (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE CHECK (length(id) BETWEEN 1 AND 300),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 300),
  payload_sha256 TEXT NOT NULL CHECK (
    length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  payload_json TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL CHECK (payload_bytes >= 1),
  state TEXT NOT NULL CHECK (state IN ('pending','in_flight','acknowledged','dead_letter')),
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  available_at INTEGER NOT NULL CHECK (available_at >= 0),
  lease_id TEXT CHECK (lease_id IS NULL OR length(lease_id) BETWEEN 1 AND 300),
  lease_expires_at INTEGER CHECK (lease_expires_at IS NULL OR lease_expires_at >= 0),
  fencing_token INTEGER NOT NULL CHECK (fencing_token >= 0),
  failure_code TEXT CHECK (failure_code IS NULL OR length(failure_code) BETWEEN 1 AND 200),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  CHECK (
    (state = 'in_flight' AND lease_id IS NOT NULL AND lease_expires_at IS NOT NULL) OR
    (state <> 'in_flight' AND lease_id IS NULL AND lease_expires_at IS NULL)
  ),
  CHECK (state <> 'acknowledged' OR failure_code IS NULL),
  CHECK (state <> 'dead_letter' OR failure_code IS NOT NULL)
) STRICT`

const createSchema = (database: DatabaseSync): void => {
  database.exec(`
    BEGIN IMMEDIATE;
    ${TABLE_SCHEMA_SQL};
    PRAGMA application_id = ${APPLICATION_ID};
    PRAGMA user_version = ${SCHEMA_VERSION};
    COMMIT;
  `)
}

const scalarPragma = (database: DatabaseSync, pragma: string, key: string): number => {
  const row = database.prepare(pragma).get() as Record<string, unknown> | undefined
  const value = row?.[key]
  if (!safeCounter(value)) throw new CorruptSpoolStateError(`SQLite ${key} is malformed.`)
  return value
}

const assertSchema = (database: DatabaseSync): void => {
  if (
    scalarPragma(database, 'PRAGMA application_id', 'application_id') !== APPLICATION_ID ||
    scalarPragma(database, 'PRAGMA user_version', 'user_version') !== SCHEMA_VERSION
  )
    throw new CorruptSpoolStateError('Durable spool schema identity is invalid.')
  const expected = [
    ['sequence', 'INTEGER', 0, 1],
    ['id', 'TEXT', 1, 0],
    ['idempotency_key', 'TEXT', 1, 0],
    ['payload_sha256', 'TEXT', 1, 0],
    ['payload_json', 'TEXT', 1, 0],
    ['payload_bytes', 'INTEGER', 1, 0],
    ['state', 'TEXT', 1, 0],
    ['attempts', 'INTEGER', 1, 0],
    ['available_at', 'INTEGER', 1, 0],
    ['lease_id', 'TEXT', 0, 0],
    ['lease_expires_at', 'INTEGER', 0, 0],
    ['fencing_token', 'INTEGER', 1, 0],
    ['failure_code', 'TEXT', 0, 0],
    ['created_at', 'INTEGER', 1, 0],
  ] as const
  const actual = database.prepare('PRAGMA table_info(spool_records)').all() as SchemaRow[]
  if (
    actual.length !== expected.length ||
    actual.some(
      (column, index) =>
        column.name !== expected[index]?.[0] ||
        column.type !== expected[index]?.[1] ||
        column.notnull !== expected[index]?.[2] ||
        column.pk !== expected[index]?.[3]
    )
  )
    throw new CorruptSpoolStateError('Durable spool table shape is invalid.')
  const catalog = database
    .prepare(
      `SELECT type, name, tbl_name AS table_name, sql FROM sqlite_schema
       ORDER BY type, name`
    )
    .all() as SchemaCatalogRow[]
  const table = catalog.find((entry) => entry.type === 'table' && entry.name === 'spool_records')
  const indexes = catalog.filter((entry) => entry.type === 'index')
  const normalizeSql = (sql: string): string => sql.replace(/\s+/gu, ' ').trim()
  if (
    catalog.length !== 4 ||
    table?.table_name !== 'spool_records' ||
    typeof table.sql !== 'string' ||
    normalizeSql(table.sql) !== normalizeSql(TABLE_SCHEMA_SQL) ||
    indexes.length !== 2 ||
    indexes.some(
      (entry, index) =>
        entry.name !== `sqlite_autoindex_spool_records_${String(index + 1)}` ||
        entry.table_name !== 'spool_records' ||
        entry.sql !== null
    ) ||
    !catalog.some(
      (entry) =>
        entry.type === 'table' &&
        entry.name === 'sqlite_sequence' &&
        entry.table_name === 'sqlite_sequence' &&
        entry.sql === 'CREATE TABLE sqlite_sequence(name,seq)'
    )
  )
    throw new CorruptSpoolStateError('Durable spool schema catalogue is invalid.')
}

const assertIntegrity = (database: DatabaseSync): void => {
  // Unlike quick_check, integrity_check verifies UNIQUE constraints and index/table consistency.
  const rows = database.prepare('PRAGMA integrity_check(100)').all() as Array<
    Record<string, unknown>
  >
  if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok')
    throw new CorruptSpoolStateError('Durable spool integrity check failed.')
}

const spoolTableExists = (database: DatabaseSync): boolean => {
  const row = database
    .prepare(
      "SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table' AND name = 'spool_records'"
    )
    .get() as { readonly count?: unknown } | undefined
  if (!safeCounter(row?.count) || row.count > 1)
    throw new CorruptSpoolStateError('Durable spool schema catalogue is malformed.')
  return row.count === 1
}

const assertAllRecords = (database: DatabaseSync, options: ResolvedOptions): void => {
  const rows = database
    .prepare(`SELECT ${selectColumns} FROM spool_records ORDER BY sequence`)
    .iterate() as Iterable<StoredRow>
  let expectedSequence = 1
  let count = 0
  const ids = new Set<string>()
  const idempotencyKeys = new Set<string>()
  for (const row of rows) {
    count += 1
    if (count > options.maximumRecords)
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CAPACITY_EXCEEDED',
        'Existing durable spool records exceed the configured record limit.'
      )
    if (!safeCounter(row.payload_bytes) || row.payload_bytes > options.maximumPayloadBytes)
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CAPACITY_EXCEEDED',
        'Existing durable spool payload exceeds the configured payload limit.'
      )
    const record = rowToRecord<unknown>(row, options.maximumPayloadBytes)
    if (record.sequence !== expectedSequence)
      throw new CorruptSpoolStateError('Durable spool sequence contains a gap.')
    if (ids.has(record.id) || idempotencyKeys.has(record.idempotencyKey))
      throw new CorruptSpoolStateError('Durable spool record identity is not unique.')
    ids.add(record.id)
    idempotencyKeys.add(record.idempotencyKey)
    expectedSequence = record.sequence + 1
  }
  const sequenceRow = database
    .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'spool_records'")
    .get() as { readonly seq?: unknown } | undefined
  const sequenceHighWater = sequenceRow === undefined ? 0 : sequenceRow.seq
  if (!safeCounter(sequenceHighWater) || sequenceHighWater !== expectedSequence - 1)
    throw new CorruptSpoolStateError('Durable spool sequence high-water mark is inconsistent.')
}

const configureDatabase = (database: DatabaseSync, maximumDatabaseBytes: number): void => {
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA trusted_schema = OFF;
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = FULL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
  `)
  const pageSize = scalarPragma(database, 'PRAGMA page_size', 'page_size')
  const maximumPages = Math.floor(maximumDatabaseBytes / pageSize)
  database.exec(`PRAGMA max_page_count = ${maximumPages}`)
  const pageCount = scalarPragma(database, 'PRAGMA page_count', 'page_count')
  if (pageCount * pageSize > maximumDatabaseBytes)
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_CAPACITY_EXCEEDED',
      'Existing durable spool database exceeds its configured byte limit.'
    )
}

const sqliteLooksCorrupt = (error: unknown): boolean =>
  error instanceof CorruptSpoolStateError ||
  error instanceof ProtectedSqliteCorruptionError ||
  (error instanceof Error &&
    /(?:database disk image is malformed|file is not a database|database schema is corrupt)/iu.test(
      error.message
    ))

const sqliteIsFull = (error: unknown): boolean =>
  error instanceof Error && /(?:database or disk is full|SQLITE_FULL)/iu.test(error.message)

const quarantineDatabase = (
  rootDirectory: string,
  rootIdentity: FileIdentity,
  databasePath: string,
  clock: Clock,
  reason: string
): void => {
  const markerPath = join(rootDirectory, QUARANTINE_MARKER_NAME)
  if (!pathExists(markerPath)) {
    const now = clock.now()
    const recordedAt = safeCounter(now) ? now : 0
    writeExclusiveFile(
      markerPath,
      `${JSON.stringify({
        schema: 'sara.dev-control.spool.quarantine.v1',
        recorded_at: recordedAt,
        reason,
      })}\n`,
      rootDirectory,
      rootIdentity
    )
  }
  const quarantineDirectory = join(rootDirectory, QUARANTINE_DIRECTORY_NAME)
  if (!pathExists(quarantineDirectory)) mkdirSync(quarantineDirectory, { mode: 0o700 })
  const quarantineIdentity = assertOwnedDirectory(quarantineDirectory)
  const quarantineTime = clock.now()
  const safeQuarantineTime = safeCounter(quarantineTime) ? quarantineTime : 0
  for (const suffix of ['', '-journal']) {
    const source = `${databasePath}${suffix}`
    if (!pathExists(source)) continue
    assertOwnedRegularFile(source, 0o600)
    const target = join(
      quarantineDirectory,
      `${DATABASE_FILE_NAME}${suffix}.${String(safeQuarantineTime)}.${randomUUID()}`
    )
    renameSync(source, target)
    assertOwnedRegularFile(target, 0o600)
  }
  fsyncDirectory(quarantineDirectory, quarantineIdentity)
  fsyncDirectory(rootDirectory, rootIdentity)
}

const exactRecordKeys = new Set([
  'id',
  'idempotencyKey',
  'payloadSha256',
  'payload',
  'state',
  'attempts',
  'availableAt',
  'leaseId',
  'leaseExpiresAt',
  'fencingToken',
  'failureCode',
])

type BoundedJson =
  | null
  | boolean
  | number
  | string
  | readonly BoundedJson[]
  | { readonly [key: string]: BoundedJson }

interface CanonicalPayload {
  readonly json: string
  readonly bytes: number
  readonly sha256: string
}

interface ValidatedEnqueue<T> {
  readonly record: SpoolRecord<T>
  readonly payload: CanonicalPayload
}

const boundedCanonicalPayload = (value: unknown, maximumBytes: number): CanonicalPayload => {
  let nodes = 0
  let inspectedStringBytes = 0
  const ancestors = new WeakSet<object>()

  const accountString = (candidate: string): void => {
    inspectedStringBytes += Buffer.byteLength(candidate, 'utf8')
    if (inspectedStringBytes > maximumBytes)
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CAPACITY_EXCEEDED',
        'Durable spool payload exceeds its configured byte limit.'
      )
  }

  const visit = (candidate: unknown, depth: number): BoundedJson => {
    nodes += 1
    if (nodes > MAXIMUM_PAYLOAD_NODES || depth > MAXIMUM_PAYLOAD_DEPTH)
      throw new TypeError('Durable spool payload exceeds its structural limits.')
    if (candidate === null || typeof candidate === 'boolean') return candidate
    if (typeof candidate === 'string') {
      accountString(candidate)
      return candidate
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
    if (typeof candidate !== 'object')
      throw new TypeError('Durable spool payload is not canonical JSON.')
    if (ancestors.has(candidate)) throw new TypeError('Durable spool payload is cyclic.')
    ancestors.add(candidate)
    try {
      if (Array.isArray(candidate)) {
        if (candidate.length > MAXIMUM_PAYLOAD_NODES - nodes)
          throw new TypeError('Durable spool payload exceeds its structural limits.')
        const keys = Reflect.ownKeys(candidate)
        if (
          keys.some(
            (key) =>
              key !== 'length' &&
              (typeof key !== 'string' ||
                !/^(?:0|[1-9][0-9]*)$/u.test(key) ||
                Number(key) >= candidate.length)
          ) ||
          keys.length !== candidate.length + 1
        )
          throw new TypeError('Durable spool payload array is sparse or has extra properties.')
        const copy: BoundedJson[] = []
        for (let index = 0; index < candidate.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(candidate, String(index))
          if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor))
            throw new TypeError('Durable spool payload contains an accessor.')
          copy.push(visit(descriptor.value, depth + 1))
        }
        return copy
      }
      const prototype = Object.getPrototypeOf(candidate)
      if (prototype !== Object.prototype && prototype !== null)
        throw new TypeError('Durable spool payload contains a non-plain object.')
      const keys = Reflect.ownKeys(candidate)
      if (keys.some((key) => typeof key !== 'string'))
        throw new TypeError('Durable spool payload contains symbol properties.')
      const copy: Record<string, BoundedJson> = Object.create(null) as Record<string, BoundedJson>
      for (const key of keys as string[]) {
        const descriptor = Object.getOwnPropertyDescriptor(candidate, key)
        if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor))
          throw new TypeError('Durable spool payload contains hidden or accessor properties.')
        accountString(key)
        copy[key] = visit(descriptor.value, depth + 1)
      }
      return copy
    } finally {
      ancestors.delete(candidate)
    }
  }

  const safeValue = visit(value, 0)
  const json = canonicalizeBridgeJson(safeValue)
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes > maximumBytes)
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_CAPACITY_EXCEEDED',
      'Durable spool payload exceeds its configured byte limit.'
    )
  return Object.freeze({
    json,
    bytes,
    sha256: createHash('sha256').update(json, 'utf8').digest('hex'),
  })
}

const validateEnqueueRecord = <T>(
  record: SpoolRecord<T>,
  maximumPayloadBytes: number
): ValidatedEnqueue<T> => {
  if (typeof record !== 'object' || record === null)
    throw new TypeError('Durable spool enqueue record is malformed.')
  const keys = Reflect.ownKeys(record)
  if (
    keys.some((key) => typeof key !== 'string' || !exactRecordKeys.has(key)) ||
    keys.length !== exactRecordKeys.size
  )
    throw new TypeError('Durable spool enqueue record is malformed.')
  const descriptors = Object.getOwnPropertyDescriptors(record)
  if (
    keys.some((key) => {
      const descriptor = typeof key === 'string' ? descriptors[key] : undefined
      return descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)
    })
  )
    throw new TypeError('Durable spool enqueue record contains hidden or accessor fields.')
  const stable = Object.freeze({
    id: descriptors.id?.value as unknown,
    idempotencyKey: descriptors.idempotencyKey?.value as unknown,
    payloadSha256: descriptors.payloadSha256?.value as unknown,
    payload: descriptors.payload?.value as T,
    state: descriptors.state?.value as unknown,
    attempts: descriptors.attempts?.value as unknown,
    availableAt: descriptors.availableAt?.value as unknown,
    leaseId: descriptors.leaseId?.value as unknown,
    leaseExpiresAt: descriptors.leaseExpiresAt?.value as unknown,
    fencingToken: descriptors.fencingToken?.value as unknown,
    failureCode: descriptors.failureCode?.value as unknown,
  }) as SpoolRecord<T>
  if (
    !durableSpoolRecordIsValid(stable) ||
    stable.state !== 'pending' ||
    stable.attempts !== 0 ||
    stable.fencingToken !== 0 ||
    stable.leaseId !== null ||
    stable.leaseExpiresAt !== null ||
    stable.failureCode !== null
  )
    throw new TypeError('Durable spool enqueue record is malformed.')
  const payload = boundedCanonicalPayload(stable.payload, maximumPayloadBytes)
  if (payload.sha256 !== stable.payloadSha256)
    throw new TypeError('Durable spool payload digest does not match its canonical payload.')
  return Object.freeze({ record: stable, payload })
}

const rowToRecord = <T>(row: StoredRow, maximumPayloadBytes: number): SequencedSpoolRecord<T> => {
  if (
    !safeCounter(row.sequence) ||
    row.sequence < 1 ||
    typeof row.id !== 'string' ||
    row.id.length < 1 ||
    row.id.length > 300 ||
    typeof row.idempotency_key !== 'string' ||
    row.idempotency_key.length < 1 ||
    row.idempotency_key.length > 300 ||
    typeof row.payload_sha256 !== 'string' ||
    !SHA256.test(row.payload_sha256) ||
    typeof row.payload_json !== 'string' ||
    !safeCounter(row.payload_bytes) ||
    Buffer.byteLength(row.payload_json, 'utf8') !== row.payload_bytes ||
    typeof row.state !== 'string' ||
    !STATES.has(row.state as SpoolState) ||
    !safeCounter(row.attempts) ||
    !safeCounter(row.available_at) ||
    !(row.lease_id === null || typeof row.lease_id === 'string') ||
    !(row.lease_expires_at === null || safeCounter(row.lease_expires_at)) ||
    !safeCounter(row.fencing_token) ||
    !(row.failure_code === null || typeof row.failure_code === 'string') ||
    !safeCounter(row.created_at)
  )
    throw new CorruptSpoolStateError('Durable spool record fields are malformed.')
  let payload: T
  try {
    payload = JSON.parse(row.payload_json) as T
  } catch (error) {
    throw new CorruptSpoolStateError('Durable spool payload JSON is malformed.', error)
  }
  try {
    const canonical = boundedCanonicalPayload(payload, maximumPayloadBytes)
    if (canonical.json !== row.payload_json || canonical.sha256 !== row.payload_sha256)
      throw new CorruptSpoolStateError('Durable spool payload identity is invalid.')
  } catch (error) {
    if (error instanceof CorruptSpoolStateError) throw error
    throw new CorruptSpoolStateError('Durable spool payload identity is invalid.', error)
  }
  const record = {
    sequence: row.sequence,
    id: row.id,
    idempotencyKey: row.idempotency_key,
    payloadSha256: row.payload_sha256,
    payload,
    state: row.state as SpoolState,
    attempts: row.attempts,
    availableAt: row.available_at,
    leaseId: row.lease_id,
    leaseExpiresAt: row.lease_expires_at,
    fencingToken: row.fencing_token,
    failureCode: row.failure_code,
    createdAt: row.created_at,
  }
  if (!durableSpoolRecordIsValid(record))
    throw new CorruptSpoolStateError('Durable spool record invariants are invalid.')
  return Object.freeze(record)
}

const selectColumns = `
  sequence, id, idempotency_key, payload_sha256, payload_json, payload_bytes, state,
  attempts, available_at, lease_id, lease_expires_at, fencing_token, failure_code, created_at
`

class SqliteDurableSpool<T> implements DurableSpool<T> {
  #closed = false

  constructor(
    private readonly database: DatabaseSync,
    private readonly databasePath: string,
    private readonly databaseIdentity: FileIdentity,
    private readonly rootIdentity: FileIdentity,
    private readonly protectedAncestors: readonly DirectoryIdentity[],
    private readonly options: ResolvedOptions
  ) {}

  async enqueue(record: SpoolRecord<T>): Promise<'created' | 'duplicate' | 'idempotency_conflict'> {
    const validated = validateEnqueueRecord(record, this.options.maximumPayloadBytes)
    const stable = validated.record
    return this.#transaction(
      'enqueue',
      () => [stable.id],
      () => {
        const existing = this.database
          .prepare(
            `SELECT ${selectColumns} FROM spool_records
           WHERE id = ? OR idempotency_key = ? ORDER BY sequence LIMIT 2`
          )
          .all(stable.id, stable.idempotencyKey) as unknown as StoredRow[]
        if (existing.length > 0) {
          const stored = existing.map((row) =>
            rowToRecord<T>(row, this.options.maximumPayloadBytes)
          )
          const exact = stored.find(
            (candidate) =>
              candidate.idempotencyKey === stable.idempotencyKey &&
              candidate.payloadSha256 === stable.payloadSha256
          )
          return exact !== undefined && stored.length === 1 ? 'duplicate' : 'idempotency_conflict'
        }
        const count = this.database.prepare('SELECT count(*) AS count FROM spool_records').get() as
          | { readonly count?: unknown }
          | undefined
        if (!safeCounter(count?.count) || count.count >= this.options.maximumRecords)
          throw new DurableSpoolStorageError(
            'DURABLE_SPOOL_CAPACITY_EXCEEDED',
            'Durable spool record limit is exhausted.'
          )
        const createdAt = this.options.clock.now()
        if (!safeCounter(createdAt))
          throw new TypeError('Durable spool clock returned invalid time.')
        this.database
          .prepare(
            `INSERT INTO spool_records (
             id, idempotency_key, payload_sha256, payload_json, payload_bytes, state, attempts,
             available_at, lease_id, lease_expires_at, fencing_token, failure_code, created_at
           ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, 0, NULL, ?)`
          )
          .run(
            stable.id,
            stable.idempotencyKey,
            stable.payloadSha256,
            validated.payload.json,
            validated.payload.bytes,
            stable.availableAt,
            createdAt
          )
        return 'created'
      }
    )
  }

  async claim(input: {
    readonly now: number
    readonly limit: number
    readonly leaseId: string
    readonly leaseExpiresAt: number
  }): Promise<readonly SequencedSpoolRecord<T>[]> {
    if (
      !safeCounter(input.now) ||
      !safeCounter(input.limit) ||
      input.limit < 1 ||
      input.limit > MAXIMUM_CLAIM_LIMIT ||
      typeof input.leaseId !== 'string' ||
      input.leaseId.length < 1 ||
      input.leaseId.length > 300 ||
      !safeCounter(input.leaseExpiresAt) ||
      input.leaseExpiresAt <= input.now
    )
      throw new TypeError('Durable spool claim is malformed.')
    const outcome = this.#transaction(
      'claim',
      (result) => result.reconciliationIds,
      () => {
        const released = this.database
          .prepare(
            `UPDATE spool_records
           SET state = 'pending', available_at = ?, lease_id = NULL, lease_expires_at = NULL
           WHERE sequence IN (
             SELECT sequence FROM spool_records
             WHERE state = 'in_flight' AND lease_expires_at <= ?
             ORDER BY sequence
             LIMIT ?
           )
           RETURNING id`
          )
          .all(input.now, input.now, input.limit) as Array<{ readonly id?: unknown }>
        if (released.some((row) => typeof row.id !== 'string'))
          throw new CorruptSpoolStateError('Durable spool released record identity is malformed.')
        const candidates = this.database
          .prepare(
            `SELECT ${selectColumns} FROM spool_records
           WHERE state = 'pending' AND available_at <= ?
           ORDER BY sequence LIMIT ?`
          )
          .all(input.now, input.limit) as unknown as StoredRow[]
        const claimed: SequencedSpoolRecord<T>[] = []
        let claimedBytes = 0
        for (const row of candidates) {
          const current = rowToRecord<T>(row, this.options.maximumPayloadBytes)
          if (!safeCounter(row.payload_bytes))
            throw new CorruptSpoolStateError('Durable spool payload size is malformed.')
          const payloadBytes = row.payload_bytes
          if (claimedBytes + payloadBytes > this.options.maximumClaimBytes) break
          const next = transitionSpoolRecord(current, {
            type: 'claim',
            now: input.now,
            leaseId: input.leaseId,
            leaseExpiresAt: input.leaseExpiresAt,
          })
          const result = this.database
            .prepare(
              `UPDATE spool_records
             SET state = 'in_flight', attempts = ?, lease_id = ?, lease_expires_at = ?,
                 fencing_token = ?
             WHERE id = ? AND state = 'pending' AND fencing_token = ?`
            )
            .run(
              next.attempts,
              next.leaseId,
              next.leaseExpiresAt,
              next.fencingToken,
              next.id,
              current.fencingToken
            )
          if (result.changes !== 1)
            throw new CorruptSpoolStateError('Durable spool claim lost its atomic update fence.')
          claimed.push(
            Object.freeze({ ...next, sequence: current.sequence, createdAt: current.createdAt })
          )
          claimedBytes += payloadBytes
        }
        return Object.freeze({
          claimed: Object.freeze(claimed),
          reconciliationIds: Object.freeze([
            ...new Set([
              ...released.map((row) => row.id as string),
              ...claimed.map((record) => record.id),
            ]),
          ]),
        })
      }
    )
    return outcome.claimed
  }

  async transition(id: string, transition: SpoolTransition): Promise<SequencedSpoolRecord<T>> {
    if (typeof id !== 'string' || id.length < 1 || id.length > 300)
      throw new TypeError('Durable spool record ID is malformed.')
    return this.#transaction(
      'transition',
      () => [id],
      () => {
        const row = this.database
          .prepare(`SELECT ${selectColumns} FROM spool_records WHERE id = ?`)
          .get(id) as StoredRow | undefined
        if (row === undefined)
          throw new DurableSpoolStorageError(
            'DURABLE_SPOOL_RECORD_MISSING',
            'Durable spool record does not exist.'
          )
        const current = rowToRecord<T>(row, this.options.maximumPayloadBytes)
        if (transition.type === 'retry') {
          const minimumAvailableAt =
            transition.now +
            retryDelayMilliseconds(
              current.attempts,
              this.options.retryBaseMilliseconds,
              this.options.retryMaximumMilliseconds
            )
          if (
            !Number.isSafeInteger(minimumAvailableAt) ||
            transition.availableAt < minimumAvailableAt
          )
            throw new InvalidSpoolTransition(current.state, transition.type)
        }
        const next = transitionSpoolRecord(current, transition)
        const result = this.database
          .prepare(
            `UPDATE spool_records
           SET state = ?, attempts = ?, available_at = ?, lease_id = ?, lease_expires_at = ?,
               fencing_token = ?, failure_code = ?
           WHERE id = ? AND state = ? AND lease_id IS ? AND fencing_token = ?`
          )
          .run(
            next.state,
            next.attempts,
            next.availableAt,
            next.leaseId,
            next.leaseExpiresAt,
            next.fencingToken,
            next.failureCode,
            id,
            current.state,
            current.leaseId,
            current.fencingToken
          )
        if (result.changes !== 1)
          throw new CorruptSpoolStateError('Durable spool transition lost its atomic update fence.')
        return Object.freeze({ ...next, sequence: current.sequence, createdAt: current.createdAt })
      }
    )
  }

  async reconcile(id: string): Promise<SequencedSpoolRecord<T> | null> {
    if (typeof id !== 'string' || id.length < 1 || id.length > 300)
      throw new TypeError('Durable spool reconciliation ID is malformed.')
    return this.#readOperation(() => {
      const row = this.database
        .prepare(`SELECT ${selectColumns} FROM spool_records WHERE id = ?`)
        .get(id) as StoredRow | undefined
      return row === undefined ? null : rowToRecord<T>(row, this.options.maximumPayloadBytes)
    })
  }

  async depth(states: readonly SpoolState[]): Promise<number> {
    if (
      !Array.isArray(states) ||
      states.length < 1 ||
      states.length > STATES.size ||
      new Set(states).size !== states.length ||
      states.some((state) => !STATES.has(state))
    )
      throw new TypeError('Durable spool depth states are malformed.')
    return this.#readOperation(() => {
      const placeholders = states.map(() => '?').join(',')
      const row = this.database
        .prepare(`SELECT count(*) AS count FROM spool_records WHERE state IN (${placeholders})`)
        .get(...states) as { readonly count?: unknown } | undefined
      if (!safeCounter(row?.count))
        throw new CorruptSpoolStateError('Durable spool depth is malformed.')
      return row.count
    })
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.database.close()
  }

  #transaction<TResult>(
    mutation: DurableSpoolMutation,
    reconciliationIds: (result: TResult) => readonly string[],
    operation: () => TResult
  ): TResult {
    this.#assertOpen()
    try {
      this.#validateStorageIdentity()
      this.database.exec('BEGIN IMMEDIATE')
    } catch (error) {
      return this.#throwPreCommitError(error)
    }

    let result: TResult
    try {
      result = operation()
    } catch (error) {
      this.#rollbackAfterFailure()
      return this.#throwPreCommitError(error)
    }

    let recordIds: readonly string[]
    try {
      recordIds = Object.freeze([...reconciliationIds(result)])
    } catch (error) {
      this.#rollbackAfterFailure()
      return this.#throwPreCommitError(error)
    }

    try {
      this.database.exec('COMMIT')
    } catch (error) {
      this.#closeAfterIndeterminate()
      throw new DurableSpoolOutcomeIndeterminateError(mutation, recordIds, error)
    }

    try {
      this.#validateStorageIdentity()
      return result
    } catch (error) {
      this.#closeAfterIndeterminate()
      throw new DurableSpoolOutcomeIndeterminateError(mutation, recordIds, error)
    }
  }

  #readOperation<TResult>(operation: () => TResult): TResult {
    this.#assertOpen()
    try {
      this.#validateStorageIdentity()
      const result = operation()
      this.#validateStorageIdentity()
      return result
    } catch (error) {
      return this.#throwPreCommitError(error)
    }
  }

  #assertOpen(): void {
    if (this.#closed)
      throw new DurableSpoolStorageError('DURABLE_SPOOL_CLOSED', 'Durable spool is closed.')
  }

  #validateStorageIdentity(): void {
    assertProtectedAncestors(this.protectedAncestors)
    assertOwnedDirectory(this.options.rootDirectory, this.rootIdentity)
    const quarantineMarker = join(this.options.rootDirectory, QUARANTINE_MARKER_NAME)
    if (pathExists(quarantineMarker)) {
      assertOwnedRegularFile(quarantineMarker, 0o600)
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CORRUPT',
        'Durable spool state was quarantined by another bridge instance.'
      )
    }
    assertOwnedRegularFile(this.databasePath, 0o600, this.databaseIdentity)
    const databaseBytes = statSync(this.databasePath).size
    if (databaseBytes > this.options.maximumDatabaseBytes)
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CAPACITY_EXCEEDED',
        'Durable spool database exceeded its configured byte limit.'
      )
  }

  #rollbackAfterFailure(): void {
    try {
      this.database.exec('ROLLBACK')
    } catch {
      this.#closed = true
      try {
        this.database.close()
      } catch {
        // Nothing more can be recovered from this connection.
      }
    }
  }

  #closeAfterIndeterminate(): void {
    this.#closed = true
    try {
      this.database.close()
    } catch {
      // Reconciliation always requires a new connection.
    }
  }

  #throwPreCommitError(error: unknown): never {
    if (sqliteLooksCorrupt(error)) {
      this.#closed = true
      try {
        this.database.close()
      } catch {
        // Quarantine still records the durable failure if SQLite cannot close cleanly.
      }
      assertProtectedAncestors(this.protectedAncestors)
      quarantineDatabase(
        this.options.rootDirectory,
        this.rootIdentity,
        this.databasePath,
        this.options.clock,
        error instanceof Error ? error.message : 'SQLite corruption'
      )
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CORRUPT',
        'Durable spool state failed integrity validation and was quarantined.',
        { cause: error }
      )
    }
    if (sqliteIsFull(error))
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CAPACITY_EXCEEDED',
        'Durable spool database byte limit is exhausted.',
        { cause: error }
      )
    throw error
  }
}

class ProtectedSqliteDatabaseHandle implements ProtectedSqliteDatabase {
  #closed = false

  constructor(
    private readonly database: DatabaseSync,
    private readonly databasePath: string,
    private readonly databaseIdentity: FileIdentity,
    private readonly rootIdentity: FileIdentity,
    private readonly protectedAncestors: readonly DirectoryIdentity[],
    private readonly rootDirectory: string,
    private readonly clock: Clock,
    private readonly maximumDatabaseBytes: number
  ) {}

  read<TResult>(operation: (database: DatabaseSync) => TResult): TResult {
    this.#assertOpen()
    try {
      this.#validateStorageIdentity()
      const result = operation(this.database)
      this.#validateStorageIdentity()
      return result
    } catch (error) {
      return this.#throwPreCommitError(error)
    }
  }

  transaction<TResult>(operation: (database: DatabaseSync) => TResult): TResult {
    this.#assertOpen()
    try {
      this.#validateStorageIdentity()
      this.database.exec('BEGIN IMMEDIATE')
    } catch (error) {
      return this.#throwPreCommitError(error)
    }
    let result: TResult
    try {
      result = operation(this.database)
    } catch (error) {
      try {
        this.database.exec('ROLLBACK')
      } catch {
        this.close()
      }
      return this.#throwPreCommitError(error)
    }
    try {
      this.database.exec('COMMIT')
      this.#validateStorageIdentity()
      return result
    } catch (error) {
      this.close()
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_OUTCOME_INDETERMINATE',
        'Protected SQLite mutation outcome is indeterminate; reopen and reconcile before retrying.',
        { cause: error }
      )
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.database.close()
  }

  #assertOpen(): void {
    if (this.#closed)
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CLOSED',
        'Protected SQLite store is closed.'
      )
  }

  #validateStorageIdentity(): void {
    assertProtectedAncestors(this.protectedAncestors)
    assertOwnedDirectory(this.rootDirectory, this.rootIdentity)
    const quarantineMarker = join(this.rootDirectory, QUARANTINE_MARKER_NAME)
    if (pathExists(quarantineMarker)) {
      assertOwnedRegularFile(quarantineMarker, 0o600)
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CORRUPT',
        'Protected SQLite state was quarantined by another bridge instance.'
      )
    }
    assertOwnedRegularFile(this.databasePath, 0o600, this.databaseIdentity)
    if (statSync(this.databasePath).size > this.maximumDatabaseBytes)
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CAPACITY_EXCEEDED',
        'Protected SQLite database exceeded its configured byte limit.'
      )
  }

  #throwPreCommitError(error: unknown): never {
    if (sqliteLooksCorrupt(error)) {
      try {
        this.close()
      } catch {
        // Quarantine remains authoritative if SQLite cannot close cleanly.
      }
      assertProtectedAncestors(this.protectedAncestors)
      quarantineDatabase(
        this.rootDirectory,
        this.rootIdentity,
        this.databasePath,
        this.clock,
        error instanceof Error ? error.message : 'SQLite corruption'
      )
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CORRUPT',
        'Protected SQLite state failed integrity validation and was quarantined.',
        { cause: error }
      )
    }
    if (sqliteIsFull(error))
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CAPACITY_EXCEEDED',
        'Protected SQLite database byte limit is exhausted.',
        { cause: error }
      )
    throw error
  }
}

/**
 * Opens a dedicated SQLite database through the same ownership, no-follow, integrity, quarantine,
 * durability and post-commit identity checks as the outbound spool.
 */
export const openProtectedSqliteDatabase = async (
  options: ProtectedSqliteOptions
): Promise<ProtectedSqliteDatabase> => {
  if (
    typeof options !== 'object' ||
    options === null ||
    typeof options.rootDirectory !== 'string' ||
    typeof options.clock !== 'object' ||
    options.clock === null ||
    typeof options.clock.now !== 'function' ||
    typeof options.schema !== 'object' ||
    options.schema === null
  )
    throw new TypeError('Protected SQLite options are malformed.')
  const maximumDatabaseBytes = boundedInteger(
    options.maximumDatabaseBytes ?? DEFAULT_MAXIMUM_DATABASE_BYTES,
    MINIMUM_DATABASE_BYTES,
    1024 * 1024 * 1024,
    'Maximum database bytes'
  )
  let sqlite: typeof import('node:sqlite')
  try {
    sqlite = await import('node:sqlite')
  } catch (error) {
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_UNAVAILABLE',
      'This runtime does not provide the required Node 22.13 SQLite API.',
      { cause: error }
    )
  }
  const { rootIdentity, protectedAncestors } = prepareRootDirectory(options.rootDirectory)
  assertProtectedAncestors(protectedAncestors)
  const prepared = prepareDatabaseFile(options.rootDirectory, rootIdentity)
  let database: DatabaseSync | null = null
  try {
    database = new sqlite.DatabaseSync(prepared.path)
    assertOwnedRegularFile(prepared.path, 0o600, prepared.identity)
    configureDatabase(database, maximumDatabaseBytes)
    const databaseSize = statSync(prepared.path).size
    if (prepared.initializing && !options.schema.exists(database)) options.schema.create(database)
    else if (!prepared.initializing) {
      if (databaseSize === 0)
        throw new CorruptSpoolStateError('Existing protected SQLite database is empty.')
      assertIntegrity(database)
      options.schema.validate(database)
    }
    assertIntegrity(database)
    options.schema.validate(database)
    if (prepared.initializing) {
      unlinkSync(join(options.rootDirectory, INITIALIZING_FILE_NAME))
      fsyncDirectory(options.rootDirectory, rootIdentity)
    }
    assertOwnedRegularFile(prepared.path, 0o600, prepared.identity)
    assertProtectedAncestors(protectedAncestors)
    return new ProtectedSqliteDatabaseHandle(
      database,
      prepared.path,
      prepared.identity,
      rootIdentity,
      protectedAncestors,
      options.rootDirectory,
      options.clock,
      maximumDatabaseBytes
    )
  } catch (error) {
    try {
      database?.close()
    } catch {
      // Quarantine below remains authoritative.
    }
    if (sqliteLooksCorrupt(error)) {
      quarantineDatabase(
        options.rootDirectory,
        rootIdentity,
        prepared.path,
        options.clock,
        error instanceof Error ? error.message : 'SQLite corruption'
      )
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CORRUPT',
        'Protected SQLite state failed integrity validation and was quarantined.',
        { cause: error }
      )
    }
    throw error
  }
}

export const retryDelayMilliseconds = (
  attempts: number,
  baseMilliseconds = DEFAULT_RETRY_BASE_MS,
  maximumMilliseconds = DEFAULT_RETRY_MAX_MS
): number => {
  boundedInteger(attempts, 1, Number.MAX_SAFE_INTEGER, 'Attempt count')
  boundedInteger(baseMilliseconds, 1, 24 * 60 * 60 * 1_000, 'Retry base')
  boundedInteger(maximumMilliseconds, baseMilliseconds, 7 * 24 * 60 * 60 * 1_000, 'Retry maximum')
  let delay = baseMilliseconds
  for (let index = 1; index < attempts && delay < maximumMilliseconds; index += 1) {
    delay = Math.min(maximumMilliseconds, delay * 2)
  }
  return delay
}

export const openSqliteDurableSpool = async <T>(
  unresolvedOptions: SqliteDurableSpoolOptions
): Promise<DurableSpool<T>> => {
  const options = resolveOptions(unresolvedOptions)
  let sqlite: typeof import('node:sqlite')
  try {
    sqlite = await import('node:sqlite')
  } catch (error) {
    throw new DurableSpoolStorageError(
      'DURABLE_SPOOL_UNAVAILABLE',
      'This runtime does not provide the required Node 22.13 SQLite API.',
      { cause: error }
    )
  }
  const { rootIdentity, protectedAncestors } = prepareRootDirectory(options.rootDirectory)
  assertProtectedAncestors(protectedAncestors)
  const prepared = prepareDatabaseFile(options.rootDirectory, rootIdentity)
  let database: DatabaseSync | null = null
  try {
    database = new sqlite.DatabaseSync(prepared.path)
    assertOwnedRegularFile(prepared.path, 0o600, prepared.identity)
    configureDatabase(database, options.maximumDatabaseBytes)
    const databaseSize = statSync(prepared.path).size
    if (prepared.initializing && !spoolTableExists(database)) createSchema(database)
    else if (!prepared.initializing) {
      if (databaseSize === 0)
        throw new CorruptSpoolStateError('Existing durable spool database is empty.')
      assertIntegrity(database)
      assertSchema(database)
    }
    assertIntegrity(database)
    assertSchema(database)
    assertAllRecords(database, options)
    if (prepared.initializing) {
      unlinkSync(join(options.rootDirectory, INITIALIZING_FILE_NAME))
      fsyncDirectory(options.rootDirectory, rootIdentity)
    }
    assertOwnedRegularFile(prepared.path, 0o600, prepared.identity)
    assertProtectedAncestors(protectedAncestors)
    return new SqliteDurableSpool(
      database,
      prepared.path,
      prepared.identity,
      rootIdentity,
      protectedAncestors,
      options
    )
  } catch (error) {
    try {
      database?.close()
    } catch {
      // Quarantine below remains authoritative.
    }
    if (sqliteLooksCorrupt(error)) {
      quarantineDatabase(
        options.rootDirectory,
        rootIdentity,
        prepared.path,
        options.clock,
        error instanceof Error ? error.message : 'SQLite corruption'
      )
      throw new DurableSpoolStorageError(
        'DURABLE_SPOOL_CORRUPT',
        'Durable spool state failed integrity validation and was quarantined.',
        { cause: error }
      )
    }
    throw error
  }
}
