#!/usr/bin/env node

// Governed runner for PLAT-101 installation storage template v2 (W1-C).
//
// The template (plugin-installation-storage-template.mjs) only renders SQL and compares catalog
// facts. This runner is the one reviewed way to execute it against a Schema V1 cluster as the
// direct supabase_admin session, so that the first shared-database provisioning (decision D-G) is a
// reviewed command instead of a hand psql session.
//
//   plan      render the provisioning or rollback SQL and print its digests. No database contact.
//   verify    read-only: catalog facts for one installation + evaluateInstallationStorageFacts.
//   provision dry-run by default; --apply executes the template in one transaction.
//   rollback  dry-run by default; --apply executes the reverse template in one transaction.
//
// Interlocks, in the order they run:
//   1. The connection string comes only from --connection-file: a regular, single-link,
//      root-owned file of mode 0600 or 0400, opened without following symlinks. It is never read
//      from argv or the environment, and never printed; error text is redacted before output.
//   2. The live session must be a direct supabase_admin superuser session
//      (session_user = current_user = supabase_admin), measured, not assumed from the URL.
//   3. --apply requires a declaration file (root-owned, not group/world writable) whose every
//      field matches the measured target identity (system identifier, database OID, server
//      address /32, port, database, role), the requested installation and tenant, the operation,
//      and the sha256 of the SQL this checkout renders; its window must be open.
//   4. Preconditions are read and checked in the runner before any statement executes; the
//      template's own preflight re-checks them inside the transaction.
//   5. The postcondition (verification SQL + evaluateInstallationStorageFacts) runs inside the same
//      transaction before COMMIT; anything but the expected state rolls the transaction back.
//
// Output is one JSON document with ids, names and digests only.

import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { createRequire } from 'node:module'
import { parseArgs } from 'node:util'

import { derivePluginInstallationNames } from '../../packages/plugin-contracts/src/installation-names.mjs'
import {
  BROKER_ROLE,
  DIRECT_ADMINISTRATOR_ROLE,
  TEMPLATE_SCHEMA,
  buildInstallationStorageProvisioningSql,
  buildInstallationStorageRollbackSql,
  buildInstallationStorageVerificationSql,
  evaluateInstallationStorageFacts,
} from './plugin-installation-storage-template.mjs'

export const RUNNER_OUTPUT_SCHEMA = 'sara.plugin-installation-storage-runner.v1'
export const DECLARATION_SCHEMA = 'sara.plugin-installation-storage-authorization.v1'
export const OPERATIONS = Object.freeze(['provision', 'rollback'])
export const SUBCOMMANDS = Object.freeze(['plan', 'verify', 'provision', 'rollback'])
export const MAXIMUM_DECLARATION_WINDOW_MS = 24 * 60 * 60 * 1000
export const CLOCK_SKEW_MS = 5 * 60 * 1000
const MAXIMUM_FILE_BYTES = 8 * 1024

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const HEX_SHA256 = /^[0-9a-f]{64}$/u
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u
const APPROVER = /^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,127}$/u
const REFUSED_STATES = Object.freeze(['uninstall_pending', 'uninstalled'])

export const DECLARATION_KEYS = Object.freeze([
  'schema',
  'operation',
  'template',
  'installation_id',
  'tenant_id',
  'target',
  'sql_sha256',
  'issued_at',
  'expires_at',
  'approver',
])
export const DECLARATION_TARGET_KEYS = Object.freeze([
  'system_identifier',
  'database_oid',
  'server_address',
  'server_port',
  'database',
  'role',
])

export class RunnerRefusal extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'RunnerRefusal'
    this.code = code
  }
}

/**
 * @param {string} code
 * @param {string} message
 * @returns {never}
 */
const refuse = (code, message) => {
  throw new RunnerRefusal(code, message)
}

export const sha256 = (value) => createHash('sha256').update(value, 'utf8').digest('hex')

// --- plan ----------------------------------------------------------------------------------------

/**
 * Render the SQL for one operation. Deterministic: the same ids always give the same bytes.
 * @param {{operation: string, installationId: string, tenantId: string}} input
 */
