// Shared scope for the one privilege BRD3 needs and Schema V1 does not hand out: REFERENCES on
// `public.board_membership` for the Flyway migration role.
//
// The problem in one line: `board_membership_field_value` declares
//
//     FOREIGN KEY (tenant_id, board_id, board_membership_id)
//       REFERENCES public.board_membership (tenant_id, board_id, id)
//
// PostgreSQL requires REFERENCES on the referenced columns to create that constraint. Flyway runs
// every statement under `SET ROLE sara_migration_admin` (flyway.initSql in scripts/db-v1/
// flyway.conf), and that role owns neither `board_membership` (owner: supabase_admin) nor any role
// that does. Measured against a PostgreSQL 17.6.1.074 cluster carrying the live ACL shape, from a
// session whose session_user is `sara_migration_executor` — the only role `migrate` is allowed to
// connect as (scripts/db-v1/lib.mjs:969):
//
//     SET ROLE sara_migration_admin;  -> ok
//     SET ROLE supabase_admin;        -> ERROR: permission denied to set role "supabase_admin"
//     SET ROLE postgres;              -> ERROR: permission denied to set role "postgres"
//     GRANT REFERENCES ON TABLE public.board_membership TO sara_migration_admin;
//                                     -> ERROR: permission denied for table board_membership
//
// So the privilege cannot come from inside a migration. It is cluster convergence, and it lives
// here for the same reason `owner-transition-scope.mjs` exists: two callers need the *same*
// definition of what converged means.
//
//   * scripts/db-v1/cli.mjs — the governed lifecycle. It already holds a `pg` Client, and issues
//     the grant on `fresh`/`adopt-v1` (which connect as an administrator) or refuses before Flyway
//     starts on `migrate` (which connects as `sara_migration_executor` and cannot).
//   * scripts/db-v1/schema-v1-board-reference-grant.mjs — the one-shot operator command for an
//     already-registered cluster, which reaches it through `docker exec … psql` as `supabase_admin`.
//
// WHY COLUMN-LEVEL, AND NOT `GRANT REFERENCES ON TABLE`. This is the whole decision, so it is
// written down rather than implied. `database/schema-v1/verify.sql`'s
// `$sara_schema_v1_boards_contract$` block runs after every migrate and asserts, for each of the
// five board tables, that `pg_class.relacl` holds exactly 20 entries whose grantees are only
// {supabase_admin, postgres, sara_app}. A table-level grant writes a 21st `relacl` entry for a
// grantee outside that set. A column-level grant writes to `pg_attribute.attacl` instead and
// leaves `relacl` untouched. Measured on the same cluster, running verify.sql's ACL predicate
// verbatim against both shapes:
//
//     grant shape      invalid entries   total relacl entries   verify.sql
//     column-level               0                20            passes unchanged
//     table-level                1                21            'board table ... ACL differs'
//
// The column-level grant therefore needs no change to any of the four sha256-pinned baseline
// payloads, and no epoch rebind. It is also strictly less privilege: measured, the grantee gains
// no SELECT/INSERT/UPDATE/DELETE and no table-wide REFERENCES — only the right to point a foreign
// key at these three columns.
//
// What it does NOT do is register itself in verify.sql, because verify.sql inspects `relacl` and
// never reads `attacl` — the boards contract has no opinion about column privileges in either
// direction. That is precisely why `evaluateGrantState` below asserts the end state itself, with
// both poles: the three expected entries must be present, and anything beyond them — a table-wide
// grant, a fourth column, another grantee, a grantable grant, a moved `relacl` count — is a
// refusal, not a shrug.

import { DbV1Error } from './lib.mjs'

export const TARGET_SCHEMA = 'public'
export const TARGET_RELATION = 'board_membership'
export const TARGET_IDENTIFIER = `${TARGET_SCHEMA}.${TARGET_RELATION}`

// The owner the baseline creates and verify.sql pins by name (verify.sql:542).
export const EXPECTED_RELATION_OWNER = 'supabase_admin'

export const GRANTEE_ROLE = 'sara_migration_admin'
export const GRANTOR_ROLE = 'supabase_admin'

// The board ownership transfer (scripts/db-v1/board-ownership-transfer.sql) hands the five board
// tables to the migration role. The registered-phase boards contract
// (scripts/db-v1/verify-boards-either-owner.sql) accepts exactly these two owners, so this module
// does too, and no third one. Once the grantee owns the relation, it holds REFERENCES through
// ownership and needs no column grant; any column grant it still carries must come from the owner.
export const ACCEPTED_RELATION_OWNERS = Object.freeze([EXPECTED_RELATION_OWNER, GRANTEE_ROLE])
export const PRIVILEGE = 'REFERENCES'

// Exactly the three columns named on the right-hand side of the foreign key in
// V20260921190100__brd3_02_typed_fields_and_values_v1.sql. Not the table, not a fourth column.
export const REFERENCED_COLUMNS = Object.freeze(['tenant_id', 'board_id', 'id'])

