import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import process from 'node:process'
import { URL, URLSearchParams } from 'node:url'

export const EPOCH = 'schema-v1'
export const HISTORY_SCHEMA = 'sara_migrations'
export const HISTORY_TABLE = 'flyway_schema_history'
export const BASELINE_VERIFY_SQL = 'database/schema-v1/verify.sql'
// Registered-phase replacement for verify.sql's boards contract block; see that file's header.
export const REGISTERED_BOARDS_CONTRACT_SQL = 'scripts/db-v1/verify-boards-either-owner.sql'
// Registered-phase replacement for verify.sql's runtime boundary block, used only once the
// contact-canonical migration has been applied; see that file's header. Decision E7b (ii),
// ledger event.
export const REGISTERED_RUNTIME_BOUNDARY_CONTACT_TABLE_SQL =
  'scripts/db-v1/verify-runtime-boundary-contact-table.sql'
// The Flyway version that turns public.contact from the baseline view into the physical table.
export const CONTACT_CANONICAL_MIGRATION_VERSION = '20261005010100'
// The one privileged statement that migration needs; cli.mjs runs it or names it (see there).
export const CONTACT_VIEW_OWNER_REMEDY = 'ALTER VIEW public.contact OWNER TO sara_migration_admin;'
// TD-017 / plan 24.2: the migration that removes anon/authenticated/PUBLIC EXECUTE from
// create_monthly_partition. Recognised by file name, not version, because the maintainer allocates
// the version when the migration enters a train. cli.mjs runs or names the one ownership statement.
export const CREATE_MONTHLY_PARTITION_MIGRATION_SCRIPT =
  /__create_monthly_partition_revoke_public_anon_authenticated\.sql$/u
export const CREATE_MONTHLY_PARTITION_OWNER_REMEDY =
  'ALTER FUNCTION public.create_monthly_partition(text, date) OWNER TO sara_migration_admin;'
// TD-017 / plan 24.6: the migration that removes anon/authenticated/PUBLIC EXECUTE from three SECURITY
// DEFINER functions. Recognised by file name (the maintainer allocates the version). Their owner is NOT
// changed (they execute with its privileges); cli.mjs runs, or names, the REVOKE as an administrator.
export const DEFINER_EXPOSURE_MIGRATION_SCRIPT =
  /__definer_functions_revoke_public_anon_authenticated\.sql$/u
export const DEFINER_EXPOSURE_FUNCTIONS = Object.freeze([
  'public.confirm_invited_auth_user_email(uuid,text,uuid)',
  'public.clear_closed_bootstrap_invitation_secret()',
  'public.handle_new_user()',
])
// Plan 24.2 S1: four additional exposed definers, with the same owner-preserving convergence.
export const DEFINER_EXPOSURE_REST_MIGRATION_SCRIPT =
  /__definer_functions_revoke_anon_authenticated_rest\.sql$/u
export const DEFINER_EXPOSURE_REST_FUNCTIONS = Object.freeze([
  'public.contact_overview_projection_invalidate_v1(uuid,uuid,uuid,boolean)',
  'public.atomic_unit_compatibility_record_fence_v2()',
  'public.atomic_unit_projection_lock_heads_v1(uuid,uuid,uuid)',
  'public.lookup_open_tenant_invitation_by_token(text)',
])
// This migration creates functions for `postgres`, which the migration role cannot. cli.mjs
// runs the file as an administrator, or names the command.
export const OWN_SIGN_INS_MIGRATION_SCRIPT = /__own_sign_ins\.sql$/u
export const definerExposureRemedy = (signature) =>
  `REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC, anon, authenticated;`
export const CUTOVER_VERIFY_SQL = 'database/cutover/schema-v1/verify-data.sql'
export const INSPECT_ADOPTION_STATE_SQL = 'database/cutover/schema-v1/inspect-adoption-state.sql'
export const CAPTURE_DATA_EVIDENCE_SQL = 'database/cutover/schema-v1/capture-data-evidence.sql'
export const FINALIZE_VERIFICATION_CANDIDATE_SQL =
  'database/cutover/schema-v1/finalize-verification-candidate.sql'
export const MIGRATION_EXECUTOR_HBA_ASSERTION_SQL =
  'SELECT public.sara_assert_migration_executor_hba_v1()'
export const EXPECTED_BASELINE_FILES = Object.freeze([
  'database/schema-v1/platform-and-roles.sql',
  'database/schema-v1/schema.sql',
  'database/schema-v1/reference-seeds.sql',
  'database/schema-v1/verify.sql',
])
export const FLYWAY_ALLOWED_COMMANDS = Object.freeze(['baseline', 'info', 'migrate', 'validate'])
export const SHARED_ADOPTION_WRITERS = Object.freeze([
  'sara-core-dev',
  'sara-core-dev-preview',
  'sara-core-demo',
  'sara-core-worker-dev',
  'supabase_auth_web',
  'supabase_storage_web',
  'supabase_rest_web/authenticator',
  'supabase_realtime_web',
  'supabase_edge_runtime_web',
  'supabase_pg_meta_web',
  'public-kong-browser-auth-storage-write-ingress',
  'localhost-studio-admin-write-ingress',
])
export const SHARED_ADOPTION_WRITER_INVENTORY_SHA256 = createHash('sha256')
  .update(JSON.stringify([...SHARED_ADOPTION_WRITERS]), 'utf8')
  .digest('hex')
export const FLYWAY_HISTORY_DIGEST_EXPRESSION = `
pg_catalog.encode(
  pg_catalog.sha256(
    pg_catalog.convert_to(
      coalesce(
        pg_catalog.string_agg(
          pg_catalog.concat_ws(
            E'\\x1f',
            history_record.installed_rank::text,
            coalesce(history_record.version, ''),
            history_record.description,
            history_record.type,
            history_record.script,
            coalesce(history_record.checksum::text, ''),
            history_record.installed_by,
            history_record.success::text
          ),
          E'\\x1e' ORDER BY history_record.installed_rank
        ),
        ''
      ),
      'UTF8'
    )
  ),
  'hex'
)`

const HEX_SHA256 = /^[0-9a-f]{64}$/u
const GIT_COMMIT_SHA = /^[0-9a-f]{40,64}$/u
const SYSTEM_IDENTIFIER = /^[0-9]+$/u
const POSITIVE_INTEGER = /^[1-9][0-9]*$/u
const DISPOSABLE_ENDPOINT_PORTS = new Set(['25432', '55432'])
const DISPOSABLE_RUNTIME_IDENTITY = 'sara-local-postgres-test-v1'
const LIVE_DATABASE_PORT = '54322'
const DEMO_DATABASE_PORT = '55322'
// A self-hosted installation's first schema. The class exists only for a database that is still
// empty; every later migration of that database runs as `shared`, with that class's full checks.
export const SELF_HOSTED_COMMANDS = Object.freeze(['fresh', 'status', 'verify'])
// Schemas the Supabase services create themselves. Anything else belongs to someone.
const SUPABASE_PLATFORM_SCHEMAS = Object.freeze([
  '_analytics', '_realtime', 'auth', 'cron', 'extensions', 'graphql', 'graphql_public', 'net',
  'pgbouncer', 'pgsodium', 'pgsodium_masks', 'public', 'realtime', 'storage', 'supabase_functions',
  'supabase_migrations', 'vault',
])
const RELEASE_METADATA_FILES = new Set([
  '.sara-core-runtime-env.json',
  '.sara-release-build.json',
  '.sara-release.json',
  '.sara-web-runtime-env.json',
  '.sara-worker-runtime-env.json',
])
const FORBIDDEN_ROLES = Object.freeze([
  'PUBLIC',
  'anon',
  'authenticated',
  'service_role',
  'sara_app',
])
// Dieselbe geprueft zugelassene Quellrollenmenge, die der Backup-Erzeuger in
// scripts/db-backup/restore-proof.mjs durchsetzt. Welche der beiden Rollen auf einem Ziel
// zulaessig ist, entscheidet dort die staerkere Pruefung: rolsuper, rolbypassrls,
// row_security off und read_only. Hier darf die Menge nicht enger sein als dort, sonst kann
// eine gueltige Evidenz auf einem Ziel entstehen, auf dem sie danach niemand annehmen darf.
const ADOPTION_BACKUP_SOURCE_ROLES = new Set(['postgres', 'supabase_admin'])
const URL_PARAMETER_TO_PG_ENV = Object.freeze({
  application_name: 'PGAPPNAME',
  connect_timeout: 'PGCONNECT_TIMEOUT',
  sslcert: 'PGSSLCERT',
  sslkey: 'PGSSLKEY',
  sslmode: 'PGSSLMODE',
  sslrootcert: 'PGSSLROOTCERT',
})

const hasExactKeys = (value, expectedKeys) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).sort().join('\0') === [...expectedKeys].sort().join('\0')

export class DbV1Error extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`)
    this.name = 'DbV1Error'
    this.code = code
  }
}

const fail = (code, message) => {
  throw new DbV1Error(code, message)
}

const required = (environment, name) => {
  const value = environment[name]
  if (typeof value !== 'string' || value.length === 0) {
    fail('MISSING_ENV', `${name} is required`)
  }
  return value
}

const decodeUrlComponent = (value, label) => {
  try {
    return decodeURIComponent(value)
  } catch {
    fail('INVALID_DATABASE_URL', `${label} is not valid URL encoding`)
  }
}

const databaseNameFromUrl = (url) => {
  const encoded = url.pathname.replace(/^\//u, '')
  if (!encoded || encoded.includes('/')) {
    fail('INVALID_DATABASE_URL', 'the URL must name exactly one database')
  }
  return decodeUrlComponent(encoded, 'database name')
}

const readDatabasePassword = (environment, url) => {
  const configuredPath = environment.SARA_DB_V1_DATABASE_PASSWORD_FILE
  if (configuredPath === undefined) {
    const password = decodeUrlComponent(url.password, 'database password')
    if (password.length === 0) {
      fail(
        'DATABASE_CREDENTIAL_REQUIRED',
        'database password must be supplied in the URL or the governed password file'
      )
    }
    return password
  }
  if (url.password.length > 0) {
    fail(
      'AMBIGUOUS_DATABASE_CREDENTIAL',
      'database URL and password file credentials cannot both be supplied'
    )
  }
  if (typeof configuredPath !== 'string' || !isAbsolute(configuredPath)) {
    fail('INVALID_DATABASE_PASSWORD_FILE', 'database password file must be an absolute path')
  }
  let descriptor
  let stat
  let contents
  try {
    if (realpathSync(configuredPath) !== configuredPath) {
      fail('INVALID_DATABASE_PASSWORD_FILE', 'database password file path is not canonical')
    }
    descriptor = openSync(
      configuredPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC
    )
    stat = fstatSync(descriptor)
    contents = readFileSync(descriptor, 'utf8')
  } catch (error) {
    if (error instanceof DbV1Error) throw error
    fail('INVALID_DATABASE_PASSWORD_FILE', 'database password file cannot be inspected')
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid() ||
    !(
      (stat.mode & 0o777) === 0o600 ||
      (environment.SARA_DB_V1_TARGET_CLASS === 'demo-bootstrap' && (stat.mode & 0o777) === 0o400)
    ) ||
    stat.size < 1 ||
    stat.size > 4_096
  ) {
    fail(
      'INVALID_DATABASE_PASSWORD_FILE',
      'database password file must be owner-only, regular, singly linked, and bounded'
    )
  }
  const password = contents.endsWith('\r\n')
    ? contents.slice(0, -2)
    : contents.endsWith('\n')
      ? contents.slice(0, -1)
      : contents
  if (password.length === 0 || /[\0\r\n]/u.test(password)) {
    fail('INVALID_DATABASE_PASSWORD_FILE', 'database password file content is invalid')
  }
  return password
}

const assertSelfHostedEndpoint = ({ environment, host, port }) => {
  if (
    environment.SARA_DEPLOYMENT_MODE !== 'foss' ||
    host !== '127.0.0.1' ||
    port === LIVE_DATABASE_PORT ||
    port === DEMO_DATABASE_PORT
  ) {
    fail(
      'SELF_HOSTED_TARGET_DENIED',
      `self-hosted requires SARA_DEPLOYMENT_MODE=foss and the installation's own database on 127.0.0.1, never port ${LIVE_DATABASE_PORT} or ${DEMO_DATABASE_PORT}`
    )
  }
}

export const parseTargetConfiguration = (environment = process.env) => {
  const rawUrl = required(environment, 'SARA_DB_V1_DATABASE_URL')
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    fail('INVALID_DATABASE_URL', 'SARA_DB_V1_DATABASE_URL is not a valid URL')
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    fail('INVALID_DATABASE_URL', 'only postgres:// and postgresql:// URLs are accepted')
  }
  if (url.hash) fail('INVALID_DATABASE_URL', 'URL fragments are not accepted')
  if (!url.hostname) fail('INVALID_DATABASE_URL', 'the database host is required')
  const port = url.port || '5432'
  if (!POSITIVE_INTEGER.test(port) || Number(port) > 65_535) {
    fail('INVALID_DATABASE_URL', 'the database port is invalid')
  }
  const username = decodeUrlComponent(url.username, 'database user')
  if (!username) fail('INVALID_DATABASE_URL', 'the database user is required')
  const password = readDatabasePassword(environment, url)
  const database = databaseNameFromUrl(url)
  for (const key of url.searchParams.keys()) {
    if (!(key in URL_PARAMETER_TO_PG_ENV)) {
      fail('INVALID_DATABASE_URL', `unsupported connection parameter ${key}`)
    }
  }

  const targetClass = required(environment, 'SARA_DB_V1_TARGET_CLASS')
  if (!['demo-bootstrap', 'disposable', 'self-hosted', 'shared'].includes(targetClass)) {
    fail(
      'INVALID_TARGET_CLASS',
      'SARA_DB_V1_TARGET_CLASS must be demo-bootstrap, disposable, self-hosted, or shared'
    )
  }
  const selfHosted = targetClass === 'self-hosted'
  if (selfHosted) assertSelfHostedEndpoint({ environment, host: url.hostname, port })
  const expectedDatabase = required(environment, 'SARA_DB_V1_EXPECT_DATABASE')
  const expectedRole = required(environment, 'SARA_DB_V1_EXPECT_ROLE')
  const expectedServerPort = required(environment, 'SARA_DB_V1_EXPECT_SERVER_PORT')
  const demoBootstrap = targetClass === 'demo-bootstrap'
  const optionalDemoExpected = (key) => {
    // The first schema of an empty database pins nothing worth guarding yet: main() derives these
    // three from the inspected server. A supplied value is still compared.
    if (selfHosted) return environment[key] || null
    if (!demoBootstrap) return required(environment, key)
    if (environment[key] !== undefined) {
      fail('INVALID_TARGET_IDENTITY', `${key} must be derived from the inspected Demo database`)
    }
    return null
  }
  const expectedServerAddress = optionalDemoExpected('SARA_DB_V1_EXPECT_SERVER_ADDRESS')
  const expectedSystemIdentifier = optionalDemoExpected('SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER')
  const expectedDatabaseOid = optionalDemoExpected('SARA_DB_V1_EXPECT_DATABASE_OID')
  if (!POSITIVE_INTEGER.test(expectedServerPort) || Number(expectedServerPort) > 65_535) {
    fail('INVALID_TARGET_IDENTITY', 'expected server port must be a valid TCP port')
  }
  if (expectedSystemIdentifier !== null && !SYSTEM_IDENTIFIER.test(expectedSystemIdentifier)) {
    fail('INVALID_TARGET_IDENTITY', 'expected system identifier must contain only digits')
  }
  if (expectedDatabaseOid !== null && !POSITIVE_INTEGER.test(expectedDatabaseOid)) {
    fail('INVALID_TARGET_IDENTITY', 'expected database OID must be a positive integer')
  }
  if (database !== expectedDatabase || username !== expectedRole) {
    fail('TARGET_URL_MISMATCH', 'database URL database or role differs from the target contract')
  }

  return Object.freeze({
    connectionString: rawUrl,
    database,
    expectedDatabase,
    expectedDatabaseOid,
    expectedRole,
    expectedServerAddress,
    expectedServerPort,
    expectedSystemIdentifier,
    host: url.hostname,
    password,
    port,
    searchParams: new URLSearchParams(url.searchParams),
    targetClass,
    username,
  })
}