export const renderPlan = ({ operation, installationId, tenantId }) => {
  if (!OPERATIONS.includes(operation)) {
    refuse('INVALID_OPERATION', `operation must be one of ${OPERATIONS.join(', ')}`)
  }
  if (typeof installationId !== 'string' || !CANONICAL_UUID.test(installationId)) {
    refuse('INVALID_INSTALLATION_ID', 'installation id must be a canonical lowercase UUID')
  }
  if (typeof tenantId !== 'string' || !CANONICAL_UUID.test(tenantId)) {
    refuse('INVALID_TENANT_ID', 'tenant id must be a canonical lowercase UUID')
  }
  const names = derivePluginInstallationNames(installationId)
  const sql =
    operation === 'provision'
      ? buildInstallationStorageProvisioningSql({ installationId, tenantId })
      : buildInstallationStorageRollbackSql({ installationId })
  const verificationSql = buildInstallationStorageVerificationSql({ installationId })
  return Object.freeze({
    operation,
    template: TEMPLATE_SCHEMA,
    installationId,
    tenantId,
    names,
    sql,
    sqlSha256: sha256(sql),
    verificationSql,
    verificationSqlSha256: sha256(verificationSql),
  })
}

/**
 * The template renders one BEGIN ... COMMIT transaction. The runner owns the transaction so that
 * it can verify before COMMIT; it strips exactly the first and the last line and nothing else.
 * @param {string} sql
 */
export const transactionBody = (sql) => {
  if (!sql.startsWith('BEGIN;\n') || !sql.endsWith('\nCOMMIT;\n')) {
    refuse('TEMPLATE_SHAPE', 'rendered template is not one BEGIN ... COMMIT transaction')
  }
  return sql.slice('BEGIN;\n'.length, sql.length - 'COMMIT;\n'.length)
}

// --- protected files -----------------------------------------------------------------------------

/**
 * Open a file without following a final symlink and read it from the same descriptor that was
 * checked, so the checked inode is the read inode.
 *
 * @param {string} path
 * @param {{label: string, expectedUid: number, secret: boolean}} options
 */
export const readProtectedFile = (path, { label, expectedUid, secret }) => {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    refuse('FILE_PATH_INVALID', `${label} must be an absolute path`)
  }
  let linkStat
  try {
    linkStat = lstatSync(path)
  } catch {
    refuse('FILE_UNREADABLE', `${label} is absent or unreadable`)
  }
  if (linkStat.isSymbolicLink()) refuse('FILE_SYMLINK', `${label} must not be a symlink`)
  let descriptor
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    refuse('FILE_UNREADABLE', `${label} is absent or unreadable`)
  }
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile()) refuse('FILE_NOT_REGULAR', `${label} must be a regular file`)
    if (stat.ino !== linkStat.ino || stat.dev !== linkStat.dev) {
      refuse('FILE_CHANGED', `${label} changed while it was opened`)
    }
    if (stat.nlink !== 1) refuse('FILE_LINKED', `${label} must have exactly one link`)
    if (stat.uid !== expectedUid) {
      refuse('FILE_OWNER', `${label} must be owned by uid ${expectedUid}`)
    }
    const mode = stat.mode & 0o7777
    if (secret ? mode !== 0o600 && mode !== 0o400 : (mode & 0o7022) !== 0) {
      refuse(
        'FILE_MODE',
        secret
          ? `${label} must have mode 0600 or 0400, observed ${mode.toString(8).padStart(4, '0')}`
          : `${label} must not be group- or world-writable, observed ${mode.toString(8).padStart(4, '0')}`
      )
    }
    if (stat.size < 1 || stat.size > MAXIMUM_FILE_BYTES) {
      refuse('FILE_SIZE', `${label} must hold between 1 and ${MAXIMUM_FILE_BYTES} bytes`)
    }
    const buffer = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const count = readSync(descriptor, buffer, offset, stat.size - offset, offset)
      if (count < 1) refuse('FILE_SHORT_READ', `${label} was short-read`)
      offset += count
    }
    return buffer.toString('utf8')
  } finally {
    closeSync(descriptor)
  }
}

