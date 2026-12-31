#!/usr/bin/env node

// PLAT-101 W1-A disposable authority probe.
//
// This file is intentionally a probe, not a provisioner. The only DDL it sends
// is in transactions that are unconditionally rolled back. It accepts the
// target only through the Schema V1 disposable-target contract and refuses the
// shared/live port before opening a PostgreSQL connection.

import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  assertDisposableTargetCandidate,
  parseTargetConfiguration,
  validateDisposableDatabaseIdentity,
  validateObservedIdentity,
} from './lib.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

export const PROBE_SCHEMA = 'sara.plugin-authority-probe.v1'
export const DISPOSABLE_PROOF_ENV = 'SARA_DB_V1_DISPOSABLE_PROOF'
const LIVE_PORT = '54322'
const REQUIRED_ROLE = 'supabase_admin'
const RUNTIME_ROLE = 'sara_app'
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u

const fail = (message) => {
  throw new Error(`authority probe refused: ${message}`)
}

const required = (environment, name) => {
  const value = environment[name]
  if (typeof value !== 'string' || value.length === 0) fail(`${name} is required`)
  return value
}

const quoteIdentifier = (value) => {
  if (!IDENTIFIER.test(value)) fail(`unsafe probe identifier: ${value}`)
  return `"${value.replaceAll('"', '""')}"`
}

/**
 * Validate the exact disposable target before any client is constructed.
 * This is deliberately stricter than parseTargetConfiguration: the probe must
 * never be repurposed for a shared target by changing one environment field.
 */
export const validateProbeTargetEnvironment = (environment = process.env) => {
  const target = parseTargetConfiguration(environment)
  assertDisposableTargetCandidate(target)
  if (target.port === LIVE_PORT) fail(`live PostgreSQL port ${LIVE_PORT} is never disposable`)
  if (target.host !== '127.0.0.1') fail('disposable target must use loopback host 127.0.0.1')
  if (target.expectedRole !== REQUIRED_ROLE || target.username !== REQUIRED_ROLE) {
    fail(`disposable authority probe requires direct ${REQUIRED_ROLE} administration`)
  }
  const expectedProof = `disposable:${target.expectedSystemIdentifier}:${target.expectedDatabaseOid}`
  if (environment[DISPOSABLE_PROOF_ENV] !== expectedProof) {
    fail(`${DISPOSABLE_PROOF_ENV} does not bind the exact target identity`)
  }
  return target
}

const validateAdminUrl = (environment, target) => {
  const raw = required(environment, 'SARA_TEST_ADMIN_DATABASE_URL')
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    fail('SARA_TEST_ADMIN_DATABASE_URL is invalid')
  }
  const port = parsed.port || '5432'
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  const username = decodeURIComponent(parsed.username)
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    parsed.hostname !== target.host ||
    port !== target.port ||
    database !== target.expectedDatabase ||
    username !== REQUIRED_ROLE ||
    parsed.password.length === 0 ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    fail('SARA_TEST_ADMIN_DATABASE_URL differs from the validated disposable target')
  }
  return raw
}

const identityQuery = `
  SELECT
    current_database()::text AS database_name,
    current_user::text AS role_name,
    pg_catalog.pg_backend_pid()::text AS backend_pid,
    database_record.oid::text AS database_oid,
    pg_catalog.inet_server_addr()::text AS server_address,
    pg_catalog.inet_server_port()::text AS server_port,
    control.system_identifier::text AS system_identifier,
    current_setting('server_version')::text AS server_version,
    current_setting('server_version_num')::text AS server_version_num
  FROM pg_catalog.pg_database AS database_record
  CROSS JOIN pg_catalog.pg_control_system() AS control
  WHERE database_record.datname = current_database()
`

export const makeProbeNames = (value = randomUUID().replaceAll('-', '')) => {
  const suffix = value
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, '')
    .slice(0, 24)
  if (suffix.length < 8) fail('probe suffix is too short')
  return Object.freeze({
    role: `sara_probe_role_${suffix}`,
    schema: `sara_probe_schema_${suffix}`,
  })
}

export const validateRuntimeRoleRow = (row) => {
  if (
    row?.current_user !== RUNTIME_ROLE ||
    ![REQUIRED_ROLE, RUNTIME_ROLE].includes(row?.session_user) ||
    row?.database_create !== false ||
    row?.public_create !== false ||
    row?.migration_membership !== false ||
    row?.rolsuper !== false ||
    row?.rolinherit !== false ||
    row?.rolcreaterole !== false ||
    row?.rolcreatedb !== false ||
    row?.rolbypassrls !== false
  ) {
    fail('runtime role identity or ACL contract is not restricted')
  }
  return true
}