export const jdbcConnectionEnvironment = (target) => {
  const host =
    target.host.includes(':') && !target.host.startsWith('[') ? `[${target.host}]` : target.host
  const query = target.searchParams.toString()
  return Object.freeze({
    FLYWAY_URL: `jdbc:postgresql://${host}:${target.port}/${encodeURIComponent(target.database)}${query ? `?${query}` : ''}`,
    FLYWAY_USER: target.username,
    FLYWAY_PASSWORD: target.password,
  })
}

export const psqlConnectionEnvironment = (target) => {
  const values = {
    PGDATABASE: target.database,
    PGHOST: target.host,
    PGPASSWORD: target.password,
    PGPORT: target.port,
    PGUSER: target.username,
  }
  for (const [key, value] of target.searchParams.entries()) {
    values[URL_PARAMETER_TO_PG_ENV[key]] = value
  }
  return Object.freeze(values)
}

const pinnedPostgresReference = (manifest) => {
  const reference = manifest.postgresImage.reference
  const repository = reference.replace(/:[^/:]+$/u, '')
  return `${repository}@${manifest.postgresImage.digest}`
}

// `Config.Image` records the reference string a container was created from, which is a label and
// not an identity: a container started from the tag carries the tag even when its bytes are exactly
// the pinned digest. Bind the content instead — the image id, or a repository digest that names it.
// This is stronger than the reference comparison it replaces, not weaker.
const pinnedImageIdentity = (inspection, manifest, expectedReference) => {
  const digest = manifest.postgresImage.digest
  const candidates = [
    inspection?.Config?.Image,
    inspection?.Image,
    ...(Array.isArray(inspection?.RepoDigests) ? inspection.RepoDigests : []),
  ]
  return candidates.some(
    (candidate) =>
      typeof candidate === 'string' &&
      (candidate === expectedReference || candidate === digest || candidate.endsWith(`@${digest}`))
  )
}

// The governed target publishes 5432 on every interface and is reachable only through the host
// firewall allowlist; an empty HostIp is that binding, and it is the state the owner GO measured
// and bound. Any other specific interface still fails, so the binding remains pinned.
const PUBLISHED_HOST_ADDRESSES = new Set(['127.0.0.1', ''])

export const assertManifestToolchain = ({ lock, manifest }) => {
  if (
    manifest.flyway.version !== lock.version ||
    manifest.flyway.artifact !== `${lock.image}:${lock.version}` ||
    manifest.flyway.digest !== lock.manifest_digest
  ) {
    fail('TOOLCHAIN_PIN_MISMATCH', 'baseline Flyway metadata differs from the executed lock')
  }
  return Object.freeze({
    flyway: lock.reference,
    postgres: pinnedPostgresReference(manifest),
  })
}

// `stdin: true` runs SQL piped in by the caller instead of a repository file (`file` is then only
// the label). It exists for the one composed script, the registered-phase verify.sql.
export const buildPsqlFileInvocation = ({
  file,
  manifest,
  rootPath,
  singleTransaction = false,
  stdin = false,
  target,
  variables = {},
}) => {
  const absoluteFile = resolveContainedFile(rootPath, file)
  const repositoryRelativeFile = relative(resolve(rootPath), absoluteFile).split(sep).join('/')
  const connectionEnvironment = psqlConnectionEnvironment(target)
  const environmentNames = Object.keys(connectionEnvironment).sort()
  const args = [
    'run',
    '--rm',
    ...(stdin ? ['--interactive'] : []),
    '--network=host',
    '--platform=linux/amd64',
    '--mount',
    `type=bind,src=${resolve(rootPath)},dst=/workspace,readonly`,
  ]
  for (const name of environmentNames) args.push('--env', name)
  args.push(
    '--entrypoint=psql',
    pinnedPostgresReference(manifest),
    '--no-psqlrc',
    '--set=ON_ERROR_STOP=1'
  )
  if (singleTransaction) args.push('--single-transaction')
  args.push('--file', stdin ? '-' : `/workspace/${repositoryRelativeFile}`)
  for (const [name, value] of Object.entries(variables)) args.push(`--set=${name}=${value}`)
  return Object.freeze({
    args: Object.freeze(args),
    env: Object.freeze(connectionEnvironment),
    executable: 'docker',
  })
}

export const validateObservedIdentity = (target, observed, manifest = null) => {
  const actual = {
    database: String(observed.database_name ?? ''),
    databaseOid: String(observed.database_oid ?? ''),
    role: String(observed.role_name ?? ''),
    serverAddress: String(observed.server_address ?? ''),
    serverPort: String(observed.server_port ?? ''),
    serverVersion: String(observed.server_version ?? ''),
    serverVersionNum: String(observed.server_version_num ?? ''),
    systemIdentifier: String(observed.system_identifier ?? ''),
  }
  const expected = {
    database: target.expectedDatabase,
    databaseOid: target.expectedDatabaseOid,
    role: target.expectedRole,
    serverAddress: target.expectedServerAddress,
    serverPort: target.expectedServerPort,
    systemIdentifier: target.expectedSystemIdentifier,
  }
  for (const key of Object.keys(expected)) {
    if (expected[key] !== null && actual[key] !== expected[key]) {
      fail('TARGET_IDENTITY_MISMATCH', `${key} differs from the explicit target contract`)
    }
  }
  if (
    !/^[1-9][0-9]*$/u.test(actual.databaseOid) ||
    !/^[0-9]+$/u.test(actual.systemIdentifier) ||
    !/^[0-9]+$/u.test(actual.serverPort)
  ) {
    fail('TARGET_IDENTITY_INVALID', 'observed database identity is incomplete or malformed')
  }
  if (manifest !== null) {
    const version = manifest.postgresImage.reference.match(/:(\d+)\.(\d+)(?:\.|$)/u)
    const versionNumber = Number(actual.serverVersionNum)
    if (
      version === null ||
      !Number.isSafeInteger(versionNumber) ||
      Math.floor(versionNumber / 10_000) !== Number(version[1]) ||
      versionNumber % 100 !== Number(version[2])
    ) {
      fail('POSTGRES_VERSION_MISMATCH', 'target PostgreSQL version differs from the baseline pin')
    }
  }
  return Object.freeze(actual)
}

export const validatePostgresRuntime = ({ identity, inspection, manifest, target }) => {
  const labels = inspection?.Config?.Labels ?? {}
  const bindings = inspection?.HostConfig?.PortBindings?.['5432/tcp']
  const networkAddresses = Object.values(inspection?.NetworkSettings?.Networks ?? {}).map(
    (network) => network?.IPAddress
  )
  const observedServerAddress = identity.serverAddress.split('/')[0]
  const expectedImage = pinnedPostgresReference(manifest)
  if (
    target.host !== '127.0.0.1' ||
    !/^[0-9a-f]{64}$/u.test(String(inspection?.Id ?? '')) ||
    inspection?.State?.Running !== true ||
    !pinnedImageIdentity(inspection, manifest, expectedImage) ||
    !Array.isArray(bindings) ||
    bindings.length !== 1 ||
    !PUBLISHED_HOST_ADDRESSES.has(bindings[0]?.HostIp ?? null) ||
    bindings[0]?.HostPort !== target.port ||
    (observedServerAddress !== target.host && !networkAddresses.includes(observedServerAddress))
  ) {
    fail('POSTGRES_RUNTIME_MISMATCH', 'target is not the pinned local PostgreSQL runtime')
  }
  return Object.freeze({
    containerId: inspection.Id,
    image: expectedImage,
    labels: Object.freeze({ ...labels }),
  })
}

export const validateDisposableRuntime = ({ identity, inspection, manifest, target }) => {
  if (
    target.host !== '127.0.0.1' ||
    !DISPOSABLE_ENDPOINT_PORTS.has(target.port) ||
    target.port === LIVE_DATABASE_PORT
  ) {
    fail('DISPOSABLE_RUNTIME_REQUIRED', 'disposable targets require an allowlisted loopback port')
  }
  const runtime = validatePostgresRuntime({ identity, inspection, manifest, target })
  if (
    inspection?.Name !== '/sara-postgres-test' ||
    runtime.labels['com.getsara.test-db.identity'] !== DISPOSABLE_RUNTIME_IDENTITY
  ) {
    fail(
      'DISPOSABLE_RUNTIME_REQUIRED',
      'target is not the locally inspected allowlisted disposable PostgreSQL runtime'
    )
  }
  return Object.freeze({
    ...runtime,
    identity: DISPOSABLE_RUNTIME_IDENTITY,
  })
}

export const validateDemoBootstrapRuntime = ({
  identity,
  inspection,
  manifest,
  runtimeContract,
  target,
}) => {
  const expectedImage = pinnedPostgresReference(manifest)
  const labels = inspection?.Config?.Labels ?? {}
  const networks = inspection?.NetworkSettings?.Networks ?? {}
  const networkName = runtimeContract?.data_plane?.network
  const network = networks[networkName]
  const hostNetwork = networks['sara-demo-host']
  const mounts = inspection?.Mounts
  const postgresVolume = Array.isArray(mounts)
    ? mounts.find((mount) => mount.Type === 'volume')
    : null
  const roleInitScript = Array.isArray(mounts)
    ? mounts.find((mount) => mount.Type === 'bind')
    : null
  const bindings = inspection?.HostConfig?.PortBindings?.['5432/tcp']
  const addresses = Array.isArray(bindings) ? bindings : []
  if (
    runtimeContract?.schema !== 'sara.demo-runtime-contract.v1' ||
    runtimeContract?.runtime_environment !== 'demo' ||
    runtimeContract?.release_channel !== 'demo' ||
    runtimeContract?.compose_project !== 'sara-demo' ||
    runtimeContract?.ports?.postgres !== 55322 ||
    runtimeContract?.data_plane?.postgres !== '127.0.0.1:55322' ||
    networkName !== 'sara-demo-internal' ||
    runtimeContract?.images?.postgres !== expectedImage ||
    target.targetClass !== 'demo-bootstrap' ||
    target.host !== '127.0.0.1' ||
    target.port !== '55322' ||
    target.database !== 'postgres' ||
    target.expectedDatabase !== 'postgres' ||
    target.username !== 'supabase_admin' ||
    target.expectedRole !== 'supabase_admin' ||
    target.expectedServerPort !== '5432' ||
    !/^[0-9a-f]{64}$/u.test(String(inspection?.Id ?? '')) ||
    inspection?.State?.Running !== true ||
    inspection?.State?.Health?.Status !== 'healthy' ||
    !pinnedImageIdentity(inspection, manifest, expectedImage) ||
    labels['com.docker.compose.project'] !== 'sara-demo' ||
    labels['com.docker.compose.service'] !== 'db' ||
    JSON.stringify(Object.keys(networks).sort()) !==
      JSON.stringify(['sara-demo-host', 'sara-demo-internal']) ||
    !network ||
    networkName !== 'sara-demo-internal' ||
    !hostNetwork ||
    !/^[0-9a-f]{64}$/u.test(String(network.NetworkID ?? '')) ||
    !/^[0-9a-f]{64}$/u.test(String(hostNetwork.NetworkID ?? '')) ||
    mounts?.length !== 2 ||
    postgresVolume?.Type !== 'volume' ||
    postgresVolume?.Name !== 'sara-demo-postgres-data' ||
    postgresVolume?.Destination !== '/var/lib/postgresql/data' ||
    postgresVolume?.RW !== true ||
    roleInitScript?.Destination !== '/docker-entrypoint-initdb.d/zz-demo-role-passwords.sh' ||
    roleInitScript?.Mode !== 'ro' ||
    roleInitScript?.RW !== false ||
    !/^\/srv\/sara\/(?:sara-demo|worktrees\/[a-z0-9-]+)\/ops\/demo\/supabase\/zz-demo-role-passwords\.sh$/u.test(
      String(roleInitScript?.Source ?? '')
    ) ||
    !Array.isArray(addresses) ||
    addresses.length !== 1 ||
    addresses[0]?.HostIp !== '127.0.0.1' ||
    addresses[0]?.HostPort !== '55322' ||
    typeof network.IPAddress !== 'string' ||
    network.IPAddress.length === 0 ||
    typeof hostNetwork.IPAddress !== 'string' ||
    hostNetwork.IPAddress.length === 0 ||
    (identity.serverAddress.split('/')[0] !== '127.0.0.1' &&
      identity.serverAddress.split('/')[0] !== network.IPAddress &&
      identity.serverAddress.split('/')[0] !== hostNetwork.IPAddress) ||
    identity.database !== 'postgres' ||
    identity.role !== 'supabase_admin' ||
    identity.serverPort !== '5432' ||
    !/^[1-9][0-9]*$/u.test(identity.databaseOid) ||
    !/^[0-9]+$/u.test(identity.systemIdentifier)
  ) {
    fail('DEMO_POSTGRES_RUNTIME_MISMATCH', 'target is not the healthy isolated Demo database')
  }
  return Object.freeze({
    containerId: inspection.Id,
    image: expectedImage,
    labels: Object.freeze({ ...labels }),
    networkId: network.NetworkID,
    networkName,
  })
}

/** The pinned local PostgreSQL container, and none of the containers SARA itself is hosted or tested on. */
export const validateSelfHostedRuntime = ({ identity, inspection, manifest, target }) => {
  const runtime = validatePostgresRuntime({ identity, inspection, manifest, target })
  if (
    target.port === LIVE_DATABASE_PORT ||
    target.port === DEMO_DATABASE_PORT ||
    ['/supabase_db_web', '/sara-postgres-test'].includes(inspection.Name) ||
    /^sara-demo(?:-|$)/u.test(runtime.labels['com.docker.compose.project'] ?? '') ||
    runtime.labels['com.getsara.test-db.identity'] !== undefined
  ) {
    fail('SELF_HOSTED_TARGET_DENIED', 'target is a hosted, Demo or test database container')
  }
  return runtime
}

