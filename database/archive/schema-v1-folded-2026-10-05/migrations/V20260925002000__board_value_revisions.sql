-- =============================================================================
-- Boards: monotonic per-row value revisions for the two BRD3 value tables.
-- Requested by the boards lane for compare-and-set writes of Board cell values.
-- =============================================================================
--
-- Adds public.entity_field_value.value_revision and
-- public.board_membership_field_value.value_revision: BIGINT NOT NULL DEFAULT 1,
-- CHECK (value_revision >= 1). Both tables are created by
-- V20260921190100__brd3_02_typed_fields_and_values_v1.sql.
--
-- -----------------------------------------------------------------------------
-- The contract the write path relies on.
-- -----------------------------------------------------------------------------
-- The compare-and-set token for a cell is {value_id, value_revision}. An observed absence of a
-- value row is the null token. The revision is server-owned:
--   * BEFORE INSERT forces value_revision := 1, whatever the client supplied.
--   * BEFORE UPDATE forces value_revision := OLD.value_revision + 1 on EVERY update of the row,
--     whatever the client supplied, including an update that changes no other column. That is
--     what the child triggers below rely on.
--   * INSERT ... ON CONFLICT DO UPDATE runs both: the proposed row is stamped 1, and the
--     conflicting existing row is then updated to OLD + 1.
--
-- multi_select values live in the child tables public.entity_field_value_option and
-- public.board_membership_field_value_option, so a cell whose only change is its option set
-- never updates the parent row. An AFTER ... FOR EACH ROW trigger on each child table therefore
-- touches the parent value row (UPDATE ... SET updated_at = updated_at), which fires the parent's
-- BEFORE UPDATE trigger and advances its revision.
--
-- Row-level, not statement-level, and deliberately so. One statement that inserts or deletes N
-- child rows of one value advances that value's revision N times, not once. The contract is
-- MONOTONIC, not dense: a token compares by equality only, and every committed change to a cell
-- leaves it with a revision no earlier token carries. Row-level needs no transition tables, no
-- per-transaction bookkeeping and no dynamic SQL, and it cannot miss a child change because a
-- statement touched rows of several parents. Consequences the write path must honour:
--   * check the caller's token BEFORE touching child rows (for example
--     UPDATE ... WHERE id = $id AND value_revision = $expected, or SELECT ... FOR UPDATE), because
--     a child change made first would itself move the revision the check compares against;
--   * read the revision to hand back AFTER the last child change of the transaction, because a
--     RETURNING from an earlier parent UPDATE does not include the later child bumps;
--   * expect a new deadlock cycle, surfaced as 40P01 and safe to retry. Deleting a catalogue
--     option (public.entity_field_option) cascades into the mapping rows first and then, at the
--     end of that statement, locks the parent value row through the bump. A concurrent
--     multi_select write (EntityValueService's value write, then replaceOptionMapping) locks the
--     parent value row first and then the same mapping rows. Opposite lock order, so PostgreSQL
--     aborts one of the two with 40P01; the caller retries the aborted transaction.
--
-- An ABA cycle on observed absence (create -> clear -> create) does not conflict: a re-created
-- value row starts at revision 1 again under a new id. That is the binding decision for this
-- contract, so there is intentionally no per-cell-slot revision table.
--
-- Parent deletion. Deleting a value row cascades to its child rows (ON DELETE CASCADE). The
-- child AFTER DELETE triggers then fire at the end of the outer statement, when the parent is
-- already gone; their UPDATE matches zero rows and that is accepted without error. A child
-- INSERT or UPDATE whose parent cannot be found is refused instead: the child's own composite
-- foreign key guarantees the parent exists, so zero rows there could only mean the parent is
-- invisible to the writer, and a silently skipped bump would break monotonicity.
--
-- Data-repair brackets. The bump runs as the table owner and reaches the parent through the
-- owner policies below, which admit it only inside a trigger, so lifting FORCE ROW LEVEL SECURITY
-- on a child table alone does not break it. If those owner policies are ever removed, the parent
-- is invisible to the bump and a child INSERT or UPDATE raises 55000 by design: a data-repair
-- bracket that lifts FORCE RLS on a child table must then lift it on the parent table too.
--
-- -----------------------------------------------------------------------------
-- Security.
-- -----------------------------------------------------------------------------
-- The parent stamp, board_value_revision_stamp_v1(), is SECURITY INVOKER: it only assigns
-- NEW.value_revision and reads no table.
--
-- The child bump, board_value_revision_bump_parent_v1(), is SECURITY DEFINER, owned by
-- sara_migration_admin, with search_path = pg_catalog, public and schema-qualified references --
-- the shape of public.board_query_epoch_advance_v1 in V20260924220000__board_query_epoch.sql.
-- It cannot be invoker-rights: its AFTER DELETE branch fires as whatever role caused the delete,
-- and a cascade reaches the mapping tables from public.tenant, public.task_board,
-- public.board_membership and public.entity_field_option. Roles holding DELETE on those tables but
-- nothing on the value tables (service_role, postgres) would then fail the whole cascade with
-- 42501 "permission denied for table entity_field_value" inside the bump. Measured on an isolated
-- PostgreSQL 17.6 replica: SET ROLE service_role; DELETE FROM public.tenant failed exactly so.
--
-- FORCE subjects the owner to policies, and the only policy on both parent tables was TO sara_app.
-- Two owner policies per parent table therefore admit sara_migration_admin, and only from inside
-- a trigger (pg_trigger_depth() > 0): *_owner_select_v1 (an UPDATE with a WHERE clause also needs
-- SELECT visibility) and *_owner_update_v1. The exact depth-only precedent is
-- memory_firewall_definer_object_ref_select on public.object_ref in the Schema V1 baseline; the
-- board_query_epoch_owner_* and prepared_lifecycle_owner_* policies add a tenant condition. That
-- is deliberately not copied: a cascade caused by a session without a tenant setting (for
-- example service_role deleting a catalogue option or a tenant) would fail the tenant condition,
-- the DELETE branch would see zero parents, and the bump would be skipped silently.
-- No NO FORCE bracket is needed, because this
-- migration writes no rows; FORCE stays on throughout and the postcheck proves it.
--
-- Why this does not reduce protection:
--   * No application role gains a privilege. sara_app keeps exactly its table grants and its
--     tenant policy, service_role and every browser role still hold nothing on the value tables,
--     and EXECUTE on both functions is revoked from every application role (a trigger function
--     needs no EXECUTE grant to fire, and a trigger function cannot be called directly).
--   * The owner policies admit only code already running as sara_migration_admin inside a trigger,
--     that is, SECURITY DEFINER trigger functions this repository reviewed. The role is NOLOGIN
--     NOBYPASSRLS; its only member is the migration executor (SET, no INHERIT), never an
--     application role (database/schema-v1/platform-and-roles.sql).
--   * The definer body takes no argument. It updates exactly one parent row, addressed by the
--     (tenant_id, value_id) of the child row whose change fired it, and the child's composite
--     foreign key (tenant_id, value_id, field_type) pins that parent to the child's own tenant. A
--     caller reaches it only by writing a mapping row, which its own RLS on the mapping table
--     already confines to its tenant; it can therefore touch no other tenant's row.
--   * The UPDATE changes no business column: it rewrites updated_at to itself, and the parent's
--     BEFORE UPDATE triggers then advance value_revision and set updated_at.
--
-- No table grant, owner or RLS flag changes, and nothing is revoked on either table. sara_app's
-- existing table-level SELECT, INSERT, UPDATE, DELETE covers the new column.
--
-- -----------------------------------------------------------------------------
-- Apply notes.
-- -----------------------------------------------------------------------------
-- One transaction. PostgreSQL 17 (database/compatibility/postgres-images.json) stores the
-- constant DEFAULT 1 as missing-value metadata, so ADD COLUMN backfills every existing row to 1
-- without a table rewrite. ADD CONSTRAINT ... CHECK scans each table once under the ACCESS
-- EXCLUSIVE lock the ALTER already holds. CREATE TRIGGER takes SHARE ROW EXCLUSIVE on the two
-- child tables. lock_timeout bounds every acquisition; a timeout rolls the migration back.
--
-- Additive only: two columns, two check constraints, two functions, four triggers, four owner
-- policies. No existing
-- row value, column, constraint, trigger or function changes. Every statement is idempotent, so
-- the file can be re-executed inside a rolled-back transaction by its verification suite.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $board_value_revisions_preflight$
DECLARE
  source_table TEXT;
  actual_owner NAME;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board value revisions preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  FOREACH source_table IN ARRAY ARRAY[
    'entity_field_value',
    'entity_field_value_option',
    'board_membership_field_value',
    'board_membership_field_value_option'
  ]
  LOOP
    IF to_regclass('public.' || source_table) IS NULL THEN
      RAISE EXCEPTION
        'Board value revisions preflight failed: required relation public.% is missing', source_table
        USING ERRCODE = '42P01';
    END IF;

    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO actual_owner
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = ('public.' || source_table)::regclass;

    IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
      RAISE EXCEPTION
        'Board value revisions preflight failed: public.% is owned by %, expected sara_migration_admin',
        source_table, actual_owner
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  -- The child triggers address the parent by (tenant_id, id) and read the child's value_id.
  FOREACH source_table IN ARRAY ARRAY[
    'entity_field_value_option',
    'board_membership_field_value_option'
  ]
  LOOP
    IF (
      SELECT count(*)
      FROM pg_catalog.pg_attribute AS attribute
      WHERE attribute.attrelid = ('public.' || source_table)::regclass
        AND attribute.attname IN ('tenant_id', 'value_id')
        AND attribute.atttypid = 'uuid'::regtype
        AND attribute.attnotnull
        AND NOT attribute.attisdropped
    ) <> 2 THEN
      RAISE EXCEPTION
        'Board value revisions preflight failed: public.% lacks tenant_id and value_id uuid NOT NULL',
        source_table
        USING ERRCODE = '42703';
    END IF;
  END LOOP;
END
$board_value_revisions_preflight$;

-- -----------------------------------------------------------------------------
-- Columns and checks.
-- -----------------------------------------------------------------------------
ALTER TABLE public.entity_field_value
  ADD COLUMN IF NOT EXISTS value_revision BIGINT NOT NULL DEFAULT 1;

ALTER TABLE public.board_membership_field_value
  ADD COLUMN IF NOT EXISTS value_revision BIGINT NOT NULL DEFAULT 1;

DO $board_value_revisions_checks$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.entity_field_value'::regclass
      AND conname = 'entity_field_value_value_revision_check'
  ) THEN
    ALTER TABLE public.entity_field_value
      ADD CONSTRAINT entity_field_value_value_revision_check CHECK (value_revision >= 1);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.board_membership_field_value'::regclass
      AND conname = 'board_membership_field_value_value_revision_check'
  ) THEN
    ALTER TABLE public.board_membership_field_value
      ADD CONSTRAINT board_membership_field_value_value_revision_check
      CHECK (value_revision >= 1);
  END IF;
