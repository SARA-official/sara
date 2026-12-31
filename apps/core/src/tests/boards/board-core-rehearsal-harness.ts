import { createHash } from 'node:crypto'
import { Client, type QueryResultRow } from 'pg'

const TARGET_DATABASE_PREFIX = 'sara_board_rehearsal_'
const DEFAULT_POSTGRES_PORT = 5432

const LIVE_DATABASE_ENV_KEYS = [
  'DATABASE_URL',
  'SARA_CORE_DATABASE_URL',
  'SARA_MIGRATION_DATABASE_URL',
  'ADMIN_DATABASE_URL',
  'SARA_TEST_ADMIN_DATABASE_URL',
] as const

export const BOARD_CORE_REHEARSAL_ENV_KEYS = [
  'SARA_BOARD_REHEARSAL_RUN_ID',
  'SARA_BOARD_REHEARSAL_PROVISIONER_DATABASE_URL',
  'SARA_BOARD_REHEARSAL_DATABASE_URL',
  'SARA_BOARD_REHEARSAL_APP_DATABASE_URL',
] as const

export type BoardCoreRehearsalEnvKey = (typeof BOARD_CORE_REHEARSAL_ENV_KEYS)[number]

export interface BoardCoreRehearsalConnectionIdentity {
  host: string
  port: number
  databaseName: string
}

interface ParsedDatabaseUrl {
  raw: string
  username: string
  identity: BoardCoreRehearsalConnectionIdentity
}

export interface BoardCoreRehearsalConfig {
  runId: string
  provisionerDatabaseUrl: string
  migrationDatabaseUrl: string
  appDatabaseUrl: string
  provisioner: BoardCoreRehearsalConnectionIdentity
  target: BoardCoreRehearsalConnectionIdentity
}

export interface BoardCoreRehearsalProvisionerManifest {
  schema: 'sara.board.rehearsal-provisioner.v1'
  run_id: string
  database_name: string
  provisioner_database_name: string
  cluster_fingerprint: string
  cluster: {
    host: string
    connection_port: number
    server_address: string
    server_port: number | null
    server_version: string
  }
  database_absent_before: true
  database_created: true
  created_at: string
}

export interface BoardCoreRehearsalTeardownAttestation {
  schema: 'sara.board.rehearsal-teardown.v1'
  run_id: string
  database_name: string
  cluster_fingerprint: string
  terminated_session_count: number
  database_dropped: true
  database_absence_verified: true
  completed_at: string
}

export interface BoardCoreRehearsalWorkContext {
  config: BoardCoreRehearsalConfig
  manifest: BoardCoreRehearsalProvisionerManifest
}

export interface BoardCoreRehearsalRunResult<T> {
  value: T
  manifest: BoardCoreRehearsalProvisionerManifest
  teardown: BoardCoreRehearsalTeardownAttestation
}

export type BoardCoreRehearsalErrorCode =
  | 'INVALID_ENVIRONMENT'
  | 'UNSAFE_DATABASE_TARGET'
  | 'PROVISIONER_MISMATCH'
  | 'TARGET_ALREADY_EXISTS'
  | 'PROVISION_FAILED'
  | 'TEARDOWN_FAILED'

export class BoardCoreRehearsalHarnessError extends Error {
  constructor(
    readonly code: BoardCoreRehearsalErrorCode,
    message: string,
    readonly details: {
      runId?: string
      databaseName?: string
      workFailed?: boolean
    } = {}
  ) {
    super(message)
    this.name = 'BoardCoreRehearsalHarnessError'
  }
}

interface QueryResultLike<Row extends QueryResultRow = QueryResultRow> {
  rows: Row[]
  rowCount: number | null
}

export interface BoardCoreRehearsalPgClient {
  connect(): Promise<void>
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResultLike<Row>>
  end(): Promise<void>
}

export interface BoardCoreRehearsalHarnessDependencies {
  createProvisionerClient?: (connectionString: string) => BoardCoreRehearsalPgClient
  now?: () => Date
}

interface ClusterFactsRow extends QueryResultRow {
  provisioner_database_name: string
  server_version: string
  server_address: string | null
  server_port: number | null
}

interface ExistsRow extends QueryResultRow {
  exists: boolean
}

interface TerminatedRow extends QueryResultRow {
  terminated: boolean
}