// The boards contract's own number (verify.sql:602). Read here so that a converged cluster is
// proven to still satisfy it, rather than assumed to.
export const EXPECTED_RELACL_ENTRIES = 20

export const REMEDY_COMMAND =
  'node scripts/db-v1/schema-v1-board-reference-grant.mjs apply --confirm'

const fail = (code, message) => {
  throw new DbV1Error(code, message)
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/u

for (const identifier of [
  TARGET_SCHEMA,
  TARGET_RELATION,
  GRANTEE_ROLE,
  GRANTOR_ROLE,
  ...REFERENCED_COLUMNS,
]) {
  if (!IDENTIFIER.test(identifier)) {
    throw new Error(`board reference grant scope holds a non-identifier: ${identifier}`)
  }
}

// One statement, and deliberately not wrapped in a transaction here: both callers already decide
// their own transaction boundary, and a single GRANT is atomic on its own.
export const buildGrantStatement = () =>
  `GRANT ${PRIVILEGE} (${REFERENCED_COLUMNS.join(', ')}) ` +
  `ON TABLE ${TARGET_IDENTIFIER} TO ${GRANTEE_ROLE};`

// Readable by every role the lifecycle connects as. Measured as `sara_migration_executor` — the
// least-privileged of them — against a cluster holding the grant: all four privilege probes and
// both catalogue counts answer correctly. That matters, because `migrate` has to be able to prove
// the state it is refusing on.
export const buildGrantStateQuery = () => `
select json_build_object(
  'relation_exists', pg_catalog.to_regclass('${TARGET_IDENTIFIER}') is not null,
  'grantee_exists', exists (
    select 1 from pg_catalog.pg_roles where rolname = '${GRANTEE_ROLE}'
  ),
  'relation_owner', (
    select owner_role.rolname
    from pg_catalog.pg_class as relation_record
    join pg_catalog.pg_roles as owner_role on owner_role.oid = relation_record.relowner
    where relation_record.oid = pg_catalog.to_regclass('${TARGET_IDENTIFIER}')
  ),
  'table_wide_privilege', coalesce(
    pg_catalog.has_table_privilege('${GRANTEE_ROLE}', '${TARGET_IDENTIFIER}', '${PRIVILEGE}'),
    false
  ),
  'relacl_entry_count', (
    select pg_catalog.count(*)::int
    from pg_catalog.pg_class as relation_record
    cross join lateral pg_catalog.aclexplode(
      coalesce(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) as privilege
    where relation_record.oid = pg_catalog.to_regclass('${TARGET_IDENTIFIER}')
  ),
  'relacl_grantees', (
    select coalesce(
      pg_catalog.json_agg(distinct coalesce(grantee_role.rolname, 'PUBLIC')),
      '[]'::json
    )
    from pg_catalog.pg_class as relation_record
    cross join lateral pg_catalog.aclexplode(
      coalesce(relation_record.relacl, pg_catalog.acldefault('r', relation_record.relowner))
    ) as privilege
    left join pg_catalog.pg_roles as grantee_role on grantee_role.oid = privilege.grantee
    where relation_record.oid = pg_catalog.to_regclass('${TARGET_IDENTIFIER}')
  ),
  'column_acl', (
    select coalesce(
      pg_catalog.json_agg(
        pg_catalog.json_build_object(
          'column_name', entry.attname,
          'grantee', entry.grantee,
          'privilege_type', entry.privilege_type,
          'grantor', entry.grantor,
          'is_grantable', entry.is_grantable
        )
        order by entry.attnum, entry.grantee, entry.privilege_type
      ),
      '[]'::json
    )
    from (
      select column_record.attnum,
             column_record.attname::text as attname,
             coalesce(grantee_role.rolname, 'PUBLIC') as grantee,
             privilege.privilege_type,
             coalesce(grantor_role.rolname, 'PUBLIC') as grantor,
             privilege.is_grantable
      from pg_catalog.pg_attribute as column_record
      cross join lateral pg_catalog.aclexplode(column_record.attacl) as privilege
      left join pg_catalog.pg_roles as grantee_role on grantee_role.oid = privilege.grantee
      left join pg_catalog.pg_roles as grantor_role on grantor_role.oid = privilege.grantor
      where column_record.attrelid = pg_catalog.to_regclass('${TARGET_IDENTIFIER}')
        and column_record.attnum > 0
        and not column_record.attisdropped
    ) as entry
  ),
  'current_user_can_grant', coalesce(
    pg_catalog.pg_has_role(
      current_user,
      (
        select relation_record.relowner
        from pg_catalog.pg_class as relation_record
        where relation_record.oid = pg_catalog.to_regclass('${TARGET_IDENTIFIER}')
      ),
      'USAGE'
    ),
    false
  )
)::text;`

export const parseGrantState = (raw) => {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '')
    fail('BOARD_REFERENCE_GRANT_STATE_UNREADABLE', 'the state query returned nothing')
  let state
  try {
    state = JSON.parse(text)
  } catch {
    fail('BOARD_REFERENCE_GRANT_STATE_UNREADABLE', 'the state query did not return JSON')
  }
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    fail('BOARD_REFERENCE_GRANT_STATE_UNREADABLE', 'the state query did not return an object')
  }
  if (!Array.isArray(state.column_acl)) {
    fail('BOARD_REFERENCE_GRANT_STATE_UNREADABLE', 'the state query returned no column ACL array')
  }
  return state
}

