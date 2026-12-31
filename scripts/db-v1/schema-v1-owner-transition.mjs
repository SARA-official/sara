#!/usr/bin/env node

// Schema-V1 owner transition: move `public` objects still owned by `postgres` to the Flyway
// migration role, so migrations stop failing with "must be owner of ...".
//
// `ALTER ... OWNER TO` rewrites a single catalog column. It changes no data, drops no RLS policy,
// and revokes no other role's grant — `public.object_ref` already runs this way in the shared
// database today, with RLS enabled and explicit `sara_app`/`service_role` grants intact.
//
// The plan is always re-derived from the live catalog, never replayed from a saved file. That is
// what makes the command idempotent: a second run simply finds nothing still owned by `postgres`.

import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

import { DbV1Error } from './lib.mjs'
import {
  LOCK_TIMEOUT,
  SOURCE_OWNER,
  TARGET_OWNER,
  TARGET_SCHEMA,
  VERIFY_PINNED_RELATIONS,
  buildScopeQuery,
  buildVerificationQuery,
  wrapTransferStatements,
} from './owner-transition-scope.mjs'

export {
  LOCK_TIMEOUT,
  SOURCE_OWNER,
  TARGET_OWNER,
  TARGET_SCHEMA,
  VERIFY_PINNED_RELATIONS,
  buildScopeQuery,
  buildVerificationQuery,
}

export const TARGET_CONTAINER = 'supabase_db_web'

// `supabase_admin` is the only superuser in this cluster, and `postgres` (rolsuper=false) cannot
// reassign objects it does not own to a role it is not a member of. The container's pg_hba grants
// `host all all 127.0.0.1/32 trust`, so the loopback interface authenticates without a secret —
// this is why the script never reads a credential out of a running process or an env file.
export const ADMIN_ROLE = 'supabase_admin'
export const ADMIN_HOST = '127.0.0.1'
export const TARGET_DATABASE = 'postgres'

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/u

const fail = (code, message) => {
  throw new DbV1Error(code, message)
}

// Ordered so the report always lists every class, including the ones that are empty today.
// A class that silently disappears from the report is the failure this script exists to prevent.
export const OBJECT_CLASSES = Object.freeze([
  Object.freeze({ id: 'table', label: 'Tables', catalog: 'pg_class' }),
  Object.freeze({ id: 'sequence', label: 'Sequences', catalog: 'pg_class' }),
  Object.freeze({ id: 'view', label: 'Views', catalog: 'pg_class' }),
  Object.freeze({ id: 'function', label: 'Functions/procedures', catalog: 'pg_proc' }),
  Object.freeze({ id: 'type', label: 'Types', catalog: 'pg_type' }),
])

export const OBJECT_CLASS_IDS = Object.freeze(OBJECT_CLASSES.map(({ id }) => id))

// Sub-classifications that must be counted separately in the plan. Partitioned parents and their
// partitions are the load-bearing pair: `ALTER TABLE <parent> OWNER TO` does NOT cascade to the
// partitions, so both have to appear as their own rows.
export const OBJECT_DETAILS = Object.freeze([
  'plain_table',
  'partitioned_parent',
  'partition',
  'sequence',
  'view',
  'materialized_view',
  'function',
  'procedure',
  'aggregate',
  'enum_type',
  'domain_type',
  'composite_type',
  'range_type',
])

export const buildRolePreflightQuery = () => `
select json_build_object(
  'admin_is_superuser', (select rolsuper from pg_roles where rolname = :'admin_role'),
  'current_user', current_user,
  'source_owner_exists', exists (select 1 from pg_roles where rolname = :'source_owner'),
  'target_owner_exists', exists (select 1 from pg_roles where rolname = :'target_owner'),
  'schema_exists', exists (select 1 from pg_namespace where nspname = :'schema')
)::text;`

export const buildPsqlInvocation = ({ sql, readOnly = true, variables = {} } = {}) => {
  if (typeof sql !== 'string' || sql.trim() === '') {
    fail('OWNER_TRANSITION_INVALID_SQL', 'no statement was supplied to psql')
  }
  const args = ['exec', '--interactive']
  // A read path that cannot write even if the SQL were wrong. The mutation path deliberately
  // omits this, which makes "is this invocation allowed to write?" a visible property of the argv.
  if (readOnly) args.push('--env', 'PGOPTIONS=-c default_transaction_read_only=on')
  args.push(
    TARGET_CONTAINER,
    'psql',
    '--host',
    ADMIN_HOST,
    '--username',
    ADMIN_ROLE,
    '--dbname',
    TARGET_DATABASE,
    '--no-psqlrc',
    '--set=ON_ERROR_STOP=1',
    '--no-align',
    '--tuples-only',
    '--file=-'
  )
  for (const [name, value] of Object.entries(variables)) {
    if (!IDENTIFIER.test(String(value))) {
      fail('OWNER_TRANSITION_INVALID_IDENTIFIER', `psql variable ${name} is not a bare identifier`)
    }
    args.push(`--set=${name}=${value}`)
  }
  return Object.freeze({ args: Object.freeze(args), executable: 'docker', input: sql, readOnly })
}

