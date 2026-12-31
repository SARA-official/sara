import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ACCEPTED_RELATION_OWNERS,
  EXPECTED_RELACL_ENTRIES,
  EXPECTED_RELATION_OWNER,
  GRANTEE_ROLE,
  GRANTOR_ROLE,
  PRIVILEGE,
  REFERENCED_COLUMNS,
  REMEDY_COMMAND,
  TARGET_IDENTIFIER,
  buildGrantStateQuery,
  buildGrantStatement,
  buildUnconvergedMessage,
  describeState,
  evaluateGrantState,
  parseGrantState,
} from './board-reference-grant-scope.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const readRepositoryFile = (path) => readFileSync(resolve(repositoryRoot, path), 'utf8')

const verifySql = readRepositoryFile('database/schema-v1/verify.sql')
const boardsContract = verifySql.slice(
  verifySql.indexOf('DO $sara_schema_v1_boards_contract$'),
  verifySql.indexOf('$sara_schema_v1_boards_contract$;')
)
const sliceTwo = readRepositoryFile(
  'database/archive/schema-v1-folded-2026-10-05/migrations/V20260921190100__brd3_02_typed_fields_and_values_v1.sql'
)

const convergedState = () => ({
  relation_exists: true,
  grantee_exists: true,
  relation_owner: EXPECTED_RELATION_OWNER,
  table_wide_privilege: false,
  relacl_entry_count: EXPECTED_RELACL_ENTRIES,
  relacl_grantees: ['postgres', 'sara_app', 'supabase_admin'],
  column_acl: REFERENCED_COLUMNS.map((column_name) => ({
    column_name,
    grantee: GRANTEE_ROLE,
    privilege_type: PRIVILEGE,
    grantor: GRANTOR_ROLE,
    is_grantable: false,
  })),
  current_user_can_grant: true,
})

// ---------------------------------------------------------------------------------------------
// The scope must keep describing the same database as the contract it is reasoned against. Both
// of these derive the expectation from the other file's text rather than restating it, so a
// change over there fails here instead of failing a migration later.
// ---------------------------------------------------------------------------------------------

test('the scope is pinned to the relation, owner and ACL count the boards contract asserts', () => {
  assert.equal(TARGET_IDENTIFIER, 'public.board_membership')
  assert.match(boardsContract, /'board_membership'/u)
  // The boards contract names the owner. Since the 2026-10-05 baseline it is the registered-phase
  // either-owner form (supabase_admin before the reviewed transfer, sara_migration_admin after),
  // and the source owner this scope reasons about must still be one of the names it accepts.
  assert.match(
    boardsContract,
    new RegExp(
      `owner_role\\.rolname (?:= '${EXPECTED_RELATION_OWNER}'|IN \\([^)]*'${EXPECTED_RELATION_OWNER}'[^)]*\\))`,
      'u'
    )
  )
  // verify.sql:602 — the number this scope re-asserts after granting.
  assert.match(boardsContract, new RegExp(`actual_count <> ${EXPECTED_RELACL_ENTRIES}\\b`, 'u'))
})

test('the boards contract inspects table ACLs only, which is what makes a column grant legal', () => {
  // The entire decision rests on this: the contract explodes pg_class.relacl and never reads
  // pg_attribute.attacl. If a future revision starts reading column ACLs, the grant stops being
  // invisible to it and this approach needs re-deciding rather than silently continuing.
  assert.match(boardsContract, /relation_record\.relacl/u)
  assert.equal(boardsContract.includes('attacl'), false)
  assert.equal(boardsContract.includes('pg_attribute'), false)
})

test('the granted columns are exactly the ones the migration references', () => {
  const foreignKey = sliceTwo.slice(
    sliceTwo.indexOf('CONSTRAINT board_membership_field_value_membership_tenant_fkey'),
    sliceTwo.indexOf('CONSTRAINT board_membership_field_value_definition_tenant_fkey')
  )
  const referenced = /REFERENCES public\.board_membership \(([^)]+)\)/u.exec(foreignKey)
  assert.notEqual(referenced, null)
  assert.deepEqual(
    referenced[1].split(',').map((column) => column.trim()),
    [...REFERENCED_COLUMNS]
  )
})

