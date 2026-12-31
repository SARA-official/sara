#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fstatSync, lstatSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { isAbsolute, resolve } from 'node:path'
import process from 'node:process'
import { URL, fileURLToPath } from 'node:url'
import pg from 'pg'

import { compareDataEvidence } from '../schema-v1/compare-data-evidence.mjs'
import { readImmutableEvidence, retainImmutableEvidence } from './evidence-store.mjs'

import {
  CAPTURE_DATA_EVIDENCE_SQL,
  DbV1Error,
  FINALIZE_VERIFICATION_CANDIDATE_SQL,
  FLYWAY_HISTORY_DIGEST_EXPRESSION,
  HISTORY_SCHEMA,
  HISTORY_TABLE,
  INSPECT_ADOPTION_STATE_SQL,
  MIGRATION_EXECUTOR_HBA_ASSERTION_SQL,
  adoptionRoute,
  assertDisposableTargetCandidate,
  assertCommandRole,
  assertCutoverToolchain,
  assertMutationAuthorization,
  assertManifestToolchain,
  buildDemoBootstrapEmptyStateProof,
  buildDemoBootstrapPreflight,
  buildFlywayInvocation,
  buildFlywayVersionInvocation,
  buildPsqlFileInvocation,
  classifyGovernedTarget,
  canonicalJson,
  computeFlywayHistorySha256,
  buildAdoptionDataEvidenceDocument,
  loadBaselineManifest,
  loadCutoverManifest,
  loadExpectedFlywayHistory,
  loadFlywayLock,
  loadSharedAdoptionEvidence,
  installDemoAppRoleCredential,
  parseTargetConfiguration,
  prepareDemoBootstrapPlatform,
  resolveRepositoryReleaseCommit,
  runDemoBootstrapFreshCompletion,
  schemaV1AdoptionReleaseBinding,
  sha256,
  targetIdentitySql,
  validateAdoptionState,
  validateAdoptionDataEvidenceDocument,
  validateDisposableDatabaseIdentity,
  validateEpochState,
  validateObservedIdentity,
  validateSharedMigrationProofBundle,
  CONTACT_VIEW_OWNER_REMEDY,
  CREATE_MONTHLY_PARTITION_OWNER_REMEDY,
  classifySelfHostedDatabaseState,
  contactCanonicalPending,
  createMonthlyPartitionRevokePending,
  DEFINER_EXPOSURE_FUNCTIONS,
  DEFINER_EXPOSURE_MIGRATION_SCRIPT,
  DEFINER_EXPOSURE_REST_FUNCTIONS,
  DEFINER_EXPOSURE_REST_MIGRATION_SCRIPT,
  definerExposureRemedy,
  definerExposureRevokePending,
  OWN_SIGN_INS_MIGRATION_SCRIPT,
  renderVerificationSql,
  SELF_HOSTED_COMMANDS,
  selfHostedDatabaseStateSql,
  verificationSqlFiles,
} from './lib.mjs'
import {
  buildGrantStateQuery,
  buildGrantStatement,
  buildUnconvergedMessage,
  describeState,
  evaluateGrantState,
  parseGrantState,
} from './board-reference-grant-scope.mjs'
import {
  SOURCE_OWNER,
  TARGET_OWNER,
  buildScopeQuery,
  buildVerificationQuery,
  literalBinding,
  wrapTransferStatements,
} from './owner-transition-scope.mjs'

const { Client } = pg
const ROOT_PATH = fileURLToPath(new URL('../../', import.meta.url))
const COMMANDS = Object.freeze([
  'status',
  'pending',
  'fresh',
  'migrate',
  'verify',
  'adopt-v1',
  'prepare-adoption-restore',
  'prove-disposable-runtime',
  'demo-bootstrap-preflight',
  'demo-provision-app-role',
])
const CUTOVER_PREFLIGHT_SQL = 'database/cutover/schema-v1/preflight.sql'
const CUTOVER_UPGRADE_SQL = 'database/cutover/schema-v1/upgrade.sql'
const PREPARE_ADOPTION_RESTORE_SQL = 'scripts/db-v1/prepare-adoption-restore.sql'
const REFERENCE_SEEDS_SQL = 'database/schema-v1/reference-seeds.sql'
const REGISTER_EPOCH_SQL = 'scripts/db-v1/register-epoch.sql'
const BOARD_OWNERSHIP_TRANSFER_SQL = 'scripts/db-v1/board-ownership-transfer.sql'
const DEMO_RUNTIME_CONTRACT_PATH = 'ops/demo/runtime.contract.json'
const DEMO_RUNTIME_EVIDENCE_DIRECTORY = '/srv/sara/evidence/infra/2026-10-04/demo-runtime-evidence'

const loadDemoRuntimeContract = (manifest) => {
  const path = resolve(ROOT_PATH, DEMO_RUNTIME_CONTRACT_PATH)
  let bytes
  let contract
  try {
    bytes = readFileSync(path)
    contract = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new DbV1Error('DEMO_RUNTIME_CONTRACT_REQUIRED', 'Demo runtime contract is unavailable')
  }
  if (
    contract?.schema !== 'sara.demo-runtime-contract.v1' ||
    contract?.runtime_environment !== 'demo' ||
    contract?.release_channel !== 'demo' ||
    contract?.compose_project !== 'sara-demo' ||
    contract?.ports?.postgres !== 55322 ||
    contract?.data_plane?.postgres !== '127.0.0.1:55322' ||
    contract?.data_plane?.network !== 'sara-demo-internal' ||
    contract?.images?.postgres !== pinnedPostgresReferenceForDemo(manifest) ||
    contract?.secret_material?.evidence_directory !== DEMO_RUNTIME_EVIDENCE_DIRECTORY
  ) {
    throw new DbV1Error(
      'DEMO_RUNTIME_CONTRACT_MISMATCH',
      'Demo runtime contract does not name the exact isolated Schema V1 target'
    )
  }
  return Object.freeze({
    contract: Object.freeze(contract),
    evidenceDirectory: DEMO_RUNTIME_EVIDENCE_DIRECTORY,
    sha256: sha256(canonicalJson(contract)),
  })
}

const pinnedPostgresReferenceForDemo = (manifest) => {
  const repository = manifest.postgresImage.reference.replace(/:[^/:]+$/u, '')
  return `${repository}@${manifest.postgresImage.digest}`
}

const safeProcessEnvironment = (extra = {}) => {
  const environment = { ...extra }
  for (const name of [
    'DOCKER_CONFIG',
    'DOCKER_CONTEXT',
    'DOCKER_HOST',
    'LANG',
    'LC_ALL',
    'PATH',
    'XDG_RUNTIME_DIR',
  ]) {
    if (typeof process.env[name] === 'string') environment[name] = process.env[name]
  }
  return environment
}

class ExternalCommandError extends Error {
  constructor(label, output = '') {
    super(`${label} failed${output ? `: ${output.trim().slice(-2_000)}` : ''}`)
    this.name = 'ExternalCommandError'
  }
}

const runProcess = ({ args, env, executable, input, label, quiet = false }) =>
  new Promise((resolvePromise, rejectPromise) => {
    const stdin = input === undefined ? (quiet ? 'ignore' : 'inherit') : 'pipe'
    const child = spawn(executable, args, {
      cwd: ROOT_PATH,
      env: safeProcessEnvironment(env),
      stdio: quiet ? [stdin, 'pipe', 'pipe'] : [stdin, 'inherit', 'inherit'],
    })
    if (input !== undefined) {
      // A psql that exits early closes the pipe; its exit status is the failure that matters.
      child.stdin.once('error', () => undefined)
      child.stdin.end(input)
    }
    let stdout = ''
    let stderr = ''
    if (quiet) {
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk
      })
    }
    child.once('error', () => rejectPromise(new ExternalCommandError(label)))
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise({ stderr, stdout })
      else
        rejectPromise(
          new ExternalCommandError(label, `${stdout}${stderr}` || `${signal ?? `exit ${code}`}`)
        )
    })
  })

const runPsqlFile = async ({
  context,
  file,
  input,
  label = `psql ${file}`,
  quiet = false,
  singleTransaction = false,
  variables = {},
}) => {
  const invocation = buildPsqlFileInvocation({
    file,
    manifest: context.manifest,
    rootPath: ROOT_PATH,
    singleTransaction,
    stdin: input !== undefined,
    target: context.target,
    variables,
  })
  return runProcess({
    ...invocation,
    input,
    label,
    quiet,
  })
}

const runFlyway = async ({ command, context }) => {
  const invocation = buildFlywayInvocation({
    command,
    lock: context.lock,
    rootPath: ROOT_PATH,
    target: context.target,
  })
  await runProcess({ ...invocation, label: `Flyway ${command}` })
}

const runFlywayVersion = async (lock) => {
  const invocation = buildFlywayVersionInvocation(lock)
  await runProcess({ ...invocation, label: 'Flyway version' })
}

const connectAndProveTarget = async (target, manifest) => {
  const connectionUrl = new URL(target.connectionString)
  let client
  try {
    // node-postgres treats a passwordless connectionString as authoritative and
    // discards a separate password option. Materialize the file credential only
    // in this in-process URL, then scrub the mutable URL before connecting.
    connectionUrl.password = target.password
    client = new Client({
      application_name: 'sara-schema-v1',
      connectionString: connectionUrl.toString(),
    })
  } finally {
    connectionUrl.password = ''
  }
  await client.connect()
  try {
    const result = await client.query(targetIdentitySql)
    if (result.rowCount !== 1)
      throw new DbV1Error('TARGET_IDENTITY_MISSING', 'identity query returned no target')
    const identity = validateObservedIdentity(target, result.rows[0], manifest)
    return { client, identity }
  } catch (error) {
    await client.end().catch(() => undefined)
    throw error
  }
}

const assertMigrationExecutorHbaBoundary = async ({ client, target }, command) => {
  if (
    target.expectedRole === 'sara_migration_executor' &&
    ['pending', 'migrate', 'verify'].includes(command)
  ) {
    await client.query(MIGRATION_EXECUTOR_HBA_ASSERTION_SQL)
  }
}