const standardVariables = () => ({
  admin_role: ADMIN_ROLE,
  schema: TARGET_SCHEMA,
  source_owner: SOURCE_OWNER,
  target_owner: TARGET_OWNER,
})

export const systemRuntime = () => ({
  runPsql: (invocation) => {
    const result = spawnSync(invocation.executable, invocation.args, {
      encoding: 'utf8',
      input: invocation.input,
      maxBuffer: 64 * 1024 * 1024,
    })
    if (result.error) fail('OWNER_TRANSITION_PSQL_UNAVAILABLE', result.error.message)
    if (result.status !== 0) {
      fail(
        'OWNER_TRANSITION_PSQL_FAILED',
        `psql exited ${result.status}: ${(result.stderr || '').trim()}`
      )
    }
    return result.stdout
  },
  write: (text) => process.stdout.write(text),
})

export const parseScopeOutput = (stdout) => {
  let rows
  try {
    rows = JSON.parse(String(stdout).trim() || '[]')
  } catch {
    fail('OWNER_TRANSITION_SCOPE_UNREADABLE', 'the catalog scope query did not return JSON')
  }
  if (!Array.isArray(rows)) {
    fail('OWNER_TRANSITION_SCOPE_UNREADABLE', 'the catalog scope query did not return an array')
  }
  for (const row of rows) {
    if (!OBJECT_CLASS_IDS.includes(row?.object_class)) {
      fail(
        'OWNER_TRANSITION_UNKNOWN_CLASS',
        `catalog returned object class ${String(row?.object_class)}, which the plan cannot report`
      )
    }
  }
  return rows
}

export const buildPlan = (rows) => {
  const classes = OBJECT_CLASSES.map((objectClass) => {
    const objects = rows.filter((row) => row.object_class === objectClass.id)
    const details = {}
    for (const row of objects) details[row.object_detail] = (details[row.object_detail] ?? 0) + 1
    return Object.freeze({
      ...objectClass,
      count: objects.length,
      details: Object.freeze(details),
      objects: Object.freeze(objects),
    })
  })
  return Object.freeze({
    classes: Object.freeze(classes),
    schema: TARGET_SCHEMA,
    sourceOwner: SOURCE_OWNER,
    targetOwner: TARGET_OWNER,
    total: rows.length,
  })
}

export const buildTransferSql = (plan) =>
  wrapTransferStatements(
    plan.classes.flatMap((objectClass) => objectClass.objects.map((row) => row.ddl))
  )

const formatDetails = (details) =>
  Object.keys(details).length === 0
    ? 'none'
    : Object.entries(details)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, count]) => `${name}=${count}`)
        .join(', ')

export const renderPlan = (plan, { sampleSize = Number.POSITIVE_INFINITY } = {}) => {
  const lines = [
    '[schema-v1-owner-transition] DRY RUN — no statement below has been executed.',
    `  container : ${TARGET_CONTAINER}`,
    `  role      : ${ADMIN_ROLE} (superuser) over ${ADMIN_HOST} loopback trust`,
    `  schema    : ${plan.schema}`,
    `  transfer  : ${plan.sourceOwner} -> ${plan.targetOwner}`,
    `  excluded  : extension-owned objects, SECURITY DEFINER functions, and the four relations verify.sql pins`,
    '',
  ]
  for (const objectClass of plan.classes) {
    lines.push(`${objectClass.label} (${objectClass.catalog}): ${objectClass.count}`)
    lines.push(`  breakdown: ${formatDetails(objectClass.details)}`)
    const shown = objectClass.objects.slice(0, sampleSize)
    for (const row of shown) lines.push(`    ${row.object_detail.padEnd(18)} ${row.identifier}`)
    if (objectClass.objects.length > shown.length) {
      lines.push(`    ... ${objectClass.objects.length - shown.length} more`)
    }
    lines.push('')
  }
  lines.push(`TOTAL objects to transfer: ${plan.total}`)
  lines.push('')
  if (plan.total === 0) {
    lines.push('Nothing to do — no non-extension object in this schema is still owned by')
    lines.push(`${plan.sourceOwner}. This is the expected result of a second run.`)
    lines.push('')
    return lines.join('\n')
  }
  lines.push('SQL that would be issued:')
  lines.push('')
  lines.push(buildTransferSql(plan))
  lines.push('')
  lines.push('Re-run with `apply --confirm` to execute it.')
  lines.push('')
  return lines.join('\n')
}