export const selfHostedDatabaseStateSql = `
SELECT
  (SELECT count(*) FROM pg_catalog.pg_database
    WHERE NOT datistemplate AND datname NOT IN (current_database(), '_supabase'))::integer
    AS other_databases,
  (SELECT count(*) FROM pg_catalog.pg_namespace
    WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
      AND nspname <> ALL (ARRAY[${SUPABASE_PLATFORM_SCHEMAS.map((name) => `'${name}'`).join(', ')}]))::integer
    AS other_schemas,
  (SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname LIKE 'sara\\_%')::integer AS sara_roles,
  ((SELECT count(*) FROM pg_catalog.pg_class WHERE relnamespace = pg_catalog.to_regnamespace('public'))
    + (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = pg_catalog.to_regnamespace('public'))
    + (SELECT count(*) FROM pg_catalog.pg_type WHERE typnamespace = pg_catalog.to_regnamespace('public'))
  )::integer AS public_objects,
  (SELECT count(*) FROM auth.users)::integer AS auth_users,
  (SELECT count(*) FROM storage.buckets)::integer AS storage_buckets,
  (SELECT count(*) FROM storage.objects)::integer AS storage_objects`

/**
 * `untouched`: only what the Supabase services created. `resumable`: an earlier self-hosted fresh
 * registered the baseline and nobody has used the installation yet. Everything else is refused.
 */
export const classifySelfHostedDatabaseState = ({ epochOrigin, state, tenants }) => {
  const counts = [
    'other_databases', 'other_schemas', 'sara_roles', 'public_objects', 'auth_users',
    'storage_buckets', 'storage_objects',
  ]
  if (counts.some((name) => !Number.isSafeInteger(state?.[name]) || state[name] < 0)) {
    fail('SELF_HOSTED_STATE_UNAVAILABLE', 'the database contents could not be established')
  }
  if (epochOrigin === null && counts.every((name) => state[name] === 0)) return 'untouched'
  if (
    epochOrigin === 'fresh' && tenants === 0 && state.auth_users === 0 &&
    state.other_databases === 0 && state.storage_objects === 0
  ) {
    return 'resumable'
  }
  fail(
    'SELF_HOSTED_DATABASE_NOT_EMPTY',
    `fresh installs only into a new, empty database (${
      epochOrigin === null
        ? counts.filter((name) => state[name] !== 0).map((name) => `${name}=${state[name]}`).join(', ')
        : 'this one already holds a SARA installation; use migrate'
    })`
  )
}

export const assertDisposableTargetCandidate = (target) => {
  if (
    target.targetClass !== 'disposable' ||
    target.host !== '127.0.0.1' ||
    !DISPOSABLE_ENDPOINT_PORTS.has(target.port) ||
    target.port === LIVE_DATABASE_PORT
  ) {
    fail(
      'DISPOSABLE_RUNTIME_REQUIRED',
      'runtime proof requires an allowlisted loopback disposable target'
    )
  }
}

export const classifyGovernedTarget = ({
  identity,
  inspection = null,
  manifest,
  runtimeContract = null,
  target,
}) => {
  if (target.targetClass === 'demo-bootstrap') {
    return Object.freeze({
      targetClass: 'demo-bootstrap',
      runtime: validateDemoBootstrapRuntime({
        identity,
        inspection,
        manifest,
        runtimeContract,
        target,
      }),
    })
  }
  if (target.port === LIVE_DATABASE_PORT) {
    if (target.targetClass !== 'shared') {
      fail('LIVE_TARGET_CLASS_DENIED', `port ${LIVE_DATABASE_PORT} can never be disposable`)
    }
    return Object.freeze({
      targetClass: 'shared',
      runtime: validatePostgresRuntime({ identity, inspection, manifest, target }),
    })
  }
  if (target.targetClass === 'self-hosted') {
    return Object.freeze({
      targetClass: 'self-hosted',
      runtime: validateSelfHostedRuntime({ identity, inspection, manifest, target }),
    })
  }
  if (target.targetClass === 'disposable') {
    return Object.freeze({
      targetClass: 'disposable',
      runtime: validateDisposableRuntime({ identity, inspection, manifest, target }),
    })
  }
  return Object.freeze({
    targetClass: 'shared',
    runtime: validatePostgresRuntime({ identity, inspection, manifest, target }),
  })
}

export const validateDisposableDatabaseIdentity = (row) => {
  if (
    row?.identity !== DISPOSABLE_RUNTIME_IDENTITY ||
    row?.singleton !== true ||
    row?.row_count !== 1
  ) {
    fail(
      'DISPOSABLE_DATABASE_IDENTITY_REQUIRED',
      'database is not bound to the inspected disposable lifecycle identity'
    )
  }
}

export const targetIdentitySql = `
SELECT
  current_database()::text AS database_name,
  current_user::text AS role_name,
  database_record.oid::text AS database_oid,
  pg_catalog.inet_server_addr()::text AS server_address,
  pg_catalog.inet_server_port()::text AS server_port,
  control.system_identifier::text AS system_identifier
  ,current_setting('server_version')::text AS server_version
  ,current_setting('server_version_num')::text AS server_version_num
FROM pg_catalog.pg_database AS database_record
CROSS JOIN pg_catalog.pg_control_system() AS control
WHERE database_record.datname = current_database()
`

export const sha256 = (value) => createHash('sha256').update(value).digest('hex')