// The local container list carries every Demo runtime fact checked by the existing validator.
// A full container inspection would also return the database's environment and health logs.
const demoRuntimeSummary = async () => {
  const filters = encodeURIComponent(JSON.stringify({ publish: ['55322'] }))
  const response = await new Promise((accept, reject) => {
    httpGet(
      { socketPath: '/var/run/docker.sock', path: `/containers/json?filters=${filters}` },
      accept
    ).once('error', reject)
  })
  let records
  try {
    if (response.statusCode !== 200) {
      response.resume()
      throw new Error()
    }
    let body = ''
    for await (const chunk of response.setEncoding('utf8')) body += chunk
    records = JSON.parse(body)
  } catch {
    throw new DbV1Error('POSTGRES_RUNTIME_REQUIRED', 'Demo runtime list unavailable or malformed')
  }
  if (!Array.isArray(records) || records.length !== 1 || !records[0]) {
    throw new DbV1Error('POSTGRES_RUNTIME_REQUIRED', 'Demo runtime list absent or ambiguous')
  }
  const { Id, State, Status, Image, ImageID, Labels, Mounts, Ports, NetworkSettings } = records[0]
  const bindings = Ports?.filter(port => port.PrivatePort === 5432 && port.Type === 'tcp')
    .map(port => ({ HostIp: port.IP, HostPort: String(port.PublicPort) }))
  return {
    Id,
    Image: ImageID,
    State: { Running: State === 'running', Health: { Status: /\(([^()]+)\)$/u.exec(Status)?.[1] } },
    Config: {
      Image,
      Labels: {
        'com.docker.compose.project': Labels?.['com.docker.compose.project'],
        'com.docker.compose.service': Labels?.['com.docker.compose.service'],
      },
    },
    Mounts,
    NetworkSettings,
    HostConfig: { PortBindings: { '5432/tcp': bindings } },
  }
}

const inspectTargetContainer = async (target) => {
  if (target.targetClass === 'demo-bootstrap') return demoRuntimeSummary()
  const listed = await runProcess({
    args: ['ps', '--no-trunc', '--filter', `publish=${target.port}`, '--format', '{{.ID}}'],
    env: {},
    executable: 'docker',
    label: 'Docker PostgreSQL-runtime lookup',
    quiet: true,
  })
  const identifiers = listed.stdout.trim().split('\n').filter(Boolean)
  if (identifiers.length !== 1) {
    throw new DbV1Error(
      'POSTGRES_RUNTIME_REQUIRED',
      'target endpoint does not resolve to exactly one running local container'
    )
  }
  const inspected = await runProcess({
    args: ['inspect', identifiers[0]],
    env: {},
    executable: 'docker',
    label: 'Docker PostgreSQL-runtime inspection',
    quiet: true,
  })
  let records
  try {
    records = JSON.parse(inspected.stdout)
  } catch {
    throw new DbV1Error(
      'POSTGRES_RUNTIME_REQUIRED',
      'local container inspection was not valid JSON'
    )
  }
  if (!Array.isArray(records) || records.length !== 1) {
    throw new DbV1Error(
      'POSTGRES_RUNTIME_REQUIRED',
      'local container inspection was absent or ambiguous'
    )
  }
  return records[0]
}

const proveDisposableDatabaseIdentity = async (context) => {
  if (context.target.targetClass !== 'disposable') return
  let result
  try {
    result = await context.client.query(
      'SELECT row_count::integer AS row_count, singleton, identity FROM sara_test_identity.sara_test_prove_server_identity()'
    )
  } catch (error) {
    const directAdministrator = ['postgres', 'supabase_admin'].includes(context.target.expectedRole)
    const preBootstrapIdentityFunctionMissing = ['3F000', '42883'].includes(error?.code)
    if (!preBootstrapIdentityFunctionMissing || !directAdministrator) throw error
    result = await context.client.query(`
      SELECT count(*)::integer AS row_count,
             bool_and(singleton IS TRUE) AS singleton,
             min(identity) AS identity
      FROM sara_test_control.server_identity
    `)
  }
  if (result.rowCount !== 1) {
    throw new DbV1Error(
      'DISPOSABLE_DATABASE_IDENTITY_REQUIRED',
      'disposable database identity query returned no result'
    )
  }
  validateDisposableDatabaseIdentity(result.rows[0])
}

const parseSingleJsonOutput = (result, label) => {
  const output = result.stdout.trim()
  let parsed
  try {
    parsed = JSON.parse(output)
  } catch {
    throw new DbV1Error('INVALID_TOOL_OUTPUT', `${label} did not emit exactly one JSON value`)
  }
  return parsed
}

const inspectAdoptionState = async (context) => {
  const result = await runPsqlFile({
    context,
    file: INSPECT_ADOPTION_STATE_SQL,
    quiet: true,
  })
  const observed = parseSingleJsonOutput(result, 'adoption-state classifier')
  return validateAdoptionState({ observed, target: context.target })
}

const captureDataEvidence = async (context) => {
  const result = await runPsqlFile({
    context,
    file: CAPTURE_DATA_EVIDENCE_SQL,
    quiet: true,
  })
  return parseSingleJsonOutput(result, 'data-preservation evidence capture')
}

const assertNoConcurrentDatabaseSessions = async (context) => {
  const result = await context.client.query(`
    SELECT count(*)::integer AS competing_sessions
    FROM pg_catalog.pg_stat_activity
    WHERE datname = current_database()
      AND backend_type = 'client backend'
      AND pid <> pg_backend_pid()
  `)
  if (result.rowCount !== 1 || result.rows[0]?.competing_sessions !== 0) {
    throw new DbV1Error(
      'WRITER_PAUSE_NOT_OBSERVED',
      'another database client session is present at the cutover boundary'
    )
  }
}

const prepareAdoptionMutationBoundary = async (context) => {
  if (context.target.targetClass !== 'shared') {
    await assertNoConcurrentDatabaseSessions(context)
    return
  }
  const { drainDatabaseSessionsUnderFence } = await import('./schema-v1-runtime-controller.mjs')
  try {
    await drainDatabaseSessionsUnderFence({
      assertFence: () => assertSharedAdoptionMutationBoundary(context),
      database: {
        listCompetingSessions: async () => {
          const result = await context.client.query(`
            SELECT pid::integer AS pid
            FROM pg_catalog.pg_stat_activity
            WHERE datname = current_database()
              AND backend_type = 'client backend'
              AND pid <> pg_backend_pid()
            ORDER BY pid
          `)
          return result.rows
        },
        terminateSession: async (pid) => {
          const result = await context.client.query(
            'SELECT pg_catalog.pg_terminate_backend($1::integer, 5000::bigint) AS terminated',
            [pid]
          )
          return result.rowCount === 1 && result.rows[0]?.terminated === true
        },
      },
      target: {
        database: context.identity.database,
        database_oid: context.identity.databaseOid,
        host: context.target.host,
        port: Number(context.target.port),
        system_identifier: context.identity.systemIdentifier,
      },
    })
  } catch (error) {
    throw new DbV1Error(
      'WRITER_PAUSE_NOT_OBSERVED',
      `competing database sessions were not drained under the active fence: ${error.message}`
    )
  }
}

const adoptionEvidenceDirectory = (context, requiredForRecovery = false) => {
  const configured = process.env.SARA_DB_V1_ADOPTION_EVIDENCE_DIRECTORY
  if (!configured) {
    if (context.target.targetClass === 'shared' || requiredForRecovery) {
      throw new DbV1Error(
        'ADOPTION_EVIDENCE_DIRECTORY_REQUIRED',
        'a persistent protected evidence directory is required for this adoption state'
      )
    }
    return null
  }
  if (!isAbsolute(configured) || realpathSync(configured) !== configured) {
    throw new DbV1Error(
      'INVALID_ADOPTION_EVIDENCE_DIRECTORY',
      'adoption evidence directory must be an absolute canonical realpath'
    )
  }
  const stat = lstatSync(configured)
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== 0 ||
    (stat.mode & 0o777) !== 0o700
  ) {
    throw new DbV1Error(
      'INVALID_ADOPTION_EVIDENCE_DIRECTORY',
      'adoption evidence directory must be a root-owned non-symlink directory with mode 0700'
    )
  }
  return configured
}

const assertEvidenceTarget = (context, evidence) => {
  if (
    evidence?.database !== context.target.expectedDatabase ||
    String(evidence?.database_oid ?? '') !== context.target.expectedDatabaseOid ||
    String(evidence?.system_identifier ?? '') !== context.target.expectedSystemIdentifier
  ) {
    throw new DbV1Error(
      'DATA_EVIDENCE_TARGET_MISMATCH',
      'retained pre-cutover evidence differs from the governed target identity'
    )
  }
  compareDataEvidence(evidence, evidence)
}

const retainDataEvidence = (context, directory, name, evidence) => {
  assertEvidenceTarget(context, evidence)
  const proposed = buildAdoptionDataEvidenceDocument({
    evidence,
    releaseBinding: context.adoptionReleaseBinding,
    target: context.target,
  })
  const retainedDocument = retainImmutableEvidence(directory, name, proposed)
  const retainedEvidence = validateAdoptionDataEvidenceDocument({
    document: retainedDocument,
    releaseBinding: context.adoptionReleaseBinding,
    target: context.target,
  })
  assertEvidenceTarget(context, retainedEvidence)
  compareDataEvidence(retainedEvidence, evidence)
  return retainedEvidence
}

const readPreEvidence = (context, directory) => {
  const evidence = validateAdoptionDataEvidenceDocument({
    document: readImmutableEvidence(directory, 'before'),
    releaseBinding: context.adoptionReleaseBinding,
    target: context.target,
  })
  assertEvidenceTarget(context, evidence)
  return evidence
}

const validateSharedAdoptionEvidence = async (context) => {
  if (context.target.targetClass !== 'shared') return
  await loadSharedAdoptionEvidence({
    releaseBinding: context.adoptionReleaseBinding,
    environment: process.env,
    manifest: context.manifest,
    now: new Date(),
    target: context.target,
  })
}

const assertSharedAdoptionMutationBoundary = async (context) => {
  if (context.target.targetClass !== 'shared') return
  try {
    const { loadAndAssertActiveWriterPause } = await import('./schema-v1-runtime-controller.mjs')
    loadAndAssertActiveWriterPause({
      environment: process.env,
      now: new Date(),
      releaseBinding: context.adoptionReleaseBinding,
      target: context.target,
    })
  } catch (error) {
    throw new DbV1Error(
      'WRITER_PAUSE_NOT_OBSERVED',
      'active runtime-controller fence was not proven at the mutation boundary: ' + error.message
    )
  }
}