/**
 * Read and shape-check the connection string. Only the scheme and the user name are inspected;
 * the value itself never leaves this process.
 * @param {string} path
 * @param {{expectedUid?: number}} [options]
 */
export const readConnectionFile = (path, { expectedUid = 0 } = {}) => {
  const raw = readProtectedFile(path, { label: 'connection file', expectedUid, secret: true })
  const value = raw.endsWith('\n') ? raw.slice(0, -1) : raw
  if (value.length === 0 || /[\r\n\0]/u.test(value) || value.trim() !== value) {
    refuse('CONNECTION_FILE_INVALID', 'connection file must hold exactly one connection string')
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    refuse('CONNECTION_FILE_INVALID', 'connection file does not hold a valid connection URL')
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    refuse('CONNECTION_FILE_INVALID', 'connection URL must use the postgres scheme')
  }
  if (decodeURIComponent(parsed.username) !== DIRECT_ADMINISTRATOR_ROLE) {
    refuse('CONNECTION_ROLE', `connection URL must name the ${DIRECT_ADMINISTRATOR_ROLE} role`)
  }
  return value
}

/**
 * @param {string} path
 * @param {{expectedUid?: number}} [options]
 */
export const readDeclarationFile = (path, { expectedUid = 0 } = {}) => {
  const raw = readProtectedFile(path, { label: 'declaration file', expectedUid, secret: false })
  try {
    return JSON.parse(raw)
  } catch {
    refuse('DECLARATION_INVALID', 'declaration file is not valid JSON')
  }
}

// --- declaration ---------------------------------------------------------------------------------

const exactKeys = (value, keys, label) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    refuse('DECLARATION_INVALID', `${label} must be a JSON object`)
  }
  const present = Object.keys(value).sort()
  const expected = [...keys].sort()
  if (present.join(',') !== expected.join(',')) {
    refuse('DECLARATION_INVALID', `${label} must hold exactly the keys ${expected.join(', ')}`)
  }
}

/**
 * Every declaration field must match the rendered plan and, when given, the measured target.
 * A declaration is only ever checked, never trusted for a value the runner can measure.
 *
 * @param {unknown} declaration
 * @param {{plan: ReturnType<typeof renderPlan>, identity: ReturnType<typeof normalizeIdentity> | null, now: Date, requireOperation?: boolean}} context
 */