export const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`
  }
  const encoded = JSON.stringify(value)
  if (encoded === undefined) fail('INVALID_CANONICAL_JSON', 'value is not valid RFC 8259 JSON')
  return encoded
}

export const DEMO_DB_BOOTSTRAP_AUTHORIZATION_SCHEMA = 'sara.demo-db-bootstrap-authorization.v1'
export const DEMO_DB_BOOTSTRAP_EMPTY_STATE_SCHEMA = 'sara.demo-db-bootstrap-empty-state.v1'
export const DEMO_DB_BOOTSTRAP_PREFLIGHT_SCHEMA = 'sara.demo-db-bootstrap-preflight.v1'
export const DEMO_DB_BOOTSTRAP_OWNER_DECISION_ID = 'owner-demo-activation-budget-20260927'
const DEMO_FIRST_EMPTY_BASELINE_FILES = Object.freeze(EXPECTED_BASELINE_FILES.slice(0, 3))

const DEMO_DB_BOOTSTRAP_TARGET_KEYS = Object.freeze([
  'compose_project',
  'service',
  'container_id',
  'image_digest',
  'network_name',
  'network_id',
  'host',
  'port',
  'database',
  'database_oid',
  'system_identifier',
  'role',
])
const DEMO_DB_BOOTSTRAP_RELEASE_KEYS = Object.freeze([
  'baseline_package_sha256',
  'baseline_git_commit',
  'flyway_image_digest',
])
const DEMO_DB_BOOTSTRAP_AUTHORIZATION_KEYS = Object.freeze([
  'schema',
  'authorization_id',
  'nonce',
  'issued_at',
  'expires_at',
  'owner_decision_id',
  'owner_action',
  'owner_action_authorization_sha256',
  'action',
  'runtime_contract_sha256',
  'infra_receipt_sha256',
  'preflight_sha256',
  'target',
  'empty_state_sha256',
  'release',
  'sha256',
])

const requireDemoBootstrapDigest = (value, label) => {
  if (!/^[0-9a-f]{64}$/u.test(String(value ?? ''))) {
    fail('INVALID_DEMO_DB_BOOTSTRAP_AUTHORIZATION', `${label} must be a lowercase SHA-256 digest`)
  }
  return value
}

const requireDemoBootstrapCommit = (value) => {
  if (!/^[0-9a-f]{40,64}$/u.test(String(value ?? ''))) {
    fail(
      'INVALID_DEMO_DB_BOOTSTRAP_AUTHORIZATION',
      'release baseline commit must be an exact Git commit SHA'
    )
  }
  return value
}

const requireDemoBootstrapPositiveDecimal = (value, label) => {
  if (!/^[1-9][0-9]*$/u.test(String(value ?? ''))) {
    fail('INVALID_DEMO_DB_BOOTSTRAP_AUTHORIZATION', `${label} must be a positive decimal string`)
  }
  return value
}

const requireDemoBootstrapUuid = (value, label) => {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(String(value ?? ''))
  ) {
    fail('INVALID_DEMO_DB_BOOTSTRAP_AUTHORIZATION', `${label} must be a UUID`)
  }
  return value
}

// The pinned Supabase image omits btree_gist and creates PostgreSQL's empty
// default public schema. The immutable V1 baseline expects the extension in
// extensions and creates public itself. Only the exact Demo bootstrap target
// may prepare these prerequisites; RESTRICT refuses dependent public objects.
export const prepareDemoBootstrapPlatform = async ({ client, target }) => {
  if (
    target.targetClass !== 'demo-bootstrap' ||
    target.runtime?.networkName !== 'sara-demo-internal'
  ) {
    fail(
      'DEMO_POSTGRES_RUNTIME_MISMATCH',
      'platform preparation requires the isolated Demo database'
    )
  }
  const extension = await client.query(
    `SELECT namespace.nspname AS schema
     FROM pg_catalog.pg_extension AS extension
     JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = extension.extnamespace
     WHERE extension.extname = 'btree_gist'`
  )
  if (extension.rowCount === 0) {
    await client.query('CREATE EXTENSION btree_gist WITH SCHEMA extensions')
  } else if (extension.rowCount !== 1 || extension.rows[0]?.schema !== 'extensions') {
    fail('DEMO_DB_BOOTSTRAP_TARGET_NOT_EMPTY', 'Demo btree_gist extension is misplaced')
  }
  const schema = await client.query(
    `SELECT namespace.nspowner::regrole::text AS owner
     FROM pg_catalog.pg_namespace AS namespace
     WHERE namespace.nspname = 'public'`
  )
  if (schema.rowCount === 0) return
  if (schema.rowCount !== 1 || schema.rows[0]?.owner !== 'pg_database_owner') {
    fail(
      'DEMO_DB_BOOTSTRAP_TARGET_NOT_EMPTY',
      'Demo public schema is not the empty platform default'
    )
  }
  try {
    await client.query('DROP SCHEMA public RESTRICT')
  } catch (error) {
    if (error?.code === '2BP01') {
      fail('DEMO_DB_BOOTSTRAP_TARGET_NOT_EMPTY', 'Demo public schema contains dependent objects')
    }
    throw error
  }
}

export const demoAppScramVerifier = (password, salt = randomBytes(16)) => {
  if (
    typeof password !== 'string' ||
    Buffer.byteLength(password, 'utf8') < 32 ||
    Buffer.byteLength(password, 'utf8') > 4096 ||
    /[\0\r\n]/u.test(password) ||
    !Buffer.isBuffer(salt) ||
    salt.length !== 16
  ) {
    fail('INVALID_DEMO_APP_CREDENTIAL', 'Demo app credential is absent or invalid')
  }
  const passwordBytes = Buffer.from(password, 'utf8')
  const salted = pbkdf2Sync(passwordBytes, salt, 4096, 32, 'sha256')
  const clientKey = createHmac('sha256', salted).update('Client Key').digest()
  const storedKey = createHash('sha256').update(clientKey).digest()
  const serverKey = createHmac('sha256', salted).update('Server Key').digest()
  try {
    return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
  } finally {
    passwordBytes.fill(0)
    salted.fill(0)
    clientKey.fill(0)
    storedKey.fill(0)
    serverKey.fill(0)
  }
}

export const installDemoAppRoleCredential = async ({ client, target, password }) => {
  if (
    target.targetClass !== 'demo-bootstrap' ||
    target.expectedRole !== 'supabase_admin' ||
    target.runtime?.networkName !== 'sara-demo-internal'
  ) {
    fail(
      'DEMO_POSTGRES_RUNTIME_MISMATCH',
      'app credential install requires the isolated Demo database'
    )
  }
  const role = await client.query(
    `SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication, rolinherit
     FROM pg_catalog.pg_roles WHERE rolname = 'sara_app'`
  )
  const shape = role.rows[0]
  if (
    role.rowCount !== 1 ||
    shape.rolcanlogin !== true ||
    [
      shape.rolsuper,
      shape.rolbypassrls,
      shape.rolcreatedb,
      shape.rolcreaterole,
      shape.rolreplication,
      shape.rolinherit,
    ].some((value) => value !== false)
  ) {
    fail('INVALID_DEMO_APP_ROLE', 'Demo app role differs from the Schema V1 runtime role')
  }
  const verifier = demoAppScramVerifier(password)
  await client.query('BEGIN')
  try {
    // The Supabase image creates pgcrypto in extensions without granting schema
    // access to sara_app. Core's invitation cipher calls those functions there.
    await client.query('GRANT USAGE ON SCHEMA extensions TO sara_app')
    const cryptoAccess = await client.query(
      `SELECT has_schema_privilege('sara_app', 'extensions', 'USAGE') AS schema_usage,
              has_function_privilege('sara_app', 'extensions.pgp_sym_encrypt(text,text)', 'EXECUTE') AS encrypt_execute,
              has_function_privilege('sara_app', 'extensions.pgp_sym_decrypt(bytea,text)', 'EXECUTE') AS decrypt_execute`
    )
    if (
      cryptoAccess.rowCount !== 1 ||
      Object.values(cryptoAccess.rows[0]).some((value) => value !== true)
    ) {
      fail(
        'DEMO_APP_CRYPTO_ACCESS_MISSING',
        'Demo app role cannot use the existing pgcrypto functions'
      )
    }
    await client.query(`ALTER ROLE sara_app PASSWORD '${verifier}' VALID UNTIL 'infinity'`)
    const installed = await client.query(
      `SELECT rolpassword = $1 AS matches FROM pg_catalog.pg_authid WHERE rolname = 'sara_app'`,
      [verifier]
    )
    if (installed.rowCount !== 1 || installed.rows[0]?.matches !== true) {
      fail('DEMO_APP_CREDENTIAL_NOT_INSTALLED', 'Demo app credential did not persist')
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

export const buildDemoBootstrapEmptyStateProof = ({ target, databaseState }) => {
  if (!hasExactKeys(target, DEMO_DB_BOOTSTRAP_TARGET_KEYS)) {
    fail('INVALID_DEMO_DB_BOOTSTRAP_TARGET', 'Demo target identity has an unexpected shape')
  }
  if (
    target.compose_project !== 'sara-demo' ||
    target.service !== 'db' ||
    target.host !== '127.0.0.1' ||
    target.port !== 55322 ||
    target.database !== 'postgres' ||
    target.role !== 'supabase_admin' ||
    !/^[0-9a-f]{64}$/u.test(String(target.container_id ?? '')) ||
    !/^[0-9a-f]{64}$/u.test(String(target.network_id ?? '')) ||
    target.network_name !== 'sara-demo-internal' ||
    typeof target.image_digest !== 'string' ||
    !/^.+@sha256:[0-9a-f]{64}$/u.test(target.image_digest)
  ) {
    fail('INVALID_DEMO_DB_BOOTSTRAP_TARGET', 'Demo target identity is not the exact isolated DB')
  }
  requireDemoBootstrapPositiveDecimal(target.database_oid, 'database OID')
  requireDemoBootstrapPositiveDecimal(target.system_identifier, 'system identifier')
  if (
    !hasExactKeys(databaseState, ['epoch_absent', 'installable', 'history_absent']) ||
    databaseState.epoch_absent !== true ||
    databaseState.installable !== true ||
    databaseState.history_absent !== true
  ) {
    fail('DEMO_DB_BOOTSTRAP_TARGET_NOT_EMPTY', 'Demo database is not a first-empty V1 target')
  }
  return Object.freeze({
    schema: DEMO_DB_BOOTSTRAP_EMPTY_STATE_SCHEMA,
    target: Object.freeze({ ...target }),
    database_state: Object.freeze({ ...databaseState }),
  })
}

export const buildDemoBootstrapPreflight = ({
  emptyStateProof,
  runtimeContractSha256,
  release,
}) => {
  if (!hasExactKeys(release, DEMO_DB_BOOTSTRAP_RELEASE_KEYS)) {
    fail('INVALID_DEMO_DB_BOOTSTRAP_PREFLIGHT', 'release identity has an unexpected shape')
  }
  const envelope = Object.freeze({
    schema: DEMO_DB_BOOTSTRAP_PREFLIGHT_SCHEMA,
    empty_state_proof: emptyStateProof,
    empty_state_sha256: sha256(canonicalJson(emptyStateProof)),
    runtime_contract_sha256: requireDemoBootstrapDigest(
      runtimeContractSha256,
      'runtime contract digest'
    ),
    release: Object.freeze({
      baseline_package_sha256: requireDemoBootstrapDigest(
        release.baseline_package_sha256,
        'baseline package digest'
      ),
      baseline_git_commit: requireDemoBootstrapCommit(release.baseline_git_commit),
      flyway_image_digest: release.flyway_image_digest,
    }),
  })
  if (!/^.+@sha256:[0-9a-f]{64}$/u.test(String(envelope.release.flyway_image_digest ?? ''))) {
    fail('INVALID_DEMO_DB_BOOTSTRAP_PREFLIGHT', 'Flyway image must be digest-pinned')
  }
  return Object.freeze({
    ...envelope,
    preflight_sha256: sha256(canonicalJson(envelope)),
  })
}

export const validateDemoBootstrapAuthorization = ({
  authorization,
  now = new Date(),
  expectedRuntimeContractSha256,
  expectedPreflight,
  expectedTarget,
  expectedRelease,
}) => {
  if (!hasExactKeys(authorization, DEMO_DB_BOOTSTRAP_AUTHORIZATION_KEYS)) {
    fail('INVALID_DEMO_DB_BOOTSTRAP_AUTHORIZATION', 'authorization record has an unexpected shape')
  }
  const { sha256: claimedSha256, ...unsignedAuthorization } = authorization
  if (
    authorization.schema !== DEMO_DB_BOOTSTRAP_AUTHORIZATION_SCHEMA ||
    authorization.owner_decision_id !== DEMO_DB_BOOTSTRAP_OWNER_DECISION_ID ||
    authorization.owner_action !== 'db-bootstrap' ||
    authorization.action !== 'fresh' ||
    !hasExactKeys(authorization.target, DEMO_DB_BOOTSTRAP_TARGET_KEYS) ||
    !hasExactKeys(authorization.release, DEMO_DB_BOOTSTRAP_RELEASE_KEYS) ||
    canonicalJson(authorization.target) !== canonicalJson(expectedTarget) ||
    canonicalJson(authorization.release) !== canonicalJson(expectedRelease) ||
    authorization.runtime_contract_sha256 !== expectedRuntimeContractSha256 ||
    authorization.empty_state_sha256 !== expectedPreflight.empty_state_sha256 ||
    authorization.preflight_sha256 !== expectedPreflight.preflight_sha256 ||
    !/^[0-9a-f]{64}$/u.test(String(claimedSha256 ?? '')) ||
    sha256(canonicalJson(unsignedAuthorization)) !== claimedSha256
  ) {
    fail(
      'INVALID_DEMO_DB_BOOTSTRAP_AUTHORIZATION',
      'authorization does not bind this exact preflight'
    )
  }
  requireDemoBootstrapUuid(authorization.authorization_id, 'authorization ID')
  requireDemoBootstrapUuid(authorization.nonce, 'authorization nonce')
  for (const key of [
    'owner_action_authorization_sha256',
    'runtime_contract_sha256',
    'infra_receipt_sha256',
    'preflight_sha256',
    'empty_state_sha256',
  ]) {
    requireDemoBootstrapDigest(authorization[key], key)
  }
  const issuedAt = Date.parse(authorization.issued_at)
  const expiresAt = Date.parse(authorization.expires_at)
  const nowMs = now instanceof Date ? now.getTime() : Number(now)
  if (
    !Number.isFinite(issuedAt) ||
    !Number.isFinite(expiresAt) ||
    new Date(issuedAt).toISOString() !== authorization.issued_at ||
    new Date(expiresAt).toISOString() !== authorization.expires_at ||
    !Number.isFinite(nowMs) ||
    issuedAt > nowMs ||
    expiresAt <= nowMs ||
    expiresAt <= issuedAt ||
    expiresAt - issuedAt > 5 * 60 * 1000
  ) {
    fail(
      'INVALID_DEMO_DB_BOOTSTRAP_AUTHORIZATION',
      'authorization is expired or outside its five-minute validity window'
    )
  }
  return Object.freeze({ ...authorization })
}

export const runDemoBootstrapFreshCompletion = async ({
  baselineFiles,
  applyBaselineFile,
  verifyBaseline,
  registerEpoch,
  ensureFlywayBaseline,
  requireEpochRegistration,
  complete,
}) => {
  const callbacks = [
    applyBaselineFile,
    verifyBaseline,
    registerEpoch,
    ensureFlywayBaseline,
    requireEpochRegistration,
    complete,
  ]
  if (
    !Array.isArray(baselineFiles) ||
    baselineFiles.length !== DEMO_FIRST_EMPTY_BASELINE_FILES.length ||
    baselineFiles.some((file, index) => file?.path !== DEMO_FIRST_EMPTY_BASELINE_FILES[index]) ||
    callbacks.some((callback) => typeof callback !== 'function')
  ) {
    fail(
      'INVALID_DEMO_DB_BOOTSTRAP_COMPLETION',
      'Demo fresh completion requires the exact pinned baseline payload and lifecycle steps'
    )
  }
  for (const file of baselineFiles) await applyBaselineFile(file)
  await verifyBaseline()
  await registerEpoch()
  await ensureFlywayBaseline()
  await requireEpochRegistration()
  await complete()
}

export const computeBaselinePackageSha256 = (manifestWithoutSha256) =>
  sha256(canonicalJson(manifestWithoutSha256))

const historyRowPayload = (row) =>
  [
    row.installed_rank,
    row.version ?? '',
    row.description,
    row.type,
    row.script,
    row.checksum ?? '',
    row.installed_by,
    String(row.success),
  ].join('\x1f')

export const computeFlywayHistorySha256 = (rows) =>
  sha256(
    [...rows]
      .sort((left, right) => left.installed_rank - right.installed_rank)
      .map(historyRowPayload)
      .join('\x1e')
  )

const CRC32_TABLE = Object.freeze(
  Array.from({ length: 256 }, (_, index) => {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    return value >>> 0
  })
)

// Matches Flyway's ChecksumCalculator: UTF-8 bytes of each logical line, with
// line terminators omitted and a UTF-8 BOM removed from the first line.
export const computeFlywayChecksum = (bytes) => {
  const lines = Buffer.from(bytes)
    .toString('utf8')
    .replace(/^\uFEFF/u, '')
    .split(/\r\n|\n|\r/u)
  let checksum = 0xffffffff
  for (const line of lines) {
    for (const byte of Buffer.from(line, 'utf8')) {
      checksum = CRC32_TABLE[(checksum ^ byte) & 0xff] ^ (checksum >>> 8)
    }
  }
  return (checksum ^ 0xffffffff) | 0
}

export const deriveExpectedFlywayHistory = (rootPath, read = readFileSync) => {
  const directory = resolve(rootPath, 'database/migrations')
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name, 'en')
    )
  } catch (error) {
    fail('INVALID_MIGRATION_SET', `cannot inspect active migrations: ${error.message}`)
  }
  const migrationEntries = entries.filter((entry) => entry.name !== 'README.md')
  const seenVersions = new Set()
  const files = migrationEntries.map((entry, index) => {
    const match = entry.name.match(/^V([0-9]{14})__([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/u)
    if (!entry.isFile() || match === null || seenVersions.has(match?.[1])) {
      fail('INVALID_MIGRATION_SET', `active migration entry ${entry.name} is invalid or duplicated`)
    }
    seenVersions.add(match[1])
    const path = `database/migrations/${entry.name}`
    const bytes = read(resolveContainedFile(rootPath, path))
    return Object.freeze({
      checksum: computeFlywayChecksum(bytes),
      path,
      sha256: sha256(bytes),
      history: Object.freeze({
        installed_rank: index + 2,
        version: match[1],
        description: match[2].replaceAll('_', ' '),
        type: 'SQL',
        script: entry.name,
        checksum: computeFlywayChecksum(bytes),
        installed_by: 'sara_migration_admin',
        success: true,
      }),
    })
  })
  const baseline = Object.freeze({
    installed_rank: 1,
    version: '1',
    description: 'Schema V1',
    type: 'BASELINE',
    script: 'Schema V1',
    checksum: null,
    installed_by: 'sara_migration_admin',
    success: true,
  })
  const rows = Object.freeze([baseline, ...files.map((entry) => entry.history)])
  const migrationSet = Object.freeze({
    files: files.map(({ checksum, path, sha256: digest }) =>
      Object.freeze({ checksum, path, sha256: digest })
    ),
    schema: 'sara.flyway-derived-migration-set.v1',
  })
  return Object.freeze({
    flywayHistorySha256: computeFlywayHistorySha256(rows),
    migrationSetSha256: sha256(canonicalJson(migrationSet)),
    rows,
  })
}

export const expectedFlywayHistoryArtifact = (expectedHistory) => {
  const unsigned = {
    flyway_history_sha256: expectedHistory.flywayHistorySha256,
    generated_by: 'scripts/db-v1/generate-expected-history.mjs',
    migration_set_sha256: expectedHistory.migrationSetSha256,
    row_count: expectedHistory.rows.length,
    schema: 'sara.flyway-derived-history.v1',
  }
  return Object.freeze({ ...unsigned, sha256: sha256(canonicalJson(unsigned)) })
}

export const loadExpectedFlywayHistory = (rootPath, read = readFileSync) => {
  const expected = deriveExpectedFlywayHistory(rootPath, read)
  const artifactPath = resolve(rootPath, 'scripts/db-v1/expected-history.generated.json')
  let artifact
  try {
    artifact = JSON.parse(read(artifactPath, 'utf8'))
  } catch (error) {
    fail(
      'INVALID_EXPECTED_HISTORY_ARTIFACT',
      `cannot read generated history data: ${error.message}`
    )
  }
  if (
    !hasExactKeys(artifact, [
      'flyway_history_sha256',
      'generated_by',
      'migration_set_sha256',
      'row_count',
      'schema',
      'sha256',
    ]) ||
    artifact.schema !== 'sara.flyway-derived-history.v1' ||
    artifact.generated_by !== 'scripts/db-v1/generate-expected-history.mjs' ||
    !HEX_SHA256.test(artifact.flyway_history_sha256 ?? '') ||
    !HEX_SHA256.test(artifact.migration_set_sha256 ?? '') ||
    !HEX_SHA256.test(artifact.sha256 ?? '') ||
    !Number.isSafeInteger(artifact.row_count) ||
    artifact.row_count < 1
  ) {
    fail('INVALID_EXPECTED_HISTORY_ARTIFACT', 'generated history data is malformed')
  }
  const { sha256: claimedSha256, ...unsigned } = artifact
  if (
    sha256(canonicalJson(unsigned)) !== claimedSha256 ||
    canonicalJson(artifact) !== canonicalJson(expectedFlywayHistoryArtifact(expected))
  ) {
    fail('EXPECTED_HISTORY_ARTIFACT_DRIFT', 'generated history data differs from migrations')
  }
  return expected
}

const resolveContainedFile = (rootPath, relativePath) => {
  if (isAbsolute(relativePath) || relativePath.includes('\\')) {
    fail('INVALID_BASELINE_MANIFEST', `payload path is not repository-relative: ${relativePath}`)
  }
  const absolute = resolve(rootPath, relativePath)
  const back = relative(rootPath, absolute)
  if (!back || back.startsWith(`..${sep}`) || back === '..' || isAbsolute(back)) {
    fail('INVALID_BASELINE_MANIFEST', `payload path escapes the repository: ${relativePath}`)
  }
  return absolute
}

export const loadCutoverManifest = (rootPath, read = readFileSync) => {
  const path = resolve(rootPath, 'database/cutover/schema-v1/manifest.json')
  let manifest
  try {
    manifest = JSON.parse(read(path, 'utf8'))
  } catch (error) {
    fail('INVALID_CUTOVER_MANIFEST', `cannot read the cutover manifest: ${error.message}`)
  }
  if (
    manifest?.schema !== 'sara.schema-v1-cutover-manifest.v2' ||
    !HEX_SHA256.test(manifest.sha256 ?? '') ||
    !Array.isArray(manifest.operational_files)
  ) {
    fail('INVALID_CUTOVER_MANIFEST', 'cutover manifest header is malformed')
  }
  const { sha256: claimedSha256, ...unsigned } = manifest
  if (sha256(JSON.stringify(unsigned)) !== claimedSha256) {
    fail('CUTOVER_PACKAGE_DRIFT', 'cutover manifest self-digest differs')
  }
  const requiredFiles = [
    INSPECT_ADOPTION_STATE_SQL,
    'database/cutover/schema-v1/preflight.sql',
    CAPTURE_DATA_EVIDENCE_SQL,
    'scripts/schema-v1/compare-data-evidence.mjs',
    'database/cutover/schema-v1/upgrade.sql',
    FINALIZE_VERIFICATION_CANDIDATE_SQL,
    CUTOVER_VERIFY_SQL,
  ]
  if (
    manifest.operational_files.length !== requiredFiles.length ||
    manifest.operational_files.some((entry, index) => entry?.path !== requiredFiles[index])
  ) {
    fail('INVALID_CUTOVER_MANIFEST', 'cutover operational file set or order differs')
  }
  for (const entry of manifest.operational_files) {
    if (!HEX_SHA256.test(entry.sha256 ?? '')) {
      fail('INVALID_CUTOVER_MANIFEST', `cutover digest is malformed for ${entry.path}`)
    }
    if (sha256(read(resolveContainedFile(rootPath, entry.path))) !== entry.sha256) {
      fail('CUTOVER_PACKAGE_DRIFT', `cutover file differs for ${entry.path}`)
    }
  }
  const postgres = manifest.toolchain?.postgres
  if (
    postgres?.image !==
      `${postgres?.image_tag_evidence?.replace(/:[^/:]+$/u, '')}@${postgres?.image?.split('@')[1]}` ||
    !/^sha256:[0-9a-f]{64}$/u.test(postgres?.image?.split('@')[1] ?? '')
  ) {
    fail('INVALID_CUTOVER_MANIFEST', 'cutover PostgreSQL toolchain is malformed')
  }
  return Object.freeze({ manifest, path })
}

export const assertCutoverToolchain = ({ cutover, manifest }) => {
  if (
    cutover.manifest.toolchain.postgres.image !== pinnedPostgresReference(manifest) ||
    cutover.manifest.toolchain.postgres.image_tag_evidence !== manifest.postgresImage.reference
  ) {
    fail('TOOLCHAIN_PIN_MISMATCH', 'cutover and baseline PostgreSQL pins differ')
  }
}

export const loadBaselineManifest = (rootPath, read = readFileSync) => {
  const manifestPath = resolve(rootPath, 'database/schema-v1/manifest.json')
  let manifest
  try {
    manifest = JSON.parse(read(manifestPath, 'utf8'))
  } catch (error) {
    fail('INVALID_BASELINE_MANIFEST', `cannot read the Schema V1 manifest: ${error.message}`)
  }
  if (manifest?.schema !== 'sara.schema-v1-manifest.v1') {
    fail('INVALID_BASELINE_MANIFEST', 'unexpected Schema V1 manifest schema')
  }
  if (
    !hasExactKeys(manifest, [
      'schema',
      'generated_by',
      'postgres_image',
      'flyway',
      'files',
      'sha256',
    ]) ||
    typeof manifest.generated_by !== 'string' ||
    manifest.generated_by.length === 0 ||
    !hasExactKeys(manifest.postgres_image, ['reference', 'digest']) ||
    typeof manifest.postgres_image.reference !== 'string' ||
    manifest.postgres_image.reference.length === 0 ||
    !/^sha256:[0-9a-f]{64}$/u.test(manifest.postgres_image.digest ?? '') ||
    !hasExactKeys(manifest.flyway, ['version', 'artifact', 'digest']) ||
    !/^\d+\.\d+\.\d+$/u.test(manifest.flyway.version ?? '') ||
    typeof manifest.flyway.artifact !== 'string' ||
    manifest.flyway.artifact.length === 0 ||
    !/^sha256:[0-9a-f]{64}$/u.test(manifest.flyway.digest ?? '')
  ) {
    fail('INVALID_BASELINE_MANIFEST', 'manifest metadata differs from the frozen shape')
  }
  if (!HEX_SHA256.test(manifest.sha256 ?? '') || !Array.isArray(manifest.files)) {
    fail('INVALID_BASELINE_MANIFEST', 'manifest sha256 or files are malformed')
  }
  if (
    manifest.files.length !== EXPECTED_BASELINE_FILES.length ||
    manifest.files.some((file, index) => file?.path !== EXPECTED_BASELINE_FILES[index])
  ) {
    fail('INVALID_BASELINE_MANIFEST', 'manifest payload order or membership is not canonical')
  }
  const verifiedFiles = manifest.files.map((file) => {
    if (!HEX_SHA256.test(file.sha256 ?? '')) {
      fail('INVALID_BASELINE_MANIFEST', `payload digest is malformed for ${file.path}`)
    }
    const contents = read(resolveContainedFile(rootPath, file.path))
    const digest = sha256(contents)
    if (digest !== file.sha256) {
      fail('BASELINE_FILE_DRIFT', `payload digest differs for ${file.path}`)
    }
    return Object.freeze({ path: file.path, sha256: digest })
  })
  const manifestWithoutSha256 = { ...manifest }
  delete manifestWithoutSha256.sha256
  const packageSha256 = computeBaselinePackageSha256(manifestWithoutSha256)
  if (packageSha256 !== manifest.sha256) {
    fail('BASELINE_PACKAGE_DRIFT', 'recomputed Schema V1 package digest differs from the manifest')
  }
  return Object.freeze({
    files: Object.freeze(verifiedFiles),
    flyway: Object.freeze({ ...manifest.flyway }),
    packageSha256,
    path: manifestPath,
    postgresImage: Object.freeze({ ...manifest.postgres_image }),
  })
}

export const loadFlywayLock = (rootPath, read = readFileSync) => {
  const path = resolve(rootPath, 'scripts/db-v1/flyway.lock.json')
  let lock
  try {
    lock = JSON.parse(read(path, 'utf8'))
  } catch (error) {
    fail('INVALID_FLYWAY_LOCK', `cannot read the Flyway lock: ${error.message}`)
  }
  if (
    lock?.schema !== 'sara.flyway-lock.v1' ||
    lock.edition !== 'community' ||
    !/^\d+\.\d+\.\d+$/u.test(lock.version ?? '') ||
    !/^sha256:[0-9a-f]{64}$/u.test(lock.manifest_digest ?? '') ||
    lock.platform !== 'linux/amd64' ||
    typeof lock.image !== 'string' ||
    !lock.image.startsWith('docker.io/redgate/flyway')
  ) {
    fail('INVALID_FLYWAY_LOCK', 'Flyway version, edition, platform, image, or digest is invalid')
  }
  return Object.freeze({ ...lock, reference: `${lock.image}@${lock.manifest_digest}` })
}

export const buildFlywayInvocation = ({ command, rootPath, target, lock }) => {
  if (!FLYWAY_ALLOWED_COMMANDS.includes(command)) {
    fail('FLYWAY_COMMAND_DENIED', `Flyway command ${command} is not allowlisted`)
  }
  const fixed = [
    '-configFiles=/workspace/scripts/db-v1/flyway.conf',
    '-workingDirectory=/workspace',
    '-cleanDisabled=true',
    '-baselineOnMigrate=false',
    '-baselineVersion=1',
    '-outOfOrder=false',
    '-validateMigrationNaming=true',
    '-validateOnMigrate=true',
    '-placeholderReplacement=false',
    '-locations=filesystem:/workspace/database/migrations',
    '-defaultSchema=sara_migrations',
    '-schemas=sara_migrations',
    '-table=flyway_schema_history',
    '-createSchemas=false',
  ]
  if (command === 'baseline') fixed.push('-baselineDescription=Schema V1')
  const connectionEnvironment = jdbcConnectionEnvironment(target)
  const args = [
    'run',
    '--rm',
    '--network=host',
    '--platform=linux/amd64',
    '--mount',
    `type=bind,src=${resolve(rootPath)},dst=/workspace,readonly`,
    '--env',
    'FLYWAY_URL',
    '--env',
    'FLYWAY_USER',
    '--env',
    'FLYWAY_PASSWORD',
    '--env',
    'REDGATE_DISABLE_TELEMETRY',
    lock.reference,
    ...fixed,
    '-outputType=json',
    command,
  ]
  return Object.freeze({
    args: Object.freeze(args),
    env: Object.freeze({
      ...connectionEnvironment,
      REDGATE_DISABLE_TELEMETRY: 'true',
    }),
    executable: 'docker',
  })
}

export const buildFlywayVersionInvocation = (lock) =>
  Object.freeze({
    args: Object.freeze([
      'run',
      '--rm',
      '--platform=linux/amd64',
      '--env',
      'REDGATE_DISABLE_TELEMETRY',
      lock.reference,
      '-v',
    ]),
    env: Object.freeze({ REDGATE_DISABLE_TELEMETRY: 'true' }),
    executable: 'docker',
  })

const verification = (file, boardsContract = null, runtimeBoundaryContract = null) =>
  Object.freeze({ boardsContract, file, runtimeBoundaryContract })

const successfulVersions = (rows) =>
  new Set(
    (rows ?? []).filter((row) => row?.success === true).map((row) => String(row.version ?? ''))
  )

// True once the Flyway history holds a successful row for the contact-canonical migration. The
// verifier keys on the history, not on the catalog, so a database whose catalog drifted from its
// history fails the pinned contract instead of silently choosing the variant that passes.
export const contactCanonicalApplied = (historyRows) =>
  successfulVersions(historyRows).has(CONTACT_CANONICAL_MIGRATION_VERSION)

// True when the release carries the contact-canonical migration and the database has not run it
// yet: the one state in which the pre-migrate ownership convergence for public.contact applies.
export const contactCanonicalPending = (historyRows, expectedRows) =>
  !contactCanonicalApplied(historyRows) &&
  (expectedRows ?? []).some(
    (row) => String(row?.version ?? '') === CONTACT_CANONICAL_MIGRATION_VERSION
  )

// True when the release carries the create_monthly_partition revoke migration and the database has not
// run it successfully yet: the state in which the pre-migrate ownership convergence applies.
export const createMonthlyPartitionRevokePending = (historyRows, expectedRows) =>
  !(historyRows ?? []).some(
    (row) =>
      row?.success === true &&
      CREATE_MONTHLY_PARTITION_MIGRATION_SCRIPT.test(String(row.script ?? ''))
  ) &&
  (expectedRows ?? []).some((row) =>
    CREATE_MONTHLY_PARTITION_MIGRATION_SCRIPT.test(String(row?.script ?? ''))
  )

// True when the release carries the selected revoke migration and the database has not run it successfully yet:
// the state in which the pre-migrate REVOKE convergence applies.
export const definerExposureRevokePending = (
  historyRows,
  expectedRows,
  scriptPattern = DEFINER_EXPOSURE_MIGRATION_SCRIPT
) =>
  !(historyRows ?? []).some(
    (row) => row?.success === true && scriptPattern.test(String(row.script ?? ''))
  ) && (expectedRows ?? []).some((row) => scriptPattern.test(String(row?.script ?? '')))

// Each entry is a file to run, and optionally the files whose contract blocks replace the ones in
// it. Pre-registration uses the pinned contracts. The registered phase uses the board ownership
// contract and the runtime boundary contract that verifies S117 ownership against Flyway history.
export const verificationSqlFiles = (phase) => {
  if (phase === 'fresh-pre-registration') return Object.freeze([verification(BASELINE_VERIFY_SQL)])
  if (phase === 'pre-registration') {
    return Object.freeze([verification(CUTOVER_VERIFY_SQL), verification(BASELINE_VERIFY_SQL)])
  }
  if (phase === 'registered') {
    return Object.freeze([
      verification(
        BASELINE_VERIFY_SQL,
        REGISTERED_BOARDS_CONTRACT_SQL,
        REGISTERED_RUNTIME_BOUNDARY_CONTACT_TABLE_SQL
      ),
    ])
  }
  fail('INVALID_VERIFICATION_PHASE', `unknown Schema V1 verification phase ${phase}`)
}

const contractBlock = (tag) => Object.freeze({ start: `DO $${tag}$`, end: `$${tag}$;` })

const BOARDS_CONTRACT = contractBlock('sara_schema_v1_boards_contract')
const RUNTIME_BOUNDARY_CONTRACT = contractBlock('sara_schema_v1_runtime_boundary')

const contractSpan = (sql, source, block, code, label) => {
  const start = sql.indexOf(block.start)
  const end = start < 0 ? -1 : sql.indexOf(block.end, start)
  if (
    start < 0 ||
    end < 0 ||
    sql.indexOf(block.start, start + 1) >= 0 ||
    sql.indexOf(block.end, end + 1) >= 0
  ) {
    fail(code, `${source} must hold exactly one ${label} block`)
  }
  return { end: end + block.end.length, start }
}

const spliceContract = (verifySql, replacementSql, { block, code, label, replacementSource }) => {
  const target = contractSpan(verifySql, BASELINE_VERIFY_SQL, block, code, label)
  const replacement = contractSpan(replacementSql, replacementSource, block, code, label)
  return (
    verifySql.slice(0, target.start) +
    replacementSql.slice(replacement.start, replacement.end) +
    verifySql.slice(target.end)
  )
}

// verify.sql with its boards contract block replaced by the one in `replacementSql`. Everything
// outside the block, including the READ ONLY transaction around it, is verify.sql's own text.
export const spliceBoardsContract = (verifySql, replacementSql) =>
  spliceContract(verifySql, replacementSql, {
    block: BOARDS_CONTRACT,
    code: 'BOARDS_CONTRACT_BLOCK_INVALID',
    label: 'boards contract',
    replacementSource: REGISTERED_BOARDS_CONTRACT_SQL,
  })

// verify.sql with its runtime boundary block replaced by the one in `replacementSql`; same rules.
export const spliceRuntimeBoundaryContract = (verifySql, replacementSql) =>
  spliceContract(verifySql, replacementSql, {
    block: RUNTIME_BOUNDARY_CONTRACT,
    code: 'RUNTIME_BOUNDARY_CONTRACT_BLOCK_INVALID',
    label: 'runtime boundary',
    replacementSource: REGISTERED_RUNTIME_BOUNDARY_CONTACT_TABLE_SQL,
  })

// The exact text psql runs for one verification entry: verify.sql with each declared replacement
// spliced in. `read` maps a repository path to its contents.
export const renderVerificationSql = (entry, read) => {
  let sql = read(entry.file)
  if (entry.boardsContract !== null) sql = spliceBoardsContract(sql, read(entry.boardsContract))
  if (entry.runtimeBoundaryContract !== null) {
    sql = spliceRuntimeBoundaryContract(sql, read(entry.runtimeBoundaryContract))
  }
  return sql
}

export const assertCommandRole = ({ command, target }) => {
  const allowedRoles =
    command === 'demo-provision-app-role'
      ? ['supabase_admin']
      : command === 'migrate'
        ? target.targetClass === 'demo-bootstrap'
          ? ['supabase_admin']
          : ['sara_migration_executor']
        : command === 'adopt-v1' || command === 'prepare-adoption-restore'
          ? ['supabase_admin']
          : command === 'fresh'
            ? target.targetClass === 'self-hosted'
              ? ['supabase_admin']
              : ['postgres', 'supabase_admin']
            : ['sara_migration_executor', 'postgres', 'supabase_admin']
  if (!allowedRoles.includes(target.expectedRole)) {
    fail(
      'COMMAND_ROLE_DENIED',
      `${command} requires one of the command-specific database roles: ${allowedRoles.join(', ')}`
    )
  }
}

export const assertMutationAuthorization = ({
  command,
  environment,
  expectedHistory = null,
  manifest,
  releaseBinding = null,
  releaseCommitSha = null,
  target,
}) => {
  const binding = `${target.host}:${target.port}:${target.expectedSystemIdentifier}:${target.expectedDatabaseOid}`
  if (target.targetClass === 'disposable') {
    return
  }
  if (target.targetClass === 'self-hosted') {
    // Authority for fresh is the emptiness proof in cli.mjs, taken before the first write.
    if (command === 'fresh') return
    fail('SELF_HOSTED_ACTION_DENIED', 'self-hosted installs a first schema only; use shared to migrate')
  }
  if (target.targetClass === 'demo-bootstrap' && command === 'migrate') {
    return
  }
  if (command === 'fresh') {
    fail('SHARED_FRESH_DENIED', 'db:fresh can never target a shared database')
  }
  if (command === 'adopt-v1') {
    if (
      releaseBinding === null ||
      environment.SARA_DB_V1_ADOPT_AUTHORIZATION !==
        expectedAdoptAuthorization({ releaseBinding, target })
    ) {
      fail(
        'MUTATION_AUTHORIZATION_REQUIRED',
        'SARA_DB_V1_ADOPT_AUTHORIZATION must bind the exact target and adoption release'
      )
    }
    return
  }
  const variable = 'SARA_DB_V1_MUTATION_AUTHORIZATION'
  const expected =
    command === 'migrate'
      ? expectedMigrateAuthorization({ expectedHistory, manifest, releaseCommitSha, target })
      : `${command}:${EPOCH}:${binding}:${manifest.packageSha256}`
  if (environment[variable] !== expected) {
    fail('MUTATION_AUTHORIZATION_REQUIRED', `${variable} is absent or mismatched`)
  }
}

export const validateAdoptionState = ({ observed, target }) => {
  const states = new Set([
    'apply_candidate',
    'verification_candidate',
    'marker_present_requires_validation',
    'inconsistent',
  ])
  if (
    observed?.schema !== 'sara.schema-v1-adoption-state.v1' ||
    observed.database !== target.expectedDatabase ||
    String(observed.database_oid ?? '') !== target.expectedDatabaseOid ||
    String(observed.system_identifier ?? '') !== target.expectedSystemIdentifier ||
    observed.session_user !== target.expectedRole ||
    observed.current_user !== target.expectedRole ||
    !states.has(observed.state) ||
    observed.sentinels === null ||
    typeof observed.sentinels !== 'object'
  ) {
    fail(
      'INVALID_ADOPTION_STATE',
      'cutover state classifier output is invalid or target-mismatched'
    )
  }
  return observed.state
}

export const adoptionRoute = (state) => {
  if (state === 'apply_candidate') return 'apply-upgrade'
  if (state === 'verification_candidate') return 'finalizer-only'
  if (state === 'marker_present_requires_validation') return 'validate-only'
  if (state === 'inconsistent') {
    fail('INCONSISTENT_ADOPTION_STATE', 'cutover state is inconsistent and requires review')
  }
  fail('INVALID_ADOPTION_STATE', 'cutover state is not recognized')
}

export const resolveRepositoryReleaseCommit = ({
  requireClean = true,
  rootPath,
  run = execFileSync,
}) => {
  const options = Object.freeze({ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  let repositoryRoot
  let releaseCommitSha
  let worktreeStatus
  try {
    repositoryRoot = run('git', ['-C', rootPath, 'rev-parse', '--show-toplevel'], options).trim()
    releaseCommitSha = run(
      'git',
      ['-C', rootPath, 'rev-parse', '--verify', 'HEAD^{commit}'],
      options
    ).trim()
    worktreeStatus = requireClean
      ? run(
          'git',
          ['-C', rootPath, 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
          options
        )
      : ''
  } catch {
    fail('RELEASE_IDENTITY_REQUIRED', 'cannot derive the repository release identity')
  }
  if (
    realpathSync(repositoryRoot) !== realpathSync(rootPath) ||
    !GIT_COMMIT_SHA.test(releaseCommitSha)
  ) {
    fail(
      'RELEASE_IDENTITY_REQUIRED',
      'shared adoption requires the exact clean repository release commit'
    )
  }
  if (requireClean) {
    const statusEntries = worktreeStatus.split('\0').filter((entry) => entry.length > 0)
    const containsDisallowedChange = statusEntries.some((entry) => {
      if (!entry.startsWith('?? ')) return true
      return !RELEASE_METADATA_FILES.has(entry.slice(3))
    })
    if (containsDisallowedChange) {
      fail(
        'RELEASE_IDENTITY_REQUIRED',
        'shared adoption requires clean tracked release bytes and only known root release metadata'
      )
    }
  }
  return releaseCommitSha
}

export const schemaV1AdoptionReleaseBinding = ({ cutover, manifest, releaseCommitSha }) => {
  const upgrade = cutover?.manifest?.operational_files?.filter(
    (entry) => entry?.path === 'database/cutover/schema-v1/upgrade.sql'
  )
  if (
    !GIT_COMMIT_SHA.test(releaseCommitSha ?? '') ||
    !HEX_SHA256.test(manifest?.packageSha256 ?? '') ||
    !HEX_SHA256.test(cutover?.manifest?.sha256 ?? '') ||
    upgrade?.length !== 1 ||
    !HEX_SHA256.test(upgrade[0]?.sha256 ?? '')
  ) {
    fail('INVALID_ADOPTION_RELEASE', 'adoption release binding is incomplete or malformed')
  }
  return Object.freeze({
    baseline_package_sha256: manifest.packageSha256,
    cutover_manifest_sha256: cutover.manifest.sha256,
    cutover_upgrade_sha256: upgrade[0].sha256,
    producer_git_commit_sha: releaseCommitSha,
  })
}

const assertAdoptionReleaseBinding = (actual, expected, label) => {
  if (
    !hasExactKeys(actual, [
      'baseline_package_sha256',
      'cutover_manifest_sha256',
      'cutover_upgrade_sha256',
      'producer_git_commit_sha',
    ]) ||
    canonicalJson(actual) !== canonicalJson(expected)
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} release binding differs`)
  }
}

