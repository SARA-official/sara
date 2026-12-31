// Shared catalog scope for the Schema V1 `postgres` -> `sara_migration_admin` ownership transfer.
//
// Two callers need the *same* definition of "which objects move":
//
//   * scripts/db-v1/schema-v1-owner-transition.mjs — the one-shot operator command that transferred
//     the live shared database. It reaches the cluster through
//     `docker exec supabase_db_web psql`, so it binds the four identifiers as psql variables.
//   * scripts/db-v1/cli.mjs — the governed `fresh` lifecycle, which builds a CI database from the
//     pinned Schema V1 baseline. It already holds a `pg` Client on the target and has no container
//     to exec into, so it binds the same identifiers as SQL literals.
//
// The queries live here, once, because the two exclusions below are load-bearing and were paid for
// in production incidents. A copy-pasted second scope query is how the fresh path and the live path
// silently stop describing the same database.

import { DbV1Error } from './lib.mjs'

export const TARGET_SCHEMA = 'public'
export const SOURCE_OWNER = 'postgres'
export const TARGET_OWNER = 'sara_migration_admin'

// database/schema-v1/verify.sql pins these relations to `postgres` by name, in a VALUES list
// that runs in the `registered` phase of every db:migrate and db:verify. Transferring any of them
// would fail the governed lifecycle on the next migration — the exact mirror image of the bug this
// scope exists to fix. Keep this list and that VALUES list in step; changing the expectation is an
// epoch rebind, not an edit here.
// `contact` left this list with the 2026-10-05 baseline: it is the physical table owned by
// sara_migration_admin since V20261005010100 (folded), and verify.sql now pins that owner.
export const VERIFY_PINNED_RELATIONS = Object.freeze([
  'contact_email_import_candidate',
  'evidence_research_event',
  'runtime_instance_heartbeat',
])

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/u

const fail = (code, message) => {
  throw new DbV1Error(code, message)
}

// psql binds `:'name'`; a `pg` Client has no such syntax. Both renderings produce a bare,
// single-quoted SQL literal at the same position, so the two callers execute the same query text
// modulo the four identifier slots.
export const PSQL_BINDING = Object.freeze({
  schema: ":'schema'",
  sourceOwner: ":'source_owner'",
  targetOwner: ":'target_owner'",
})

export const literalBinding = ({
  schema = TARGET_SCHEMA,
  sourceOwner = SOURCE_OWNER,
  targetOwner = TARGET_OWNER,
} = {}) => {
  for (const [name, value] of Object.entries({ schema, sourceOwner, targetOwner })) {
    if (!IDENTIFIER.test(String(value))) {
      fail('OWNER_TRANSITION_INVALID_IDENTIFIER', `${name} is not a bare identifier`)
    }
  }
  return Object.freeze({
    schema: `'${schema}'`,
    sourceOwner: `'${sourceOwner}'`,
    targetOwner: `'${targetOwner}'`,
  })
}

const pinnedRelationArray = () =>
  `array[${VERIFY_PINNED_RELATIONS.map((name) => `'${name}'`).join(', ')}]`

// Every branch excludes `pg_depend.deptype = 'e'`. The extension-owned count is 0 in the live
// `public` schema today, but a fresh database installs `pageinspect` into `public`, and
// verify.sql asserts all 31 of its routines stay owned by `supabase_admin`. The exclusion is what
// keeps a fresh transfer from sweeping them up.
const relationScope = (b) => `
  select
    case c.relkind
      when 'S' then 'sequence'
      when 'v' then 'view'
      when 'm' then 'view'
      else 'table'
    end as object_class,
    case
      when c.relkind = 'p' then 'partitioned_parent'
      when c.relkind = 'r' and c.relispartition then 'partition'
      when c.relkind = 'r' then 'plain_table'
      when c.relkind = 'S' then 'sequence'
      when c.relkind = 'v' then 'view'
      when c.relkind = 'm' then 'materialized_view'
    end as object_detail,
    format('%I.%I', n.nspname, c.relname) as identifier,
    format(
      'ALTER %s %I.%I OWNER TO %I;',
      case c.relkind
        when 'S' then 'SEQUENCE'
        when 'v' then 'VIEW'
        when 'm' then 'MATERIALIZED VIEW'
        else 'TABLE'
      end,
      n.nspname, c.relname, ${b.targetOwner}
    ) as ddl
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = ${b.schema}
    and c.relowner = ${b.sourceOwner}::regrole
    and c.relkind in ('r', 'p', 'S', 'v', 'm')
    -- database/schema-v1/verify.sql names these relations and asserts their owner by hand. That
    -- check runs in the registered phase of every db:migrate and db:verify, so moving one of them
    -- to the target owner does not fail later or subtly — it fails the governed lifecycle on the
    -- next migration. Keep this list and verify.sql in step; if a migration needs to own one of
    -- these, the expectation moves first, and that is an epoch rebind.
    and c.relname <> all (${pinnedRelationArray()})
    -- A serial/identity sequence is not an independent object: PostgreSQL refuses
    -- ALTER SEQUENCE ... OWNER TO with "sequence must have same owner as table it is linked to",
    -- and one such statement aborts the whole transaction. It needs no statement of its own --
    -- ALTER TABLE <parent> OWNER TO carries its owned sequences with it. Measured 2026-09-16 on a
    -- fresh database: ai_budget_reservation_event_event_sequence_seq failed exactly this way.
    and not (
      c.relkind = 'S'
      and exists (
        select 1 from pg_depend d
        where d.classid = 'pg_class'::regclass and d.objid = c.oid
          and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i')
      )
    )
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e'
    )`

