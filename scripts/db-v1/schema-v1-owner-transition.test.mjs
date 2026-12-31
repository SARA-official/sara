import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ADMIN_ROLE,
  OBJECT_CLASSES,
  OBJECT_CLASS_IDS,
  SOURCE_OWNER,
  TARGET_OWNER,
  buildPlan,
  buildPsqlInvocation,
  buildRolePreflightQuery,
  buildScopeQuery,
  buildTransferSql,
  buildVerificationQuery,
  main,
  parseScopeOutput,
  renderPlan,
  renderVerification,
} from './schema-v1-owner-transition.mjs'

const row = (objectClass, objectDetail, identifier, ddl) => ({
  ddl: ddl ?? `ALTER TABLE ${identifier} OWNER TO ${TARGET_OWNER};`,
  identifier,
  object_class: objectClass,
  object_detail: objectDetail,
})

// One row per class, so every assertion below exercises the full enumeration rather than the
// table path that happens to dominate the live database.
const EVERY_CLASS = [
  row('table', 'plain_table', 'public.contact_note'),
  row('table', 'partitioned_parent', 'public.activity_events'),
  row('table', 'partition', 'public.activity_events_y2026m09'),
  row('sequence', 'sequence', 'public.workplanner_event_sequence_seq'),
  row('view', 'view', 'public.contact'),
  row(
    'function',
    'function',
    'public.app_current_tenant_id()',
    `ALTER FUNCTION public.app_current_tenant_id() OWNER TO ${TARGET_OWNER};`
  ),
  row(
    'type',
    'enum_type',
    'public.provider_enum',
    `ALTER TYPE public.provider_enum OWNER TO ${TARGET_OWNER};`
  ),
]

const fakeRuntime = ({ scope = [] } = {}) => {
  const invocations = []
  const written = []
  return {
    invocations,
    runPsql(invocation) {
      invocations.push(invocation)
      if (invocation.input.includes('admin_is_superuser')) {
        return JSON.stringify({
          admin_is_superuser: true,
          current_user: ADMIN_ROLE,
          schema_exists: true,
          source_owner_exists: true,
          target_owner_exists: true,
        })
      }
      if (invocation.input.includes('with scope as')) return JSON.stringify(scope)
      return ''
    },
    write: (text) => written.push(text),
    written,
  }
}

// An executable statement starts its own line. The scope query also contains the text "ALTER",
// but only inside a format() template, indented — matching that would make this detector lie.
const EXECUTABLE_DDL = /^(?:ALTER |BEGIN;)/mu

const mutatingInvocations = (runtime) =>
  runtime.invocations.filter(
    (invocation) => invocation.readOnly === false || EXECUTABLE_DDL.test(invocation.input)
  )

test('the scope query excludes extension-owned objects in every catalog it reads', () => {
  for (const query of [buildScopeQuery(), buildVerificationQuery()]) {
    for (const catalog of ['pg_class', 'pg_proc', 'pg_type']) {
      assert.match(
        query,
        new RegExp(
          `d\\.classid = '${catalog}'::regclass and d\\.objid = \\w+\\.oid and d\\.deptype = 'e'`,
          'u'
        ),
        `${catalog} is missing its deptype='e' exclusion`
      )
    }
    // Three exclusions, one per catalog — not a single one copied into one branch.
    assert.equal(query.match(/deptype = 'e'/gu).length, 3)
    assert.equal(query.match(/not exists/gu).length >= 4, true)
  }
})

test('the type branch excludes rowtypes, array types and multiranges that have no own owner', () => {
  const query = buildScopeQuery()
  assert.match(
    query,
    /t\.typrelid = 0 or \(select c\.relkind from pg_class c where c\.oid = t\.typrelid\) = 'c'/u
  )
  assert.match(query, /e\.oid = t\.typelem and e\.typarray = t\.oid/u)
  assert.match(query, /t\.typtype in \('e', 'd', 'c', 'r'\)/u)
})

test('the scope is pinned to one schema and one source owner, both as bound psql variables', () => {
  const query = buildScopeQuery()
  assert.equal(query.includes(`'${SOURCE_OWNER}'`), false, 'source owner must not be inlined')
  assert.match(query, /n\.nspname = :'schema'/u)
  assert.match(query, /c\.relowner = :'source_owner'::regrole/u)
  assert.match(query, /p\.proowner = :'source_owner'::regrole/u)
  assert.match(query, /t\.typowner = :'source_owner'::regrole/u)
})