export const renderVerification = (rows) => {
  const lines = ['[schema-v1-owner-transition] VERIFY — independent end-state check.', '']
  for (const objectClass of OBJECT_CLASSES) {
    const remaining = rows.filter((row) => row.object_class === objectClass.id)
    lines.push(
      `  ${objectClass.label.padEnd(22)} remaining ${SOURCE_OWNER}-owned: ${remaining.length}`
    )
    for (const row of remaining.slice(0, 20)) lines.push(`      ${row.identifier}`)
  }
  lines.push('')
  lines.push(
    rows.length === 0
      ? `PASS: zero non-extension objects in ${TARGET_SCHEMA} are owned by ${SOURCE_OWNER}.`
      : `FAIL: ${rows.length} non-extension object(s) are still owned by ${SOURCE_OWNER}.`
  )
  lines.push('')
  return lines.join('\n')
}

const readScope = (runtime, query) =>
  parseScopeOutput(
    runtime.runPsql(
      buildPsqlInvocation({ sql: query, readOnly: true, variables: standardVariables() })
    )
  )

const assertPreflight = (runtime) => {
  const raw = runtime.runPsql(
    buildPsqlInvocation({
      sql: buildRolePreflightQuery(),
      readOnly: true,
      variables: standardVariables(),
    })
  )
  const state = JSON.parse(String(raw).trim())
  if (state.current_user !== ADMIN_ROLE) {
    fail('OWNER_TRANSITION_ROLE_MISMATCH', `connected as ${state.current_user}, not ${ADMIN_ROLE}`)
  }
  if (state.admin_is_superuser !== true) {
    fail('OWNER_TRANSITION_ROLE_INSUFFICIENT', `${ADMIN_ROLE} is not a superuser on this cluster`)
  }
  if (!state.target_owner_exists) {
    fail('OWNER_TRANSITION_ROLE_ABSENT', `${TARGET_OWNER} does not exist on this cluster`)
  }
  if (!state.schema_exists) {
    fail('OWNER_TRANSITION_SCHEMA_ABSENT', `schema ${TARGET_SCHEMA} does not exist`)
  }
  return state
}

export async function main(argv = process.argv.slice(2), runtime = systemRuntime()) {
  const [command = 'plan', ...flags] = argv
  const confirmed = flags.includes('--confirm')

  if (command === 'plan') {
    const plan = buildPlan(readScope(runtime, buildScopeQuery()))
    runtime.write(renderPlan(plan))
    return plan
  }

  if (command === 'verify') {
    const rows = readScope(runtime, buildVerificationQuery())
    runtime.write(renderVerification(rows))
    if (rows.length > 0) process.exitCode = 1
    return rows
  }

  if (command === 'apply') {
    if (!confirmed) {
      fail(
        'OWNER_TRANSITION_NOT_CONFIRMED',
        'apply mutates the shared database and requires the explicit --confirm flag'
      )
    }
    assertPreflight(runtime)
    // Scope is re-derived here rather than replayed from the dry run. That is the idempotence
    // guarantee: whatever already moved is simply not in this result set.
    const plan = buildPlan(readScope(runtime, buildScopeQuery()))
    const sql = buildTransferSql(plan)
    if (sql === null) {
      runtime.write(
        `[schema-v1-owner-transition] nothing to do — 0 objects owned by ${SOURCE_OWNER}.\n`
      )
      return plan
    }
    runtime.write(`[schema-v1-owner-transition] transferring ${plan.total} object(s)...\n`)
    runtime.runPsql(buildPsqlInvocation({ sql, readOnly: false, variables: {} }))
    runtime.write(`[schema-v1-owner-transition] done. Run \`verify\` to prove the end state.\n`)
    return plan
  }

  fail(
    'OWNER_TRANSITION_UNKNOWN_COMMAND',
    'usage: schema-v1-owner-transition.mjs <plan|apply --confirm|verify>'
  )
}

const invoked = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])
if (invoked) {
  main().catch((error) => {
    process.stderr.write(`[schema-v1-owner-transition] ERROR: ${error.message}\n`)
    process.exitCode = 1
  })
}