export const expectedAdoptAuthorization = ({ releaseBinding, target }) =>
  [
    'adopt-v1',
    EPOCH,
    target.host,
    target.port,
    target.expectedDatabase,
    target.expectedSystemIdentifier,
    target.expectedDatabaseOid,
    releaseBinding.producer_git_commit_sha,
    releaseBinding.baseline_package_sha256,
    releaseBinding.cutover_manifest_sha256,
    releaseBinding.cutover_upgrade_sha256,
  ].join(':')

export const expectedMigrateAuthorization = ({
  expectedHistory,
  manifest,
  releaseCommitSha,
  target,
}) => {
  if (
    !GIT_COMMIT_SHA.test(releaseCommitSha ?? '') ||
    !HEX_SHA256.test(manifest?.packageSha256 ?? '') ||
    !HEX_SHA256.test(expectedHistory?.migrationSetSha256 ?? '')
  ) {
    fail('INVALID_MIGRATION_RELEASE', 'migration release binding is incomplete or malformed')
  }
  return [
    'migrate',
    EPOCH,
    target.host,
    target.port,
    target.expectedDatabase,
    target.expectedSystemIdentifier,
    target.expectedDatabaseOid,
    releaseCommitSha,
    manifest.packageSha256,
    expectedHistory.migrationSetSha256,
  ].join(':')
}