test('object-class enumeration covers all five classes even when the catalog returns none', () => {
  assert.deepEqual(OBJECT_CLASS_IDS, ['table', 'sequence', 'view', 'function', 'type'])
  const plan = buildPlan([])
  assert.equal(plan.classes.length, 5)
  assert.deepEqual(
    plan.classes.map(({ id }) => id),
    OBJECT_CLASS_IDS
  )
  for (const objectClass of plan.classes) assert.equal(objectClass.count, 0)
  const rendered = renderPlan(plan)
  for (const objectClass of OBJECT_CLASSES)
    assert.match(rendered, new RegExp(objectClass.label, 'u'))
})

test('the relation branch maps every relkind that can carry an independent owner', () => {
  const query = buildScopeQuery()
  assert.match(query, /c\.relkind in \('r', 'p', 'S', 'v', 'm'\)/u)
  for (const keyword of ['SEQUENCE', 'VIEW', 'MATERIALIZED VIEW', 'TABLE']) {
    assert.equal(query.includes(`'${keyword}'`), true, `${keyword} has no DDL mapping`)
  }
  for (const keyword of ['PROCEDURE', 'AGGREGATE', 'FUNCTION']) {
    assert.equal(query.includes(`'${keyword}'`), true, `${keyword} has no DDL mapping`)
  }
  assert.equal(query.includes(`'DOMAIN'`), true)
})

test('partitioned parents and their partitions are counted as separate work', () => {
  const plan = buildPlan(EVERY_CLASS)
  const tables = plan.classes.find(({ id }) => id === 'table')
  assert.equal(tables.count, 3)
  assert.deepEqual(tables.details, { partition: 1, partitioned_parent: 1, plain_table: 1 })
  const sql = buildTransferSql(plan)
  // Both the parent and the partition get their own statement: ALTER on a parent does not cascade.
  assert.match(sql, /ALTER TABLE public\.activity_events OWNER TO/u)
  assert.match(sql, /ALTER TABLE public\.activity_events_y2026m09 OWNER TO/u)
  assert.match(renderPlan(plan), /partition=1, partitioned_parent=1, plain_table=1/u)
})

test('the transfer is one transaction covering every planned object exactly once', () => {
  const sql = buildTransferSql(buildPlan(EVERY_CLASS))
  const lines = sql.split('\n')
  assert.equal(lines[0], 'BEGIN;')
  assert.equal(lines.at(-1), 'COMMIT;')
  const statements = lines.filter((line) => line.startsWith('ALTER '))
  assert.equal(statements.length, EVERY_CLASS.length)
  assert.equal(new Set(statements).size, EVERY_CLASS.length)
  for (const statement of statements)
    assert.match(statement, new RegExp(`OWNER TO ${TARGET_OWNER};$`, 'u'))
})

test('an empty scope produces no transfer statement at all', () => {
  assert.equal(buildTransferSql(buildPlan([])), null)
})

test('the dry run mutates nothing and issues only read-only invocations', async () => {
  const runtime = fakeRuntime({ scope: EVERY_CLASS })
  await main(['plan'], runtime)
  assert.equal(runtime.invocations.length, 1)
  assert.deepEqual(mutatingInvocations(runtime), [])
  for (const invocation of runtime.invocations) {
    assert.equal(invocation.readOnly, true)
    assert.equal(
      invocation.args.includes('PGOPTIONS=-c default_transaction_read_only=on'),
      true,
      'the read path must pin the session read-only'
    )
  }
  const output = runtime.written.join('')
  assert.match(output, /DRY RUN — no statement below has been executed\./u)
  assert.match(output, /TOTAL objects to transfer: 7/u)
  // The plan prints the SQL it would run; printing is not executing.
  assert.match(output, /ALTER TYPE public\.provider_enum OWNER TO sara_migration_admin;/u)
})

test('the default command is the dry run', async () => {
  const runtime = fakeRuntime({ scope: EVERY_CLASS })
  await main([], runtime)
  assert.deepEqual(mutatingInvocations(runtime), [])
  assert.match(runtime.written.join(''), /DRY RUN/u)
})

test('apply refuses to mutate without the explicit opt-in flag', async () => {
  const runtime = fakeRuntime({ scope: EVERY_CLASS })
  await assert.rejects(() => main(['apply'], runtime), /OWNER_TRANSITION_NOT_CONFIRMED/u)
  assert.deepEqual(runtime.invocations, [])
})

test('apply --confirm issues the transfer once, on a non-read-only invocation', async () => {
  const runtime = fakeRuntime({ scope: EVERY_CLASS })
  await main(['apply', '--confirm'], runtime)
  const mutating = mutatingInvocations(runtime)
  assert.equal(mutating.length, 1)
  assert.equal(mutating[0].readOnly, false)
  assert.equal(mutating[0].args.includes('PGOPTIONS=-c default_transaction_read_only=on'), false)
  assert.equal(mutating[0].input.split('\n').filter((line) => line.startsWith('ALTER ')).length, 7)
})