const readEpochState = async (client) => {
  const relation = await client.query(`
    SELECT relation.oid::text AS oid,
           relation.relkind AS relation_kind,
           owner_role.rolname AS owner
    FROM pg_catalog.pg_class AS relation
    JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = relation.relowner
    WHERE namespace.nspname = 'public' AND relation.relname = 'sara_v1_epoch'
  `)
  if (relation.rowCount === 0) return null
  if (relation.rowCount !== 1)
    throw new DbV1Error('INVALID_EPOCH_TABLE', 'epoch relation is ambiguous')
  const oid = relation.rows[0].oid
  const [columns, constraints, privileges, statusFunction, statusPrivileges] = await Promise.all([
    client.query(
      `SELECT attribute.attname AS name,
              pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) AS type,
              NOT attribute.attnotnull AS nullable,
              pg_catalog.pg_get_expr(default_record.adbin, default_record.adrelid) AS default
       FROM pg_catalog.pg_attribute AS attribute
       LEFT JOIN pg_catalog.pg_attrdef AS default_record
         ON default_record.adrelid = attribute.attrelid
        AND default_record.adnum = attribute.attnum
       WHERE attribute.attrelid = $1::oid
         AND attribute.attnum > 0
         AND NOT attribute.attisdropped
       ORDER BY attribute.attnum`,
      [oid]
    ),
    client.query(
      `SELECT constraint_record.contype,
              pg_catalog.pg_get_constraintdef(constraint_record.oid, true) AS definition
       FROM pg_catalog.pg_constraint AS constraint_record
       WHERE constraint_record.conrelid = $1::oid`,
      [oid]
    ),
    client.query(
      `SELECT DISTINCT
              CASE WHEN acl_entry.grantee = 0 THEN 'PUBLIC' ELSE grantee_role.rolname END AS role_name,
              acl_entry.privilege_type
       FROM pg_catalog.pg_class AS relation
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         coalesce(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
       ) AS acl_entry
       LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = acl_entry.grantee
       WHERE relation.oid = $1::oid
         AND (acl_entry.grantee = 0 OR grantee_role.rolname = ANY($2::text[]))`,
      [oid, ['anon', 'authenticated', 'service_role', 'sara_app', 'sara_migration_executor']]
    ),
    client.query(
      `SELECT owner_role.rolname AS owner,
              routine.prosecdef AS security_definer,
              routine.provolatile AS volatility,
              pg_catalog.pg_get_function_result(routine.oid) AS result,
              coalesce(routine.proconfig, ARRAY[]::text[]) AS configuration
       FROM pg_catalog.pg_proc AS routine
       JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = routine.proowner
       WHERE routine.oid = pg_catalog.to_regprocedure('public.sara_schema_v1_status()')`
    ),
    client.query(
      `SELECT DISTINCT
              CASE WHEN acl_entry.grantee = 0 THEN 'PUBLIC' ELSE grantee_role.rolname END AS role_name,
              acl_entry.privilege_type
       FROM pg_catalog.pg_proc AS routine
       CROSS JOIN LATERAL pg_catalog.aclexplode(
         coalesce(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
       ) AS acl_entry
       LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = acl_entry.grantee
       WHERE routine.oid = pg_catalog.to_regprocedure('public.sara_schema_v1_status()')
         AND acl_entry.privilege_type = 'EXECUTE'`
    ),
  ])
  await client.query('SET ROLE sara_migration_admin')
  let rows
  try {
    rows = await client.query(
      `SELECT epoch, baseline_package_sha256, origin,
              registered_at, registered_by::text
       FROM public.sara_v1_epoch
       ORDER BY epoch`
    )
  } finally {
    await client.query('RESET ROLE')
  }
  const statusRows = await client.query(
    `SELECT schema_epoch, baseline_package_sha256, flyway_history_sha256
     FROM public.sara_schema_v1_status()`
  )
  const definitions = constraints.rows.map((row) => String(row.definition))
  const forbiddenStatusRoles = new Set(['PUBLIC', 'anon', 'authenticated', 'service_role'])
  return {
    columns: columns.rows,
    forbiddenPrivileges: privileges.rows,
    hasEpochCheck: definitions.some((value) => /CHECK \(epoch = 'schema-v1'::text\)/u.test(value)),
    hasEpochPrimaryKey: constraints.rows.some(
      (row) => row.contype === 'p' && row.definition === 'PRIMARY KEY (epoch)'
    ),
    hasOriginCheck: definitions.some((value) =>
      /CHECK \(origin = ANY \(ARRAY\['fresh'::text, 'adopted'::text\]\)\)/u.test(value)
    ),
    hasShaCheck: definitions.some((value) =>
      value.includes("baseline_package_sha256 ~ '^[0-9a-f]{64}$'::text")
    ),
    owner: relation.rows[0].owner,
    relationKind: relation.rows[0].relation_kind,
    rows: rows.rows,
    statusExecuteRoles: statusPrivileges.rows
      .map((row) => row.role_name)
      .filter((role) => role !== null),
    statusForbiddenPrivileges: statusPrivileges.rows.filter((row) =>
      forbiddenStatusRoles.has(row.role_name)
    ),
    statusFunction:
      statusFunction.rowCount === 1
        ? {
            configuration: statusFunction.rows[0].configuration,
            owner: statusFunction.rows[0].owner,
            result: statusFunction.rows[0].result,
            securityDefiner: statusFunction.rows[0].security_definer,
            volatility: statusFunction.rows[0].volatility,
          }
        : null,
    statusRows: statusRows.rows,
  }
}

const inspectFreshInstallableState = async (client) => {
  const result = await client.query(
    `SELECT NOT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_class AS relation
              JOIN pg_catalog.pg_namespace AS namespace
                ON namespace.oid = relation.relnamespace
              WHERE namespace.nspname = 'public'
                AND relation.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
                AND relation.relname <> 'spatial_ref_sys'
            ) AS installable,
            to_regclass('sara_migrations.flyway_schema_history') IS NULL AS history_absent`
  )
  if (
    result.rowCount !== 1 ||
    typeof result.rows[0]?.installable !== 'boolean' ||
    typeof result.rows[0]?.history_absent !== 'boolean'
  ) {
    throw new DbV1Error('FRESH_STATE_UNAVAILABLE', 'database first-empty state is unavailable')
  }
  return Object.freeze({
    installable: result.rows[0].installable,
    history_absent: result.rows[0].history_absent,
  })
}

const demoBootstrapTargetIdentity = (context) =>
  Object.freeze({
    compose_project: context.runtimeContract.compose_project,
    service: 'db',
    container_id: context.target.runtime.containerId,
    image_digest: context.target.runtime.image,
    network_name: context.target.runtime.networkName,
    network_id: context.target.runtime.networkId,
    host: context.target.host,
    port: Number(context.target.port),
    database: context.identity.database,
    database_oid: context.identity.databaseOid,
    system_identifier: context.identity.systemIdentifier,
    role: context.identity.role,
  })

const captureDemoBootstrapPreflight = async (context) => {
  const epoch = await readEpochState(context.client)
  const installableState = await inspectFreshInstallableState(context.client)
  const emptyStateProof = buildDemoBootstrapEmptyStateProof({
    target: demoBootstrapTargetIdentity(context),
    databaseState: {
      epoch_absent: epoch === null,
      installable: installableState.installable,
      history_absent: installableState.history_absent,
    },
  })
  return buildDemoBootstrapPreflight({
    emptyStateProof,
    runtimeContractSha256: context.runtimeContractSha256,
    release: {
      baseline_package_sha256: context.manifest.packageSha256,
      baseline_git_commit: context.releaseCommitSha,
      flyway_image_digest: context.lock.reference,
    },
  })
}

const emitDemoBootstrapPreflight = async (context) => {
  const preflight = await captureDemoBootstrapPreflight(context)
  process.stdout.write(`${JSON.stringify(preflight)}\n`)
}

const readHistoryState = async (client) => {
  const relation = await client.query(
    `SELECT relation.oid::text AS oid,
            owner_role.rolname AS owner,
            schema_owner.rolname AS schema_owner
     FROM pg_catalog.pg_class AS relation
     JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = relation.relnamespace
     JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = relation.relowner
     JOIN pg_catalog.pg_roles AS schema_owner ON schema_owner.oid = namespace.nspowner
     WHERE namespace.nspname = $1 AND relation.relname = $2`,
    [HISTORY_SCHEMA, HISTORY_TABLE]
  )
  if (relation.rowCount === 0) return null
  const schemaPrivileges = await client.query(
    `SELECT DISTINCT
            CASE WHEN acl_entry.grantee = 0 THEN 'PUBLIC' ELSE grantee_role.rolname END AS role_name,
            acl_entry.privilege_type
     FROM pg_catalog.pg_namespace AS namespace
     CROSS JOIN LATERAL pg_catalog.aclexplode(
       coalesce(namespace.nspacl, pg_catalog.acldefault('n', namespace.nspowner))
     ) AS acl_entry
     LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = acl_entry.grantee
     WHERE namespace.nspname = $1
       AND (acl_entry.grantee = 0 OR grantee_role.rolname = ANY($2::text[]))`,
    [HISTORY_SCHEMA, ['anon', 'authenticated', 'service_role', 'sara_app']]
  )
  const tablePrivileges = await client.query(
    `SELECT DISTINCT
            CASE WHEN acl_entry.grantee = 0 THEN 'PUBLIC' ELSE grantee_role.rolname END AS role_name,
            acl_entry.privilege_type
     FROM pg_catalog.pg_class AS history
     CROSS JOIN LATERAL pg_catalog.aclexplode(
       coalesce(history.relacl, pg_catalog.acldefault('r', history.relowner))
     ) AS acl_entry
     LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = acl_entry.grantee
     WHERE history.oid = $1::oid
       AND (acl_entry.grantee = 0 OR grantee_role.rolname = ANY($2::text[]))`,
    [relation.rows[0].oid, ['anon', 'authenticated', 'service_role', 'sara_app']]
  )
  await client.query('SET ROLE sara_migration_admin')
  let history
  let historyDigest
  try {
    history = await client.query(
      `SELECT history_record.installed_rank,
              history_record.version,
              history_record.description,
              history_record.type,
              history_record.script,
              history_record.checksum,
              history_record.installed_by,
              history_record.success
       FROM ${HISTORY_SCHEMA}.${HISTORY_TABLE} AS history_record
       ORDER BY history_record.installed_rank`
    )
    historyDigest = await client.query(
      `SELECT ${FLYWAY_HISTORY_DIGEST_EXPRESSION} AS flyway_history_sha256
       FROM ${HISTORY_SCHEMA}.${HISTORY_TABLE} AS history_record`
    )
  } finally {
    await client.query('RESET ROLE')
  }
  return {
    flywayHistorySha256: historyDigest.rows[0]?.flyway_history_sha256 ?? null,
    owner: relation.rows[0].owner,
    rows: history.rows,
    schemaOwner: relation.rows[0].schema_owner,
    schemaPrivileges: schemaPrivileges.rows,
    tablePrivileges: tablePrivileges.rows,
  }
}