export const validateDeclaration = (
  declaration,
  { plan, identity, now, requireOperation = true }
) => {
  exactKeys(declaration, DECLARATION_KEYS, 'declaration')
  const d = /** @type {Record<string, any>} */ (declaration)
  exactKeys(d.target, DECLARATION_TARGET_KEYS, 'declaration.target')
  const mismatch = (field) =>
    refuse('DECLARATION_MISMATCH', `declaration field ${field} differs from the measured value`)

  if (d.schema !== DECLARATION_SCHEMA) mismatch('schema')
  if (d.template !== plan.template) mismatch('template')
  if (requireOperation && d.operation !== plan.operation) mismatch('operation')
  if (!OPERATIONS.includes(d.operation)) mismatch('operation')
  if (d.installation_id !== plan.installationId) mismatch('installation_id')
  if (d.tenant_id !== plan.tenantId) mismatch('tenant_id')
  if (
    requireOperation &&
    (!HEX_SHA256.test(d.sql_sha256 ?? '') || d.sql_sha256 !== plan.sqlSha256)
  ) {
    mismatch('sql_sha256')
  }
  if (typeof d.approver !== 'string' || !APPROVER.test(d.approver)) mismatch('approver')

  if (!ISO_INSTANT.test(d.issued_at ?? '') || !ISO_INSTANT.test(d.expires_at ?? '')) {
    refuse('DECLARATION_INVALID', 'issued_at and expires_at must be UTC ISO-8601 instants')
  }
  const issued = Date.parse(d.issued_at)
  const expires = Date.parse(d.expires_at)
  if (!(expires > issued) || expires - issued > MAXIMUM_DECLARATION_WINDOW_MS) {
    refuse('DECLARATION_WINDOW', 'declaration window must be positive and at most 24 hours')
  }
  if (now.getTime() + CLOCK_SKEW_MS < issued) {
    refuse('DECLARATION_WINDOW', 'declaration is not yet valid')
  }
  if (now.getTime() >= expires) refuse('DECLARATION_EXPIRED', 'declaration has expired')

  const target = d.target
  for (const key of DECLARATION_TARGET_KEYS) {
    if (typeof target[key] !== 'string' || target[key].length === 0) mismatch(`target.${key}`)
  }
  if (!/^[0-9]+$/u.test(target.system_identifier)) mismatch('target.system_identifier')
  if (!/^[1-9][0-9]*$/u.test(target.database_oid)) mismatch('target.database_oid')
  if (!/^\d{1,3}(?:\.\d{1,3}){3}\/32$|^[0-9a-f:]+\/128$/u.test(target.server_address)) {
    refuse('DECLARATION_INVALID', 'declaration target.server_address must be one host (/32)')
  }
  if (target.role !== DIRECT_ADMINISTRATOR_ROLE) mismatch('target.role')
  if (identity !== null) {
    if (target.system_identifier !== identity.systemIdentifier) mismatch('target.system_identifier')
    if (target.database_oid !== identity.databaseOid) mismatch('target.database_oid')
    if (target.server_address !== identity.serverAddress) mismatch('target.server_address')
    if (target.server_port !== identity.serverPort) mismatch('target.server_port')
    if (target.database !== identity.database) mismatch('target.database')
    if (target.role !== identity.currentUser) mismatch('target.role')
  }
  return Object.freeze({
    approver: d.approver,
    expiresAt: d.expires_at,
    sha256: sha256(JSON.stringify(d)),
  })
}

/**
 * A declaration draft composed only from measured and rendered values. approver, issued_at and
 * expires_at are left for the person who authorizes the run.
 * @param {ReturnType<typeof renderPlan>} plan
 * @param {ReturnType<typeof normalizeIdentity>} identity
 */
export const declarationDraft = (plan, identity) => ({
  schema: DECLARATION_SCHEMA,
  operation: plan.operation,
  template: plan.template,
  installation_id: plan.installationId,
  tenant_id: plan.tenantId,
  target: {
    system_identifier: identity.systemIdentifier,
    database_oid: identity.databaseOid,
    server_address: identity.serverAddress,
    server_port: identity.serverPort,
    database: identity.database,
    role: identity.currentUser,
  },
  sql_sha256: plan.sqlSha256,
  issued_at: null,
  expires_at: null,
  approver: null,
})

// --- live target ---------------------------------------------------------------------------------

export const TARGET_IDENTITY_SQL = `SELECT
  pg_catalog.current_database()::text AS database_name,
  session_user::text AS session_user_name,
  current_user::text AS current_user_name,
  (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS current_user_superuser,
  database_record.oid::text AS database_oid,
  pg_catalog.inet_server_addr()::text AS server_address,
  pg_catalog.inet_server_port()::text AS server_port,
  control.system_identifier::text AS system_identifier,
  pg_catalog.current_setting('server_version_num')::text AS server_version_num
FROM pg_catalog.pg_database AS database_record
CROSS JOIN pg_catalog.pg_control_system() AS control
WHERE database_record.datname = pg_catalog.current_database()`

/** @param {Record<string, unknown>} row */
export const normalizeIdentity = (row) =>
  Object.freeze({
    database: String(row?.database_name ?? ''),
    sessionUser: String(row?.session_user_name ?? ''),
    currentUser: String(row?.current_user_name ?? ''),
    superuser: row?.current_user_superuser === true,
    databaseOid: String(row?.database_oid ?? ''),
    serverAddress: String(row?.server_address ?? ''),
    serverPort: String(row?.server_port ?? ''),
    systemIdentifier: String(row?.system_identifier ?? ''),
    serverVersionNum: String(row?.server_version_num ?? ''),
  })

