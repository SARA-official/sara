/**
 * Database Service
 *
 * Wrapper for database operations and health checks
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../config/database'

const SCHEMA_V1_EPOCH = 'schema-v1'
const SHA256_PATTERN = /^[0-9a-f]{64}$/u
const GIT_COMMIT_PATTERN = /^[0-9a-f]{40}$/u
const GOVERNED_DEMO_SOURCE_CONTRACT_MODE = 'governed-demo-source'
const GOVERNED_DEMO_CORE_PROCESSES = new Set(['sara-core-demo', 'sara-core-demo-candidate', 'sara-core-demo-hot'])
const GOVERNED_DEMO_NON_CORE_PATH_PATTERNS = [
  /^apps\/web\/.+$/u,
  /^docs\/.+\.(?:md|mdx|txt)$/u,
  /^apps\/core\/.+\.test\.ts$/u,
  /^apps\/core\/.+\.spec\.ts$/u,
  /^apps\/core\/(?:.+\/)?__tests__\/.+$/u,
] as const
const BUILD_METADATA_RELATIVE_PATH = join('apps', 'core', 'dist', 'runtime-build-metadata.json')
const BASELINE_MANIFEST_RELATIVE_PATH = join('database', 'schema-v1', 'manifest.json')
const EXPECTED_HISTORY_RELATIVE_PATH = join('scripts', 'db-v1', 'expected-history.generated.json')
export const SCHEMA_V1_BASELINE_MANIFEST_CONTRACT = Object.freeze({
  schema: 'sara.schema-v1-manifest.v1',
  generatedBy: 'scripts/schema-v1/build-baseline-package.mjs',
  keys: Object.freeze(['schema', 'generated_by', 'postgres_image', 'flyway', 'files', 'sha256']),
  payloadPaths: Object.freeze([
    'database/schema-v1/platform-and-roles.sql',
    'database/schema-v1/schema.sql',
    'database/schema-v1/reference-seeds.sql',
    'database/schema-v1/verify.sql',
  ]),
})

type JsonRecord = Record<string, unknown>

export interface SchemaV1ReleaseContract {
  baseline_package_sha256: string
  flyway_history_sha256: string
  flyway_history_row_count: number
}

/**
 * How far the database-derived Schema V1 evidence got.
 *
 * `verified` is the only value that accompanies a healthy database. `pending`
 * means the Schema V1 status marker does not exist in the database yet — the
 * transitional state of the V1 cutover, disclosed rather than hidden and never
 * reported as healthy.
 */
export type SchemaV1Readiness = 'verified' | 'pending'

export interface DatabaseHealth {
  status: 'healthy' | 'degraded' | 'unhealthy'
  latency: number
  /**
   * Omitted when readiness could not be evaluated at all, so an unproven
   * database keeps its unchanged fail-closed payload instead of gaining a field
   * that would have to describe an unknown.
   */
  schema_v1?: SchemaV1Readiness
  schema_epoch: typeof SCHEMA_V1_EPOCH | null
  baseline_package_sha256: string | null
  flyway_history_sha256: string | null
  release_flyway_history_sha256: string | null
  release_flyway_history_row_count: number | null
  flyway_history_compatibility: 'exact' | 'forward-compatible' | null
  error?: string
}

export interface SchemaV1StatusRow {
  schema_epoch: unknown
  baseline_package_sha256: unknown
  flyway_history_sha256: unknown
}

/**
 * Reads the database-side Schema V1 status marker.
 *
 * `null` means the marker itself does not exist — nothing has been proven and
 * nothing has been disproven. Any array, including an empty one, means the
 * marker exists and its output is subject to strict validation.
 */
type SchemaV1StatusReader = (
  database: Kysely<Database>
) => Promise<readonly SchemaV1StatusRow[] | null>
type SchemaV1HistoryPrefixMatcher = (
  database: Kysely<Database>,
  expectedRowCount: number,
  expectedHistorySha256: string
) => Promise<boolean>

function hasExactKeys(value: unknown, expected: readonly string[]): value is JsonRecord {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join('\0') === [...expected].sort().join('\0')
  )
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PATTERN.test(value)
}

function isGitCommit(value: unknown): value is string {
  return typeof value === 'string' && GIT_COMMIT_PATTERN.test(value)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as JsonRecord
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new Error('Invalid JSON value')
  return encoded
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function isContained(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate)
  return (
    pathFromRoot.length > 0 &&
    pathFromRoot !== '..' &&
    !pathFromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(pathFromRoot)
  )
}