const assertHistoryState = (state, expected = null, { allowExpectedPrefix = false } = {}) => {
  if (state === null)
    throw new DbV1Error('FLYWAY_HISTORY_MISSING', 'Flyway history is not registered')
  if (state.owner !== 'sara_migration_admin' || state.schemaOwner !== 'sara_migration_admin') {
    throw new DbV1Error(
      'INVALID_FLYWAY_HISTORY',
      'Flyway history schema or table is not owned by the migration role'
    )
  }
  if (state.schemaPrivileges.length > 0 || state.tablePrivileges.length > 0) {
    throw new DbV1Error(
      'INVALID_FLYWAY_HISTORY',
      'a runtime role can access private Flyway history'
    )
  }
  const baselines = state.rows.filter((row) => row.type === 'BASELINE' && row.version === '1')
  if (baselines.length !== 1 || baselines[0].success !== true) {
    throw new DbV1Error(
      'INVALID_FLYWAY_HISTORY',
      'Flyway baseline version 1 is absent or ambiguous'
    )
  }
  if (state.rows.some((row) => row.success !== true)) {
    throw new DbV1Error('INVALID_FLYWAY_HISTORY', 'Flyway history contains an unsuccessful entry')
  }
  if (!/^[0-9a-f]{64}$/u.test(state.flywayHistorySha256 ?? '')) {
    throw new DbV1Error('INVALID_FLYWAY_HISTORY', 'Flyway history digest is malformed')
  }
  if (expected !== null) {
    const expectedRows = expected.rows.slice(0, state.rows.length)
    if (
      state.rows.length > expected.rows.length ||
      JSON.stringify(state.rows) !== JSON.stringify(expectedRows) ||
      (!allowExpectedPrefix && state.rows.length !== expected.rows.length) ||
      state.flywayHistorySha256 !==
        (state.rows.length === expected.rows.length
          ? expected.flywayHistorySha256
          : expectedRows.length === 0
            ? null
            : computeFlywayHistorySha256(expectedRows))
    ) {
      throw new DbV1Error(
        'UNEXPECTED_FLYWAY_HISTORY',
        'Flyway history differs from the release-side expected history manifest'
      )
    }
  }
}

const requireEpochRegistration = (
  context,
  state,
  history,
  { allowExpectedPrefix = false } = {}
) => {
  assertHistoryState(history, context.expectedHistory, { allowExpectedPrefix })
  const registration = validateEpochState({
    historySha256: history.flywayHistorySha256,
    manifest: context.manifest,
    state,
  })
  if (registration === null) {
    throw new DbV1Error(
      'SCHEMA_V1_EPOCH_MISSING',
      'database is not registered as Schema V1; use db:fresh or db:adopt-v1'
    )
  }
  return registration
}

const readRepositoryFile = (file) => readFileSync(resolve(ROOT_PATH, file), 'utf8')

const verifySql = async ({ context, phase, quiet }) => {
  for (const entry of verificationSqlFiles(phase)) {
    if (entry.boardsContract === null && entry.runtimeBoundaryContract === null) {
      await runPsqlFile({ context, file: entry.file, quiet })
      continue
    }
    const replacements = [entry.boardsContract, entry.runtimeBoundaryContract].filter(
      (file) => file !== null
    )
    await runPsqlFile({
      context,
      file: entry.file,
      input: renderVerificationSql(entry, readRepositoryFile),
      label: `psql ${entry.file} (contracts from ${replacements.join(', ')})`,
      quiet,
    })
  }
}

const tryVerifySql = async (options) => {
  try {
    await verifySql({ ...options, quiet: true })
    return true
  } catch (error) {
    if (error instanceof ExternalCommandError) return false
    throw error
  }
}

const registerEpoch = async ({ context, origin }) => {
  await runPsqlFile({
    context,
    file: REGISTER_EPOCH_SQL,
    variables: { baseline_sha256: context.manifest.packageSha256, origin },
  })
}

const validatePendingEpochRegistration = async (context, state) => {
  const history = await readHistoryState(context.client)
  return validateEpochState({
    allowPendingHistory: true,
    historySha256: history?.flywayHistorySha256 ?? null,
    manifest: context.manifest,
    state,
  })
}

const ensureFlywayBaseline = async (context) => {
  const before = await readHistoryState(context.client)
  if (before === null) await runFlyway({ command: 'baseline', context })
  const after = await readHistoryState(context.client)
  assertHistoryState(after, context.expectedHistory, { allowExpectedPrefix: true })
}

const readBoardReferenceGrantState = async (context) => {
  const result = await context.client.query(buildGrantStateQuery())
  const [row] = result.rows
  return evaluateGrantState(parseGrantState(row === undefined ? '' : Object.values(row)[0]))
}

// BRD3's `board_membership_field_value` declares a composite foreign key onto
// `public.board_membership`, which needs `sara_migration_admin` to hold REFERENCES on the three
// referenced columns. That privilege cannot be issued from inside Flyway — see the measured role
// table in `board-reference-grant-scope.mjs`. It is cluster convergence, in the same shape as
// `transferBaselineOwnership` above, and it runs here so that all three lifecycles reach it:
//
//   fresh     connects as postgres|supabase_admin (lib.mjs:973) -- grants, on a database built
//             from the pinned baseline, before Flyway ever runs. The disposable test-db template
//             is built exactly this way (scripts/test-db/sara-test-db:977), so every clone taken
//             from it inherits the converged state and this call is a no-op there.
//   adopt-v1  connects as supabase_admin (lib.mjs:971) -- grants.
//   migrate   connects as sara_migration_executor and ONLY that (lib.mjs:969). It cannot grant,
//             by the same role contract that makes this file necessary. On a converged cluster it
//             is a no-op; on an unconverged one it refuses HERE, before `flyway migrate` starts,
//             naming the operator command. That ordering is the point: a refusal before the first
//             statement leaves the history untouched, where the same failure inside slice 02's
//             preflight leaves a failed Flyway row to clean up by hand.
//
// It is deliberately not conditional on target class. A `disposable` guard is what made the
// earlier attempt at this fail: it re-issued the grant on every `migrate`, including the
// integration test's deliberate low-privilege re-run against an already-granted clone, where
// GRANT is denied by the issuer's own privileges regardless of whether the grantee already holds
// it. Reading the end state first and writing only what is missing is what makes this idempotent
// under every connecting role.
const convergeBoardReferenceGrant = async (context) => {
  const before = await readBoardReferenceGrantState(context)
  if (before.blocking.length > 0) {
    throw new DbV1Error('BOARD_REFERENCE_GRANT_UNSAFE', describeState(before))
  }
  if (before.converged) return false
  if (!before.currentUserCanGrant) {
    throw new DbV1Error('BOARD_REFERENCE_GRANT_REQUIRED', buildUnconvergedMessage(before))
  }
  await context.client.query(buildGrantStatement())
  // Independent end-state read through the same query the refusal path uses, so a convergence that
  // silently did nothing cannot report success.
  const after = await readBoardReferenceGrantState(context)
  if (!after.converged) {
    throw new DbV1Error('BOARD_REFERENCE_GRANT_INCOMPLETE', describeState(after))
  }
  process.stdout.write(`[db-v1] board reference grant: ${describeState(after)}\n`)
  return true
}

// The contact-canonical migration (V20261005010100, CONTACT_CANONICAL_MIGRATION_VERSION) replaces the baseline
// view public.contact with the physical table. Flyway runs as sara_migration_admin
// (flyway.conf initSql), and only an owner may drop a view, but public.contact is one of the four
// relations verify.sql pins to `postgres` by name, which is exactly why the baseline ownership
// transfer (owner-transition-scope.mjs VERIFY_PINNED_RELATIONS) leaves it with postgres. So the
// one privileged step the migration needs happens here, before Flyway starts, and only while that
// migration is pending:
//
//   fresh / adopt-v1  connect as a superuser -- converge here.
//   migrate           connects as sara_migration_executor, which cannot reach postgres -- refuse
//                     HERE, naming the one statement an administrator runs once, so a refusal
//                     leaves the Flyway history untouched instead of a failed row.
//
// Decision E7b (ii), ledger event. Idempotent: it reads the
// end state first and writes only when the view is still owned by someone else.
const readContactViewState = async (context) => {
  const result = await context.client.query(
    `SELECT relation.relkind::text AS relkind,
            owner_role.rolname AS owner,
            (SELECT role_record.rolsuper FROM pg_catalog.pg_roles AS role_record
              WHERE role_record.rolname = current_user)
              OR (pg_catalog.pg_has_role(current_user, relation.relowner, 'USAGE')
                  AND pg_catalog.pg_has_role(current_user, 'sara_migration_admin', 'USAGE'))
              AS can_transfer
       FROM pg_catalog.pg_class AS relation
       JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = relation.relowner
      WHERE relation.oid = pg_catalog.to_regclass('public.contact')`
  )
  return result.rows[0] ?? null
}

const convergeContactViewOwnership = async (context) => {
  const history = await readHistoryState(context.client)
  if (!contactCanonicalPending(history?.rows, context.expectedHistory.rows)) return false
  const before = await readContactViewState(context)
  if (before === null || before.relkind !== 'v') {
    throw new DbV1Error(
      'CONTACT_VIEW_STATE_UNEXPECTED',
      `the contact-canonical migration is pending but public.contact is ${
        before === null ? 'absent' : `relkind ${before.relkind}`
      }, not the baseline view`
    )
  }
  if (before.owner === 'sara_migration_admin') return false
  if (before.can_transfer !== true) {
    throw new DbV1Error(
      'CONTACT_VIEW_OWNER_REQUIRED',
      `public.contact is owned by ${before.owner}; the pending contact-canonical migration must ` +
        'drop it as sara_migration_admin, and migrate connects as sara_migration_executor, which ' +
        `cannot reach ${before.owner}. Run, once, as an administrator on this cluster: ` +
        CONTACT_VIEW_OWNER_REMEDY
    )
  }
  await context.client.query(CONTACT_VIEW_OWNER_REMEDY)
  const after = await readContactViewState(context)
  if (after?.relkind !== 'v' || after.owner !== 'sara_migration_admin') {
    throw new DbV1Error(
      'CONTACT_VIEW_OWNER_INCOMPLETE',
      'public.contact is not owned by sara_migration_admin after the ownership convergence'
    )
  }
  process.stdout.write(
    `[db-v1] contact view: ownership converged from ${before.owner} to sara_migration_admin\n`
  )
  return true
}

