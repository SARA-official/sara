#!/usr/bin/env node

// Schema V1 board reference grant: give the Flyway migration role column-level REFERENCES on the
// three `public.board_membership` columns BRD3's composite foreign key points at, so `pnpm
// db:migrate` stops refusing before it starts.
//
// This is the already-registered-cluster half of the convergence that `scripts/db-v1/cli.mjs`
// performs automatically on `fresh` and `adopt-v1`. A registered cluster never runs either of
// those again, and `migrate` connects as `sara_migration_executor`, which cannot issue the grant
// — so it is issued here, once, by an administrator. Same shape and same reasons as
// `schema-v1-owner-transition.mjs`, which did the equivalent one-shot for 's ownership
// transfer.
//
// `GRANT ... (columns)` writes one row per column into `pg_attribute.attacl`. It changes no data,
// drops no RLS policy, revokes nothing, and — measured — leaves `pg_class.relacl` at the exact 20
// entries `database/schema-v1/verify.sql`'s boards contract asserts. It grants no ability to read
// or write the table: only to point a foreign key at those three columns.
//
// The end state is always re-derived from the live catalogue, never replayed from a saved plan.
// That is what makes the command idempotent: a second run finds the grant already present and
// issues nothing.

import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'

import { DbV1Error } from './lib.mjs'
import {
  EXPECTED_RELACL_ENTRIES,
  GRANTEE_ROLE,
  GRANTOR_ROLE,
  PRIVILEGE,
  REFERENCED_COLUMNS,
  TARGET_IDENTIFIER,
  buildGrantStateQuery,
  buildGrantStatement,
  describeState,
  evaluateGrantState,
  parseGrantState,
} from './board-reference-grant-scope.mjs'

export {
  EXPECTED_RELACL_ENTRIES,
  GRANTEE_ROLE,
  GRANTOR_ROLE,
  PRIVILEGE,
  REFERENCED_COLUMNS,
  TARGET_IDENTIFIER,
  buildGrantStateQuery,
  buildGrantStatement,
}

export const TARGET_CONTAINER = 'supabase_db_web'

// `supabase_admin` owns `board_membership` and is this cluster's only superuser; `postgres` holds
// REFERENCES on the table but not WITH GRANT OPTION (measured: is_grantable = f on all eight of
// its entries), so it cannot pass the privilege on. The container's pg_hba grants
// `host all all 127.0.0.1/32 trust`, so the loopback interface authenticates without a secret —
// which is why this script never reads a credential out of a running process or an env file.
export const ADMIN_ROLE = 'supabase_admin'
export const ADMIN_HOST = '127.0.0.1'
export const TARGET_DATABASE = 'postgres'

const fail = (code, message) => {
  throw new DbV1Error(code, message)
}