function readReleaseFile(
  releaseRoot: string,
  relativePath: string,
  owner: { uid: number; gid: number }
): Buffer {
  const path = resolve(releaseRoot, relativePath)
  if (!isContained(releaseRoot, path)) throw new Error('Release file escapes its root')

  const metadata = lstatSync(path)
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    metadata.nlink !== 1 ||
    metadata.uid !== owner.uid ||
    metadata.gid !== owner.gid ||
    (metadata.mode & 0o022) !== 0 ||
    realpathSync(path) !== path
  ) {
    throw new Error('Release file authority is invalid')
  }

  return readFileSync(path)
}

function parseJson(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString('utf8')) as unknown
}

function loadSchemaV1ContractFiles(
  root: string,
  owner: { uid: number; gid: number },
  onError?: (error: unknown) => void
): Readonly<SchemaV1ReleaseContract> | null {
  try {
    const baselineManifest = parseJson(
      readReleaseFile(root, BASELINE_MANIFEST_RELATIVE_PATH, owner)
    )
    if (
      !hasExactKeys(baselineManifest, SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.keys) ||
      baselineManifest.schema !== SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.schema ||
      baselineManifest.generated_by !== SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.generatedBy ||
      !isSha256(baselineManifest.sha256) ||
      !Array.isArray(baselineManifest.files) ||
      baselineManifest.files.length !== SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.payloadPaths.length
    ) {
      return null
    }
    for (const [
      index,
      payloadPath,
    ] of SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.payloadPaths.entries()) {
      const entry = baselineManifest.files[index]
      if (
        !hasExactKeys(entry, ['path', 'sha256']) ||
        entry.path !== payloadPath ||
        !isSha256(entry.sha256) ||
        sha256(readReleaseFile(root, payloadPath, owner)) !== entry.sha256
      ) {
        return null
      }
    }
    const { sha256: claimedBaselineSha256, ...unsignedBaselineManifest } = baselineManifest
    if (sha256(canonicalJson(unsignedBaselineManifest)) !== claimedBaselineSha256) return null

    const expectedHistory = parseJson(readReleaseFile(root, EXPECTED_HISTORY_RELATIVE_PATH, owner))
    if (
      !hasExactKeys(expectedHistory, [
        'flyway_history_sha256',
        'generated_by',
        'migration_set_sha256',
        'row_count',
        'schema',
        'sha256',
      ]) ||
      expectedHistory.schema !== 'sara.flyway-derived-history.v1' ||
      expectedHistory.generated_by !== 'scripts/db-v1/generate-expected-history.mjs' ||
      !isSha256(expectedHistory.flyway_history_sha256) ||
      !isSha256(expectedHistory.migration_set_sha256) ||
      !Number.isSafeInteger(expectedHistory.row_count) ||
      Number(expectedHistory.row_count) < 1 ||
      !isSha256(expectedHistory.sha256)
    ) {
      return null
    }
    const { sha256: claimedHistorySha256, ...unsignedExpectedHistory } = expectedHistory
    if (sha256(canonicalJson(unsignedExpectedHistory)) !== claimedHistorySha256) return null

    return Object.freeze({
      baseline_package_sha256: claimedBaselineSha256,
      flyway_history_sha256: expectedHistory.flyway_history_sha256,
      flyway_history_row_count: Number(expectedHistory.row_count),
    })
  } catch (error) {
    onError?.(error)
    return null
  }
}

function secureRootOwner(root: string): { uid: number; gid: number } | null {
  if (!isAbsolute(root) || resolve(root) !== root) return null
  const metadata = lstatSync(root)
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (metadata.mode & 0o022) !== 0 ||
    realpathSync(root) !== root
  ) {
    return null
  }
  return { uid: metadata.uid, gid: metadata.gid }
}

function isKnownNonCoreDemoPath(path: string): boolean {
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return false
  }
  return GOVERNED_DEMO_NON_CORE_PATH_PATTERNS.some((pattern) => pattern.test(path))
}