// TD-017 / plan 24.2. The revoke migration for create_monthly_partition (recognised by file name, see
// lib.mjs) can only run as the function's owner, and the baseline leaves the owner `postgres`, which
// sara_migration_admin does not belong to. Same shape as the contact view above:
//
//   fresh / adopt-v1  connect as a superuser -- transfer the owner here, before Flyway starts.
//   migrate           connects as sara_migration_executor -- refuse HERE, naming the one statement an
//                     administrator runs once, so the refusal leaves the Flyway history untouched.
//
// A database whose grants were already removed by hand (Demo, 2026-10-24) needs no ownership change:
// the migration then skips the REVOKE, so nothing is required here. Idempotent: it reads the end state
// first and writes only when the function still grants EXECUTE to PUBLIC/anon/authenticated and is
// owned by someone the migration role cannot act as.
const readCreateMonthlyPartitionState = async (context) => {
  const result = await context.client.query(
    `SELECT owner_role.rolname AS owner,
            EXISTS (
              SELECT 1
                FROM pg_catalog.aclexplode(
                       COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
                     ) AS privilege
                LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
               WHERE privilege.privilege_type = 'EXECUTE'
                 AND (privilege.grantee = 0 OR grantee_role.rolname IN ('anon', 'authenticated'))
            ) AS exposed,
            (SELECT role_record.rolsuper FROM pg_catalog.pg_roles AS role_record
              WHERE role_record.rolname = current_user)
              OR (pg_catalog.pg_has_role(current_user, routine.proowner, 'USAGE')
                  AND pg_catalog.pg_has_role(current_user, 'sara_migration_admin', 'USAGE'))
              AS can_transfer
       FROM pg_catalog.pg_proc AS routine
       JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = routine.proowner
      WHERE routine.oid = pg_catalog.to_regprocedure('public.create_monthly_partition(text,date)')`
  )
  return result.rows[0] ?? null
}

const convergeCreateMonthlyPartitionAccess = async (context) => {
  const history = await readHistoryState(context.client)
  if (!createMonthlyPartitionRevokePending(history?.rows, context.expectedHistory.rows))
    return false
  const before = await readCreateMonthlyPartitionState(context)
  if (before === null) return false
  if (before.exposed !== true || before.owner === 'sara_migration_admin') return false
  if (before.can_transfer !== true) {
    throw new DbV1Error(
      'CREATE_MONTHLY_PARTITION_OWNER_REQUIRED',
      `public.create_monthly_partition(text, date) is owned by ${before.owner} and still grants ` +
        'EXECUTE to anon, authenticated or PUBLIC; the pending revoke migration must run as ' +
        `sara_migration_admin, and migrate connects as sara_migration_executor, which cannot reach ` +
        `${before.owner}. Run, once, as an administrator on this cluster: ` +
        CREATE_MONTHLY_PARTITION_OWNER_REMEDY
    )
  }
  await context.client.query(CREATE_MONTHLY_PARTITION_OWNER_REMEDY)
  const after = await readCreateMonthlyPartitionState(context)
  if (after?.owner !== 'sara_migration_admin') {
    throw new DbV1Error(
      'CREATE_MONTHLY_PARTITION_OWNER_INCOMPLETE',
      'public.create_monthly_partition(text, date) is not owned by sara_migration_admin after the ownership convergence'
    )
  }
  process.stdout.write(
    `[db-v1] create_monthly_partition: ownership converged from ${before.owner} to sara_migration_admin\n`
  )
  return true
}

// TD-017 / plans 24.6 and 24.2 S1. The baseline leaves these SECURITY DEFINER functions executable
// by anon/authenticated (some also by PUBLIC). They run with their owner's privileges, so
// unlike create_monthly_partition their owner is NOT moved: an administrator REVOKEs instead.
//
//   fresh / adopt-v1  connect as a superuser -- REVOKE here, before Flyway starts.
//   migrate           connects as sara_migration_executor -- refuse HERE, naming the statements, so the
//                     refusal leaves the Flyway history untouched.
//
// A database whose grants were already removed by hand (Demo) needs nothing. Idempotent.
const readDefinerExposureState = async (context, signatures) => {
  const result = await context.client.query(
    `SELECT target.signature,
            owner_role.rolname AS owner,
            EXISTS (
              SELECT 1
                FROM pg_catalog.aclexplode(
                       COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
                     ) AS privilege
                LEFT JOIN pg_catalog.pg_roles AS grantee_role ON grantee_role.oid = privilege.grantee
               WHERE privilege.privilege_type = 'EXECUTE'
                 AND (privilege.grantee = 0 OR grantee_role.rolname IN ('anon', 'authenticated'))
            ) AS exposed,
            COALESCE((SELECT role_record.rolsuper FROM pg_catalog.pg_roles AS role_record
                       WHERE role_record.rolname = current_user), false)
              OR pg_catalog.pg_has_role(current_user, routine.proowner, 'USAGE') AS can_revoke
       FROM pg_catalog.unnest($1::text[]) AS target(signature)
       JOIN pg_catalog.pg_proc AS routine ON routine.oid = pg_catalog.to_regprocedure(target.signature)
       JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = routine.proowner`,
    [signatures]
  )
  return result.rows
}

const convergeDefinerFunctionAccess = async (context) => {
  const history = await readHistoryState(context.client)
  const signatures = [
    [DEFINER_EXPOSURE_MIGRATION_SCRIPT, DEFINER_EXPOSURE_FUNCTIONS],
    [DEFINER_EXPOSURE_REST_MIGRATION_SCRIPT, DEFINER_EXPOSURE_REST_FUNCTIONS],
  ]
    .filter(([pattern]) =>
      definerExposureRevokePending(history?.rows, context.expectedHistory.rows, pattern)
    )
    .flatMap(([, functions]) => functions)
  if (signatures.length === 0) return false
  // The NOINHERIT executor cannot revoke as sara_migration_admin on this connection.
  // Flyway SET ROLEs to that owner and the migration closes its functions itself.
  // fresh/adopt-v1 use an administrator and converge every exposed function here.
  const needsAdminConvergence = (row) =>
    row.exposed === true && (row.can_revoke === true || row.owner !== 'sara_migration_admin')
  const exposed = (await readDefinerExposureState(context, signatures)).filter(
    needsAdminConvergence
  )
  if (exposed.length === 0) return false
  const blocked = exposed.filter((row) => row.can_revoke !== true)
  if (blocked.length > 0) {
    throw new DbV1Error(
      'DEFINER_FUNCTION_EXPOSURE_REVOKE_REQUIRED',
      `${blocked.map((row) => row.signature).join(', ')} still grant EXECUTE to anon, authenticated or ` +
        'PUBLIC; the pending revoke migration needs that gone first, and migrate connects as ' +
        'sara_migration_executor, which cannot act as the owner. Run, once, as an administrator on this ' +
        `cluster: ${blocked.map((row) => definerExposureRemedy(row.signature)).join(' ')}`
    )
  }
  for (const row of exposed) await context.client.query(definerExposureRemedy(row.signature))
  const stillExposed = (await readDefinerExposureState(context, signatures)).filter(
    needsAdminConvergence
  )
  if (stillExposed.length > 0) {
    throw new DbV1Error(
      'DEFINER_FUNCTION_EXPOSURE_INCOMPLETE',
      `${stillExposed.map((row) => row.signature).join(', ')} still grant EXECUTE to anon, authenticated or PUBLIC after the revoke convergence`
    )
  }
  process.stdout.write(
    `[db-v1] definer functions: EXECUTE revoked from PUBLIC, anon, authenticated on ${exposed
      .map((row) => row.signature)
      .join(', ')}\n`
  )
  return true
}

// The functions belong to `postgres`, whose auth.* rights they use, so Flyway's role cannot
// create them. fresh / adopt-v1 connect as a superuser and run the file here; Flyway then only checks it.
// migrate refuses HERE, so the refusal leaves the Flyway history untouched. A database where an
// administrator already ran the file (Demo) needs nothing.
const convergeOwnSignIns = async (context) => {
  const history = await readHistoryState(context.client)
  const expected = context.expectedHistory.rows
  if (!definerExposureRevokePending(history?.rows, expected, OWN_SIGN_INS_MIGRATION_SCRIPT)) return false
  const { rows } = await context.client.query(
    `SELECT pg_catalog.to_regprocedure('public.auth_own_sessions_end_v1(uuid,text,uuid)') IS NOT NULL AS present,
            pg_catalog.pg_has_role(current_user, 'postgres', 'USAGE') AS can_create`
  )
  if (rows[0].present) return false
  const script = expected.find((row) => OWN_SIGN_INS_MIGRATION_SCRIPT.test(String(row.script))).script
  const file = `database/migrations/${script}`
  if (!rows[0].can_create) {
    throw new DbV1Error(
      'OWN_SIGN_INS_ADMINISTRATOR_REQUIRED',
      `${file} creates functions for postgres, and migrate connects as sara_migration_executor, which cannot. ` +
        `Run, once, as an administrator on this cluster, then repeat migrate: psql -v ON_ERROR_STOP=1 -1 -f ${file}`
    )
  }
  await runPsqlFile({ context, file, singleTransaction: true })
  return true
}

const migrateAndVerify = async (context, afterMigrate) => {
  try {
    const history = await readHistoryState(context.client)
    requireEpochRegistration(context, await readEpochState(context.client), history, {
      allowExpectedPrefix: true,
    })
    await convergeBoardReferenceGrant(context)
    await convergeContactViewOwnership(context)
    await convergeCreateMonthlyPartitionAccess(context)
    await convergeDefinerFunctionAccess(context)
    await convergeOwnSignIns(context)
    await runFlyway({ command: 'migrate', context })
  } finally {
    await afterMigrate?.()
  }
  await runFlyway({ command: 'validate', context })
  const history = await readHistoryState(context.client)
  assertHistoryState(history, context.expectedHistory)
  await verifySql({ context, phase: 'registered', quiet: false })
  requireEpochRegistration(context, await readEpochState(context.client), history)
}

const reportTarget = (context, epoch, history) => {
  process.stdout.write(
    `${JSON.stringify(
      {
        database: context.identity.database,
        database_oid: context.identity.databaseOid,
        epoch,
        flyway: {
          history: history === null ? 'not-registered' : 'registered',
          history_sha256: history?.flywayHistorySha256 ?? null,
          image: context.lock.image,
          manifest_digest: context.lock.manifest_digest,
          version: context.lock.version,
        },
        role: context.identity.role,
        server_address: context.identity.serverAddress,
        server_port: context.identity.serverPort,
        system_identifier: context.identity.systemIdentifier,
        target_class: context.target.targetClass,
      },
      null,
      2
    )}\n`
  )
}

const status = async (context) => {
  const epochState = await readEpochState(context.client)
  const history = await readHistoryState(context.client)
  const epoch =
    epochState === null
      ? null
      : validateEpochState({
          historySha256: history?.flywayHistorySha256 ?? null,
          manifest: context.manifest,
          state: epochState,
        })
  if (epoch === null && history !== null) {
    throw new DbV1Error(
      'PREMATURE_FLYWAY_HISTORY',
      'Flyway history exists without an independently verified Schema V1 epoch'
    )
  }
  if (history === null) await runFlywayVersion(context.lock)
  else {
    assertHistoryState(history, context.expectedHistory, { allowExpectedPrefix: true })
    await runFlyway({ command: 'info', context })
  }
  reportTarget(context, epoch, history)
}