/** @param {ReturnType<typeof normalizeIdentity>} identity */
export const assertDirectAdministrator = (identity) => {
  if (
    identity.sessionUser !== DIRECT_ADMINISTRATOR_ROLE ||
    identity.currentUser !== DIRECT_ADMINISTRATOR_ROLE ||
    !identity.superuser
  ) {
    refuse(
      'SESSION_ROLE',
      `a direct ${DIRECT_ADMINISTRATOR_ROLE} superuser session is required, observed ${identity.sessionUser}/${identity.currentUser}`
    )
  }
  if (
    !/^[0-9]+$/u.test(identity.systemIdentifier) ||
    !/^[1-9][0-9]*$/u.test(identity.databaseOid)
  ) {
    refuse('TARGET_IDENTITY_INVALID', 'observed target identity is incomplete')
  }
}

// Read first and alone: pg_control_system() is not executable by every role, and a session that
// is not the direct administrator must be refused as such, not by a permission error.
export const SESSION_SQL = `SELECT
  session_user::text AS session_user_name,
  current_user::text AS current_user_name,
  (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS current_user_superuser`

/** @param {{query: Function}} client */
export const readIdentity = async (client) => {
  const session = await client.query(SESSION_SQL)
  const observed = normalizeIdentity(session.rows?.[0])
  if (
    observed.sessionUser !== DIRECT_ADMINISTRATOR_ROLE ||
    observed.currentUser !== DIRECT_ADMINISTRATOR_ROLE ||
    !observed.superuser
  ) {
    assertDirectAdministrator(observed)
  }
  const result = await client.query(TARGET_IDENTITY_SQL)
  if (result.rowCount !== 1) refuse('TARGET_IDENTITY_INVALID', 'identity query returned no row')
  return normalizeIdentity(result.rows[0])
}

export const PRECONDITION_SQL = `SELECT
  (SELECT pg_catalog.jsonb_build_object(
     'tenant_id', installation.tenant_id::text,
     'storage_schema', installation.storage_schema,
     'storage_role', installation.storage_role,
     'state', installation.state::text)
   FROM public.plugin_installation AS installation
   WHERE installation.id = $1::uuid) AS installation,
  COALESCE((SELECT pg_catalog.jsonb_agg(rolname ORDER BY rolname)
   FROM pg_catalog.pg_roles WHERE rolname = ANY($2::text[])), '[]'::jsonb) AS occupied_roles,
  COALESCE((SELECT pg_catalog.jsonb_agg(nspname ORDER BY nspname)
   FROM pg_catalog.pg_namespace WHERE nspname = ANY($2::text[])), '[]'::jsonb) AS occupied_schemas,
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $3) AS broker_present`

/**
 * @param {{query: Function}} client
 * @param {ReturnType<typeof renderPlan>} plan
 */
export const readPreconditionFacts = async (client, plan) => {
  const { schemaName, roleName, ownerRoleName } = plan.names
  const result = await client.query(PRECONDITION_SQL, [
    plan.installationId,
    [schemaName, roleName, ownerRoleName],
    BROKER_ROLE,
  ])
  return result.rows[0]
}

/**
 * @param {ReturnType<typeof renderPlan>} plan
 * @param {Record<string, any>} facts
 */
const assertInstallationBinding = (plan, facts) => {
  const row = facts?.installation
  if (!row) refuse('INSTALLATION_MISSING', 'control-plane installation row is missing')
  if (row.tenant_id !== plan.tenantId) {
    refuse('INSTALLATION_TENANT', 'control-plane installation is bound to another tenant')
  }
  if (row.storage_schema !== plan.names.schemaName || row.storage_role !== plan.names.roleName) {
    refuse(
      'INSTALLATION_BINDING',
      'control-plane storage names differ from the anchored derivation'
    )
  }
}

/**
 * @param {ReturnType<typeof renderPlan>} plan
 * @param {Record<string, any>} facts
 */