const functionScope = (b) => `
  select
    'function' as object_class,
    case p.prokind when 'p' then 'procedure' when 'a' then 'aggregate' else 'function' end
      as object_detail,
    format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
      as identifier,
    format(
      'ALTER %s %I.%I(%s) OWNER TO %I;',
      case p.prokind when 'p' then 'PROCEDURE' when 'a' then 'AGGREGATE' else 'FUNCTION' end,
      n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), ${b.targetOwner}
    ) as ddl
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = ${b.schema}
    and p.proowner = ${b.sourceOwner}::regrole
    -- A SECURITY DEFINER function executes as its owner, so moving it is a privilege change, not a
    -- relabelling. Measured 2026-09-16: the old owner carries rolbypassrls, rolinherit and twelve
    -- role memberships; the migration role carries none of the three. Transferring 24 of these took
    -- handle_new_user, confirm_invited_auth_user_email, create_monthly_partition and the AI-budget
    -- routines down to a strictly smaller privilege set for an hour before it was caught and undone.
    -- They stay where they are. If a migration ever needs to replace one, that is a deliberate
    -- decision about privilege, made once, for that function.
    and not p.prosecdef
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e'
    )`

// Three kinds of pg_type row have no independent owner and must never be emitted:
//   * multirange types ('m') follow their range type,
//   * array types follow their element type,
//   * a relation's implicit rowtype follows the relation (only standalone composites, relkind 'c',
//     are real objects here).
// Emitting DDL for any of them fails with "cannot alter array type" or similar and aborts the
// whole transaction.
const typeScope = (b) => `
  select
    'type' as object_class,
    case t.typtype
      when 'e' then 'enum_type'
      when 'd' then 'domain_type'
      when 'c' then 'composite_type'
      when 'r' then 'range_type'
    end as object_detail,
    format('%I.%I', n.nspname, t.typname) as identifier,
    format(
      'ALTER %s %I.%I OWNER TO %I;',
      case t.typtype when 'd' then 'DOMAIN' else 'TYPE' end,
      n.nspname, t.typname, ${b.targetOwner}
    ) as ddl
  from pg_type t
  join pg_namespace n on n.oid = t.typnamespace
  where n.nspname = ${b.schema}
    and t.typowner = ${b.sourceOwner}::regrole
    and t.typtype in ('e', 'd', 'c', 'r')
    and (t.typrelid = 0 or (select c.relkind from pg_class c where c.oid = t.typrelid) = 'c')
    and not exists (select 1 from pg_type e where e.oid = t.typelem and e.typarray = t.oid)
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_type'::regclass and d.objid = t.oid and d.deptype = 'e'
    )`

const unionScope = (binding) =>
  `${relationScope(binding)}
  union all
${functionScope(binding)}
  union all
${typeScope(binding)}`

export const buildScopeQuery = (binding = PSQL_BINDING) => `
with scope as (
${unionScope(binding)}
)
select coalesce(
  json_agg(
    json_build_object(
      'object_class', object_class,
      'object_detail', object_detail,
      'identifier', identifier,
      'ddl', ddl
    )
    order by object_class, object_detail, identifier
  ),
  '[]'::json
)::text
from scope;`

// The independent end-state check. It re-counts from the same catalogs but shares no code path
// with the mutation, so it cannot inherit an optimistic assumption from it.
export const buildVerificationQuery = (binding = PSQL_BINDING) => `
with scope as (
${unionScope(binding)}
)
select coalesce(
  json_agg(json_build_object('object_class', object_class, 'identifier', identifier)
    order by object_class, identifier),
  '[]'::json
)::text
from scope;`

// One transaction, so the cluster is never half-transferred, and so the untagged `ddl_command_end`
// event triggers (`pgrst_ddl_watch`, `graphql_watch_ddl`) collapse their schema-reload NOTIFY into
// a single delivery at commit instead of firing once per object.
//
// `lock_timeout` is the load-bearing line here, not a nicety. Every `ALTER ... OWNER TO` takes an
// ACCESS EXCLUSIVE lock, and the shared database has twelve live writers. Without a lock timeout,
// one long-running transaction holding any of the 394 tables would make us wait — and every query
// arriving behind our queued lock request would stack up behind it, freezing the application with
// no self-recovery. With the timeout, a contended run fails fast and rolls back whole: nothing is
// half-transferred and no caller ever queues. Retrying a second later is cheap; a lock pile-up on
// a shared database is not. `statement_timeout` stays unlimited because the work itself is
// catalogue-only and trivial once the locks are held — the wait is the risk, not the writing.
export const LOCK_TIMEOUT = '5s'

export const wrapTransferStatements = (statements) => {
  if (statements.length === 0) return null
  return [
    'BEGIN;',
    `SET LOCAL lock_timeout = '${LOCK_TIMEOUT}';`,
    'SET LOCAL statement_timeout = 0;',
    ...statements,
    'COMMIT;',
  ].join('\n')
}