END
$board_value_revisions_checks$;

-- -----------------------------------------------------------------------------
-- Functions.
-- -----------------------------------------------------------------------------

-- Parent stamp. Shared by both value tables: the column has the same name and meaning on each.
CREATE OR REPLACE FUNCTION public.board_value_revision_stamp_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $board_value_revision_stamp$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.value_revision := 1;
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.value_revision := OLD.value_revision + 1;
  END IF;

  RETURN NEW;
END;
$board_value_revision_stamp$;

-- Child bump. One function for both child tables, dispatched on the table it fires for, with a
-- static statement per parent rather than dynamic SQL. SECURITY DEFINER (see the header); every
-- UPDATE is scoped to the (tenant_id, value_id) of the firing child row and nothing else, and the
-- firing table is identified by TG_RELID against the two schema-qualified mapping tables; any
-- other relation is refused with 0A000.
--
-- For INSERT and UPDATE the parent named by NEW must exist and be visible, so zero rows is
-- refused (see the header). For DELETE, and for the old parent of a child UPDATE that moved to
-- another value, zero rows is the parent-deleted cascade and is accepted.
CREATE OR REPLACE FUNCTION public.board_value_revision_bump_parent_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $board_value_revision_bump_parent$
DECLARE
  bumped INTEGER;