export const checkProvisionPreconditions = (plan, facts) => {
  assertInstallationBinding(plan, facts)
  if (REFUSED_STATES.includes(facts.installation.state)) {
    refuse('INSTALLATION_STATE', `installation is ${facts.installation.state}`)
  }
  const occupied = [...(facts.occupied_roles ?? []), ...(facts.occupied_schemas ?? [])]
  if (occupied.length > 0) {
    refuse('NAMES_OCCUPIED', `derived names are already occupied: ${occupied.join(', ')}`)
  }
  if (facts.broker_present !== true) refuse('BROKER_MISSING', `role ${BROKER_ROLE} is missing`)
}

/**
 * Rollback accepts only an installation whose storage evaluates as the reviewed, empty template.
 * @param {ReturnType<typeof renderPlan>} plan
 * @param {Record<string, any>} facts
 * @param {ReturnType<typeof evaluateInstallationStorageFacts>} evaluation
 */
export const checkRollbackPreconditions = (plan, facts, evaluation) => {
  assertInstallationBinding(plan, facts)
  if (evaluation.status !== 'ok') {
    refuse('STORAGE_NOT_TEMPLATE', `installation storage evaluates as ${evaluation.status}`)
  }
  if (evaluation.populated) {
    refuse(
      'STORAGE_POPULATED',
      'installation storage is populated; rollback never drops plugin data'
    )
  }
}

/**
 * @param {{query: Function}} client
 * @param {ReturnType<typeof renderPlan>} plan
 */
export const evaluateLive = async (client, plan) => {
  const result = await client.query(plan.verificationSql)
  if (result.rowCount !== 1) refuse('VERIFICATION_SHAPE', 'verification query returned no row')
  return evaluateInstallationStorageFacts(result.rows[0], { installationId: plan.installationId })
}

/**
 * Execute one operation in a single transaction and verify it before COMMIT.
 * @param {{query: Function}} client
 * @param {ReturnType<typeof renderPlan>} plan
 */
export const executeInTransaction = async (client, plan) => {
  const body = transactionBody(plan.sql)
  await client.query('BEGIN')
  let committed = false
  try {
    const identity = await readIdentity(client)
    assertDirectAdministrator(identity)
    await client.query(body)
    const evaluation = await evaluateLive(client, plan)
    const expected =
      plan.operation === 'provision'
        ? evaluation.status === 'ok' && !evaluation.populated
        : evaluation.status === 'not_provisioned' && evaluation.violations.length === 0
    if (!expected) {
      refuse(
        'POSTCONDITION_FAILED',
        `${plan.operation} postcondition failed (${evaluation.status}); transaction rolled back: ${evaluation.violations.slice(0, 5).join('; ')}`
      )
    }
    await client.query('COMMIT')
    committed = true
    return evaluation
  } finally {
    if (!committed) await client.query('ROLLBACK').catch(() => undefined)
  }
}

/**
 * @param {{query: Function}} client
 * @param {(client: any) => Promise<any>} work
 */
const readOnly = async (client, work) => {
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
  try {
    return await work(client)
  } finally {
    await client.query('ROLLBACK').catch(() => undefined)
  }
}

// --- CLI -----------------------------------------------------------------------------------------

export const USAGE = `usage:
  plugin-installation-storage-runner.mjs plan --operation <provision|rollback>
      --installation-id <uuid> --tenant-id <uuid> [--sql-only]
  plugin-installation-storage-runner.mjs verify --installation-id <uuid> --tenant-id <uuid>
      --connection-file <path> [--declaration <path>]
  plugin-installation-storage-runner.mjs <provision|rollback> --installation-id <uuid>
      --tenant-id <uuid> --connection-file <path> [--declaration <path>] [--apply]

The connection string is read only from --connection-file (root-owned, mode 0600/0400).
Without --apply, provision and rollback are dry runs: they measure and report, never mutate.
--apply requires --declaration whose every field matches the target and the rendered SQL.`