function fail(
  code: BoardCoreRehearsalErrorCode,
  message: string,
  details?: BoardCoreRehearsalHarnessError['details']
): never {
  throw new BoardCoreRehearsalHarnessError(code, message, details)
}

function requireEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  key: BoardCoreRehearsalEnvKey
): string {
  const value = environment[key]?.trim()
  if (!value) {
    fail('INVALID_ENVIRONMENT', `Required Board rehearsal variable ${key} is missing`)
  }
  return value
}

function normalizeHost(hostname: string): string {
  const normalized = hostname.toLowerCase().replace(/\.$/, '')
  if (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === '::1'
  ) {
    return 'loopback'
  }
  return normalized
}

function parseDatabaseUrl(raw: string, label: string): ParsedDatabaseUrl {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return fail('INVALID_ENVIRONMENT', `${label} must be a valid PostgreSQL URL`)
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return fail('INVALID_ENVIRONMENT', `${label} must use postgres or postgresql`)
  }
  if (!parsed.hostname) {
    return fail('INVALID_ENVIRONMENT', `${label} must use an explicit network host`)
  }

  const pathParts = parsed.pathname.split('/').filter(Boolean)
  if (pathParts.length !== 1) {
    return fail('INVALID_ENVIRONMENT', `${label} must identify exactly one database`)
  }

  let databaseName: string
  let username: string
  try {
    databaseName = decodeURIComponent(pathParts[0])
    username = decodeURIComponent(parsed.username)
  } catch {
    return fail('INVALID_ENVIRONMENT', `${label} contains invalid URL encoding`)
  }

  if (!databaseName || databaseName.includes('\u0000')) {
    return fail('INVALID_ENVIRONMENT', `${label} contains an invalid database name`)
  }

  const port = parsed.port ? Number(parsed.port) : DEFAULT_POSTGRES_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return fail('INVALID_ENVIRONMENT', `${label} contains an invalid port`)
  }

  return {
    raw,
    username,
    identity: {
      host: normalizeHost(parsed.hostname),
      port,
      databaseName,
    },
  }
}

function sameCluster(
  left: BoardCoreRehearsalConnectionIdentity,
  right: BoardCoreRehearsalConnectionIdentity
): boolean {
  return left.host === right.host && left.port === right.port
}

function sameDatabase(
  left: BoardCoreRehearsalConnectionIdentity,
  right: BoardCoreRehearsalConnectionIdentity
): boolean {
  return sameCluster(left, right) && left.databaseName === right.databaseName
}

function validateRunId(runId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{7,95}$/.test(runId)) {
    fail(
      'INVALID_ENVIRONMENT',
      'SARA_BOARD_REHEARSAL_RUN_ID must be 8-96 safe identifier characters'
    )
  }
}

function validateTargetDatabaseName(databaseName: string): void {
  if (!/^sara_board_rehearsal_[a-z0-9_]+$/.test(databaseName)) {
    fail(
      'UNSAFE_DATABASE_TARGET',
      `Disposable database name must start with ${TARGET_DATABASE_PREFIX} and use lowercase identifier characters`,
      { databaseName }
    )
  }
}