BEGIN
  -- Dispatch on the relation's oid, never its bare name: a same-named table in another schema
  -- (pg_temp included) must not reach a parent. Refused before any row is read, so the refusal
  -- carries no information about which parent rows exist.
  IF TG_RELID NOT IN (
    'public.entity_field_value_option'::regclass,
    'public.board_membership_field_value_option'::regclass
  ) THEN
    RAISE EXCEPTION
      'Board value revision bump is not defined for %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
      USING ERRCODE = '0A000';
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF TG_RELID = 'public.entity_field_value_option'::regclass THEN
      UPDATE public.entity_field_value AS parent
      SET updated_at = parent.updated_at
      WHERE parent.tenant_id = NEW.tenant_id
        AND parent.id = NEW.value_id;
    ELSIF TG_RELID = 'public.board_membership_field_value_option'::regclass THEN
      UPDATE public.board_membership_field_value AS parent
      SET updated_at = parent.updated_at
      WHERE parent.tenant_id = NEW.tenant_id
        AND parent.id = NEW.value_id;
    ELSE
      RAISE EXCEPTION
        'Board value revision bump is not defined for %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
        USING ERRCODE = '0A000';
    END IF;

    GET DIAGNOSTICS bumped = ROW_COUNT;
    IF bumped <> 1 THEN
      RAISE EXCEPTION
        'Board value revision bump found % parent rows for public.% value %',
        bumped, TG_TABLE_NAME, NEW.value_id
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF TG_OP = 'DELETE'
    OR (
      TG_OP = 'UPDATE'
      AND (OLD.tenant_id, OLD.value_id) IS DISTINCT FROM (NEW.tenant_id, NEW.value_id)
    )
  THEN
    IF TG_RELID = 'public.entity_field_value_option'::regclass THEN
      UPDATE public.entity_field_value AS parent
      SET updated_at = parent.updated_at
      WHERE parent.tenant_id = OLD.tenant_id
        AND parent.id = OLD.value_id;
    ELSIF TG_RELID = 'public.board_membership_field_value_option'::regclass THEN
      UPDATE public.board_membership_field_value AS parent
      SET updated_at = parent.updated_at
      WHERE parent.tenant_id = OLD.tenant_id
        AND parent.id = OLD.value_id;
    ELSE
      RAISE EXCEPTION
        'Board value revision bump is not defined for %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME
        USING ERRCODE = '0A000';
    END IF;
  END IF;

  RETURN NULL;