/** @param {string[]} argv */
export const parseCommandLine = (argv) => {
  if (argv.some((argument) => /postgres(?:ql)?:\/\//iu.test(argument))) {
    refuse('USAGE', 'a connection string is never accepted on the command line')
  }
  const [subcommand, ...rest] = argv
  if (!SUBCOMMANDS.includes(subcommand)) refuse('USAGE', USAGE)
  let parsed
  try {
    parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        operation: { type: 'string' },
        'installation-id': { type: 'string' },
        'tenant-id': { type: 'string' },
        'connection-file': { type: 'string' },
        declaration: { type: 'string' },
        apply: { type: 'boolean', default: false },
        'sql-only': { type: 'boolean', default: false },
      },
    })
  } catch (error) {
    refuse('USAGE', `${error.message}\n${USAGE}`)
  }
  const v = parsed.values
  const options = {
    subcommand,
    operation: subcommand === 'plan' ? v.operation : subcommand,
    installationId: v['installation-id'],
    tenantId: v['tenant-id'],
    connectionFile: v['connection-file'] ?? null,
    declaration: v.declaration ?? null,
    apply: v.apply === true,
    sqlOnly: v['sql-only'] === true,
  }
  if (subcommand !== 'plan' && v.operation !== undefined) {
    refuse('USAGE', '--operation belongs to plan only')
  }
  if (subcommand === 'plan') {
    if (options.connectionFile !== null || options.declaration !== null || options.apply) {
      refuse('USAGE', 'plan never contacts a database')
    }
  } else if (options.sqlOnly) {
    refuse('USAGE', '--sql-only belongs to plan only')
  }
  if (subcommand === 'verify' && options.apply) refuse('USAGE', 'verify is read-only')
  if (subcommand !== 'plan' && options.connectionFile === null) {
    refuse('USAGE', `${subcommand} requires --connection-file`)
  }
  if (options.apply && options.declaration === null) {
    refuse('DECLARATION_REQUIRED', '--apply requires --declaration')
  }
  return Object.freeze(options)
}

/**
 * Remove every occurrence of the connection string and its password from a message.
 * @param {string} message
 * @param {string | null} connectionString
 */
export const redact = (message, connectionString) => {
  let text = String(message)
  if (connectionString) {
    text = text.split(connectionString).join('[connection]')
    try {
      const password = decodeURIComponent(new URL(connectionString).password)
      if (password.length > 0) text = text.split(password).join('[redacted]')
    } catch {
      // A malformed string was refused before connecting; nothing further to redact.
    }
  }
  return text.replace(/postgres(?:ql)?:\/\/\S+/giu, '[connection]')
}

const defaultCreateClient = (connectionString) => {
  const { Client } = createRequire(import.meta.url)('pg')
  return new Client({
    connectionString,
    application_name: 'sara-plugin-installation-storage-runner',
  })
}

const planSummary = (plan) => ({
  operation: plan.operation,
  template: plan.template,
  installation_id: plan.installationId,
  tenant_id: plan.tenantId,
  names: {
    schema: plan.names.schemaName,
    runtime_role: plan.names.roleName,
    owner_role: plan.names.ownerRoleName,
  },
  sql_sha256: plan.sqlSha256,
  verification_sql_sha256: plan.verificationSqlSha256,
})

const identitySummary = (identity) => ({
  system_identifier: identity.systemIdentifier,
  database_oid: identity.databaseOid,
  server_address: identity.serverAddress,
  server_port: identity.serverPort,
  database: identity.database,
  session_user: identity.sessionUser,
  current_user: identity.currentUser,
})

/**
 * Run one command. Returns {exitCode, output}; output is a JSON-serializable document or, for
 * `plan --sql-only`, the raw SQL text.
 *
 * @param {string[]} argv
 * @param {{now?: () => Date, expectedUid?: number, createClient?: (connectionString: string) => any}} [dependencies]
 */