export const buildAdoptionDataEvidenceDocument = ({ evidence, releaseBinding, target }) =>
  Object.freeze({
    evidence,
    release: Object.freeze({ ...releaseBinding }),
    schema: 'sara.schema-v1-bound-data-evidence.v1',
    target: Object.freeze({
      database: target.expectedDatabase,
      database_oid: target.expectedDatabaseOid,
      system_identifier: target.expectedSystemIdentifier,
    }),
  })

export const validateAdoptionDataEvidenceDocument = ({ document, releaseBinding, target }) => {
  if (
    !hasExactKeys(document, ['evidence', 'release', 'schema', 'target']) ||
    document.schema !== 'sara.schema-v1-bound-data-evidence.v1' ||
    !hasExactKeys(document.target, ['database', 'database_oid', 'system_identifier']) ||
    document.target.database !== target.expectedDatabase ||
    String(document.target.database_oid ?? '') !== target.expectedDatabaseOid ||
    String(document.target.system_identifier ?? '') !== target.expectedSystemIdentifier
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'retained data evidence target binding differs')
  }
  assertAdoptionReleaseBinding(document.release, releaseBinding, 'retained data evidence')
  return document.evidence
}

const parseTimestamp = (value, label) => {
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds)) fail('INVALID_ADOPTION_EVIDENCE', `${label} is invalid`)
  return milliseconds
}

const FILE_METADATA_KEYS = Object.freeze([
  'ctimeMs',
  'device',
  'gid',
  'inode',
  'isFile',
  'isSymbolicLink',
  'mode',
  'mtimeMs',
  'nlink',
  'size',
  'uid',
])

const fileMetadataSnapshot = (stat) =>
  Object.freeze({
    ctimeMs: stat.ctimeMs,
    device: String(stat.dev),
    gid: stat.gid,
    inode: String(stat.ino),
    isFile: stat.isFile(),
    isSymbolicLink: stat.isSymbolicLink(),
    mode: stat.mode & 0o777,
    mtimeMs: stat.mtimeMs,
    nlink: stat.nlink,
    size: stat.size,
    uid: stat.uid,
  })

const assertFileMetadataSnapshot = (metadata, label) => {
  if (
    !hasExactKeys(metadata, FILE_METADATA_KEYS) ||
    !Object.isFrozen(metadata) ||
    typeof metadata.isFile !== 'boolean' ||
    typeof metadata.isSymbolicLink !== 'boolean' ||
    !/^[0-9]+$/u.test(metadata.device) ||
    !/^[0-9]+$/u.test(metadata.inode) ||
    !Number.isFinite(metadata.ctimeMs) ||
    !Number.isFinite(metadata.mtimeMs) ||
    ![metadata.gid, metadata.mode, metadata.nlink, metadata.size, metadata.uid].every(
      Number.isSafeInteger
    )
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} metadata snapshot is not immutable and exact`)
  }
}

const validateOwnerOnlyFileMetadata = ({ expectedBytes, label, maximumBytes, metadata }) => {
  assertFileMetadataSnapshot(metadata, label)
  const expectedSize = expectedBytes === undefined ? `1..${maximumBytes}` : expectedBytes
  const sizeMatches =
    expectedBytes === undefined
      ? metadata.size > 0 && metadata.size <= maximumBytes
      : metadata.size === expectedBytes
  const fields = [
    ['symbolic link', false, metadata.isSymbolicLink, metadata.isSymbolicLink === false],
    ['regular file', true, metadata.isFile, metadata.isFile === true],
    ['owner uid', 0, metadata.uid, metadata.uid === 0],
    ['owner gid', 0, metadata.gid, metadata.gid === 0],
    ['link count', 1, metadata.nlink, metadata.nlink === 1],
    [
      'mode',
      '0400 or 0600',
      metadata.mode.toString(8).padStart(4, '0'),
      [0o400, 0o600].includes(metadata.mode),
    ],
    ['size', expectedSize, metadata.size, sizeMatches],
  ]
  for (const [field, expected, actual, matches] of fields) {
    if (!matches) {
      fail(
        'INVALID_ADOPTION_EVIDENCE',
        `${label} ${field} differs (expected ${expected}, actual ${actual})`
      )
    }
  }
}

const assertStableFileIdentity = ({ after, before, label, pathMetadata }) => {
  for (const [phase, metadata] of [
    ['opened', before],
    ['completed', after],
  ]) {
    validateOwnerOnlyFileMetadata({
      expectedBytes: pathMetadata.size,
      label: `${label} ${phase} descriptor`,
      metadata,
    })
  }
  for (const field of ['device', 'inode', 'size', 'mtimeMs', 'ctimeMs']) {
    if (pathMetadata[field] !== before[field] || before[field] !== after[field]) {
      fail('INVALID_ADOPTION_EVIDENCE', `${label} ${field} changed while the artifact was read`)
    }
  }
}

const readDescriptorSha256 = (path, descriptor) =>
  new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path, { autoClose: false, fd: descriptor })
    stream.on('error', rejectPromise)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolvePromise(hash.digest('hex')))
  })

const observeProtectedArtifact = async ({
  expectedBytes,
  includeContent,
  label,
  maximumBytes = 64 * 1024 * 1024,
  path,
}) => {
  if (!isAbsolute(path)) fail('INVALID_ADOPTION_EVIDENCE', `${label} path must be absolute`)
  const canonicalPath = realpathSync(path)
  const pathMetadata = fileMetadataSnapshot(lstatSync(path))
  if (canonicalPath !== path) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} path must be its canonical realpath`)
  }
  validateOwnerOnlyFileMetadata({ expectedBytes, label, maximumBytes, metadata: pathMetadata })

  let descriptor
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC)
    const descriptorBefore = fileMetadataSnapshot(fstatSync(descriptor))
    const bytes = includeContent ? readFileSync(descriptor) : null
    const contentSha256 = includeContent
      ? sha256(bytes)
      : await readDescriptorSha256(path, descriptor)
    const descriptorAfter = fileMetadataSnapshot(fstatSync(descriptor))
    const observation = Object.freeze({
      canonicalPath,
      contentBase64: includeContent ? bytes.toString('base64') : null,
      contentSha256,
      descriptorAfter,
      descriptorBefore,
      path,
      pathMetadata,
    })
    assertStableFileIdentity({
      after: descriptorAfter,
      before: descriptorBefore,
      label,
      pathMetadata,
    })
    return observation
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

const validateProtectedArtifactObservation = ({
  expectedBytes,
  includeContent,
  label,
  maximumBytes = 64 * 1024 * 1024,
  observation,
  path,
}) => {
  if (
    !hasExactKeys(observation, [
      'canonicalPath',
      'contentBase64',
      'contentSha256',
      'descriptorAfter',
      'descriptorBefore',
      'path',
      'pathMetadata',
    ]) ||
    !Object.isFrozen(observation)
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} observation snapshot is not immutable and exact`)
  }
  if (!isAbsolute(path) || observation.path !== path || observation.canonicalPath !== path) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} path must be its canonical absolute realpath`)
  }
  validateOwnerOnlyFileMetadata({
    expectedBytes,
    label,
    maximumBytes,
    metadata: observation.pathMetadata,
  })
  assertStableFileIdentity({
    after: observation.descriptorAfter,
    before: observation.descriptorBefore,
    label,
    pathMetadata: observation.pathMetadata,
  })
  if (!HEX_SHA256.test(observation.contentSha256)) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} observed digest is malformed`)
  }
  if (!includeContent) {
    if (observation.contentBase64 !== null) {
      fail('INVALID_ADOPTION_EVIDENCE', `${label} observation unexpectedly contains content`)
    }
    return Object.freeze({ path, sha256: observation.contentSha256 })
  }
  if (typeof observation.contentBase64 !== 'string') {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} observed content is absent`)
  }
  const bytes = Buffer.from(observation.contentBase64, 'base64')
  if (
    bytes.toString('base64') !== observation.contentBase64 ||
    bytes.length !== observation.pathMetadata.size ||
    sha256(bytes) !== observation.contentSha256
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} observed content differs from its metadata`)
  }
  return Object.freeze({ bytes, path, sha256: observation.contentSha256 })
}

const readProtectedFile = (path, label, maximumBytes = 64 * 1024 * 1024) => {
  if (!isAbsolute(path)) fail('INVALID_ADOPTION_EVIDENCE', `${label} path must be absolute`)
  const canonicalPath = realpathSync(path)
  if (canonicalPath !== path) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} path must be its canonical realpath`)
  }
  let descriptor
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC)
    const before = fstatSync(descriptor)
    if (
      !before.isFile() ||
      before.uid !== 0 ||
      before.nlink !== 1 ||
      ![0o400, 0o600].includes(before.mode & 0o777) ||
      before.size <= 0 ||
      before.size > maximumBytes
    ) {
      fail(
        'INVALID_ADOPTION_EVIDENCE',
        `${label} must be a root-owned owner-only single-link regular file`
      )
    }
    const bytes = readFileSync(descriptor)
    const after = fstatSync(descriptor)
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      fail('INVALID_ADOPTION_EVIDENCE', `${label} changed while it was read`)
    }
    return Object.freeze({ bytes, path, sha256: sha256(bytes) })
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

const parseProtectedJson = (artifact, label) => {
  try {
    return JSON.parse(artifact.bytes.toString('utf8'))
  } catch {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} is not valid JSON`)
  }
}

const validateArtifactDigest = ({ expectedBytes, expectedSha256, label, observation, path }) => {
  const artifact = validateProtectedArtifactObservation({
    expectedBytes,
    includeContent: false,
    label: `${label} artifact`,
    observation,
    path,
  })
  if (artifact.sha256 !== expectedSha256) {
    fail(
      'INVALID_ADOPTION_EVIDENCE',
      `${label} artifact digest differs (expected ${expectedSha256}, actual ${artifact.sha256})`
    )
  }
}

const validateSelfDigest = (document, label) => {
  if (!HEX_SHA256.test(document?.sha256 ?? '')) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} self-digest is malformed`)
  }
  const { sha256: claimed, ...unsigned } = document
  if (sha256(canonicalJson(unsigned)) !== claimed) {
    fail('INVALID_ADOPTION_EVIDENCE', `${label} self-digest differs`)
  }
}