END;
$board_value_revision_bump_parent$;

ALTER FUNCTION public.board_value_revision_stamp_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_value_revision_bump_parent_v1() OWNER TO sara_migration_admin;

REVOKE ALL ON FUNCTION public.board_value_revision_stamp_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.board_value_revision_bump_parent_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;

-- -----------------------------------------------------------------------------
-- Owner policies for the definer bump (see the header). Trigger-only; no tenant fallback, because
-- unlike the Board query epoch there is no explicit Core entry point into this function.
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS entity_field_value_owner_select_v1 ON public.entity_field_value;
CREATE POLICY entity_field_value_owner_select_v1 ON public.entity_field_value
  FOR SELECT TO sara_migration_admin
  USING (pg_catalog.pg_trigger_depth() > 0);

DROP POLICY IF EXISTS entity_field_value_owner_update_v1 ON public.entity_field_value;
CREATE POLICY entity_field_value_owner_update_v1 ON public.entity_field_value
  FOR UPDATE TO sara_migration_admin
  USING (pg_catalog.pg_trigger_depth() > 0)
  WITH CHECK (pg_catalog.pg_trigger_depth() > 0);

DROP POLICY IF EXISTS board_membership_field_value_owner_select_v1
  ON public.board_membership_field_value;
CREATE POLICY board_membership_field_value_owner_select_v1 ON public.board_membership_field_value
  FOR SELECT TO sara_migration_admin
  USING (pg_catalog.pg_trigger_depth() > 0);