test('the migration preflight asks the column question, not the table question', () => {
  // has_table_privilege answers FALSE for a column-level grant. A preflight asking it would refuse
  // a correctly converged cluster, which is a failure mode that looks exactly like the bug this
  // whole change fixes.
  assert.match(sliceTwo, /has_column_privilege\(\s*\n?\s*CURRENT_USER, 'public\.board_membership'/u)
  assert.equal(
    /has_table_privilege\([^)]*board_membership/u.test(sliceTwo),
    false,
    'slice 02 still asks has_table_privilege about board_membership'
  )
  assert.ok(sliceTwo.includes('schema-v1-board-reference-grant.mjs'))
})

// ---------------------------------------------------------------------------------------------
// The statement
// ---------------------------------------------------------------------------------------------

test('the grant statement is column-scoped and names only the three columns', () => {
  assert.equal(
    buildGrantStatement(),
    'GRANT REFERENCES (tenant_id, board_id, id) ON TABLE public.board_membership TO sara_migration_admin;'
  )
  // The shape that would fail verify.sql. Asserting its absence is the point of the test.
  assert.equal(/REFERENCES ON TABLE/u.test(buildGrantStatement()), false)
})

test('the state query reads both catalogues and is a single JSON-returning statement', () => {
  const query = buildGrantStateQuery()
  assert.match(query, /pg_catalog\.pg_class/u)
  assert.match(query, /pg_catalog\.pg_attribute/u)
  assert.match(query, /json_build_object/u)
  assert.equal(query.trim().endsWith('::text;'), true)
  assert.equal(query.split(';').filter((part) => part.trim() !== '').length, 1)
})

// ---------------------------------------------------------------------------------------------
// The detector, both poles. A check that can only say "converged" is not a check.
// ---------------------------------------------------------------------------------------------

test('a converged state reports converged with nothing blocking', () => {
  const evaluation = evaluateGrantState(convergedState())
  assert.equal(evaluation.converged, true)
  assert.deepEqual([...evaluation.blocking], [])
  assert.deepEqual([...evaluation.missing], [])
  assert.match(describeState(evaluation), /holds column-level REFERENCES/u)
})

test('a cluster without the grant is unconverged and names the missing columns', () => {
  const state = { ...convergedState(), column_acl: [] }
  const evaluation = evaluateGrantState(state)
  assert.equal(evaluation.converged, false)
  assert.deepEqual([...evaluation.missing], [...REFERENCED_COLUMNS])
  assert.deepEqual([...evaluation.blocking], [])
  assert.ok(buildUnconvergedMessage(evaluation).includes(REMEDY_COMMAND))
})

test('a partially granted cluster names only what is still missing', () => {
  const state = convergedState()
  state.column_acl = state.column_acl.filter((entry) => entry.column_name !== 'board_id')
  const evaluation = evaluateGrantState(state)
  assert.equal(evaluation.converged, false)
  assert.deepEqual([...evaluation.missing], ['board_id'])
})

test('a table-wide grant is refused, because it is the shape verify.sql fails on', () => {
  const evaluation = evaluateGrantState({ ...convergedState(), table_wide_privilege: true })
  assert.equal(evaluation.converged, false)
  assert.equal(evaluation.blocking.length, 1)
  assert.match(evaluation.blocking[0], /table-wide REFERENCES/u)
})

test('a moved table-level ACL count is refused rather than granted into', () => {
  const evaluation = evaluateGrantState({ ...convergedState(), relacl_entry_count: 21 })
  assert.equal(evaluation.converged, false)
  assert.match(evaluation.blocking.join(' '), /21 table-level ACL entries/u)
})

// The transferred state: board-ownership-transfer.sql renames the owner in every ACL entry,
// including the grantor of the three column grants (measured shape: sara_migration_admin=x/
// sara_migration_admin), and the owner answers the table-wide probe with true.
const transferredState = () => ({
  ...convergedState(),
  relation_owner: GRANTEE_ROLE,
  table_wide_privilege: true,
  relacl_grantees: ['postgres', 'sara_app', GRANTEE_ROLE],
  column_acl: convergedState().column_acl.map((entry) => ({ ...entry, grantor: GRANTEE_ROLE })),
})

test('the accepted owners are exactly the baseline owner and the grantee', () => {
  assert.deepEqual([...ACCEPTED_RELATION_OWNERS], [EXPECTED_RELATION_OWNER, GRANTEE_ROLE])
})

test('a grantee-owned relation is converged, with or without the renamed column grants', () => {
  for (const state of [transferredState(), { ...transferredState(), column_acl: [] }]) {
    const evaluation = evaluateGrantState(state)
    assert.equal(evaluation.converged, true)
    assert.equal(evaluation.granteeOwns, true)
    assert.deepEqual([...evaluation.blocking], [])
    assert.deepEqual([...evaluation.missing], [])
    assert.match(describeState(evaluation), /owns public\.board_membership/u)
  }
})

test('a third owner is refused, because the reasoning is pinned to the two', () => {
  for (const relation_owner of ['postgres', 'sara_app', 'sara_migration_executor', null]) {
    const evaluation = evaluateGrantState({ ...convergedState(), relation_owner })
    assert.equal(evaluation.converged, false, String(relation_owner))
    assert.match(evaluation.blocking.join(' '), /is owned by .*not one of/u)
  }
})

test('a grantee-owned relation still refuses a column grant not issued by its owner', () => {
  const state = transferredState()
  state.column_acl = state.column_acl.map((entry, index) =>
    index === 0 ? { ...entry, grantor: EXPECTED_RELATION_OWNER } : entry
  )
  const evaluation = evaluateGrantState(state)
  assert.equal(evaluation.converged, false)
  assert.match(evaluation.blocking.join(' '), /unexpected column grant .* from supabase_admin/u)
})

test('a grantee-owned relation keeps every other refusal', () => {
  const wider = transferredState()
  wider.column_acl = [...wider.column_acl, { ...wider.column_acl[0], column_name: 'object_ref_id' }]
  const grantable = transferredState()
  grantable.column_acl[0] = { ...grantable.column_acl[0], is_grantable: true }
  for (const state of [wider, grantable, { ...transferredState(), relacl_entry_count: 21 }]) {
    const evaluation = evaluateGrantState(state)
    assert.equal(evaluation.converged, false)
    assert.notDeepEqual([...evaluation.blocking], [])
  }
})

test('a baseline-owned relation still counts only supabase_admin as grantor', () => {
  const state = convergedState()
  state.column_acl = state.column_acl.map((entry) => ({ ...entry, grantor: GRANTEE_ROLE }))
  const evaluation = evaluateGrantState(state)
  assert.equal(evaluation.converged, false)
  assert.match(evaluation.blocking.join(' '), /unexpected column grant/u)
})

test('a wider column grant than the three is refused', () => {
  const state = convergedState()
  state.column_acl = [
    ...state.column_acl,
    {
      column_name: 'object_ref_id',
      grantee: GRANTEE_ROLE,
      privilege_type: PRIVILEGE,
      grantor: GRANTOR_ROLE,
      is_grantable: false,
    },
  ]
  const evaluation = evaluateGrantState(state)
  assert.equal(evaluation.converged, false)
  assert.match(evaluation.blocking.join(' '), /unexpected column grant/u)
})

test('a grantable grant, a wrong privilege and a wrong grantor are each refused', () => {
  for (const override of [
    { is_grantable: true },
    { privilege_type: 'SELECT' },
    { grantor: 'postgres' },
  ]) {
    const state = convergedState()
    state.column_acl = state.column_acl.map((entry, index) =>
      index === 0 ? { ...entry, ...override } : entry
    )
    const evaluation = evaluateGrantState(state)
    assert.equal(evaluation.converged, false, JSON.stringify(override))
    assert.match(evaluation.blocking.join(' '), /unexpected column grant/u)
  }
})

test('a column grant to some other role is not this scope and is left alone', () => {
  const state = convergedState()
  state.column_acl = [
    ...state.column_acl,
    {
      column_name: 'tenant_id',
      grantee: 'sara_app',
      privilege_type: 'SELECT',
      grantor: GRANTOR_ROLE,
      is_grantable: false,
    },
  ]
  const evaluation = evaluateGrantState(state)
  assert.equal(evaluation.converged, true)
  assert.deepEqual([...evaluation.blocking], [])
})

test('a missing relation or missing grantee is refused, not treated as nothing to do', () => {
  assert.match(
    evaluateGrantState({ ...convergedState(), relation_exists: false }).blocking.join(' '),
    /does not exist on this target/u
  )
  assert.match(
    evaluateGrantState({ ...convergedState(), grantee_exists: false }).blocking.join(' '),
    /role sara_migration_admin does not exist/u
  )
})

test('the grant capability of the connected role is reported, not assumed', () => {
  assert.equal(evaluateGrantState(convergedState()).currentUserCanGrant, true)
  assert.equal(
    evaluateGrantState({ ...convergedState(), current_user_can_grant: false }).currentUserCanGrant,
    false
  )
})

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

test('the state parser refuses anything that is not a JSON object with a column ACL array', () => {
  for (const input of ['', '   ', 'not json', '[]', 'null', '{"column_acl":null}', '{}']) {
    assert.throws(() => parseGrantState(input), /BOARD_REFERENCE_GRANT_STATE_UNREADABLE/u, input)
  }
  assert.deepEqual(parseGrantState(`${JSON.stringify(convergedState())}\n`), convergedState())
})

test('cli.mjs converges through this module rather than issuing its own statement', () => {
  const cli = readRepositoryFile('scripts/db-v1/cli.mjs')
  assert.match(cli, /from '\.\/board-reference-grant-scope\.mjs'/u)
  assert.match(cli, /await convergeBoardReferenceGrant\(context\)/u)
  // The convergence must run before Flyway does, so an unconverged cluster is refused with the
  // history untouched instead of failing inside slice 02's preflight.
  assert.ok(
    cli.indexOf('await convergeBoardReferenceGrant(context)') <
      cli.indexOf("await runFlyway({ command: 'migrate', context })")
  )
  assert.equal(/GRANT REFERENCES ON TABLE/u.test(cli), false)
})