const pending = async (context) => {
  const history = await readHistoryState(context.client)
  const epoch = requireEpochRegistration(context, await readEpochState(context.client), history, {
    allowExpectedPrefix: true,
  })
  process.stdout.write(
    `${JSON.stringify({
      schema: 'sara.schema-v1-pending.v1',
      baseline_package_sha256: context.manifest.packageSha256,
      current_flyway_history_sha256: history.flywayHistorySha256,
      current_row_count: history.rows.length,
      database: context.identity.database,
      database_oid: context.identity.databaseOid,
      expected_flyway_history_sha256: context.expectedHistory.flywayHistorySha256,
      expected_row_count: context.expectedHistory.rows.length,
      host: context.target.host,
      migration_set_sha256: context.expectedHistory.migrationSetSha256,
      pending: history.rows.length < context.expectedHistory.rows.length,
      release_commit_sha: context.releaseCommitSha,
      role: context.identity.role,
      schema_epoch: epoch.epoch,
      server_address: context.identity.serverAddress,
      server_port: context.identity.serverPort,
      system_identifier: context.identity.systemIdentifier,
      target_class: context.target.targetClass,
    })}\n`
  )
}

const verify = async (context) => {
  const history = await readHistoryState(context.client)
  const epoch = requireEpochRegistration(context, await readEpochState(context.client), history)
  await runFlyway({ command: 'validate', context })
  await verifySql({ context, phase: 'registered', quiet: false })
  requireEpochRegistration(
    context,
    await readEpochState(context.client),
    await readHistoryState(context.client)
  )
  reportTarget(context, epoch, history)
}

// The shared forward-migration proof bundle -- a fresh full backup, an independent restore
// proof, and every artifact handed over on root-opened descriptors -- is the ceremony the
// one-time Schema V1 adoption needed. It is disproportionate for a routine forward migration:
// it costs a full dump and restore of a 22 GB database inside a 24-hour window for every
// migration however small, and it has never been executed once -- the live history holds a
// single adoption row, and nothing in this repository ever opened those descriptors.
// Decided 2026-09-17, on a beta with no real users and healthy nightly offsite backups:
// the routine path authorizes exactly like every other target class, which still binds the
// expected history, the baseline manifest, the release commit and the proven target identity.
// Set SARA_DB_V1_REQUIRE_MIGRATION_PROOF=1 to demand the full bundle again -- that is the
// switch to flip once real user data is at stake. Be aware of what that switch does NOT yet
// buy: nothing in this repository opens those five descriptors, and the Schema V1 evidence
// producer additionally insists on an offsite upload to the production repository, so turning
// the opt-in on today makes shared migrations impossible rather than safer. The validator and
// its tests are kept whole so that the remaining producer is the only thing left to build.
const sharedMigrationProofBundleRequired = () =>
  process.env.SARA_DB_V1_REQUIRE_MIGRATION_PROOF === '1'

const migrate = async (context) => {
  const currentHistory = await readHistoryState(context.client)
  requireEpochRegistration(context, await readEpochState(context.client), currentHistory, {
    allowExpectedPrefix: true,
  })
  if (context.target.targetClass === 'shared' && sharedMigrationProofBundleRequired()) {
    const proofDescriptorContract = Object.freeze({
      SARA_DB_V1_MUTATION_AUTHORIZATION_FD: 8,
      SARA_DB_V1_BACKUP_EVIDENCE_FD: 10,
      SARA_DB_V1_BACKUP_ARTIFACT_FD: 11,
      SARA_DB_V1_RESTORE_PROOF_FD: 12,
      SARA_DB_V1_RESTORE_MANIFEST_FD: 13,
    })
    if (process.env.SARA_DB_V1_MUTATION_AUTHORIZATION !== undefined) {
      throw new DbV1Error(
        'INVALID_MIGRATION_PROOF',
        'shared migration authorization must use the root-opened descriptor boundary'
      )
    }
    const mutationAuthorization = readInheritedDescriptor({
      environmentName: 'SARA_DB_V1_MUTATION_AUTHORIZATION_FD',
      expectedDescriptor: proofDescriptorContract.SARA_DB_V1_MUTATION_AUTHORIZATION_FD,
      label: 'mutation authorization',
      maximumBytes: 4_096,
    })
    const backupEvidence = readRootOpenedArtifactDescriptor({
      environmentName: 'SARA_DB_V1_BACKUP_EVIDENCE_FD',
      expectedDescriptor: proofDescriptorContract.SARA_DB_V1_BACKUP_EVIDENCE_FD,
      json: true,
      label: 'backup evidence',
      maximumBytes: 2 * 1024 * 1024,
    })
    if (/[\r\n]/u.test(mutationAuthorization)) {
      throw new DbV1Error(
        'INVALID_MIGRATION_PROOF',
        'mutation authorization descriptor content is invalid'
      )
    }
    const backupSize = backupEvidence.document?.backup?.bytes
    const restoreManifestSize = backupEvidence.document?.restore_proof?.restore_manifest_bytes
    if (
      !Number.isSafeInteger(backupSize) ||
      backupSize < 1 ||
      !Number.isSafeInteger(restoreManifestSize) ||
      restoreManifestSize < 1
    ) {
      throw new DbV1Error('INVALID_MIGRATION_PROOF', 'backup evidence does not bind artifact sizes')
    }
    const backup = readRootOpenedArtifactDescriptor({
      environmentName: 'SARA_DB_V1_BACKUP_ARTIFACT_FD',
      exactBytes: backupSize,
      expectedDescriptor: proofDescriptorContract.SARA_DB_V1_BACKUP_ARTIFACT_FD,
      label: 'backup artifact',
      maximumBytes: Number.MAX_SAFE_INTEGER,
    })
    const restoreProof = readRootOpenedArtifactDescriptor({
      environmentName: 'SARA_DB_V1_RESTORE_PROOF_FD',
      expectedDescriptor: proofDescriptorContract.SARA_DB_V1_RESTORE_PROOF_FD,
      json: true,
      label: 'restore proof',
      maximumBytes: 2 * 1024 * 1024,
    })
    const restoreManifest = readRootOpenedArtifactDescriptor({
      environmentName: 'SARA_DB_V1_RESTORE_MANIFEST_FD',
      exactBytes: restoreManifestSize,
      expectedDescriptor: proofDescriptorContract.SARA_DB_V1_RESTORE_MANIFEST_FD,
      json: true,
      label: 'restore manifest',
      maximumBytes: 16 * 1024 * 1024,
    })
    validateSharedMigrationProofBundle({
      artifacts: { backup, backupEvidence, restoreManifest, restoreProof },
      currentHistory,
      expectedHistory: context.expectedHistory,
      identity: context.identity,
      manifest: context.manifest,
      mutationAuthorization,
      now: new Date(),
      releaseBinding: context.adoptionReleaseBinding,
      releaseCommitSha: context.releaseCommitSha,
      target: context.target,
    })
  } else {
    assertMutationAuthorization({
      command: 'migrate',
      environment: process.env,
      expectedHistory: context.expectedHistory,
      manifest: context.manifest,
      releaseCommitSha: context.releaseCommitSha,
      target: context.target,
    })
  }
  await migrateAndVerify(context)
}

const readInheritedDescriptor = ({ environmentName, expectedDescriptor, label, maximumBytes }) => {
  const descriptorValue = process.env[environmentName]
  if (descriptorValue !== String(expectedDescriptor)) {
    throw new DbV1Error('INVALID_MIGRATION_PROOF', `${label} descriptor is absent or malformed`)
  }
  const descriptor = Number(descriptorValue)
  let value
  try {
    const stat = fstatSync(descriptor)
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      stat.nlink !== 1 ||
      ![0o400, 0o600].includes(stat.mode & 0o777) ||
      stat.size < 1 ||
      stat.size > maximumBytes
    ) {
      throw new Error('invalid descriptor identity')
    }
    value = readFileSync(descriptor, 'utf8')
  } catch {
    throw new DbV1Error(
      'INVALID_MIGRATION_PROOF',
      `${label} descriptor is not an owner-only bounded regular file`
    )
  }
  if (value.endsWith('\r\n')) value = value.slice(0, -2)
  else if (value.endsWith('\n')) value = value.slice(0, -1)
  if (value.length === 0 || Buffer.byteLength(value, 'utf8') > maximumBytes || /\0/u.test(value)) {
    throw new DbV1Error('INVALID_MIGRATION_PROOF', `${label} descriptor content is invalid`)
  }
  return value
}

const readRootOpenedArtifactDescriptor = ({
  environmentName,
  exactBytes,
  expectedDescriptor,
  json = false,
  label,
  maximumBytes,
}) => {
  const descriptorValue = process.env[environmentName]
  if (descriptorValue !== String(expectedDescriptor)) {
    throw new DbV1Error('INVALID_MIGRATION_PROOF', `${label} descriptor is absent or malformed`)
  }
  const descriptor = Number(descriptorValue)
  let before
  try {
    before = fstatSync(descriptor)
  } catch {
    throw new DbV1Error('INVALID_MIGRATION_PROOF', `${label} descriptor cannot be inspected`)
  }
  if (
    !before.isFile() ||
    before.uid !== 0 ||
    before.gid !== 0 ||
    before.nlink !== 1 ||
    ![0o400, 0o600].includes(before.mode & 0o777) ||
    before.size < 1 ||
    before.size > maximumBytes ||
    (exactBytes !== undefined && before.size !== exactBytes)
  ) {
    throw new DbV1Error(
      'INVALID_MIGRATION_PROOF',
      `${label} descriptor is not a root-owned bounded regular file`
    )
  }
  const digest = createHash('sha256')
  const chunks = json ? [] : null
  const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, before.size))
  let position = 0
  try {
    while (position < before.size) {
      const length = Math.min(buffer.length, before.size - position)
      const count = readSync(descriptor, buffer, 0, length, position)
      if (count !== length) throw new Error('short positional read')
      const chunk = buffer.subarray(0, count)
      digest.update(chunk)
      if (chunks) chunks.push(Buffer.from(chunk))
      position += count
    }
  } catch {
    throw new DbV1Error('INVALID_MIGRATION_PROOF', `${label} descriptor cannot be read exactly`)
  }
  const after = fstatSync(descriptor)
  for (const key of ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs']) {
    if (after[key] !== before[key]) {
      throw new DbV1Error(
        'INVALID_MIGRATION_PROOF',
        `${label} descriptor identity changed while it was read`
      )
    }
  }
  const result = { sha256: digest.digest('hex'), size: before.size }
  if (!chunks) return Object.freeze(result)
  const bytes = Buffer.concat(chunks)
  let document
  try {
    document = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new DbV1Error('INVALID_MIGRATION_PROOF', `${label} descriptor is not valid JSON`)
  }
  return Object.freeze({ ...result, bytes, document })
}