export const validateAuthorityRoleRows = (rows) => {
  const byName = new Map(rows.map((row) => [row.rolname, row]))
  const expectedNames = [RUNTIME_ROLE, 'sara_migration_admin', 'sara_migration_executor']
  if (rows.length !== expectedNames.length || expectedNames.some((name) => !byName.has(name))) {
    fail('authority role inventory is incomplete')
  }
  for (const row of rows) {
    if (row.database_create !== false || row.rolcreaterole !== false) {
      fail(`authority role ${row.rolname} has unexpected create authority`)
    }
  }
  const memberships = (byName.get(RUNTIME_ROLE)?.memberships ?? []).filter(Boolean)
  if (memberships.length !== 0) fail(`${RUNTIME_ROLE} has a forbidden role membership`)
  const executorMemberships = [...(byName.get('sara_migration_executor')?.memberships ?? [])].sort(
    (left, right) => left.role.localeCompare(right.role)
  )
  if (
    executorMemberships.length !== 2 ||
    executorMemberships.some(
      (membership) =>
        membership.admin_option !== false ||
        membership.inherit_option !== false ||
        membership.set_option !== true
    ) ||
    executorMemberships.map((membership) => membership.role).join(',') !==
      'sara_migration_admin,sara_rls_definer'
  ) {
    fail('migration executor role membership contract is unexpected')
  }
  return true
}

export const rollbackTransaction = async (client, operation) => {
  await client.query('BEGIN')
  try {
    return await operation()
  } finally {
    await client.query('ROLLBACK').catch(() => undefined)
  }
}

export const expectDenied = async (client, statement, expectedLabel) => {
  try {
    await client.query(statement)
  } catch (error) {
    if (String(error?.code ?? '') !== '42501') {
      throw new Error(
        `${expectedLabel} failed with unexpected SQLSTATE ${error?.code ?? 'unknown'}`
      )
    }
    return { denied: true, sqlstate: error.code }
  }
  throw new Error(`${expectedLabel} unexpectedly succeeded`)
}

const probeRuntimeRole = async (client, names) => {
  const roleAclResult = await client.query(
    `
    SELECT
      role_record.rolname,
      role_record.rolsuper,
      role_record.rolinherit,
      role_record.rolcreaterole,
      role_record.rolcreatedb,
      role_record.rolbypassrls,
      pg_catalog.has_database_privilege(role_record.rolname, current_database(), 'CREATE') AS database_create,
      pg_catalog.has_schema_privilege(role_record.rolname, 'public', 'CREATE') AS public_create,
      pg_catalog.has_schema_privilege(role_record.rolname, 'public', 'USAGE') AS public_usage,
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'role', granted_role.rolname,
            'admin_option', membership.admin_option,
            'inherit_option', membership.inherit_option,
            'set_option', membership.set_option
          )
          ORDER BY granted_role.rolname
        )
        FROM pg_catalog.pg_auth_members AS membership
        JOIN pg_catalog.pg_roles AS granted_role ON granted_role.oid = membership.roleid
        WHERE membership.member = role_record.oid
      ), '[]'::jsonb) AS memberships
    FROM pg_catalog.pg_roles AS role_record
    WHERE role_record.rolname = ANY($1::text[])
    ORDER BY role_record.rolname
  `,
    [[RUNTIME_ROLE, 'sara_migration_admin', 'sara_migration_executor']]
  )
  validateAuthorityRoleRows(roleAclResult.rows)
  const appRole = roleAclResult.rows.find((row) => row.rolname === RUNTIME_ROLE)
  const acl = await rollbackTransaction(client, async () => {
    await client.query(`SET SESSION AUTHORIZATION ${quoteIdentifier(RUNTIME_ROLE)}`)
    const result = await client.query(
      'SELECT current_user::text AS current_user, session_user::text AS session_user'
    )
    if (result.rowCount !== 1) fail(`${RUNTIME_ROLE} role session identity is unavailable`)
    validateRuntimeRoleRow({ ...appRole, ...result.rows[0], migration_membership: false })
    const setRoleDenied = await expectDenied(
      client,
      'SET ROLE sara_migration_admin',
      'runtime SET ROLE migration-admin check'
    )
    return {
      acl: {
        database_create: appRole.database_create,
        migration_membership: false,
        public_create: appRole.public_create,
        public_usage: appRole.public_usage,
      },
      identity: {
        current_user: result.rows[0].current_user,
        session_user: result.rows[0].session_user,
      },
      set_role_migration_admin: setRoleDenied,
    }
  })

  const denied = await rollbackTransaction(client, async () => {
    await client.query(`SET SESSION AUTHORIZATION ${quoteIdentifier(RUNTIME_ROLE)}`)
    const schemaDenied = await expectDenied(
      client,
      `CREATE SCHEMA ${quoteIdentifier(names.schema)}`,
      'runtime CREATE SCHEMA check'
    )
    // The failed CREATE SCHEMA aborts this transaction; run CREATE ROLE in a
    // separate rollback transaction so both denials are measured directly.
    return schemaDenied
  })
  const runtimeRlsDefinerDenied = await rollbackTransaction(client, async () => {
    await client.query(`SET SESSION AUTHORIZATION ${quoteIdentifier(RUNTIME_ROLE)}`)
    return expectDenied(client, 'SET ROLE sara_rls_definer', 'runtime SET ROLE rls-definer check')
  })
  const roleDenied = await rollbackTransaction(client, async () => {
    await client.query(`SET SESSION AUTHORIZATION ${quoteIdentifier(RUNTIME_ROLE)}`)
    return expectDenied(
      client,
      `CREATE ROLE ${quoteIdentifier(names.role)} NOLOGIN`,
      'runtime CREATE ROLE check'
    )
  })
  const executorSetRole = await rollbackTransaction(client, async () => {
    await client.query('SET ROLE sara_migration_executor')
    await client.query('SET ROLE sara_migration_admin')
    const result = await client.query('SELECT current_user::text AS current_user')
    if (result.rows[0]?.current_user !== 'sara_migration_admin') {
      fail('migration executor cannot assume its reviewed migration-admin role')
    }
    return { allowed: true, current_user: result.rows[0].current_user }
  })
  return {
    ...acl,
    authority_role_acl: roleAclResult.rows,
    create_schema: denied,
    create_role: roleDenied,
    set_role_rls_definer: runtimeRlsDefinerDenied,
    executor_set_role_migration_admin: executorSetRole,
  }
}