// Both poles, on purpose. `converged` says the three entries we need are present; `blocking` says
// nothing else is. A detector that only knows how to say "yes" cannot fail, and a convergence step
// that cannot fail is a step that writes whatever it finds.
export const evaluateGrantState = (state) => {
  const blocking = []

  if (state.relation_exists !== true) {
    blocking.push(`${TARGET_IDENTIFIER} does not exist on this target`)
  }
  if (state.grantee_exists !== true) {
    blocking.push(`role ${GRANTEE_ROLE} does not exist on this target`)
  }
  if (state.relation_exists === true && !ACCEPTED_RELATION_OWNERS.includes(state.relation_owner)) {
    blocking.push(
      `${TARGET_IDENTIFIER} is owned by ${String(state.relation_owner)}, not one of ` +
        `${ACCEPTED_RELATION_OWNERS.join(', ')}; the boards contract pins those owners by name ` +
        'and this convergence step is reasoned against them'
    )
  }
  // An owner holds every table privilege implicitly, so for the grantee-owned state the table-wide
  // probe answers true without any ACL entry outside the contract. Only a non-owner holding it is
  // the shape verify.sql fails on.
  const granteeOwns = state.relation_owner === GRANTEE_ROLE
  if (state.table_wide_privilege === true && !granteeOwns) {
    blocking.push(
      `${GRANTEE_ROLE} holds table-wide ${PRIVILEGE} on ${TARGET_IDENTIFIER}; that is a ` +
        "pg_class ACL entry outside the boards contract's allowlist and verify.sql fails on it"
    )
  }
  if (state.relacl_entry_count !== EXPECTED_RELACL_ENTRIES) {
    blocking.push(
      `${TARGET_IDENTIFIER} carries ${String(state.relacl_entry_count)} table-level ACL ` +
        `entries, and the boards contract asserts ${EXPECTED_RELACL_ENTRIES}`
    )
  }

  const ours = state.column_acl.filter((entry) => entry?.grantee === GRANTEE_ROLE)
  const foreign = ours.filter(
    (entry) =>
      entry.privilege_type !== PRIVILEGE ||
      entry.grantor !== state.relation_owner ||
      entry.is_grantable === true ||
      !REFERENCED_COLUMNS.includes(entry.column_name)
  )
  for (const entry of foreign) {
    blocking.push(
      `unexpected column grant on ${TARGET_IDENTIFIER}: ${String(entry.privilege_type)} ` +
        `(${String(entry.column_name)}) to ${GRANTEE_ROLE} from ${String(entry.grantor)}` +
        `${entry.is_grantable === true ? ' WITH GRANT OPTION' : ''}`
    )
  }

  const present = new Set(ours.map((entry) => entry.column_name))
  const missing = granteeOwns ? [] : REFERENCED_COLUMNS.filter((column) => !present.has(column))

  return Object.freeze({
    blocking: Object.freeze(blocking),
    converged: blocking.length === 0 && missing.length === 0,
    currentUserCanGrant: state.current_user_can_grant === true,
    granteeOwns,
    missing: Object.freeze(missing),
    relaclEntryCount: state.relacl_entry_count ?? null,
  })
}

export const describeState = (evaluation) => {
  if (evaluation.blocking.length > 0) return evaluation.blocking.join('; ')
  if (evaluation.converged && evaluation.granteeOwns) {
    return (
      `${GRANTEE_ROLE} owns ${TARGET_IDENTIFIER} and holds ${PRIVILEGE} through ownership; ` +
      `${evaluation.relaclEntryCount} table-level ACL entries, unchanged`
    )
  }
  if (evaluation.converged) {
    return (
      `${GRANTEE_ROLE} holds column-level ${PRIVILEGE} on ` +
      `${TARGET_IDENTIFIER} (${REFERENCED_COLUMNS.join(', ')}); ` +
      `${evaluation.relaclEntryCount} table-level ACL entries, unchanged`
    )
  }
  return (
    `${GRANTEE_ROLE} lacks column-level ${PRIVILEGE} on ${TARGET_IDENTIFIER} ` +
    `for: ${evaluation.missing.join(', ')}`
  )
}

// The refusal `migrate` prints. It names the remedy, because the remedy is a command an operator
// runs and not something the migrating session can reach for — see the role table above.
export const buildUnconvergedMessage = (evaluation) =>
  `${describeState(evaluation)}. The BRD3 composite foreign key onto ${TARGET_IDENTIFIER} cannot ` +
  `be created without it, and no Flyway migration can grant it: migrate connects as ` +
  `sara_migration_executor, which cannot reach ${GRANTOR_ROLE}. Run, once, as an administrator ` +
  `on this cluster: ${REMEDY_COMMAND}`
