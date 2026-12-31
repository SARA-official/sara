import assert from 'node:assert/strict'
import test from 'node:test'

import {
  EXPECTED_RELACL_ENTRIES,
  GRANTEE_ROLE,
  GRANTOR_ROLE,
  PRIVILEGE,
  REFERENCED_COLUMNS,
} from './board-reference-grant-scope.mjs'
import {
  ADMIN_ROLE,
  TARGET_CONTAINER,
  buildPsqlInvocation,
  main,
} from './schema-v1-board-reference-grant.mjs'

const columnEntries = (columns = REFERENCED_COLUMNS) =>
  columns.map((column_name) => ({
    column_name,
    grantee: GRANTEE_ROLE,
    privilege_type: PRIVILEGE,
    grantor: GRANTOR_ROLE,
    is_grantable: false,
  }))

const state = (overrides = {}) => ({
  relation_exists: true,
  grantee_exists: true,
  relation_owner: GRANTOR_ROLE,
  table_wide_privilege: false,
  relacl_entry_count: EXPECTED_RELACL_ENTRIES,
  relacl_grantees: ['postgres', 'sara_app', 'supabase_admin'],
  column_acl: columnEntries(),
  current_user_can_grant: true,
  ...overrides,
})

// The fake stands in for `docker exec … psql`. It records every invocation so a test can assert
// what the command would have run, and it flips to the converged answer once the GRANT is issued,
// so the apply path's independent end-state read is exercised rather than stubbed past.
const fakeRuntime = ({ initial = state({ column_acl: [] }), granted = state() } = {}) => {
  const invocations = []
  const written = []
  let applied = false
  return {
    get applied() {
      return applied
    },
    invocations,
    runPsql(invocation) {
      invocations.push(invocation)
      if (invocation.input.includes('admin_is_superuser')) {
        return JSON.stringify({ admin_is_superuser: true, current_user: ADMIN_ROLE })
      }
      if (invocation.input.startsWith('GRANT ')) {
        applied = true
        return ''
      }
      return JSON.stringify(applied ? granted : initial)
    },
    write: (text) => written.push(text),
    written,
  }
}

const mutatingInvocations = (runtime) =>
  runtime.invocations.filter(
    (invocation) => invocation.readOnly === false || /^GRANT /mu.test(invocation.input)
  )

test('the read paths are physically incapable of writing', () => {
  const invocation = buildPsqlInvocation({ sql: 'select 1;' })
  assert.equal(invocation.readOnly, true)
  assert.ok(invocation.args.includes('PGOPTIONS=-c default_transaction_read_only=on'))
  assert.ok(invocation.args.includes(TARGET_CONTAINER))
  assert.ok(invocation.args.includes(ADMIN_ROLE))
})

test('the mutating path drops the read-only guard, visibly in its own argv', () => {
  const invocation = buildPsqlInvocation({ sql: 'GRANT x;', readOnly: false })
  assert.equal(invocation.readOnly, false)
  assert.equal(invocation.args.includes('PGOPTIONS=-c default_transaction_read_only=on'), false)
})

test('an empty statement is refused rather than handed to psql', () => {
  assert.throws(() => buildPsqlInvocation({ sql: '  ' }), /BOARD_REFERENCE_GRANT_INVALID_SQL/u)
})

test('plan is the default and writes nothing', async () => {
  const runtime = fakeRuntime()
  await main([], runtime)
  assert.deepEqual(mutatingInvocations(runtime), [])
  const output = runtime.written.join('')
  assert.match(output, /DRY RUN/u)
  assert.match(output, /GRANT REFERENCES \(tenant_id, board_id, id\)/u)
  assert.match(output, /Missing column grants: tenant_id, board_id, id/u)
})

test('plan on a converged cluster proposes nothing', async () => {
  const runtime = fakeRuntime({ initial: state() })
  await main(['plan'], runtime)
  assert.deepEqual(mutatingInvocations(runtime), [])
  assert.match(runtime.written.join(''), /Nothing to do/u)
})