const probeAdminRollbackControl = async (client, names) => {
  const inside = await rollbackTransaction(client, async () => {
    const before = await client.query(
      'SELECT current_user::text AS current_user, session_user::text AS session_user'
    )
    if (
      before.rows[0]?.current_user !== REQUIRED_ROLE ||
      before.rows[0]?.session_user !== REQUIRED_ROLE
    ) {
      fail('admin positive control is not a direct administrator session')
    }
    await client.query(`CREATE SCHEMA ${quoteIdentifier(names.schema)}`)
    await client.query(
      `CREATE ROLE ${quoteIdentifier(names.role)} NOLOGIN NOSUPERUSER NOCREATEROLE`
    )
    const presence = await client.query(
      `SELECT to_regnamespace($1)::text AS schema_name,
              EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $2) AS role_present`,
      [names.schema, names.role]
    )
    if (presence.rows[0]?.schema_name !== names.schema || presence.rows[0]?.role_present !== true) {
      fail('admin positive control did not create both disposable objects')
    }
    return { schema_created: true, role_created: true }
  })
  const after = await client.query(
    `SELECT to_regnamespace($1)::text AS schema_name,
            EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $2) AS role_present`,
    [names.schema, names.role]
  )
  if (after.rows[0]?.schema_name !== null || after.rows[0]?.role_present !== false) {
    fail('rollback cleanup left an authority-probe object behind')
  }
  return { ...inside, rollback_clean: true }
}

export const probe = async (environment = process.env) => {
  const target = validateProbeTargetEnvironment(environment)
  const adminUrl = validateAdminUrl(environment, target)
  const client = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 5_000 })
  const names = makeProbeNames()
  try {
    await client.connect()
    const identityResult = await client.query(identityQuery)
    if (identityResult.rowCount !== 1) fail('target identity query did not return exactly one row')
    const identity = validateObservedIdentity(target, identityResult.rows[0])
    const proof = await client.query(
      'SELECT identity, singleton, row_count FROM sara_test_identity.sara_test_prove_server_identity()'
    )
    if (proof.rowCount !== 1) fail('disposable identity proof did not return exactly one row')
    try {
      validateDisposableDatabaseIdentity({
        ...proof.rows[0],
        row_count: Number(proof.rows[0].row_count),
      })
    } catch {
      fail(`disposable identity proof mismatch: ${JSON.stringify(proof.rows[0])}`)
    }
    const runtime = await probeRuntimeRole(client, names)
    const admin = await probeAdminRollbackControl(client, names)
    return {
      schema: PROBE_SCHEMA,
      status: 'passed',
      target: {
        database: target.expectedDatabase,
        host: target.host,
        port: target.port,
        role: target.expectedRole,
        system_identifier: identity.systemIdentifier,
        database_oid: identity.databaseOid,
      },
      checks: { admin_rollback_control: admin, runtime_authority: runtime },
    }
  } finally {
    await client.end().catch(() => undefined)
  }
}

const main = async () => {
  try {
    const result = await probe()
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (error) {
    // 78 is EX_CONFIG: missing tools/target identity is an environmental
    // blocker, and must never be converted into a shared/live fallback.
    process.stderr.write(`${String(error?.message ?? error)}\n`)
    process.exitCode = 78
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main()