export const validateWriterPauseEvidence = ({
  document,
  now = new Date(),
  releaseBinding,
  target,
}) => {
  validateSelfDigest(document, 'writer-pause evidence')
  if (
    !hasExactKeys(document, [
      'all_writers_paused',
      'captured_at',
      'controller_attestation',
      'expires_at',
      'observations',
      'release',
      'schema',
      'sha256',
      'target',
    ]) ||
    document.schema !== 'sara.schema-v1-writer-pause-evidence.v1' ||
    document.all_writers_paused !== true ||
    !hasExactKeys(document.target, [
      'database',
      'database_oid',
      'host',
      'port',
      'system_identifier',
    ]) ||
    document.target?.host !== target.host ||
    String(document.target?.port ?? '') !== target.port ||
    document.target?.database !== target.expectedDatabase ||
    String(document.target?.database_oid ?? '') !== target.expectedDatabaseOid ||
    String(document.target?.system_identifier ?? '') !== target.expectedSystemIdentifier ||
    releaseBinding === null ||
    releaseBinding === undefined ||
    !Array.isArray(document.observations) ||
    document.observations.length !== SHARED_ADOPTION_WRITERS.length
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'writer-pause evidence target or result differs')
  }
  assertAdoptionReleaseBinding(document.release, releaseBinding, 'writer-pause evidence')
  const capturedAt = parseTimestamp(document.captured_at, 'writer-pause captured_at')
  const expiresAt = parseTimestamp(document.expires_at, 'writer-pause expires_at')
  const controller = document.controller_attestation
  validateSelfDigest(controller, 'runtime-controller attestation')
  if (
    !hasExactKeys(controller, [
      'attested_at',
      'authority',
      'continuous_fence',
      'deployment_lock',
      'fence_engaged_at',
      'fence_expires_at',
      'inventory_sha256',
      'operation',
      'reconnect_blocked',
      'release',
      'schema',
      'sha256',
      'target',
      'transaction_id',
    ]) ||
    controller.schema !== 'sara.schema-v1-runtime-controller-pause.v1' ||
    controller.authority !== 'governed-runtime-controller' ||
    controller.operation !== 'pause-schema-v1-writers-and-ingress' ||
    controller.continuous_fence !== true ||
    controller.reconnect_blocked !== true ||
    !hasExactKeys(controller.deployment_lock, [
      'device',
      'holder_kind',
      'holder_pid',
      'holder_start_time_ticks',
      'inode',
      'path',
      'schema',
    ]) ||
    controller.deployment_lock.schema !== 'sara.schema-v1-deployment-lock.v1' ||
    controller.deployment_lock.holder_kind !== 'schema-v1-runtime-controller' ||
    controller.deployment_lock.path !== '/run/sara-deploy/global.lock' ||
    !POSITIVE_INTEGER.test(controller.deployment_lock.device ?? '') ||
    !POSITIVE_INTEGER.test(controller.deployment_lock.holder_pid ?? '') ||
    !POSITIVE_INTEGER.test(controller.deployment_lock.holder_start_time_ticks ?? '') ||
    !POSITIVE_INTEGER.test(controller.deployment_lock.inode ?? '') ||
    controller.inventory_sha256 !== SHARED_ADOPTION_WRITER_INVENTORY_SHA256 ||
    !HEX_SHA256.test(controller.transaction_id ?? '') ||
    !hasExactKeys(controller.target, [
      'database',
      'database_oid',
      'host',
      'port',
      'system_identifier',
    ]) ||
    controller.target?.host !== target.host ||
    String(controller.target?.port ?? '') !== target.port ||
    controller.target?.database !== target.expectedDatabase ||
    String(controller.target?.database_oid ?? '') !== target.expectedDatabaseOid ||
    String(controller.target?.system_identifier ?? '') !== target.expectedSystemIdentifier ||
    controller.attested_at !== document.captured_at ||
    controller.fence_expires_at !== document.expires_at
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'runtime-controller attestation differs')
  }
  assertAdoptionReleaseBinding(controller.release, releaseBinding, 'runtime-controller attestation')
  const fenceEngagedAt = parseTimestamp(
    controller.fence_engaged_at,
    'runtime-controller fence_engaged_at'
  )
  const attestedAt = parseTimestamp(controller.attested_at, 'runtime-controller attested_at')
  const fenceExpiresAt = parseTimestamp(
    controller.fence_expires_at,
    'runtime-controller fence_expires_at'
  )
  const nowMs = now.getTime()
  if (
    fenceEngagedAt > attestedAt ||
    attestedAt !== capturedAt ||
    fenceExpiresAt !== expiresAt ||
    capturedAt > nowMs ||
    nowMs > expiresAt ||
    expiresAt - fenceEngagedAt > 24 * 60 * 60 * 1000
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'writer-pause evidence is stale or has an unsafe lifetime')
  }
  const writers = new Set()
  for (const observation of document.observations) {
    const observedAt = parseTimestamp(observation?.observed_at, 'writer observation')
    if (
      !hasExactKeys(observation, [
        'controller_transaction_id',
        'observed_at',
        'reconnect_blocked',
        'source',
        'state',
        'writer',
      ]) ||
      typeof observation?.writer !== 'string' ||
      observation.writer.length === 0 ||
      writers.has(observation.writer) ||
      observation.state !== 'paused' ||
      observation.source !== 'governed-runtime-controller' ||
      observation.controller_transaction_id !== controller.transaction_id ||
      observation.reconnect_blocked !== true ||
      observedAt < fenceEngagedAt ||
      observedAt > capturedAt
    ) {
      fail('INVALID_ADOPTION_EVIDENCE', 'writer-pause observation is incomplete or duplicated')
    }
    writers.add(observation.writer)
  }
  if (
    SHARED_ADOPTION_WRITERS.some((writer) => !writers.has(writer)) ||
    [...writers].some((writer) => !SHARED_ADOPTION_WRITERS.includes(writer))
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'writer-pause evidence inventory differs')
  }
  return Object.freeze({
    capturedAt,
    deploymentLock: Object.freeze({ ...controller.deployment_lock }),
    expiresAt,
    fenceEngagedAt,
    transactionId: controller.transaction_id,
    writers: Object.freeze([...writers]),
  })
}

const validateBackupEvidenceEnvelope = ({
  approvalToken,
  document,
  manifest,
  now = new Date(),
  releaseBinding,
  target,
}) => {
  validateSelfDigest(document, 'backup evidence')
  if (releaseBinding === null || releaseBinding === undefined) {
    fail('INVALID_ADOPTION_EVIDENCE', 'backup evidence release binding is absent')
  }
  if (
    !['sara.db-forward-shared-backup-evidence.v2', 'sara.db-backup-evidence.schema-v1.v1'].includes(
      document.schema
    ) ||
    document.target?.host !== target.host ||
    String(document.target?.port ?? '') !== target.port ||
    document.target?.database_name !== target.expectedDatabase ||
    String(document.target?.database_oid ?? '') !== target.expectedDatabaseOid ||
    String(document.target?.system_identifier ?? '') !== target.expectedSystemIdentifier ||
    !ADOPTION_BACKUP_SOURCE_ROLES.has(document.target?.role_name ?? '') ||
    document.approval_token_sha256 !== sha256(approvalToken) ||
    document.producer_git_commit_sha !== releaseBinding.producer_git_commit_sha ||
    document.baseline_package_sha256 !== releaseBinding.baseline_package_sha256 ||
    document.cutover_manifest_sha256 !== releaseBinding.cutover_manifest_sha256 ||
    document.cutover_upgrade_sha256 !== releaseBinding.cutover_upgrade_sha256 ||
    !String(document.toolchain?.image_digest ?? '').endsWith(`@${manifest.postgresImage.digest}`)
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'backup evidence target, authority, or toolchain differs')
  }
  const capturedAt = parseTimestamp(document.captured_at, 'backup captured_at')
  if (capturedAt > now.getTime() || now.getTime() - capturedAt > 24 * 60 * 60 * 1000) {
    fail('INVALID_ADOPTION_EVIDENCE', 'backup evidence is not fresh')
  }
  if (
    !isAbsolute(document.backup?.artifact_path ?? '') ||
    !Number.isSafeInteger(document.backup?.bytes) ||
    document.backup.bytes <= 0 ||
    !HEX_SHA256.test(document.backup?.sha256 ?? '')
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'backup artifact binding is malformed')
  }
  const snapshotStartedAt = parseTimestamp(
    document.backup.snapshot_started_at,
    'backup snapshot_started_at'
  )
  const snapshotCompletedAt = parseTimestamp(
    document.backup.snapshot_completed_at,
    'backup snapshot_completed_at'
  )
  if (
    snapshotStartedAt > snapshotCompletedAt ||
    snapshotCompletedAt > capturedAt ||
    snapshotCompletedAt - snapshotStartedAt > 24 * 60 * 60 * 1000
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'backup snapshot interval is invalid')
  }
  if (!isAbsolute(document.restore_proof?.report_path ?? '')) {
    fail('INVALID_ADOPTION_EVIDENCE', 'restore proof path must be absolute')
  }
  return Object.freeze({ capturedAt, snapshotCompletedAt, snapshotStartedAt })
}

const validateBackupEvidenceDocumentWithSnapshot = ({
  approvalToken,
  document,
  manifest,
  now = new Date(),
  observation,
  releaseBinding,
  target,
}) => {
  const { capturedAt, snapshotCompletedAt, snapshotStartedAt } = validateBackupEvidenceEnvelope({
    approvalToken,
    document,
    manifest,
    now,
    releaseBinding,
    target,
  })
  if (
    !hasExactKeys(observation, ['backupArtifact', 'restoreProof']) ||
    !Object.isFrozen(observation)
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'backup observation snapshot is not immutable and exact')
  }
  validateArtifactDigest({
    expectedBytes: document.backup.bytes,
    expectedSha256: document.backup.sha256,
    label: 'backup',
    observation: observation.backupArtifact,
    path: document.backup.artifact_path,
  })
  const restoreArtifact = validateProtectedArtifactObservation({
    includeContent: true,
    label: 'restore proof',
    observation: observation.restoreProof,
    path: document.restore_proof.report_path,
  })
  if (restoreArtifact.sha256 !== document.restore_proof?.report_sha256) {
    fail('INVALID_ADOPTION_EVIDENCE', 'restore proof file digest differs')
  }
  const restore = parseProtectedJson(restoreArtifact, 'restore proof')
  validateSelfDigest(restore, 'restore proof')
  if (
    !['sara.db-restore-proof.v2', 'sara.db-restore-proof.schema-v1.v1'].includes(restore.schema) ||
    restore.passed !== true ||
    restore.sha256 !== document.restore_proof?.content_sha256 ||
    restore.artifact?.sha256 !== document.backup.sha256 ||
    restore.bindings?.producer_git_commit_sha !== releaseBinding.producer_git_commit_sha ||
    restore.bindings?.baseline_package_sha256 !== releaseBinding.baseline_package_sha256 ||
    restore.bindings?.cutover_manifest_sha256 !== releaseBinding.cutover_manifest_sha256 ||
    restore.bindings?.cutover_upgrade_sha256 !== releaseBinding.cutover_upgrade_sha256 ||
    String(restore.source?.system_identifier ?? '') !== target.expectedSystemIdentifier ||
    String(restore.source?.database_oid ?? '') !== target.expectedDatabaseOid ||
    restore.source?.database_name !== target.expectedDatabase ||
    String(restore.restored?.system_identifier ?? '') === target.expectedSystemIdentifier ||
    restore.restored?.database_name === target.expectedDatabase
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'independent restore proof does not bind the target backup')
  }
  return Object.freeze({
    capturedAt,
    evidenceSha256: document.sha256,
    snapshotCompletedAt,
    snapshotStartedAt,
  })
}

export const validateBackupEvidenceDocument = async ({
  approvalToken,
  document,
  manifest,
  now = new Date(),
  releaseBinding,
  target,
}) => {
  validateBackupEvidenceEnvelope({
    approvalToken,
    document,
    manifest,
    now,
    releaseBinding,
    target,
  })
  const observation = Object.freeze({
    backupArtifact: await observeProtectedArtifact({
      expectedBytes: document.backup.bytes,
      includeContent: false,
      label: 'backup artifact',
      path: document.backup.artifact_path,
    }),
    restoreProof: await observeProtectedArtifact({
      includeContent: true,
      label: 'restore proof',
      path: document.restore_proof.report_path,
    }),
  })
  return validateBackupEvidenceDocumentWithSnapshot({
    approvalToken,
    document,
    manifest,
    now,
    observation,
    releaseBinding,
    target,
  })
}

// Test-only seam. The validation boundary forbids every importer except the colocated db-v1 test.
export const __testOnlyValidateBackupEvidenceDocumentWithSnapshot = async (input) =>
  validateBackupEvidenceDocumentWithSnapshot(input)