const prepareAdoptionRestore = async (context) => {
  if (context.target.targetClass !== 'disposable') {
    throw new DbV1Error(
      'ADOPTION_RESTORE_PREPARATION_DENIED',
      'adoption restore preparation is restricted to the governed disposable runtime'
    )
  }
  const state = await context.client.query(`
    SELECT NOT EXISTS (
             SELECT 1
             FROM pg_catalog.pg_class AS relation
             JOIN pg_catalog.pg_namespace AS namespace
               ON namespace.oid = relation.relnamespace
             WHERE namespace.nspname = 'public'
               AND relation.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
               AND relation.relname <> 'spatial_ref_sys'
           ) AS public_empty,
           pg_catalog.to_regclass('public.sara_v1_epoch') IS NULL AS epoch_absent,
           pg_catalog.to_regclass('sara_migrations.flyway_schema_history') IS NULL
             AS history_absent
  `)
  if (
    state.rowCount !== 1 ||
    !state.rows[0]?.public_empty ||
    !state.rows[0]?.epoch_absent ||
    !state.rows[0]?.history_absent
  ) {
    throw new DbV1Error(
      'ADOPTION_RESTORE_TARGET_NOT_EMPTY',
      'adoption restore preparation requires an empty pre-restore database without V1 state'
    )
  }
  await runPsqlFile({ context, file: PREPARE_ADOPTION_RESTORE_SQL })
}

const parseOwnershipScope = (result) => {
  const [row] = result.rows
  return JSON.parse(row === undefined ? '[]' : (Object.values(row)[0] ?? '[]'))
}

// A fresh database is built from `database/schema-v1/schema.sql`, whose text still describes the
// pre-#1065 ownership: `postgres` owns most of `public`. The live shared database was transferred
// to `sara_migration_admin` on 2026-09-16 so that Flyway — which connects as that role — can alter
// what it owns. Without this step a fresh CI database and the live database disagree, and any
// migration that asserts the transferred ownership fails on the fresh path only.
//
// This runs after the pinned baseline package is applied and before `flyway migrate`, and it edits
// no manifest-pinned payload, so it needs no epoch rebind. `supabase_admin` — the role the fresh
// lifecycle connects as — is the cluster superuser, which is what makes the reassignment legal;
// `postgres` is not a member of `sara_migration_admin` and could not perform it.
//
// The scope is re-derived from the catalog on every run rather than replayed, which is what makes
// it idempotent: a second pass finds nothing still owned by the source role and issues no DDL. The
// two exclusions it inherits from the shared module — SECURITY DEFINER functions, and the four
// relations `verify.sql` pins by name — are what keep `verify.sql` passing in the registered phase.
const transferBaselineOwnership = async (context) => {
  const binding = literalBinding()
  const scope = parseOwnershipScope(await context.client.query(buildScopeQuery(binding)))
  const sql = wrapTransferStatements(scope.map((row) => row.ddl))
  if (sql !== null) await context.client.query(sql)
  // Independent end-state read: it re-counts from the same catalogs through a different query, so
  // it cannot inherit an optimistic assumption from the mutation above.
  const remaining = parseOwnershipScope(await context.client.query(buildVerificationQuery(binding)))
  if (remaining.length > 0) {
    throw new DbV1Error(
      'BASELINE_OWNERSHIP_INCOMPLETE',
      `${remaining.length} public object(s) remain owned by ${SOURCE_OWNER} after the baseline ownership transfer`
    )
  }
  process.stdout.write(
    `[db-v1] baseline ownership: transferred ${scope.length} object(s) from ${SOURCE_OWNER} to ${TARGET_OWNER}\n`
  )
  return scope.length
}

const prepareSelfHostedDatabase = async ({ client }, existingEpoch) => {
  let epochOrigin = null
  let tenants = 0
  if (existingEpoch !== null) {
    const result = await client.query(`SELECT (SELECT min(origin) FROM public.sara_v1_epoch) AS origin,
      (SELECT count(*) FROM public.tenant)::integer AS tenants`)
    epochOrigin = String(result.rows[0].origin)
    tenants = result.rows[0].tenants
  }
  const { rows: [state] } = await client.query(selfHostedDatabaseStateSql)
  const stage = classifySelfHostedDatabaseState({ epochOrigin, state, tenants })
  // PostgREST reloads its schema cache after every DDL statement. Those reads hold a snapshot that
  // CREATE INDEX CONCURRENTLY waits for, up to the lock timeout, and a failed migration is final here.
  const rest = await client.query(
    "SELECT 1 FROM pg_catalog.pg_stat_activity WHERE usename = 'authenticator' LIMIT 1"
  )
  if (rest.rowCount > 0) {
    process.stderr.write('[db-v1] WARNING: Supabase REST is connected. Stop it while the schema is created, or an index migration can time out.\n')
  }
  if (stage === 'resumable') return
  // RESTRICT is PostgreSQL's own proof: it refuses as soon as anything still lives in public.
  await client.query(`
    BEGIN;
    DROP SCHEMA public RESTRICT;
    CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;
    CREATE ROLE sara_platform_admin
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD NULL;
    COMMIT;
  `).catch(async (error) => {
    await client.query('ROLLBACK')
    throw error
  })
}

const fresh = async (context) => {
  const demoBootstrap = context.target.targetClass === 'demo-bootstrap'
  const selfHosted = context.target.targetClass === 'self-hosted'
  const completeFresh = async () => {
    await transferBaselineOwnership(context)
    // The board tables stay supabase_admin-owned through the baseline. Live hands them to
    // sara_migration_admin with the reviewed script below (owner decision 5A); Fresh runs the same
    // script, after the column grant it renames, so CI proves the state live will be in.
    await convergeBoardReferenceGrant(context)
    await runPsqlFile({ context, file: BOARD_OWNERSHIP_TRANSFER_SQL })
    // Live already has pg_trgm in public (created by the database owner); migrations such as
    // V20261112193500 refuse to run without it. A disposable test database gets the same
    // prerequisite from the cluster superuser, before the first Flyway migrate.
    if (context.target.targetClass === 'disposable' || selfHosted) {
      if (selfHosted) {
        // Both are cluster-owner grants that no migration can issue: the platform login's membership
        // and the canonical invitation cipher in `extensions`.
        await context.client.query(`
          GRANT sara_app TO sara_platform_admin WITH INHERIT TRUE;
          GRANT USAGE ON SCHEMA extensions TO sara_app;
        `)
      }
      await context.client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public')
      // S117 alters policies on these five baseline tables as sara_migration_admin.
      // Shared targets have their separately approved ownership preflight.
      await context.client.query(`
        DO $s117_fresh_ownership$
        BEGIN
          ALTER TABLE public.contact_email_import_candidate OWNER TO sara_migration_admin;
          ALTER TABLE public.evidence_research_event OWNER TO sara_migration_admin;
          ALTER TABLE public.tool_broker_write_audit OWNER TO sara_migration_admin;
          ALTER TABLE public.tool_broker_write_command OWNER TO sara_migration_admin;
          ALTER TABLE public.tool_broker_write_proposal OWNER TO sara_migration_admin;
        END
        $s117_fresh_ownership$;
      `)
      // V20261119090000 recreates the trigger. The baseline grants no EXECUTE on its function
      // to sara_migration_admin. On Demo the migration was applied as an administrator.
      await context.client.query(
        'GRANT EXECUTE ON FUNCTION public.enforce_integration_account_oauth_credential_scope() TO sara_migration_admin'
      )
      await migrateAndVerify(context, async () => {
        await context.client.query(
          'REVOKE EXECUTE ON FUNCTION public.enforce_integration_account_oauth_credential_scope() FROM sara_migration_admin'
        )
      })
      return
    }
    await migrateAndVerify(context)
  }
  if (!demoBootstrap) {
    assertMutationAuthorization({
      command: 'fresh',
      environment: process.env,
      manifest: context.manifest,
      target: context.target,
    })
  }
  const existingEpoch = await readEpochState(context.client)
  if (selfHosted) await prepareSelfHostedDatabase(context, existingEpoch)
  if (demoBootstrap) {
    if (existingEpoch !== null) {
      throw new DbV1Error(
        'DEMO_DB_BOOTSTRAP_TARGET_NOT_EMPTY',
        'Demo bootstrap requires an empty Schema V1 target'
      )
    }
    if (
      await tryVerifySql({
        context,
        phase: 'fresh-pre-registration',
      })
    ) {
      throw new DbV1Error(
        'DEMO_DB_BOOTSTRAP_TARGET_NOT_EMPTY',
        'Demo bootstrap refuses a database that already verifies as Schema V1'
      )
    }
    await captureDemoBootstrapPreflight(context)
    await prepareDemoBootstrapPlatform(context)
    await runDemoBootstrapFreshCompletion({
      baselineFiles: context.manifest.files.slice(0, 3),
      applyBaselineFile: (file) =>
        runPsqlFile({
          context,
          file: file.path,
          singleTransaction: file.path === REFERENCE_SEEDS_SQL,
        }),
      verifyBaseline: () => verifySql({ context, phase: 'fresh-pre-registration', quiet: false }),
      registerEpoch: () => registerEpoch({ context, origin: 'fresh' }),
      ensureFlywayBaseline: () => ensureFlywayBaseline(context),
      requireEpochRegistration: async () =>
        requireEpochRegistration(
          context,
          await readEpochState(context.client),
          await readHistoryState(context.client),
          { allowExpectedPrefix: true }
        ),
      complete: completeFresh,
    })
    return
  } else if (existingEpoch === null) {
    const alreadyVerified = await tryVerifySql({
      context,
      phase: 'fresh-pre-registration',
    })
    if (!alreadyVerified) {
      const empty = await inspectFreshInstallableState(context.client)
      if (!empty.installable || !empty.history_absent) {
        throw new DbV1Error(
          'FRESH_TARGET_NOT_EMPTY',
          'target is neither an empty disposable database nor an independently verified V1 database'
        )
      }
      for (const file of context.manifest.files.slice(0, 3)) {
        await runPsqlFile({
          context,
          file: file.path,
          singleTransaction: file.path === REFERENCE_SEEDS_SQL,
        })
      }
      await verifySql({ context, phase: 'fresh-pre-registration', quiet: false })
    }
    await registerEpoch({ context, origin: 'fresh' })
    await ensureFlywayBaseline(context)
  } else {
    await validatePendingEpochRegistration(context, existingEpoch)
    await ensureFlywayBaseline(context)
    requireEpochRegistration(
      context,
      await readEpochState(context.client),
      await readHistoryState(context.client),
      { allowExpectedPrefix: true }
    )
  }
  await completeFresh()
}