DROP POLICY IF EXISTS board_membership_field_value_owner_update_v1
  ON public.board_membership_field_value;
CREATE POLICY board_membership_field_value_owner_update_v1 ON public.board_membership_field_value
  FOR UPDATE TO sara_migration_admin
  USING (pg_catalog.pg_trigger_depth() > 0)
  WITH CHECK (pg_catalog.pg_trigger_depth() > 0);

-- -----------------------------------------------------------------------------
-- Triggers.
-- -----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS entity_field_value_value_revision ON public.entity_field_value;
CREATE TRIGGER entity_field_value_value_revision
  BEFORE INSERT OR UPDATE ON public.entity_field_value
  FOR EACH ROW
  EXECUTE FUNCTION public.board_value_revision_stamp_v1();

DROP TRIGGER IF EXISTS board_membership_field_value_value_revision
  ON public.board_membership_field_value;
CREATE TRIGGER board_membership_field_value_value_revision
  BEFORE INSERT OR UPDATE ON public.board_membership_field_value
  FOR EACH ROW
  EXECUTE FUNCTION public.board_value_revision_stamp_v1();

DROP TRIGGER IF EXISTS entity_field_value_option_value_revision
  ON public.entity_field_value_option;
CREATE TRIGGER entity_field_value_option_value_revision
  AFTER INSERT OR UPDATE OR DELETE ON public.entity_field_value_option
  FOR EACH ROW
  EXECUTE FUNCTION public.board_value_revision_bump_parent_v1();

DROP TRIGGER IF EXISTS board_membership_field_value_option_value_revision
  ON public.board_membership_field_value_option;
CREATE TRIGGER board_membership_field_value_option_value_revision
  AFTER INSERT OR UPDATE OR DELETE ON public.board_membership_field_value_option
  FOR EACH ROW
  EXECUTE FUNCTION public.board_value_revision_bump_parent_v1();

COMMENT ON COLUMN public.entity_field_value.value_revision IS
  'Server-owned monotonic revision of this value row, starting at 1; advanced on every update of the row and on every change to its multi_select child rows. Compare-and-set token with id. Read as int8 (string in node-postgres).';
COMMENT ON COLUMN public.board_membership_field_value.value_revision IS
  'Server-owned monotonic revision of this value row, starting at 1; advanced on every update of the row and on every change to its multi_select child rows. Compare-and-set token with id. Read as int8 (string in node-postgres).';

-- -----------------------------------------------------------------------------
-- Postcheck.
-- -----------------------------------------------------------------------------
DO $board_value_revisions_postcheck$
DECLARE
  observed INTEGER;