export const validateSharedMigrationProofBundle = ({
  artifacts,
  currentHistory,
  expectedHistory,
  identity,
  manifest,
  mutationAuthorization,
  now = new Date(),
  releaseBinding,
  releaseCommitSha,
  target,
}) => {
  if (
    !hasExactKeys(artifacts, ['backup', 'backupEvidence', 'restoreManifest', 'restoreProof']) ||
    !hasExactKeys(artifacts.backup, ['sha256', 'size']) ||
    !hasExactKeys(artifacts.backupEvidence, ['bytes', 'document', 'sha256', 'size']) ||
    !hasExactKeys(artifacts.restoreProof, ['bytes', 'document', 'sha256', 'size']) ||
    !hasExactKeys(artifacts.restoreManifest, ['bytes', 'document', 'sha256', 'size'])
  ) {
    fail('INVALID_MIGRATION_PROOF', 'shared migration artifacts have an invalid exact contract')
  }
  const backup = artifacts.backupEvidence.document
  validateSelfDigest(backup, 'shared migration backup evidence')
  const expectedAuthorization = expectedMigrateAuthorization({
    expectedHistory,
    manifest,
    releaseCommitSha,
    target,
  })
  if (
    mutationAuthorization !== expectedAuthorization ||
    target.expectedRole !== 'sara_migration_executor' ||
    identity.serverAddress !== target.expectedServerAddress
  ) {
    fail('INVALID_MIGRATION_PROOF', 'shared migration authorization token differs')
  }
  const nowMs = now.getTime()
  const backupFileBytes = Buffer.from(`${JSON.stringify(backup, null, 2)}\n`, 'utf8')
  if (
    !Buffer.isBuffer(artifacts.backupEvidence.bytes) ||
    !artifacts.backupEvidence.bytes.equals(backupFileBytes) ||
    artifacts.backupEvidence.size !== backupFileBytes.length ||
    artifacts.backupEvidence.sha256 !== sha256(backupFileBytes) ||
    backup.flyway_history_sha256 !== currentHistory.flywayHistorySha256
  ) {
    fail('INVALID_MIGRATION_PROOF', 'backup proof or current Flyway history binding differs')
  }
  if (
    backup.schema !== 'sara.db-backup-evidence.schema-v1.v1' ||
    backup.schema_epoch !== EPOCH ||
    backup.approval_token_sha256 !== sha256(expectedAuthorization) ||
    backup.producer_git_commit_sha !== releaseBinding.producer_git_commit_sha ||
    backup.baseline_package_sha256 !== releaseBinding.baseline_package_sha256 ||
    backup.cutover_manifest_sha256 !== releaseBinding.cutover_manifest_sha256 ||
    backup.cutover_upgrade_sha256 !== releaseBinding.cutover_upgrade_sha256 ||
    backup.flyway_history_sha256 !== currentHistory.flywayHistorySha256 ||
    backup.target?.host !== target.host ||
    String(backup.target?.port ?? '') !== target.port ||
    backup.target?.database_name !== target.expectedDatabase ||
    String(backup.target?.database_oid ?? '') !== target.expectedDatabaseOid ||
    String(backup.target?.system_identifier ?? '') !== target.expectedSystemIdentifier ||
    !ADOPTION_BACKUP_SOURCE_ROLES.has(backup.target?.role_name ?? '') ||
    !String(backup.toolchain?.image_digest ?? '').endsWith(`@${manifest.postgresImage.digest}`) ||
    !isAbsolute(backup.backup?.artifact_path ?? '') ||
    !Number.isSafeInteger(backup.backup?.bytes) ||
    backup.backup.bytes < 1 ||
    !HEX_SHA256.test(backup.backup?.sha256 ?? '') ||
    !isAbsolute(backup.restore_proof?.report_path ?? '') ||
    !HEX_SHA256.test(backup.restore_proof?.report_sha256 ?? '') ||
    !HEX_SHA256.test(backup.restore_proof?.content_sha256 ?? '') ||
    !isAbsolute(backup.restore_proof?.restore_manifest_path ?? '') ||
    !HEX_SHA256.test(backup.restore_proof?.restore_manifest_sha256 ?? '') ||
    !Number.isSafeInteger(backup.restore_proof?.restore_manifest_bytes) ||
    backup.restore_proof.restore_manifest_bytes < 1 ||
    artifacts.backup.size !== backup.backup.bytes ||
    artifacts.backup.sha256 !== backup.backup.sha256 ||
    !Buffer.isBuffer(artifacts.restoreProof.bytes) ||
    artifacts.restoreProof.size !== artifacts.restoreProof.bytes.length ||
    artifacts.restoreProof.sha256 !== sha256(artifacts.restoreProof.bytes) ||
    artifacts.restoreProof.sha256 !== backup.restore_proof.report_sha256 ||
    !Buffer.isBuffer(artifacts.restoreManifest.bytes) ||
    artifacts.restoreManifest.size !== artifacts.restoreManifest.bytes.length ||
    artifacts.restoreManifest.sha256 !== sha256(artifacts.restoreManifest.bytes) ||
    artifacts.restoreManifest.sha256 !== backup.restore_proof.restore_manifest_sha256 ||
    artifacts.restoreManifest.size !== backup.restore_proof.restore_manifest_bytes
  ) {
    fail('INVALID_MIGRATION_PROOF', 'registered Schema V1 backup evidence binding differs')
  }
  const capturedAt = parseTimestamp(backup.captured_at, 'migration backup captured_at')
  const snapshotStartedAt = parseTimestamp(
    backup.backup.snapshot_started_at,
    'migration backup snapshot_started_at'
  )
  const snapshotCompletedAt = parseTimestamp(
    backup.backup.snapshot_completed_at,
    'migration backup snapshot_completed_at'
  )
  if (
    snapshotStartedAt > snapshotCompletedAt ||
    snapshotCompletedAt > capturedAt ||
    capturedAt > nowMs ||
    nowMs - capturedAt > 24 * 60 * 60 * 1000
  ) {
    fail('INVALID_MIGRATION_PROOF', 'registered Schema V1 backup evidence is stale or reordered')
  }
  const restore = artifacts.restoreProof.document
  validateSelfDigest(restore, 'shared migration restore proof')
  if (
    restore.schema !== 'sara.db-restore-proof.schema-v1.v1' ||
    restore.passed !== true ||
    !Array.isArray(restore.failed_gates) ||
    restore.failed_gates.length !== 0 ||
    !Array.isArray(restore.gates) ||
    restore.gates.some((gate) => gate?.passed !== true) ||
    restore.sha256 !== backup.restore_proof.content_sha256 ||
    restore.artifact?.sha256 !== backup.backup.sha256 ||
    restore.artifact?.bytes !== backup.backup.bytes ||
    restore.artifact?.restore_manifest_sha256 !== artifacts.restoreManifest.sha256 ||
    restore.artifact?.restore_manifest_bytes !== artifacts.restoreManifest.size ||
    restore.source?.database_name !== target.expectedDatabase ||
    String(restore.source?.database_oid ?? '') !== target.expectedDatabaseOid ||
    String(restore.source?.system_identifier ?? '') !== target.expectedSystemIdentifier ||
    restore.restored?.database_name === target.expectedDatabase ||
    String(restore.restored?.system_identifier ?? '') === target.expectedSystemIdentifier ||
    restore.bindings?.schema_epoch !== EPOCH ||
    restore.bindings?.producer_git_commit_sha !== releaseBinding.producer_git_commit_sha ||
    restore.bindings?.baseline_package_sha256 !== releaseBinding.baseline_package_sha256 ||
    restore.bindings?.cutover_manifest_sha256 !== releaseBinding.cutover_manifest_sha256 ||
    restore.bindings?.cutover_upgrade_sha256 !== releaseBinding.cutover_upgrade_sha256 ||
    restore.bindings?.flyway_history_sha256 !== currentHistory.flywayHistorySha256
  ) {
    fail('INVALID_MIGRATION_PROOF', 'independent restore proof binding differs')
  }
  const restoreGeneratedAt = parseTimestamp(restore.generated_at, 'migration restore generated_at')
  if (restoreGeneratedAt > capturedAt || nowMs - restoreGeneratedAt > 24 * 60 * 60 * 1000) {
    fail('INVALID_MIGRATION_PROOF', 'independent restore proof is stale or reordered')
  }
  const restoreManifest = artifacts.restoreManifest.document
  validateSelfDigest(restoreManifest, 'shared migration restore manifest')
  if (
    !hasExactKeys(restoreManifest, [
      'artifact',
      'bindings',
      'database_restore_state',
      'database_restore_state_sha256',
      'image_digest',
      'producer',
      'restore_metadata',
      'restore_metadata_sha256',
      'schema',
      'sha256',
      'source',
      'source_catalog',
      'source_catalog_sha256',
      'source_snapshot',
    ]) ||
    restoreManifest.schema !== 'sara.db-restore-manifest.v1' ||
    restoreManifest.artifact?.sha256 !== backup.backup.sha256 ||
    restoreManifest.artifact?.bytes !== backup.backup.bytes ||
    restoreManifest.image_digest !== backup.toolchain.image_digest ||
    restoreManifest.source?.database_name !== target.expectedDatabase ||
    String(restoreManifest.source?.database_oid ?? '') !== target.expectedDatabaseOid ||
    String(restoreManifest.source?.system_identifier ?? '') !== target.expectedSystemIdentifier ||
    restoreManifest.bindings?.schema_epoch !== EPOCH ||
    restoreManifest.bindings?.producer_git_commit_sha !== releaseBinding.producer_git_commit_sha ||
    restoreManifest.bindings?.baseline_package_sha256 !== releaseBinding.baseline_package_sha256 ||
    restoreManifest.bindings?.cutover_manifest_sha256 !== releaseBinding.cutover_manifest_sha256 ||
    restoreManifest.bindings?.cutover_upgrade_sha256 !== releaseBinding.cutover_upgrade_sha256 ||
    restoreManifest.bindings?.flyway_history_sha256 !== currentHistory.flywayHistorySha256 ||
    restoreManifest.database_restore_state_sha256 !==
      sha256(canonicalJson(restoreManifest.database_restore_state)) ||
    restoreManifest.restore_metadata_sha256 !==
      sha256(canonicalJson(restoreManifest.restore_metadata)) ||
    restoreManifest.source_catalog_sha256 !== sha256(canonicalJson(restoreManifest.source_catalog))
  ) {
    fail('INVALID_MIGRATION_PROOF', 'restore metadata manifest binding differs')
  }
  return Object.freeze({
    backupEvidenceSha256: backup.sha256,
    mutationAuthorizationSha256: sha256(mutationAuthorization),
    preMigrationFlywayHistorySha256: currentHistory.flywayHistorySha256,
    preMigrationRowCount: currentHistory.rows.length,
  })
}

export const loadSharedAdoptionEvidence = async ({
  environment,
  manifest,
  now,
  releaseBinding,
  target,
}) => {
  const backupPath = required(environment, 'SARA_DB_V1_BACKUP_EVIDENCE_PATH')
  const writerPausePath = required(environment, 'SARA_DB_V1_WRITER_PAUSE_EVIDENCE_PATH')
  const expectedBackupFileSha256 = required(environment, 'SARA_DB_V1_BACKUP_EVIDENCE_FILE_SHA256')
  const expectedWriterPauseFileSha256 = required(
    environment,
    'SARA_DB_V1_WRITER_PAUSE_EVIDENCE_FILE_SHA256'
  )
  if (
    !HEX_SHA256.test(expectedBackupFileSha256) ||
    !HEX_SHA256.test(expectedWriterPauseFileSha256)
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'evidence file SHA-256 bindings are malformed')
  }
  const backupArtifact = readProtectedFile(backupPath, 'backup evidence')
  const writerPauseArtifact = readProtectedFile(writerPausePath, 'writer-pause evidence')
  if (
    backupArtifact.sha256 !== expectedBackupFileSha256 ||
    writerPauseArtifact.sha256 !== expectedWriterPauseFileSha256
  ) {
    fail('INVALID_ADOPTION_EVIDENCE', 'evidence file digest binding differs')
  }
  const backup = parseProtectedJson(backupArtifact, 'backup evidence')
  const writerPause = parseProtectedJson(writerPauseArtifact, 'writer-pause evidence')
  const backupResult = await validateBackupEvidenceDocument({
    approvalToken: environment.SARA_DB_V1_ADOPT_AUTHORIZATION,
    document: backup,
    manifest,
    now,
    releaseBinding,
    target,
  })
  const writerPauseResult = validateWriterPauseEvidence({
    document: writerPause,
    now,
    releaseBinding,
    target,
  })
  if (
    writerPauseResult.fenceEngagedAt > backupResult.snapshotStartedAt ||
    writerPauseResult.capturedAt > backupResult.snapshotStartedAt
  ) {
    fail(
      'INVALID_ADOPTION_EVIDENCE',
      'writer and ingress pause was not attested before the backup snapshot began'
    )
  }
  return Object.freeze({ backup: backupResult, writerPause: writerPauseResult })
}

const expectedEpochColumns = Object.freeze([
  ['epoch', 'text', false],
  ['baseline_package_sha256', 'text', false],
  ['origin', 'text', false],
  ['registered_at', 'timestamp with time zone', false],
  ['registered_by', 'name', false],
])

export const validateEpochState = ({
  allowPendingHistory = false,
  historySha256 = null,
  manifest,
  state,
}) => {
  if (state === null) return null
  if (state.owner !== 'sara_migration_admin' || state.relationKind !== 'r') {
    fail('INVALID_EPOCH_TABLE', 'epoch relation owner or kind is invalid')
  }
  if (!Array.isArray(state.columns) || state.columns.length !== expectedEpochColumns.length) {
    fail('INVALID_EPOCH_TABLE', 'epoch table columns differ from the frozen interface')
  }
  state.columns.forEach((column, index) => {
    const expected = expectedEpochColumns[index]
    if (
      column.name !== expected[0] ||
      column.type !== expected[1] ||
      Boolean(column.nullable) !== expected[2]
    ) {
      fail('INVALID_EPOCH_TABLE', `epoch column ${index + 1} differs from the frozen interface`)
    }
  })
  if (
    state.columns[0].default !== null ||
    state.columns[1].default !== null ||
    state.columns[2].default !== null ||
    !/^clock_timestamp\(\)$/u.test(state.columns[3].default ?? '') ||
    !/^CURRENT_USER$/iu.test(state.columns[4].default ?? '')
  ) {
    fail('INVALID_EPOCH_TABLE', 'epoch column defaults differ from the frozen interface')
  }
  if (!Array.isArray(state.forbiddenPrivileges) || state.forbiddenPrivileges.length !== 0) {
    fail('INVALID_EPOCH_TABLE', 'a runtime or public role can access the epoch table')
  }
  if (
    state.statusFunction?.owner !== 'sara_migration_admin' ||
    state.statusFunction?.securityDefiner !== true ||
    state.statusFunction?.volatility !== 's' ||
    state.statusFunction?.result !==
      'TABLE(schema_epoch text, baseline_package_sha256 text, flyway_history_sha256 text)' ||
    canonicalJson(state.statusFunction?.configuration ?? []) !==
      canonicalJson(['search_path=pg_catalog']) ||
    !Array.isArray(state.statusForbiddenPrivileges) ||
    state.statusForbiddenPrivileges.length !== 0 ||
    !Array.isArray(state.statusExecuteRoles) ||
    canonicalJson([...state.statusExecuteRoles].sort()) !==
      canonicalJson(['sara_app', 'sara_migration_admin', 'sara_migration_executor'])
  ) {
    fail('INVALID_STATUS_FUNCTION', 'Schema V1 status function contract or grants differ')
  }
  if (
    !state.hasEpochPrimaryKey ||
    !state.hasEpochCheck ||
    !state.hasShaCheck ||
    !state.hasOriginCheck
  ) {
    fail('INVALID_EPOCH_TABLE', 'epoch constraints differ from the frozen interface')
  }
  if (!Array.isArray(state.rows) || state.rows.length !== 1) {
    fail('INVALID_EPOCH_REGISTRATION', 'epoch table must contain exactly one registration')
  }
  const row = state.rows[0]
  if (
    row.epoch !== EPOCH ||
    row.baseline_package_sha256 !== manifest.packageSha256 ||
    (row.origin !== 'fresh' && row.origin !== 'adopted') ||
    typeof row.registered_by !== 'string' ||
    row.registered_by.length === 0 ||
    !row.registered_at
  ) {
    fail('INVALID_EPOCH_REGISTRATION', 'epoch registration does not match the verified V1 package')
  }
  const pendingHistory =
    allowPendingHistory &&
    historySha256 === null &&
    Array.isArray(state.statusRows) &&
    state.statusRows.length === 0
  if (
    !pendingHistory &&
    (!Array.isArray(state.statusRows) ||
      state.statusRows.length !== 1 ||
      state.statusRows[0]?.schema_epoch !== EPOCH ||
      state.statusRows[0]?.baseline_package_sha256 !== manifest.packageSha256 ||
      !HEX_SHA256.test(state.statusRows[0]?.flyway_history_sha256 ?? '') ||
      (historySha256 !== null && state.statusRows[0].flyway_history_sha256 !== historySha256))
  ) {
    fail('INVALID_STATUS_FUNCTION', 'Schema V1 status does not prove epoch and Flyway history')
  }
  return Object.freeze({ ...row })
}

export const forbiddenRoles = FORBIDDEN_ROLES