test('plan refuses to describe a state it may not write into', async () => {
  const runtime = fakeRuntime({ initial: state({ table_wide_privilege: true }) })
  await main(['plan'], runtime)
  assert.match(runtime.written.join(''), /REFUSING/u)
  assert.match(runtime.written.join(''), /table-wide REFERENCES/u)
  assert.deepEqual(mutatingInvocations(runtime), [])
})

test('apply without --confirm mutates nothing at all', async () => {
  const runtime = fakeRuntime()
  await assert.rejects(() => main(['apply'], runtime), /BOARD_REFERENCE_GRANT_NOT_CONFIRMED/u)
  assert.deepEqual(runtime.invocations, [])
})

test('apply --confirm issues exactly one column-scoped GRANT and re-reads the end state', async () => {
  const runtime = fakeRuntime()
  await main(['apply', '--confirm'], runtime)
  const mutating = mutatingInvocations(runtime)
  assert.equal(mutating.length, 1)
  assert.equal(
    mutating[0].input,
    'GRANT REFERENCES (tenant_id, board_id, id) ON TABLE public.board_membership TO sara_migration_admin;'
  )
  assert.equal(mutating[0].readOnly, false)
  // Preflight, pre-read, grant, post-read: the post-read is the independent end-state proof.
  assert.equal(runtime.invocations.length, 4)
  assert.equal(runtime.invocations.at(-1).readOnly, true)
  assert.match(runtime.written.join(''), /done\. Run `verify`/u)
})

test('apply --confirm on an already-granted cluster issues nothing', async () => {
  const runtime = fakeRuntime({ initial: state() })
  await main(['apply', '--confirm'], runtime)
  assert.deepEqual(mutatingInvocations(runtime), [])
  assert.match(runtime.written.join(''), /nothing to do/u)
})

test('apply --confirm refuses an unsafe state instead of granting into it', async () => {
  for (const unsafe of [
    { table_wide_privilege: true },
    { relacl_entry_count: 21 },
    { relation_owner: 'postgres' },
  ]) {
    const runtime = fakeRuntime({ initial: state({ column_acl: [], ...unsafe }) })
    await assert.rejects(
      () => main(['apply', '--confirm'], runtime),
      /BOARD_REFERENCE_GRANT_UNSAFE/u,
      JSON.stringify(unsafe)
    )
    assert.deepEqual(mutatingInvocations(runtime), [])
  }
})

test('apply --confirm issues nothing once the grantee owns the relation', async () => {
  const runtime = fakeRuntime({
    initial: state({
      column_acl: [],
      relation_owner: 'sara_migration_admin',
      table_wide_privilege: true,
    }),
  })
  const evaluation = await main(['apply', '--confirm'], runtime)
  assert.equal(evaluation.converged, true)
  assert.deepEqual(mutatingInvocations(runtime), [])
  assert.match(runtime.written.join(''), /nothing to do/u)
})

test('apply --confirm fails loudly if the grant did not take', async () => {
  const runtime = fakeRuntime({ granted: state({ column_acl: columnEntries(['tenant_id']) }) })
  await assert.rejects(
    () => main(['apply', '--confirm'], runtime),
    /BOARD_REFERENCE_GRANT_INCOMPLETE/u
  )
})

// `verify` signals through process.exitCode, which is the one observable this file shares with the
// test runner. It is read and reset inside the try, and restored to 0 unconditionally: node:test
// sets its own exit code after every test has finished, so a real failure elsewhere still reports.
test('verify reports both outcomes and sets a failing exit code on one of them', async () => {
  try {
    process.exitCode = 0
    const converged = fakeRuntime({ initial: state() })
    await main(['verify'], converged)
    assert.match(converged.written.join(''), /^PASS: /mu)
    assert.equal(process.exitCode, 0)
    assert.deepEqual(mutatingInvocations(converged), [])

    const missing = fakeRuntime()
    await main(['verify'], missing)
    assert.match(missing.written.join(''), /^FAIL: /mu)
    assert.equal(process.exitCode, 1)
  } finally {
    process.exitCode = 0
  }
})

test('an unknown command is refused', async () => {
  await assert.rejects(
    () => main(['transfer'], fakeRuntime()),
    /BOARD_REFERENCE_GRANT_UNKNOWN_COMMAND/u
  )
})