export const buildPsqlInvocation = ({ sql, readOnly = true } = {}) => {
  if (typeof sql !== 'string' || sql.trim() === '') {
    fail('BOARD_REFERENCE_GRANT_INVALID_SQL', 'no statement was supplied to psql')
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
  return Object.freeze({ args: Object.freeze(args), executable: 'docker', input: sql, readOnly })
}

export const systemRuntime = () => ({
  runPsql: (invocation) => {
    const result = spawnSync(invocation.executable, invocation.args, {
      encoding: 'utf8',
      input: invocation.input,
      maxBuffer: 16 * 1024 * 1024,
    })
    if (result.error) fail('BOARD_REFERENCE_GRANT_PSQL_UNAVAILABLE', result.error.message)
    if (result.status !== 0) {
      fail(
        'BOARD_REFERENCE_GRANT_PSQL_FAILED',
        `psql exited ${result.status}: ${(result.stderr || '').trim()}`
      )
    }
    return result.stdout
  },
  write: (text) => process.stdout.write(text),
})

export const buildRolePreflightQuery = () => `
select json_build_object(
  'current_user', current_user,
  'admin_is_superuser', (
    select rolsuper from pg_catalog.pg_roles where rolname = '${ADMIN_ROLE}'
  )
)::text;`

const assertPreflight = (runtime) => {
  const state = JSON.parse(
    String(runtime.runPsql(buildPsqlInvocation({ sql: buildRolePreflightQuery() }))).trim()
  )
  if (state.current_user !== ADMIN_ROLE) {
    fail(
      'BOARD_REFERENCE_GRANT_ROLE_MISMATCH',
      `connected as ${state.current_user}, not ${ADMIN_ROLE}`
    )
  }
  if (state.admin_is_superuser !== true) {
    fail(
      'BOARD_REFERENCE_GRANT_ROLE_INSUFFICIENT',
      `${ADMIN_ROLE} is not a superuser on this cluster`
    )
  }
  return state
}

export const readState = (runtime) =>
  parseGrantState(runtime.runPsql(buildPsqlInvocation({ sql: buildGrantStateQuery() })))

export const renderPlan = (state, evaluation) => {
  const lines = [
    '[schema-v1-board-reference-grant] DRY RUN — no statement below has been executed.',
    `  container   : ${TARGET_CONTAINER}`,
    `  role        : ${ADMIN_ROLE} (superuser) over ${ADMIN_HOST} loopback trust`,
    `  relation    : ${TARGET_IDENTIFIER} (owner ${String(state.relation_owner)})`,
    `  grantee     : ${GRANTEE_ROLE}`,
    `  privilege   : ${PRIVILEGE} on columns (${REFERENCED_COLUMNS.join(', ')})`,
    '',
    'Observed end state:',
    `  table-level ACL entries : ${String(state.relacl_entry_count)} ` +
      `(boards contract asserts ${EXPECTED_RELACL_ENTRIES})`,
    `  table-level ${PRIVILEGE}   : ${state.table_wide_privilege === true ? 'HELD' : 'not held'}`,
    `  column grants present   : ${
      state.column_acl.filter((entry) => entry?.grantee === GRANTEE_ROLE).length
    }`,
    '',
  ]
  if (evaluation.blocking.length > 0) {
    lines.push('REFUSING — the observed state is not one this command may write into:')
    for (const reason of evaluation.blocking) lines.push(`  * ${reason}`)
    lines.push('')
    return lines.join('\n')
  }
  if (evaluation.converged) {
    lines.push('Nothing to do — the grant is already present.')
    lines.push('This is the expected result of a second run.')
    lines.push('')
    return lines.join('\n')
  }
  lines.push(`Missing column grants: ${evaluation.missing.join(', ')}`)
  lines.push('')
  lines.push('SQL that would be issued:')
  lines.push('')
  lines.push(buildGrantStatement())
  lines.push('')
  lines.push('Re-run with `apply --confirm` to execute it.')
  lines.push('')
  return lines.join('\n')
}

export const renderVerification = (state, evaluation) => {
  const lines = [
    '[schema-v1-board-reference-grant] VERIFY — independent end-state check.',
    '',
    `  relation                : ${TARGET_IDENTIFIER}`,
    `  owner                   : ${String(state.relation_owner)}`,
    `  table-level ACL entries : ${String(state.relacl_entry_count)}`,
    `  table-level ${PRIVILEGE}   : ${state.table_wide_privilege === true ? 'HELD' : 'not held'}`,
    '',
    'Column ACL on this relation:',
  ]
  if (state.column_acl.length === 0) lines.push('  (none)')
  for (const entry of state.column_acl) {
    lines.push(
      `  ${String(entry.column_name).padEnd(12)} ${String(entry.privilege_type).padEnd(12)} ` +
        `to ${String(entry.grantee)} from ${String(entry.grantor)}` +
        `${entry.is_grantable === true ? ' WITH GRANT OPTION' : ''}`
    )
  }
  lines.push('')
  lines.push(
    evaluation.converged
      ? `PASS: ${describeState(evaluation)}`
      : `FAIL: ${describeState(evaluation)}`
  )
  lines.push('')
  return lines.join('\n')
}

export async function main(argv = process.argv.slice(2), runtime = systemRuntime()) {
  const [command = 'plan', ...flags] = argv
  const confirmed = flags.includes('--confirm')

  if (command === 'plan') {
    const state = readState(runtime)
    const evaluation = evaluateGrantState(state)
    runtime.write(renderPlan(state, evaluation))
    if (evaluation.blocking.length > 0) process.exitCode = 1
    return evaluation
  }

  if (command === 'verify') {
    const state = readState(runtime)
    const evaluation = evaluateGrantState(state)
    runtime.write(renderVerification(state, evaluation))
    if (!evaluation.converged) process.exitCode = 1
    return evaluation
  }

  if (command === 'apply') {
    if (!confirmed) {
      fail(
        'BOARD_REFERENCE_GRANT_NOT_CONFIRMED',
        'apply mutates the shared database and requires the explicit --confirm flag'
      )
    }
    assertPreflight(runtime)
    // State is re-derived here rather than replayed from the dry run. That is the idempotence
    // guarantee: a grant that already landed is simply not missing in this result.
    const evaluation = evaluateGrantState(readState(runtime))
    if (evaluation.blocking.length > 0) {
      fail('BOARD_REFERENCE_GRANT_UNSAFE', describeState(evaluation))
    }
    if (evaluation.converged) {
      runtime.write('[schema-v1-board-reference-grant] nothing to do — the grant is present.\n')
      return evaluation
    }
    runtime.write(
      `[schema-v1-board-reference-grant] granting ${PRIVILEGE} on ` +
        `${evaluation.missing.join(', ')}...\n`
    )
    runtime.runPsql(buildPsqlInvocation({ sql: buildGrantStatement(), readOnly: false }))
    const after = evaluateGrantState(readState(runtime))
    if (!after.converged) {
      fail('BOARD_REFERENCE_GRANT_INCOMPLETE', describeState(after))
    }
    runtime.write('[schema-v1-board-reference-grant] done. Run `verify` to prove the end state.\n')
    return after
  }

  fail(
    'BOARD_REFERENCE_GRANT_UNKNOWN_COMMAND',
    'usage: schema-v1-board-reference-grant.mjs <plan|apply --confirm|verify>'
  )
}

const invoked = process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])
if (invoked) {
  main().catch((error) => {
    process.stderr.write(`[schema-v1-board-reference-grant] ERROR: ${error.message}\n`)
    process.exitCode = 1
  })
}