export function loadBoardCoreRehearsalConfig(
  environment: NodeJS.ProcessEnv = process.env
): BoardCoreRehearsalConfig {
  const runId = requireEnvironmentValue(environment, 'SARA_BOARD_REHEARSAL_RUN_ID')
  const provisioner = parseDatabaseUrl(
    requireEnvironmentValue(environment, 'SARA_BOARD_REHEARSAL_PROVISIONER_DATABASE_URL'),
    'SARA_BOARD_REHEARSAL_PROVISIONER_DATABASE_URL'
  )
  const migration = parseDatabaseUrl(
    requireEnvironmentValue(environment, 'SARA_BOARD_REHEARSAL_DATABASE_URL'),
    'SARA_BOARD_REHEARSAL_DATABASE_URL'
  )
  const app = parseDatabaseUrl(
    requireEnvironmentValue(environment, 'SARA_BOARD_REHEARSAL_APP_DATABASE_URL'),
    'SARA_BOARD_REHEARSAL_APP_DATABASE_URL'
  )

  validateRunId(runId)
  validateTargetDatabaseName(migration.identity.databaseName)

  if (!sameDatabase(migration.identity, app.identity)) {
    fail(
      'UNSAFE_DATABASE_TARGET',
      'Migration and restricted-app URLs must resolve to the same disposable database',
      { runId, databaseName: migration.identity.databaseName }
    )
  }
  if (!sameCluster(provisioner.identity, migration.identity)) {
    fail(
      'UNSAFE_DATABASE_TARGET',
      'Provisioner and target URLs must use the same isolated host and port',
      { runId, databaseName: migration.identity.databaseName }
    )
  }
  if (provisioner.identity.databaseName === migration.identity.databaseName) {
    fail('UNSAFE_DATABASE_TARGET', 'Provisioner URL must use a different maintenance database', {
      runId,
      databaseName: migration.identity.databaseName,
    })
  }
  if (app.username !== 'sara_app') {
    fail(
      'UNSAFE_DATABASE_TARGET',
      'SARA_BOARD_REHEARSAL_APP_DATABASE_URL must authenticate as sara_app',
      { runId, databaseName: migration.identity.databaseName }
    )
  }
  if (migration.username === 'sara_app' || provisioner.username === 'sara_app') {
    fail(
      'UNSAFE_DATABASE_TARGET',
      'Migration and provisioner URLs must not authenticate as sara_app',
      { runId, databaseName: migration.identity.databaseName }
    )
  }

  const rehearsalConnections = [provisioner, migration, app]
  for (const liveKey of LIVE_DATABASE_ENV_KEYS) {
    const rawLiveUrl = environment[liveKey]?.trim()
    if (!rawLiveUrl) continue

    const live = parseDatabaseUrl(rawLiveUrl, liveKey)
    if (rehearsalConnections.some((candidate) => sameDatabase(candidate.identity, live.identity))) {
      fail(
        'UNSAFE_DATABASE_TARGET',
        `A Board rehearsal URL resolves to the database configured by ${liveKey}`,
        { runId, databaseName: migration.identity.databaseName }
      )
    }
  }

  return {
    runId,
    provisionerDatabaseUrl: provisioner.raw,
    migrationDatabaseUrl: migration.raw,
    appDatabaseUrl: app.raw,
    provisioner: provisioner.identity,
    target: migration.identity,
  }
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`
}

function clusterFingerprint(config: BoardCoreRehearsalConfig, facts: ClusterFactsRow): string {
  return createHash('sha256')
    .update(
      [
        config.provisioner.host,
        config.provisioner.port,
        facts.server_address ?? 'unknown',
        facts.server_port ?? 'unknown',
        facts.server_version,
      ].join('|')
    )
    .digest('hex')
}

function defaultProvisionerClient(connectionString: string): BoardCoreRehearsalPgClient {
  return new Client({ connectionString }) as BoardCoreRehearsalPgClient
}

export class BoardCoreRehearsalHarness {
  private readonly createProvisionerClient: (connectionString: string) => BoardCoreRehearsalPgClient

  private readonly now: () => Date

  constructor(
    readonly config: BoardCoreRehearsalConfig,
    dependencies: BoardCoreRehearsalHarnessDependencies = {}
  ) {
    this.createProvisionerClient = dependencies.createProvisionerClient ?? defaultProvisionerClient
    this.now = dependencies.now ?? (() => new Date())
  }

  async run<T>(
    work: (context: BoardCoreRehearsalWorkContext) => Promise<T>
  ): Promise<BoardCoreRehearsalRunResult<T>> {
    const client = this.createProvisionerClient(this.config.provisionerDatabaseUrl)
    let connected = false
    let databaseCreated = false
    let manifest: BoardCoreRehearsalProvisionerManifest | null = null
    let value: T | undefined
    let workError: unknown
    let teardown: BoardCoreRehearsalTeardownAttestation | null = null
    let teardownError: unknown

    try {
      await client.connect()
      connected = true

      const factsResult = await client.query<ClusterFactsRow>(`
        SELECT
          current_database()::text AS provisioner_database_name,
          current_setting('server_version')::text AS server_version,
          COALESCE(inet_server_addr()::text, 'local') AS server_address,
          inet_server_port()::integer AS server_port
      `)
      const facts = factsResult.rows[0]
      if (!facts || facts.provisioner_database_name !== this.config.provisioner.databaseName) {
        fail('PROVISIONER_MISMATCH', 'Provisioner connection identity does not match its URL', {
          runId: this.config.runId,
          databaseName: this.config.target.databaseName,
        })
      }

      const before = await this.databaseExists(client)
      if (before) {
        fail('TARGET_ALREADY_EXISTS', 'Disposable Board rehearsal database already exists', {
          runId: this.config.runId,
          databaseName: this.config.target.databaseName,
        })
      }

      await client.query(`CREATE DATABASE ${quoteIdentifier(this.config.target.databaseName)}`)
      databaseCreated = true

      if (!(await this.databaseExists(client))) {
        fail('PROVISION_FAILED', 'Disposable Board rehearsal database creation was not visible', {
          runId: this.config.runId,
          databaseName: this.config.target.databaseName,
        })
      }

      const fingerprint = clusterFingerprint(this.config, facts)
      manifest = {
        schema: 'sara.board.rehearsal-provisioner.v1',
        run_id: this.config.runId,
        database_name: this.config.target.databaseName,
        provisioner_database_name: facts.provisioner_database_name,
        cluster_fingerprint: fingerprint,
        cluster: {
          host: this.config.provisioner.host,
          connection_port: this.config.provisioner.port,
          server_address: facts.server_address ?? 'local',
          server_port: facts.server_port,
          server_version: facts.server_version,
        },
        database_absent_before: true,
        database_created: true,
        created_at: this.now().toISOString(),
      }

      try {
        value = await work({ config: this.config, manifest })
      } catch (error) {
        workError = error
      }
    } catch (error) {
      workError = error
    } finally {
      if (connected && databaseCreated) {
        try {
          teardown = await this.dropAndVerify(client, manifest)
        } catch (error) {
          teardownError = error
        }
      }

      if (connected) {
        try {
          await client.end()
        } catch (error) {
          teardownError ??= error
        }
      }
    }

    if (teardownError) {
      throw new BoardCoreRehearsalHarnessError(
        'TEARDOWN_FAILED',
        'Disposable Board rehearsal teardown or connection closure failed',
        {
          runId: this.config.runId,
          databaseName: this.config.target.databaseName,
          workFailed: workError !== undefined,
        }
      )
    }
    if (workError !== undefined) {
      throw workError
    }
    if (!manifest || !teardown) {
      fail('PROVISION_FAILED', 'Board rehearsal did not produce complete lifecycle attestations', {
        runId: this.config.runId,
        databaseName: this.config.target.databaseName,
      })
    }

    return { value: value as T, manifest, teardown }
  }

  private async databaseExists(client: BoardCoreRehearsalPgClient): Promise<boolean> {
    const result = await client.query<ExistsRow>(
      `SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = $1) AS exists`,
      [this.config.target.databaseName]
    )
    return result.rows[0]?.exists === true
  }

  private async dropAndVerify(
    client: BoardCoreRehearsalPgClient,
    manifest: BoardCoreRehearsalProvisionerManifest | null
  ): Promise<BoardCoreRehearsalTeardownAttestation> {
    const terminated = await client.query<TerminatedRow>(
      `
        SELECT pg_terminate_backend(pid) AS terminated
        FROM pg_stat_activity
        WHERE datname = $1
          AND pid <> pg_backend_pid()
      `,
      [this.config.target.databaseName]
    )
    const terminatedSessionCount = terminated.rows.filter((row) => row.terminated).length

    await client.query(`DROP DATABASE ${quoteIdentifier(this.config.target.databaseName)}`)
    if (await this.databaseExists(client)) {
      fail('TEARDOWN_FAILED', 'Disposable Board rehearsal database still exists after drop', {
        runId: this.config.runId,
        databaseName: this.config.target.databaseName,
      })
    }

    return {
      schema: 'sara.board.rehearsal-teardown.v1',
      run_id: this.config.runId,
      database_name: this.config.target.databaseName,
      cluster_fingerprint:
        manifest?.cluster_fingerprint ??
        createHash('sha256')
          .update(`${this.config.provisioner.host}|${this.config.provisioner.port}|unavailable`)
          .digest('hex'),
      terminated_session_count: terminatedSessionCount,
      database_dropped: true,
      database_absence_verified: true,
      completed_at: this.now().toISOString(),
    }
  }
}