function isAllowedGovernedDemoSourceHead(
  sourceRoot: string,
  buildCommit: string,
  gitHead: string
): boolean {
  if (gitHead === buildCommit) return true

  try {
    execFileSync('git', ['-C', sourceRoot, 'merge-base', '--is-ancestor', buildCommit, gitHead], {
      stdio: 'ignore',
    })
    const changedPaths = execFileSync(
      'git',
      [
        '-C',
        sourceRoot,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        '--name-status',
        '-z',
        buildCommit,
        gitHead,
      ],
      { encoding: 'buffer' }
    )

    if (changedPaths.length === 0) return true
    if (changedPaths[changedPaths.length - 1] !== 0) return false

    const fields: Buffer[] = []
    let fieldStart = 0
    for (let index = 0; index < changedPaths.length; index += 1) {
      if (changedPaths[index] !== 0) continue
      fields.push(changedPaths.subarray(fieldStart, index))
      fieldStart = index + 1
    }
    if (fields.length === 0 || fields.length % 2 !== 0) return false

    for (let index = 0; index < fields.length; index += 2) {
      const status = fields[index].toString('ascii')
      if (status !== 'A' && status !== 'M') return false
      const pathBytes = fields[index + 1]
      const path = pathBytes.toString('utf8')
      if (!Buffer.from(path, 'utf8').equals(pathBytes) || !isKnownNonCoreDemoPath(path))
        return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Demo is the sole source-mode runtime. It cannot claim immutable build provenance, so the
 * governed controller supplies a canonical, tracked-clean worktree whose HEAD is either the
 * running build or a fast-forward containing only known Core-independent paths. This mode changes only
 * where the expected Schema V1 contract is read; every database marker, manifest, payload,
 * history digest, ownership, and mode check remains identical to a release.
 */
function loadGovernedDemoSourceContract(
  onError?: (error: unknown) => void
): Readonly<SchemaV1ReleaseContract> | null {
  const sourceRoot = process.env.SARA_SCHEMA_V1_SOURCE_ROOT
  const buildCommit = process.env.BUILD_COMMIT
  if (
    process.env.SARA_SCHEMA_V1_CONTRACT_MODE !== GOVERNED_DEMO_SOURCE_CONTRACT_MODE ||
    process.env.SARA_BUILD_METADATA_PATH !== undefined ||
    process.env.SARA_RUNTIME_ENVIRONMENT !== 'demo' ||
    process.env.SARA_WORKTREE_KEY !== 'demo' ||
    process.env.NODE_ENV !== 'development' ||
    process.env.SARA_CORE_API_ONLY !== 'true' ||
    process.env.SARA_WORKER_PROCESS_ENABLED !== 'false' ||
    !GOVERNED_DEMO_CORE_PROCESSES.has(process.env.SARA_PROCESS_NAME ?? '') ||
    typeof sourceRoot !== 'string' ||
    typeof buildCommit !== 'string' ||
    !isGitCommit(buildCommit)
  ) {
    return null
  }

  try {
    const owner = secureRootOwner(sourceRoot)
    if (owner === null) return null
    const gitRoot = execFileSync('git', ['-C', sourceRoot, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
    }).trim()
    const gitHead = execFileSync('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
    const trackedStatus = execFileSync(
      'git',
      [
        '-C',
        sourceRoot,
        'status',
        '--porcelain',
        '--untracked-files=no',
        '--',
        '.',
        ':(exclude,top)apps/web/next-env.d.ts',
      ],
      { encoding: 'utf8' }
    ).trim()
    if (
      gitRoot !== sourceRoot ||
      trackedStatus !== '' ||
      !isAllowedGovernedDemoSourceHead(sourceRoot, buildCommit, gitHead)
    ) {
      return null
    }
    return loadSchemaV1ContractFiles(sourceRoot, owner, onError)
  } catch (error) {
    onError?.(error)
    return null
  }
}

export function loadSchemaV1ReleaseContract(
  buildMetadataPath = process.env.SARA_BUILD_METADATA_PATH,
  onError?: (error: unknown) => void
): Readonly<SchemaV1ReleaseContract> | null {
  if (process.env.SARA_SCHEMA_V1_CONTRACT_MODE !== undefined) {
    return loadGovernedDemoSourceContract(onError)
  }
  if (
    typeof buildMetadataPath !== 'string' ||
    !isAbsolute(buildMetadataPath) ||
    resolve(buildMetadataPath) !== buildMetadataPath ||
    !buildMetadataPath.endsWith(`${sep}${BUILD_METADATA_RELATIVE_PATH}`)
  ) {
    return null
  }

  try {
    const releaseRoot = resolve(dirname(buildMetadataPath), '..', '..', '..')
    const owner = secureRootOwner(releaseRoot)
    if (owner === null) return null
    const buildMetadata = parseJson(
      readReleaseFile(releaseRoot, BUILD_METADATA_RELATIVE_PATH, owner)
    )
    if (
      !hasExactKeys(buildMetadata, [
        'schema',
        'service_version',
        'build_commit',
        'build_time',
        'build_dirty',
        'capability_registry_digest',
      ]) ||
      buildMetadata.schema !== 'sara.runtime-build-metadata.v1' ||
      !isNonEmptyString(buildMetadata.service_version) ||
      !isGitCommit(buildMetadata.build_commit) ||
      !isNonEmptyString(buildMetadata.build_time) ||
      buildMetadata.build_dirty !== false ||
      !isSha256(buildMetadata.capability_registry_digest)
    ) {
      return null
    }
    return loadSchemaV1ContractFiles(releaseRoot, owner, onError)
  } catch (error) {
    onError?.(error)
    return null
  }
}

async function matchesSchemaV1HistoryPrefix(
  database: Kysely<Database>,
  expectedRowCount: number,
  expectedHistorySha256: string
): Promise<boolean> {
  const result = await sql<{ matches: unknown }>`
    SELECT public.sara_schema_v1_history_prefix_matches(
      ${expectedRowCount}::integer,
      ${expectedHistorySha256}::text
    ) AS matches
  `.execute(database)

  return result.rows.length === 1 && result.rows[0]?.matches === true
}

/**
 * Asks the catalog whether the Schema V1 status marker exists.
 *
 * `to_regprocedure` answers NULL for an unknown function instead of raising, so
 * absence arrives as data. A raised error stays an error and keeps failing
 * closed: only a definite "not there" opens the transitional path.
 */
async function schemaV1MarkerExists(database: Kysely<Database>): Promise<boolean> {
  const result = await sql<{ present: unknown }>`
    SELECT to_regprocedure('public.sara_schema_v1_status()') IS NOT NULL AS present
  `.execute(database)

  const present = result.rows.length === 1 ? result.rows[0]?.present : undefined
  // An answer that is not a plain boolean is not an answer. Absence has to be
  // stated by the catalog, never inferred from something unreadable.
  if (typeof present !== 'boolean') throw new Error('Schema V1 marker presence is unreadable')
  return present
}

export async function readSchemaV1Status(
  database: Kysely<Database>
): Promise<readonly SchemaV1StatusRow[] | null> {
  if (!(await schemaV1MarkerExists(database))) return null

  const result = await sql<SchemaV1StatusRow>`
    SELECT schema_epoch, baseline_package_sha256, flyway_history_sha256
    FROM public.sara_schema_v1_status()
  `.execute(database)

  return result.rows
}

function isValidSchemaV1Status(row: SchemaV1StatusRow | undefined): row is SchemaV1StatusRow & {
  schema_epoch: typeof SCHEMA_V1_EPOCH
  baseline_package_sha256: string
  flyway_history_sha256: string
} {
  return (
    row?.schema_epoch === SCHEMA_V1_EPOCH &&
    typeof row.baseline_package_sha256 === 'string' &&
    SHA256_PATTERN.test(row.baseline_package_sha256) &&
    typeof row.flyway_history_sha256 === 'string' &&
    SHA256_PATTERN.test(row.flyway_history_sha256)
  )
}

export function resolveCoreDatabaseReadiness(health: Pick<DatabaseHealth, 'status'>): {
  status: 'ok' | 'degraded' | 'unhealthy'
  httpStatus: 200 | 503
} {
  if (health.status === 'healthy') return { status: 'ok', httpStatus: 200 }
  // A degraded database serves traffic and says so. It never borrows the word
  // the healthy path uses, at either level of the payload.
  if (health.status === 'degraded') return { status: 'degraded', httpStatus: 200 }
  return { status: 'unhealthy', httpStatus: 503 }
}

// Only fixed messages may cross the log boundary. Driver text can embed credentials or row data.
const readinessMessages = new Set([
  'Release file authority is invalid',
  'Release file escapes its root',
  'Invalid JSON value',
  'Schema V1 marker presence is unreadable',
  'Schema V1 status is unavailable',
  'Schema V1 history is incompatible',
  'canceling statement due to statement timeout',
  'Connection terminated unexpectedly',
  'timeout exceeded when trying to connect',
])

function readinessDiagnostic(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error && !('syscall' in error)
      ? error.code
      : undefined
  const sqlstate = typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code) ? code : undefined
  const message = error instanceof Error ? error.message : ''
  const errorClass = error instanceof Error ? error.constructor?.name : undefined
  return JSON.stringify({
    errorClass: errorClass && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(errorClass) ? errorClass : 'UnknownError',
    message: readinessMessages.has(message) ? message : 'Database readiness error (details redacted)',
    sqlstate,
  })
}

export class DatabaseService {
  private contractError?: Error
  private lastReadinessFailure: string | undefined
  private db: Kysely<Database>
  private readSchemaV1Status: SchemaV1StatusReader
  private expectedSchemaV1Contract: Readonly<SchemaV1ReleaseContract> | null
  private matchesSchemaV1HistoryPrefix: SchemaV1HistoryPrefixMatcher

  constructor(
    database: Kysely<Database> = getDatabase(),
    schemaV1StatusReader: SchemaV1StatusReader = readSchemaV1Status,
    expectedSchemaV1Contract: Readonly<SchemaV1ReleaseContract> | null | undefined = undefined,
    schemaV1HistoryPrefixMatcher: SchemaV1HistoryPrefixMatcher = matchesSchemaV1HistoryPrefix
  ) {
    this.db = database
    this.readSchemaV1Status = schemaV1StatusReader
    this.expectedSchemaV1Contract =
      expectedSchemaV1Contract === undefined
        ? loadSchemaV1ReleaseContract(undefined, (error) => {
            if (error instanceof Error) this.contractError = error
          })
        : expectedSchemaV1Contract
    this.matchesSchemaV1HistoryPrefix = schemaV1HistoryPrefixMatcher
  }

  /**
   * Check database connection health
   */
  async healthCheck(): Promise<DatabaseHealth> {
    const startTime = Date.now()

    try {
      await this.db.selectFrom('tenant').limit(1).execute()
      const schemaStatuses = await this.readSchemaV1Status(this.db)

      // Schema V1 cutover: the marker does not exist yet. Disclose that state
      // instead of claiming either health or a proven failure. The moment the
      // marker appears, the reader returns rows and the strict validation below
      // applies again without any further change here.
      if (schemaStatuses === null) {
        this.lastReadinessFailure = undefined
        return {
          status: 'degraded',
          latency: Date.now() - startTime,
          schema_v1: 'pending',
          schema_epoch: null,
          baseline_package_sha256: null,
          flyway_history_sha256: null,
          release_flyway_history_sha256:
            this.expectedSchemaV1Contract?.flyway_history_sha256 ?? null,
          release_flyway_history_row_count:
            this.expectedSchemaV1Contract?.flyway_history_row_count ?? null,
          flyway_history_compatibility: null,
        }
      }

      if (this.contractError) throw this.contractError
      const schemaStatus = schemaStatuses[0]

      if (
        schemaStatuses.length !== 1 ||
        !isValidSchemaV1Status(schemaStatus) ||
        this.expectedSchemaV1Contract === null ||
        schemaStatus.baseline_package_sha256 !==
          this.expectedSchemaV1Contract.baseline_package_sha256
      ) {
        throw new Error('Schema V1 status is unavailable')
      }

      const historyCompatibility =
        schemaStatus.flyway_history_sha256 === this.expectedSchemaV1Contract.flyway_history_sha256
          ? 'exact'
          : (await this.matchesSchemaV1HistoryPrefix(
                this.db,
                this.expectedSchemaV1Contract.flyway_history_row_count,
                this.expectedSchemaV1Contract.flyway_history_sha256
              ))
            ? 'forward-compatible'
            : null
      if (historyCompatibility === null) {
        throw new Error('Schema V1 history is incompatible')
      }

      this.lastReadinessFailure = undefined
      const latency = Date.now() - startTime

      return {
        status: 'healthy',
        latency,
        schema_v1: 'verified',
        schema_epoch: schemaStatus.schema_epoch,
        baseline_package_sha256: schemaStatus.baseline_package_sha256,
        flyway_history_sha256: schemaStatus.flyway_history_sha256,
        release_flyway_history_sha256: this.expectedSchemaV1Contract.flyway_history_sha256,
        release_flyway_history_row_count: this.expectedSchemaV1Contract.flyway_history_row_count,
        flyway_history_compatibility: historyCompatibility,
      }
    } catch (error) {
      const diagnostic = readinessDiagnostic(error)
      if (this.lastReadinessFailure !== diagnostic) {
        this.lastReadinessFailure = diagnostic
        console.error('Database readiness failed', diagnostic)
      }
      const latency = Date.now() - startTime
      return {
        status: 'unhealthy',
        latency,
        schema_epoch: null,
        baseline_package_sha256: null,
        flyway_history_sha256: null,
        release_flyway_history_sha256: null,
        release_flyway_history_row_count: null,
        flyway_history_compatibility: null,
        error: 'Database readiness could not be proven',
      }
    }
  }

  /**
   * Get database instance for queries
   */
  getDb(): Kysely<Database> {
    return this.db
  }
}

// Export singleton instance
export const databaseService = new DatabaseService()