export const run = async (argv, dependencies = {}) => {
  const now = dependencies.now ?? (() => new Date())
  const expectedUid = dependencies.expectedUid ?? 0
  const createClient = dependencies.createClient ?? defaultCreateClient
  const options = parseCommandLine(argv)
  const plan = renderPlan({
    operation: options.subcommand === 'verify' ? 'provision' : options.operation,
    installationId: options.installationId,
    tenantId: options.tenantId,
  })

  if (options.subcommand === 'plan') {
    if (options.sqlOnly) return { exitCode: 0, output: plan.sql }
    return {
      exitCode: 0,
      output: {
        schema: RUNNER_OUTPUT_SCHEMA,
        command: 'plan',
        ...planSummary(plan),
        sql: plan.sql,
      },
    }
  }

  const declaration =
    options.declaration === null ? null : readDeclarationFile(options.declaration, { expectedUid })
  const connectionString = readConnectionFile(options.connectionFile, { expectedUid })
  const client = createClient(connectionString)
  try {
    await client.connect()
    const identity = await readIdentity(client)
    assertDirectAdministrator(identity)
    const declarationResult =
      declaration === null
        ? null
        : validateDeclaration(declaration, {
            plan,
            identity,
            now: now(),
            requireOperation: options.subcommand !== 'verify',
          })
    const base = {
      schema: RUNNER_OUTPUT_SCHEMA,
      command: options.subcommand,
      ...planSummary(plan),
      target: identitySummary(identity),
      declaration:
        declarationResult === null
          ? null
          : {
              sha256: declarationResult.sha256,
              approver: declarationResult.approver,
              expires_at: declarationResult.expiresAt,
            },
    }
    if (options.subcommand === 'verify') {
      delete base.operation
      delete base.sql_sha256
      const { facts, evaluation } = await readOnly(client, async () => ({
        facts: await readPreconditionFacts(client, plan),
        evaluation: await evaluateLive(client, plan),
      }))
      assertInstallationBinding(plan, facts)
      return {
        exitCode: evaluation.ok ? 0 : 1,
        output: { ...base, evaluation },
      }
    }

    const { facts, evaluation } = await readOnly(client, async () => ({
      facts: await readPreconditionFacts(client, plan),
      evaluation: await evaluateLive(client, plan),
    }))
    if (plan.operation === 'provision') checkProvisionPreconditions(plan, facts)
    else checkRollbackPreconditions(plan, facts, evaluation)

    if (!options.apply) {
      return {
        exitCode: 0,
        output: {
          ...base,
          mode: 'dry-run',
          preconditions: 'satisfied',
          before: { status: evaluation.status, populated: evaluation.populated },
          declaration_draft: declarationDraft(plan, identity),
        },
      }
    }

    const after = await executeInTransaction(client, plan)
    const confirmed = await readOnly(client, () => evaluateLive(client, plan))
    const confirmedOk =
      plan.operation === 'provision'
        ? confirmed.status === 'ok'
        : confirmed.status === 'not_provisioned' && confirmed.violations.length === 0
    return {
      exitCode: confirmedOk ? 0 : 1,
      output: {
        ...base,
        mode: 'applied',
        before: { status: evaluation.status, populated: evaluation.populated },
        in_transaction: { status: after.status, populated: after.populated },
        after_commit: {
          status: confirmed.status,
          populated: confirmed.populated,
          violations: confirmed.violations,
        },
      },
    }
  } finally {
    await client.end().catch(() => undefined)
  }
}

/**
 * @param {string[]} argv
 * @param {{stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream} & Parameters<typeof run>[1]} [io]
 */
export const main = async (argv, io = {}) => {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  let connectionString = null
  const createClient = io.createClient ?? defaultCreateClient
  try {
    const result = await run(argv, {
      ...io,
      createClient: (value) => {
        connectionString = value
        return createClient(value)
      },
    })
    stdout.write(
      typeof result.output === 'string'
        ? result.output
        : `${JSON.stringify(result.output, null, 2)}\n`
    )
    return result.exitCode
  } catch (error) {
    const code = error instanceof RunnerRefusal ? error.code : (error?.code ?? 'ERROR')
    const document = {
      schema: RUNNER_OUTPUT_SCHEMA,
      refused: error instanceof RunnerRefusal,
      code: redact(code, connectionString),
      message: redact(error?.message ?? String(error), connectionString),
    }
    stderr.write(`${JSON.stringify(document, null, 2)}\n`)
    return error instanceof RunnerRefusal && error.code === 'USAGE' ? 2 : 1
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode
  })
}