test('apply re-derives its scope, so a second run reports zero work and mutates nothing', async () => {
  const runtime = fakeRuntime({ scope: [] })
  await main(['apply', '--confirm'], runtime)
  assert.deepEqual(mutatingInvocations(runtime), [])
  assert.match(runtime.written.join(''), /nothing to do — 0 objects owned by postgres/u)
})

test('apply preflights the connected role before it derives any plan', async () => {
  const runtime = fakeRuntime({ scope: EVERY_CLASS })
  await main(['apply', '--confirm'], runtime)
  assert.match(runtime.invocations[0].input, /admin_is_superuser/u)
  assert.match(buildRolePreflightQuery(), /:'admin_role'/u)
})

test('apply stops when the connected role is not the superuser it expects', async () => {
  const runtime = fakeRuntime({ scope: EVERY_CLASS })
  runtime.runPsql = (invocation) => {
    runtime.invocations.push(invocation)
    return JSON.stringify({
      admin_is_superuser: false,
      current_user: ADMIN_ROLE,
      schema_exists: true,
      source_owner_exists: true,
      target_owner_exists: true,
    })
  }
  await assert.rejects(
    () => main(['apply', '--confirm'], runtime),
    /OWNER_TRANSITION_ROLE_INSUFFICIENT/u
  )
  assert.deepEqual(mutatingInvocations(runtime), [])
})

test('verify reports both poles and fails the process only when work remains', async () => {
  assert.match(renderVerification([]), /PASS: zero non-extension objects/u)
  assert.match(
    renderVerification([{ identifier: 'public.activity_events', object_class: 'table' }]),
    /FAIL: 1 non-extension object\(s\) are still owned by postgres\./u
  )
  const runtime = fakeRuntime({ scope: [] })
  const previous = process.exitCode
  await main(['verify'], runtime)
  assert.deepEqual(mutatingInvocations(runtime), [])
  const output = runtime.written.join('')
  for (const objectClass of OBJECT_CLASSES) {
    assert.match(output, new RegExp(`${objectClass.label}\\s+remaining postgres-owned: 0`, 'u'))
  }
  process.exitCode = previous
})

test('an object class the report cannot render is a hard failure, never a silent drop', () => {
  assert.throws(
    () => parseScopeOutput(JSON.stringify([row('operator', 'operator', 'public.+')])),
    /OWNER_TRANSITION_UNKNOWN_CLASS/u
  )
  assert.throws(() => parseScopeOutput('not json'), /OWNER_TRANSITION_SCOPE_UNREADABLE/u)
})

test('psql variables must be bare identifiers, so no value can smuggle SQL', () => {
  assert.throws(
    () => buildPsqlInvocation({ sql: 'select 1', variables: { target_owner: 'x; drop table y' } }),
    /OWNER_TRANSITION_INVALID_IDENTIFIER/u
  )
  assert.throws(() => buildPsqlInvocation({ sql: '  ' }), /OWNER_TRANSITION_INVALID_SQL/u)
})

test('an unknown command is refused rather than guessed at', async () => {
  await assert.rejects(() => main(['transfer'], fakeRuntime()), /OWNER_TRANSITION_UNKNOWN_COMMAND/u)
})

// Both exclusions below were added after the transfer had already run once and had to be partly
// undone. Each cost a live regression; an exclusion with no test is one refactor away from being
// silently dropped, and the next run would repeat exactly the damage that was just repaired.

test('scope excludes SECURITY DEFINER functions, whose owner is their privilege set', () => {
  const query = buildScopeQuery()
  assert.match(
    query,
    /and not p\.prosecdef/,
    'a SECURITY DEFINER function executes as its owner, so transferring it swaps the privilege set ' +
      'it runs with — the migration role has neither rolbypassrls, nor rolinherit, nor any role ' +
      'membership'
  )
})

test('scope excludes the relations verify.sql pins to the source owner', () => {
  const query = buildScopeQuery()
  // `contact` left the set with the 2026-10-05 baseline (a sara_migration_admin-owned table).
  for (const relation of [
    'contact_email_import_candidate',
    'evidence_research_event',
    'runtime_instance_heartbeat',
  ]) {
    assert.ok(
      query.includes(`'${relation}'`),
      `${relation} is named in database/schema-v1/verify.sql with an expected owner, and that check ` +
        'runs in the registered phase of every db:migrate — transferring it breaks the governed ' +
        'lifecycle on the next migration, not subtly and not later'
    )
  }
})