const demoProvisionAppRole = async (context) => {
  const history = await readHistoryState(context.client)
  requireEpochRegistration(context, await readEpochState(context.client), history)
  await installDemoAppRoleCredential({
    client: context.client,
    target: context.target,
    password: process.env.DEMO_SARA_APP_PASSWORD,
  })
  process.stdout.write(
    `${JSON.stringify({
      schema: 'sara.demo-app-role-credential.v1',
      role: 'sara_app',
      database: context.identity.database,
      database_oid: context.identity.databaseOid,
      system_identifier: context.identity.systemIdentifier,
      flyway_history_sha256: history.flywayHistorySha256,
    })}\n`
  )
}

const adoptV1 = async (context) => {
  assertMutationAuthorization({
    command: 'adopt-v1',
    environment: process.env,
    manifest: context.manifest,
    releaseBinding: context.adoptionReleaseBinding,
    target: context.target,
  })
  await validateSharedAdoptionEvidence(context)
  const initialState = await inspectAdoptionState(context)
  const route = adoptionRoute(initialState)
  if (route === 'validate-only') {
    await prepareAdoptionMutationBoundary(context)
    const epochState = await readEpochState(context.client)
    await validatePendingEpochRegistration(context, epochState)
    await prepareAdoptionMutationBoundary(context)
    await ensureFlywayBaseline(context)
    requireEpochRegistration(
      context,
      await readEpochState(context.client),
      await readHistoryState(context.client),
      { allowExpectedPrefix: true }
    )
    await prepareAdoptionMutationBoundary(context)
    await migrateAndVerify(context)
    return
  }
  const evidenceDirectory = adoptionEvidenceDirectory(context, route === 'finalizer-only')
  await prepareAdoptionMutationBoundary(context)
  let before
  if (route === 'apply-upgrade') {
    await runPsqlFile({ context, file: CUTOVER_PREFLIGHT_SQL })
    if ((await inspectAdoptionState(context)) !== 'apply_candidate') {
      throw new DbV1Error(
        'ADOPTION_STATE_CHANGED',
        'cutover state changed after preflight and before evidence capture'
      )
    }
    before = await captureDataEvidence(context)
    before = retainDataEvidence(context, evidenceDirectory, 'before', before)
    await prepareAdoptionMutationBoundary(context)
    await runPsqlFile({ context, file: CUTOVER_UPGRADE_SQL })
    if ((await inspectAdoptionState(context)) !== 'verification_candidate') {
      throw new DbV1Error(
        'ADOPTION_STATE_CHANGED',
        'cutover did not reach the exact marker-free verification candidate state'
      )
    }
  } else {
    before = readPreEvidence(context, evidenceDirectory)
  }
  await prepareAdoptionMutationBoundary(context)
  await runPsqlFile({ context, file: FINALIZE_VERIFICATION_CANDIDATE_SQL })
  if ((await inspectAdoptionState(context)) !== 'verification_candidate') {
    throw new DbV1Error(
      'ADOPTION_STATE_CHANGED',
      'finalization left the exact marker-free verification candidate state'
    )
  }
  const after = await captureDataEvidence(context)
  assertEvidenceTarget(context, after)
  compareDataEvidence(before, after)
  const retainedAfter = retainDataEvidence(context, evidenceDirectory, 'after', after)
  compareDataEvidence(before, retainedAfter)
  await verifySql({ context, phase: 'pre-registration', quiet: false })
  await prepareAdoptionMutationBoundary(context)
  await registerEpoch({ context, origin: 'adopted' })
  await prepareAdoptionMutationBoundary(context)
  await ensureFlywayBaseline(context)
  await prepareAdoptionMutationBoundary(context)
  await migrateAndVerify(context)
}

const usage = () => {
  process.stderr.write(`Usage: node scripts/db-v1/cli.mjs <${COMMANDS.join('|')}>\n`)
}

const resolveReleaseCommit = ({ command, target }) => {
  const rootBoundaryCommit = process.env.SARA_DB_V1_RELEASE_COMMIT_SHA
  if (rootBoundaryCommit !== undefined) {
    if (
      target.targetClass !== 'shared' ||
      (command !== 'pending' && command !== 'migrate') ||
      !/^[0-9a-f]{40}$/u.test(rootBoundaryCommit)
    ) {
      throw new DbV1Error(
        'RELEASE_IDENTITY_REQUIRED',
        'root-boundary release identity is malformed or invalid for this command'
      )
    }
    return rootBoundaryCommit
  }
  return resolveRepositoryReleaseCommit({
    requireClean: target.targetClass === 'shared',
    rootPath: ROOT_PATH,
  })
}

const proveDisposableRuntime = (context) => {
  process.stdout.write(
    `${JSON.stringify({
      container_id: context.target.runtime.containerId,
      database: context.target.expectedDatabase,
      database_oid: context.target.expectedDatabaseOid,
      runtime_identity: context.target.runtime.identity,
      server_address: context.identity.serverAddress,
      server_port: context.identity.serverPort,
      system_identifier: context.identity.systemIdentifier,
    })}\n`
  )
}

const main = async () => {
  const [command, ...extra] = process.argv.slice(2)
  if (!COMMANDS.includes(command) || extra.length !== 0) {
    usage()
    process.exitCode = 2
    return
  }
  const configuredTarget = parseTargetConfiguration(process.env)
  const demoBootstrap = configuredTarget.targetClass === 'demo-bootstrap'
  const selfHosted = configuredTarget.targetClass === 'self-hosted'
  if (selfHosted && !SELF_HOSTED_COMMANDS.includes(command)) {
    throw new DbV1Error(
      'SELF_HOSTED_ACTION_DENIED',
      `self-hosted is available only for ${SELF_HOSTED_COMMANDS.join(', ')}; use shared to migrate`
    )
  }
  if (
    (demoBootstrap &&
      ![
        'fresh',
        'demo-bootstrap-preflight',
        'demo-provision-app-role',
        'pending',
        'migrate',
        'verify',
      ].includes(command)) ||
    (!demoBootstrap && ['demo-bootstrap-preflight', 'demo-provision-app-role'].includes(command))
  ) {
    throw new DbV1Error(
      'DEMO_BOOTSTRAP_ACTION_DENIED',
      'Demo bootstrap target class is available only for its exact bootstrap and registered V1 actions'
    )
  }
  if (demoBootstrap && (typeof process.geteuid !== 'function' || process.geteuid() !== 0)) {
    throw new DbV1Error(
      'DEMO_BOOTSTRAP_AUTHORIZATION_REQUIRED',
      'Demo bootstrap target requires the root-owned runtime controller'
    )
  }
  if (command === 'prove-disposable-runtime') {
    assertDisposableTargetCandidate(configuredTarget)
  }
  const manifest = loadBaselineManifest(ROOT_PATH)
  const lock = loadFlywayLock(ROOT_PATH)
  const expectedHistory = loadExpectedFlywayHistory(ROOT_PATH)
  assertManifestToolchain({ lock, manifest })
  const demoRuntime = demoBootstrap ? loadDemoRuntimeContract(manifest) : null
  const cutover =
    command === 'adopt-v1' || (command === 'migrate' && configuredTarget.targetClass === 'shared')
      ? loadCutoverManifest(ROOT_PATH)
      : null
  if (cutover !== null) assertCutoverToolchain({ cutover, manifest })
  const { client, identity } = await connectAndProveTarget(configuredTarget, manifest)
  try {
    const inspection = await inspectTargetContainer(configuredTarget)
    const classification = classifyGovernedTarget({
      identity,
      inspection,
      manifest,
      runtimeContract: demoRuntime?.contract,
      target: configuredTarget,
    })
    const target = Object.freeze({
      ...configuredTarget,
      ...(demoBootstrap || selfHosted
        ? {
            expectedDatabaseOid: identity.databaseOid,
            expectedServerAddress: identity.serverAddress,
            expectedSystemIdentifier: identity.systemIdentifier,
          }
        : {}),
      ...classification,
    })
    const releaseCommitSha = demoBootstrap
      ? resolveRepositoryReleaseCommit({ requireClean: true, rootPath: ROOT_PATH })
      : command === 'adopt-v1' ||
          ((command === 'migrate' || command === 'pending') && target.targetClass === 'shared')
        ? resolveReleaseCommit({ command, target })
        : null
    const adoptionReleaseBinding =
      cutover === null
        ? null
        : schemaV1AdoptionReleaseBinding({
            cutover,
            manifest,
            releaseCommitSha,
          })
    const context = {
      adoptionReleaseBinding,
      client,
      cutover,
      evidenceDirectory: demoRuntime?.evidenceDirectory ?? null,
      expectedHistory,
      identity,
      lock,
      manifest,
      releaseCommitSha,
      runtimeContract: demoRuntime?.contract ?? null,
      runtimeContractSha256: demoRuntime?.sha256 ?? null,
      target,
    }
    assertCommandRole({ command, target })
    if (command === 'prove-disposable-runtime') proveDisposableRuntime(context)
    else {
      await proveDisposableDatabaseIdentity(context)
      await assertMigrationExecutorHbaBoundary(context, command)
      if (command === 'demo-bootstrap-preflight') await emitDemoBootstrapPreflight(context)
      else if (command === 'demo-provision-app-role') await demoProvisionAppRole(context)
      else if (command === 'status') await status(context)
      else if (command === 'pending') await pending(context)
      else if (command === 'verify') await verify(context)
      else if (command === 'migrate') await migrate(context)
      else if (command === 'fresh') await fresh(context)
      else if (command === 'prepare-adoption-restore') await prepareAdoptionRestore(context)
      else if (command === 'adopt-v1') await adoptV1(context)
      else throw new DbV1Error('UNSUPPORTED_COMMAND', 'command has no Schema V1 handler')
    }
  } finally {
    await client.end()
  }
}

const invoke = async () => {
  if (
    process.argv[2] === 'adopt-v1' &&
    process.argv.length === 3 &&
    process.env.SARA_DB_V1_TARGET_CLASS === 'shared' &&
    !process.env.SARA_DB_V1_ADOPTION_LEASE_TRANSACTION_ID
  ) {
    const { runAdoptionUnderLease } = await import('./schema-v1-runtime-controller.mjs')
    runAdoptionUnderLease({
      args: ['adopt-v1'],
      environment: process.env,
      scriptPath: fileURLToPath(import.meta.url),
    })
    return
  }
  await main()
}

invoke().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`[db-v1] ERROR: ${message}\n`)
  process.exitCode = 1
})