BEGIN
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_attribute AS attribute
  JOIN pg_catalog.pg_attrdef AS default_record
    ON default_record.adrelid = attribute.attrelid
   AND default_record.adnum = attribute.attnum
  WHERE attribute.attrelid IN (
      'public.entity_field_value'::regclass,
      'public.board_membership_field_value'::regclass
    )
    AND attribute.attname = 'value_revision'
    AND attribute.atttypid = 'int8'::regtype
    AND attribute.attnotnull
    AND NOT attribute.attisdropped
    AND pg_catalog.pg_get_expr(default_record.adbin, default_record.adrelid) = '1';

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: % of 2 value_revision columns are BIGINT NOT NULL DEFAULT 1',
      observed
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_constraint
  WHERE contype = 'c'
    AND convalidated
    AND (
      (conrelid = 'public.entity_field_value'::regclass
        AND conname = 'entity_field_value_value_revision_check')
      OR (conrelid = 'public.board_membership_field_value'::regclass
        AND conname = 'board_membership_field_value_value_revision_check')
    );

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: % of 2 value_revision checks are present and validated',
      observed
      USING ERRCODE = '55000';
  END IF;

  -- Mechanism, not just names: the parent triggers are BEFORE INSERT OR UPDATE row triggers on the
  -- stamp function, the child triggers AFTER INSERT OR UPDATE OR DELETE row triggers on the bump
  -- function. tgtype bits: 1 ROW, 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_trigger AS trigger_record
  WHERE NOT trigger_record.tgisinternal
    AND trigger_record.tgenabled = 'O'
    AND (
      (trigger_record.tgrelid = 'public.entity_field_value'::regclass
        AND trigger_record.tgname = 'entity_field_value_value_revision'
        AND trigger_record.tgfoid = 'public.board_value_revision_stamp_v1()'::regprocedure
        AND trigger_record.tgtype = (1 | 2 | 4 | 16))
      OR (trigger_record.tgrelid = 'public.board_membership_field_value'::regclass
        AND trigger_record.tgname = 'board_membership_field_value_value_revision'
        AND trigger_record.tgfoid = 'public.board_value_revision_stamp_v1()'::regprocedure
        AND trigger_record.tgtype = (1 | 2 | 4 | 16))
      OR (trigger_record.tgrelid = 'public.entity_field_value_option'::regclass
        AND trigger_record.tgname = 'entity_field_value_option_value_revision'
        AND trigger_record.tgfoid = 'public.board_value_revision_bump_parent_v1()'::regprocedure
        AND trigger_record.tgtype = (1 | 4 | 8 | 16))
      OR (trigger_record.tgrelid = 'public.board_membership_field_value_option'::regclass
        AND trigger_record.tgname = 'board_membership_field_value_option_value_revision'
        AND trigger_record.tgfoid = 'public.board_value_revision_bump_parent_v1()'::regprocedure
        AND trigger_record.tgtype = (1 | 4 | 8 | 16))
    );

  IF observed <> 4 THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: % of 4 value revision triggers match the reviewed shape',
      observed
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_proc AS function_record
  WHERE (
      (function_record.oid = 'public.board_value_revision_stamp_v1()'::regprocedure
        AND NOT function_record.prosecdef)
      OR (function_record.oid = 'public.board_value_revision_bump_parent_v1()'::regprocedure
        AND function_record.prosecdef)
    )
    AND pg_catalog.pg_get_userbyid(function_record.proowner) = 'sara_migration_admin'
    AND function_record.proconfig = ARRAY['search_path=pg_catalog, public']::TEXT[];

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: % of 2 functions have the reviewed security mode (stamp invoker, bump definer), owner sara_migration_admin and the reviewed search_path',
      observed
      USING ERRCODE = '55000';
  END IF;

  -- EXECUTE: no application or platform role, and -- stronger -- each function's ACL is explicit
  -- (a NULL proacl would mean the default PUBLIC EXECUTE) and names nobody but its owner.
  IF pg_catalog.has_function_privilege('sara_app', 'public.board_value_revision_stamp_v1()', 'EXECUTE')
    OR pg_catalog.has_function_privilege('sara_app', 'public.board_value_revision_bump_parent_v1()', 'EXECUTE')
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS routine
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
      ) AS privilege
      LEFT JOIN pg_catalog.pg_roles AS grantee ON grantee.oid = privilege.grantee
      WHERE routine.oid IN (
          'public.board_value_revision_stamp_v1()'::regprocedure,
          'public.board_value_revision_bump_parent_v1()'::regprocedure
        )
        AND (
          privilege.grantee = 0
          OR grantee.rolname IN ('anon', 'authenticated', 'service_role', 'sara_app')
          OR privilege.grantee <> routine.proowner
        )
    )
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS routine
      WHERE routine.oid IN (
          'public.board_value_revision_stamp_v1()'::regprocedure,
          'public.board_value_revision_bump_parent_v1()'::regprocedure
        )
        AND routine.proacl IS NULL
    )
  THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: a function ACL names a role other than its owner'
      USING ERRCODE = '55000';
  END IF;

  -- The tables' protection is unchanged: still forced RLS, still owned by the migration role.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid IN (
      'public.entity_field_value'::regclass,
      'public.entity_field_value_option'::regclass,
      'public.board_membership_field_value'::regclass,
      'public.board_membership_field_value_option'::regclass
    )
    AND relation.relrowsecurity
    AND relation.relforcerowsecurity
    AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin';

  IF observed <> 4 THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: % of 4 value relations kept owner and forced RLS',
      observed
      USING ERRCODE = '55000';
  END IF;

  -- Policies: each parent table carries exactly its BRD3 tenant policy plus the two trigger-only
  -- owner policies, in the reviewed shape; no other role gains a policy.
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', TRUE);

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  WHERE policy.polrelid IN (
      'public.entity_field_value'::regclass,
      'public.board_membership_field_value'::regclass
    );

  IF observed <> 6 THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: % policies on the two parent tables, expected 6',
      observed
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  WHERE policy.polpermissive
    AND policy.polroles = ARRAY[
      (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'sara_migration_admin')
    ]::OID[]
    AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE) = 'pg_trigger_depth() > 0'
    AND (
      (policy.polcmd = 'r' AND policy.polwithcheck IS NULL
        AND (
          (policy.polrelid = 'public.entity_field_value'::regclass
            AND policy.polname = 'entity_field_value_owner_select_v1')
          OR (policy.polrelid = 'public.board_membership_field_value'::regclass
            AND policy.polname = 'board_membership_field_value_owner_select_v1')
        ))
      OR (policy.polcmd = 'w'
        AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE)
            = 'pg_trigger_depth() > 0'
        AND (
          (policy.polrelid = 'public.entity_field_value'::regclass
            AND policy.polname = 'entity_field_value_owner_update_v1')
          OR (policy.polrelid = 'public.board_membership_field_value'::regclass
            AND policy.polname = 'board_membership_field_value_owner_update_v1')
        ))
    );

  IF observed <> 4 THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: % of 4 owner policies match the reviewed trigger-only shape',
      observed
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  WHERE policy.polrelid IN (
      'public.entity_field_value'::regclass,
      'public.board_membership_field_value'::regclass
    )
    AND policy.polname = 'sara_app_tenant_isolation'
    AND policy.polcmd = '*'
    AND policy.polroles = ARRAY[(SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'sara_app')]::OID[]
    AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)'
    AND pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE)
        = 'app_can_access_tenant(tenant_id)';

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: % of 2 sara_app tenant policies kept the reviewed shape',
      observed
      USING ERRCODE = '55000';
  END IF;

  -- The definer bump must not have widened table access for any application or platform role.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
    ) AS privilege
    LEFT JOIN pg_catalog.pg_roles AS grantee ON grantee.oid = privilege.grantee
    WHERE relation.oid IN (
        'public.entity_field_value'::regclass,
        'public.entity_field_value_option'::regclass,
        'public.board_membership_field_value'::regclass,
        'public.board_membership_field_value_option'::regclass
      )
      AND (
        privilege.grantee = 0
        OR grantee.rolname IN ('anon', 'authenticated', 'service_role')
      )
  ) THEN
    RAISE EXCEPTION
      'Board value revisions postcheck failed: a browser or platform role can reach a value relation'
      USING ERRCODE = '55000';
  END IF;
END
$board_value_revisions_postcheck$;
