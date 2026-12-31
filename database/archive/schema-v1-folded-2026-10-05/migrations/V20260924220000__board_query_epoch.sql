-- =============================================================================
-- Migration train 1 (2026-09-24): the BRD4 Board query epoch.
-- Requested by the boards lane for BRD4 slice B (POST /:boardId/query):
-- spec/query-and-aggregates.md:43-51, spec/milestones/BRD-M04.md:19-27,47-53.
-- =============================================================================
--
-- One monotonic bigint per tenant, public.board_query_epoch.epoch, that advances in the SAME
-- transaction as every committed change to a Board-visible source. Slice B reads it inside a short
-- REPEATABLE READ, READ ONLY transaction together with the rows it pages over, binds it into the
-- continuation cursor, and rejects a continuation whose epoch no longer matches with
-- QUERY_SNAPSHOT_STALE. Because the bump commits or rolls back with the write that caused it, a
-- reader's snapshot contains either both the change and the new epoch, or neither.
--
-- Epoch 1 is the backfilled starting point. It makes no claim about any mutation before this
-- migration; existing cursors are version-rejected at cutover by the service, not here.
--
-- -----------------------------------------------------------------------------
-- The trigger shape, and why it is NOT the per-row immediate upsert the request proposed.
-- -----------------------------------------------------------------------------
-- One row per tenant is one lock per tenant. An immediate AFTER ... FOR EACH ROW upsert takes that
-- row lock at the first write of a transaction and holds it until commit, so every writing
-- transaction of a tenant serializes on it for its whole remaining duration, and a transaction that
-- locks row A, bumps, then waits on row B deadlocks against one that locked B and waits on the
-- epoch -- a cycle that did not exist before. FOR EACH STATEMENT with transition tables only
-- reduces how often the row is written, not how long it is held.
--
-- So every source trigger here is a CONSTRAINT TRIGGER, DEFERRABLE INITIALLY DEFERRED, FOR EACH
-- ROW. Deferred triggers fire at commit, after every statement of the transaction has run, so the
-- epoch lock is the last lock a writing transaction takes and it is held only through commit. The
-- advance function records, in a transaction-local setting, which tenants it already advanced, so
-- a transaction that writes N rows performs one epoch UPDATE per tenant, not N.
--
-- Measured on the isolated Schema V1 clone (PostgreSQL 17.6, synchronous_commit on), one tenant,
-- sara_app writers, three variants against no trigger:
--   * cross-order deadlock probe, 40 rounds: requested row-immediate 37, statement-level 39,
--     deferred 0, none 0.
--   * one transaction holding its first write for 1.5 s: row-immediate and statement-level block
--     every other writer of the tenant for the full 1.5 s; deferred does not.
--   * 5000-row insert+update in one transaction: none ~1.3 s, row-immediate ~4.5 s, deferred ~1.6 s.
-- What deferral does NOT remove: the epoch row is still one lock per tenant, held through each
-- writing commit, so concurrent committing writers of ONE tenant serialize on commit latency. On
-- that host autocommit single-row inserts from 8 writers fell from ~600-800 to ~180 transactions
-- per second for the tenant. That is the accepted cost of this variant; the report for migration
-- train 1 names the striped-counter follow-up that removes it.
--
-- -----------------------------------------------------------------------------
-- Source census (measured against database/schema-v1/schema.sql and database/migrations/ on dev).
-- -----------------------------------------------------------------------------
-- Every table below carries tenant_id uuid NOT NULL directly, so the tenant is NEW.tenant_id /
-- OLD.tenant_id and no parent lookup is needed. All are owned by sara_migration_admin: natively,
-- through the BRD3 migrations, or through the Schema V1 baseline ownership transfer
-- (scripts/db-v1/owner-transition-scope.mjs; applied to the shared cluster on 2026-09-16 and by
-- `fresh` to every disposable build). The preflight below re-measures that at apply time.
--
--   native adapters (BOARD_NATIVE_ENTITY_ADAPTERS_V1 backing tables):
--     task, notes, company, initiative, initiative_goal, initiative_deliverable, ai_proposal,
--     calendar_event, email_message, email_thread, assets
--   identity / relations: object_ref, object_relationship
--   Board identity: task_board
--   BRD3 schema and values: entity_type_definition, custom_entity_record, entity_field_definition,
--     entity_field_option, entity_field_value, entity_field_value_option,
--     board_membership_field_value, board_membership_field_value_option
--   access (TenantAccessService.listMemberships reads user_roles, falling back to user_profiles):
--     user_roles (every column), user_profiles (only tenant_id, role, user_id; its other ~40
--     columns are profile content and would otherwise stale every Board cursor on an avatar change)
--
-- Deliberately NOT triggered here:
--   * board_scope, board_membership, board_membership_origin, board_view,
--     board_view_item_position. Owned by supabase_admin, and database/schema-v1/verify.sql
--     ($sara_schema_v1_boards_contract$) pins that owner and exactly 20 pg_class ACL entries over
--     {supabase_admin, postgres, sara_app}. Flyway runs as sara_migration_admin, which cannot
--     SET ROLE supabase_admin (measured in scripts/db-v1/board-reference-grant-scope.mjs), and the
--     TRIGGER privilege exists only at table level, so granting it adds a 21st entry and fails
--     verify.sql. Changing verify.sql moves the baseline packageSha256 and locks out the registered
--     cluster. These five tables are therefore covered by public.board_query_epoch_bump_v1(uuid),
--     which Core must call in the same transaction as each of its writes to them; every such write
--     is in BoardService or BoardMembershipService. Their DB-side writers are already covered:
--     board_view rows created by the task_board insert trigger commit with a triggered task_board
--     row, and board_membership rows resolved by the origin trigger commit with a Core origin write.
--   * object_relationships (plural). Live for ObjectRelationshipService, but no Board read path
--     uses it; BRD0-contract-decision-matrix.md makes the singular graph canonical for Boards.
--   * platform_admins. No tenant_id: platform-admin status is global, so no tenant epoch can
--     describe it. Access is re-derived on every request and the cursor binds the principal.
--   * hats. A label carried on task/initiative rows, not an authorization input; a hat change on a
--     task or initiative row is already a change of that row.
--
-- -----------------------------------------------------------------------------
-- Security.
-- -----------------------------------------------------------------------------
-- Owner sara_migration_admin, ENABLE + FORCE RLS. sara_app holds SELECT only and reads through the
-- tenant policy. No application role has INSERT, UPDATE or DELETE. No service_role grant: the
-- BRD3 tables made Boards deliberately sara_app-only, and this table follows them.
--
-- FORCE subjects the owner to policies too, and the bump functions run as that owner (SECURITY
-- DEFINER). The owner policies admit it only from inside a trigger (pg_trigger_depth() > 0, the
-- same guard the prepared_lifecycle_owner_* policies use) or for a tenant the session may access
-- (the explicit Core bump). Tenant deletion needs no policy: the ON DELETE CASCADE runs through
-- referential integrity, which is exempt from forced RLS for the owner.
--
-- Every function is SECURITY DEFINER, owned by sara_migration_admin, with
-- search_path = pg_catalog, public and schema-qualified references. Only
-- board_query_epoch_bump_v1(uuid) is executable by sara_app.
--
-- -----------------------------------------------------------------------------
-- Apply notes.
-- -----------------------------------------------------------------------------
-- One transaction. public.tenant is locked SHARE for the whole migration so the backfill cannot
-- miss a tenant created concurrently; the initializer trigger exists before the backfill runs, and
-- both are in the same transaction. public.tenant is FORCE RLS with sara_app-only policies, so the
-- migration role reads zero tenants unless FORCE is lifted: the BRD3 bracket (NO FORCE, write,
-- postcheck, FORCE) is reused, and the postcheck proves the epoch row count equals the tenant count
-- before FORCE is restored. CREATE TRIGGER takes SHARE ROW EXCLUSIVE on each source table, so writes
-- to those 24 tables wait for the migration's commit. lock_timeout bounds each acquisition; a
-- timeout rolls the whole migration back.
--
-- Additive only: one new table, new functions, new triggers, one backfill into the new table. No
-- existing row, column, constraint or function changes. Every statement is idempotent, so the
-- file can be re-executed inside a rolled-back transaction by its verification suite.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $board_query_epoch_preflight$
DECLARE
  source_table TEXT;
  actual_owner NAME;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board query epoch preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regprocedure('public.app_can_access_tenant(uuid)') IS NULL THEN
    RAISE EXCEPTION
      'Board query epoch preflight failed: the tenant security authority is missing'
      USING ERRCODE = '42883';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'sara_app') THEN
    RAISE EXCEPTION
      'Board query epoch preflight failed: the restricted runtime role sara_app is absent'
      USING ERRCODE = '42704';
  END IF;

  -- Existence, a direct tenant_id, and ownership, per table, named. A missing or unowned table
  -- must say so here rather than fail opaquely at its CREATE TRIGGER.
  FOREACH source_table IN ARRAY ARRAY[
    'tenant',
    'task', 'notes', 'company', 'initiative', 'initiative_goal', 'initiative_deliverable',
    'ai_proposal', 'calendar_event', 'email_message', 'email_thread', 'assets',
    'object_ref', 'object_relationship',
    'task_board',
    'entity_type_definition', 'custom_entity_record', 'entity_field_definition',
    'entity_field_option', 'entity_field_value', 'entity_field_value_option',
    'board_membership_field_value', 'board_membership_field_value_option',
    'user_roles', 'user_profiles'
  ]
  LOOP
    IF to_regclass('public.' || source_table) IS NULL THEN
      RAISE EXCEPTION
        'Board query epoch preflight failed: required relation public.% is missing', source_table
        USING ERRCODE = '42P01';
    END IF;

    SELECT pg_catalog.pg_get_userbyid(relation.relowner)
    INTO actual_owner
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = ('public.' || source_table)::regclass;

    IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
      RAISE EXCEPTION
        'Board query epoch preflight failed: public.% is owned by %, expected sara_migration_admin',
        source_table, actual_owner
        USING ERRCODE = '42501';
    END IF;

    IF source_table <> 'tenant' AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute AS attribute
      WHERE attribute.attrelid = ('public.' || source_table)::regclass
        AND attribute.attname = 'tenant_id'
        AND attribute.atttypid = 'uuid'::regtype
        AND attribute.attnotnull
        AND NOT attribute.attisdropped
    ) THEN
      RAISE EXCEPTION
        'Board query epoch preflight failed: public.% has no tenant_id uuid NOT NULL column',
        source_table
        USING ERRCODE = '42703';
    END IF;
  END LOOP;
END
$board_query_epoch_preflight$;

-- Freeze the tenant set for the backfill and hold it to commit.
LOCK TABLE public.tenant IN SHARE MODE;

CREATE TABLE IF NOT EXISTS public.board_query_epoch (
  tenant_id UUID PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
  epoch BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT board_query_epoch_epoch_positive_check CHECK (epoch > 0)
);

ALTER TABLE public.board_query_epoch OWNER TO sara_migration_admin;

-- The single write path. Advances one tenant's epoch at most once per transaction.
--
-- The transaction-local setting is the once-per-transaction guard: it is set only after the
-- advance succeeded, and it is reverted together with the advance when the transaction or an
-- enclosing savepoint rolls back, so a rolled-back advance can never suppress a later one.
--
-- UPDATE first because the row exists for every tenant (backfill plus the tenant initializer), so
-- the common path is one index lookup and one HOT update. The INSERT ... ON CONFLICT branch covers
-- a row that is absent anyway; a foreign-key violation there means the tenant itself was deleted
-- earlier in this transaction (its cascade fires these triggers on every child row), and a deleted
-- tenant has nothing left to version.
CREATE OR REPLACE FUNCTION public.board_query_epoch_advance_v1(p_tenant_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $board_query_epoch_advance$
DECLARE
  guard_name TEXT;
BEGIN
  IF p_tenant_id IS NULL THEN
    RETURN;
  END IF;

  guard_name := 'sara_board_query_epoch.t' || pg_catalog.replace(p_tenant_id::TEXT, '-', '');
  IF pg_catalog.current_setting(guard_name, TRUE) = '1' THEN
    RETURN;
  END IF;

  UPDATE public.board_query_epoch
  SET epoch = epoch + 1,
      updated_at = pg_catalog.now()
  WHERE tenant_id = p_tenant_id;

  IF NOT FOUND THEN
    BEGIN
      INSERT INTO public.board_query_epoch AS current_epoch (tenant_id, epoch, updated_at)
      VALUES (p_tenant_id, 1, pg_catalog.now())
      ON CONFLICT (tenant_id) DO UPDATE
      SET epoch = current_epoch.epoch + 1,
          updated_at = pg_catalog.now();
    EXCEPTION
      WHEN foreign_key_violation THEN
        RETURN;
    END;
  END IF;

  PERFORM pg_catalog.set_config(guard_name, '1', TRUE);
END;
$board_query_epoch_advance$;

-- Source trigger body. Tenant from the row itself; an UPDATE that moved a row between tenants
-- (no current table allows it, but the function does not assume that) advances both.
CREATE OR REPLACE FUNCTION public.board_query_epoch_bump_trigger_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $board_query_epoch_bump_trigger$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.board_query_epoch_advance_v1(OLD.tenant_id);
  ELSE
    PERFORM public.board_query_epoch_advance_v1(NEW.tenant_id);
    IF TG_OP = 'UPDATE' AND OLD.tenant_id IS DISTINCT FROM NEW.tenant_id THEN
      PERFORM public.board_query_epoch_advance_v1(OLD.tenant_id);
    END IF;
  END IF;

  RETURN NULL;
END;
$board_query_epoch_bump_trigger$;

-- Every new tenant starts at epoch 1, in the transaction that creates it.
CREATE OR REPLACE FUNCTION public.board_query_epoch_initialize_tenant_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $board_query_epoch_initialize_tenant$
BEGIN
  INSERT INTO public.board_query_epoch (tenant_id, epoch, updated_at)
  VALUES (NEW.id, 1, pg_catalog.now())
  ON CONFLICT (tenant_id) DO NOTHING;

  RETURN NULL;
END;
$board_query_epoch_initialize_tenant$;

-- The explicit bump for the five supabase_admin-owned Board tables this migration cannot trigger
-- (see the census above). Core calls it in the same transaction as its write, preferably as the
-- transaction's last statement, which gives it the same short lock window as the deferred
-- triggers. Idempotent within a transaction, and a no-op after a triggered bump of the same tenant.
CREATE OR REPLACE FUNCTION public.board_query_epoch_bump_v1(p_tenant_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $board_query_epoch_bump$
BEGIN
  IF p_tenant_id IS NULL OR NOT public.app_can_access_tenant(p_tenant_id) THEN
    RAISE EXCEPTION 'Board query epoch bump refused: tenant is not accessible to this session'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.board_query_epoch_advance_v1(p_tenant_id);
END;
$board_query_epoch_bump$;

ALTER FUNCTION public.board_query_epoch_advance_v1(UUID) OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_query_epoch_bump_trigger_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_query_epoch_initialize_tenant_v1() OWNER TO sara_migration_admin;
ALTER FUNCTION public.board_query_epoch_bump_v1(UUID) OWNER TO sara_migration_admin;

REVOKE ALL ON FUNCTION public.board_query_epoch_advance_v1(UUID)
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.board_query_epoch_bump_trigger_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.board_query_epoch_initialize_tenant_v1()
  FROM PUBLIC, anon, authenticated, service_role, sara_app;
REVOKE ALL ON FUNCTION public.board_query_epoch_bump_v1(UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.board_query_epoch_bump_v1(UUID) TO sara_app;

-- Initializer before backfill: with the SHARE lock above, no tenant can appear between them, and
-- after commit every new tenant is initialized by the trigger.
DROP TRIGGER IF EXISTS board_query_epoch_initialize_tenant ON public.tenant;
CREATE TRIGGER board_query_epoch_initialize_tenant
  AFTER INSERT ON public.tenant
  FOR EACH ROW
  EXECUTE FUNCTION public.board_query_epoch_initialize_tenant_v1();

-- Administrative backfill. Both tables are lifted from FORCE only for this block and restored
-- below after the postcheck has counted through the same exemption. public.board_query_epoch is
-- not yet forced on a first apply; the NO FORCE makes a re-execution of this file behave the same.
ALTER TABLE public.board_query_epoch NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tenant NO FORCE ROW LEVEL SECURITY;

INSERT INTO public.board_query_epoch (tenant_id, epoch, updated_at)
SELECT tenant_row.id, 1, NOW()
FROM public.tenant AS tenant_row
ON CONFLICT (tenant_id) DO NOTHING;

DO $board_query_epoch_backfill_postcheck$
DECLARE
  tenant_count BIGINT;
  epoch_count BIGINT;
  unmatched_count BIGINT;
BEGIN
  SELECT count(*) INTO tenant_count FROM public.tenant;
  SELECT count(*) INTO epoch_count FROM public.board_query_epoch;
  SELECT count(*)
  INTO unmatched_count
  FROM public.tenant AS tenant_row
  LEFT JOIN public.board_query_epoch AS epoch_row ON epoch_row.tenant_id = tenant_row.id
  WHERE epoch_row.tenant_id IS NULL;

  -- A silent-zero backfill is the failure this bracket exists to prevent, so it is proved: every
  -- tenant has exactly one row (the primary key makes "at most one" structural) and no row names
  -- a tenant that does not exist (the foreign key makes that structural).
  IF unmatched_count <> 0 OR epoch_count <> tenant_count THEN
    RAISE EXCEPTION
      'Board query epoch backfill failed: % tenants, % epoch rows, % tenants without a row',
      tenant_count, epoch_count, unmatched_count
      USING ERRCODE = '55000';
  END IF;

  RAISE NOTICE 'Board query epoch backfill receipt: % tenants, % epoch rows', tenant_count, epoch_count;
END
$board_query_epoch_backfill_postcheck$;

ALTER TABLE public.tenant FORCE ROW LEVEL SECURITY;

ALTER TABLE public.board_query_epoch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_query_epoch FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.board_query_epoch FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON TABLE public.board_query_epoch TO sara_app;

DROP POLICY IF EXISTS board_query_epoch_tenant_select_v1 ON public.board_query_epoch;
CREATE POLICY board_query_epoch_tenant_select_v1 ON public.board_query_epoch
  FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS board_query_epoch_owner_select_v1 ON public.board_query_epoch;
CREATE POLICY board_query_epoch_owner_select_v1 ON public.board_query_epoch
  FOR SELECT TO sara_migration_admin
  USING (pg_catalog.pg_trigger_depth() > 0 OR public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS board_query_epoch_owner_insert_v1 ON public.board_query_epoch;
CREATE POLICY board_query_epoch_owner_insert_v1 ON public.board_query_epoch
  FOR INSERT TO sara_migration_admin
  WITH CHECK (pg_catalog.pg_trigger_depth() > 0 OR public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS board_query_epoch_owner_update_v1 ON public.board_query_epoch;
CREATE POLICY board_query_epoch_owner_update_v1 ON public.board_query_epoch
  FOR UPDATE TO sara_migration_admin
  USING (pg_catalog.pg_trigger_depth() > 0 OR public.app_can_access_tenant(tenant_id))
  WITH CHECK (pg_catalog.pg_trigger_depth() > 0 OR public.app_can_access_tenant(tenant_id));

-- Source triggers, installed after the backfill. One name on every table so the census is
-- checkable by name. user_profiles fires only for the three columns TenantAccessService reads.
DO $board_query_epoch_source_triggers$
DECLARE
  source_table TEXT;
BEGIN
  FOREACH source_table IN ARRAY ARRAY[
    'task', 'notes', 'company', 'initiative', 'initiative_goal', 'initiative_deliverable',
    'ai_proposal', 'calendar_event', 'email_message', 'email_thread', 'assets',
    'object_ref', 'object_relationship',
    'task_board',
    'entity_type_definition', 'custom_entity_record', 'entity_field_definition',
    'entity_field_option', 'entity_field_value', 'entity_field_value_option',
    'board_membership_field_value', 'board_membership_field_value_option',
    'user_roles'
  ]
  LOOP
    EXECUTE pg_catalog.format(
      'DROP TRIGGER IF EXISTS board_query_epoch_bump ON public.%I',
      source_table
    );
    EXECUTE pg_catalog.format(
      'CREATE CONSTRAINT TRIGGER board_query_epoch_bump '
      'AFTER INSERT OR UPDATE OR DELETE ON public.%I '
      'DEFERRABLE INITIALLY DEFERRED '
      'FOR EACH ROW EXECUTE FUNCTION public.board_query_epoch_bump_trigger_v1()',
      source_table
    );
  END LOOP;
END
$board_query_epoch_source_triggers$;

DROP TRIGGER IF EXISTS board_query_epoch_bump ON public.user_profiles;
CREATE CONSTRAINT TRIGGER board_query_epoch_bump
  AFTER INSERT OR DELETE OR UPDATE OF tenant_id, role, user_id ON public.user_profiles
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.board_query_epoch_bump_trigger_v1();

COMMENT ON TABLE public.board_query_epoch IS
  'BRD4 per-tenant Board query epoch; advances in the same transaction as any change to a Board-visible source and binds query continuation cursors.';
COMMENT ON COLUMN public.board_query_epoch.epoch IS
  'Monotonic per-tenant counter, starting at 1; advanced at most once per writing transaction. Read as int8 (string in node-postgres).';
COMMENT ON FUNCTION public.board_query_epoch_bump_v1(UUID) IS
  'Explicit Board query epoch bump for Board tables that cannot carry the epoch trigger (board_scope, board_membership, board_membership_origin, board_view, board_view_item_position). Call in the writing transaction.';

DO $board_query_epoch_postcheck$
DECLARE
  observed INTEGER;
  expected_trigger_tables CONSTANT TEXT[] := ARRAY[
    'task', 'notes', 'company', 'initiative', 'initiative_goal', 'initiative_deliverable',
    'ai_proposal', 'calendar_event', 'email_message', 'email_thread', 'assets',
    'object_ref', 'object_relationship',
    'task_board',
    'entity_type_definition', 'custom_entity_record', 'entity_field_definition',
    'entity_field_option', 'entity_field_value', 'entity_field_value_option',
    'board_membership_field_value', 'board_membership_field_value_option',
    'user_roles', 'user_profiles'
  ];
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.board_query_epoch'::regclass
      AND relation.relkind = 'r'
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
      AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'Board query epoch postcheck failed: table owner or forced RLS differs'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.tenant'::regclass
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Board query epoch postcheck failed: public.tenant did not regain FORCE ROW LEVEL SECURITY'
      USING ERRCODE = '55000';
  END IF;

  -- Exactly the owner and sara_app SELECT on the table, nothing else.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_class AS relation
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(relation.relacl, pg_catalog.acldefault('r', relation.relowner))
  ) AS privilege
  LEFT JOIN pg_catalog.pg_roles AS grantee ON grantee.oid = privilege.grantee
  WHERE relation.oid = 'public.board_query_epoch'::regclass
    AND NOT (
      grantee.rolname = 'sara_migration_admin'
      OR (grantee.rolname = 'sara_app' AND privilege.privilege_type = 'SELECT'
          AND NOT privilege.is_grantable)
    );

  IF observed <> 0 OR NOT pg_catalog.has_table_privilege('sara_app', 'public.board_query_epoch', 'SELECT')
    OR pg_catalog.has_table_privilege('sara_app', 'public.board_query_epoch', 'INSERT')
    OR pg_catalog.has_table_privilege('sara_app', 'public.board_query_epoch', 'UPDATE')
    OR pg_catalog.has_table_privilege('sara_app', 'public.board_query_epoch', 'DELETE')
  THEN
    RAISE EXCEPTION 'Board query epoch postcheck failed: table grants differ from sara_app SELECT only'
      USING ERRCODE = '55000';
  END IF;

  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', TRUE);

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_policy AS policy
  WHERE policy.polrelid = 'public.board_query_epoch'::regclass;

  IF observed <> 4 OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policy AS policy
    WHERE policy.polrelid = 'public.board_query_epoch'::regclass
      AND policy.polname = 'board_query_epoch_tenant_select_v1'
      AND policy.polcmd = 'r'
      AND policy.polpermissive
      AND policy.polroles = ARRAY[(SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'sara_app')]::OID[]
      AND pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE) = 'app_can_access_tenant(tenant_id)'
  ) THEN
    RAISE EXCEPTION 'Board query epoch postcheck failed: policy set differs'
      USING ERRCODE = '55000';
  END IF;

  -- Every function: owner, SECURITY DEFINER, fixed search_path.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_proc AS routine
  WHERE routine.oid IN (
      'public.board_query_epoch_advance_v1(uuid)'::regprocedure,
      'public.board_query_epoch_bump_trigger_v1()'::regprocedure,
      'public.board_query_epoch_initialize_tenant_v1()'::regprocedure,
      'public.board_query_epoch_bump_v1(uuid)'::regprocedure
    )
    AND pg_catalog.pg_get_userbyid(routine.proowner) = 'sara_migration_admin'
    AND routine.prosecdef
    AND routine.proconfig = ARRAY['search_path=pg_catalog, public']::TEXT[];

  IF observed <> 4 THEN
    RAISE EXCEPTION 'Board query epoch postcheck failed: % of 4 functions have the reviewed authority', observed
      USING ERRCODE = '55000';
  END IF;

  -- sara_app may execute the explicit bump and nothing else.
  IF NOT pg_catalog.has_function_privilege('sara_app', 'public.board_query_epoch_bump_v1(uuid)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('sara_app', 'public.board_query_epoch_advance_v1(uuid)', 'EXECUTE')
    OR pg_catalog.has_function_privilege('sara_app', 'public.board_query_epoch_bump_trigger_v1()', 'EXECUTE')
    OR pg_catalog.has_function_privilege('sara_app', 'public.board_query_epoch_initialize_tenant_v1()', 'EXECUTE')
    OR EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS routine
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(routine.proacl, pg_catalog.acldefault('f', routine.proowner))
      ) AS privilege
      LEFT JOIN pg_catalog.pg_roles AS grantee ON grantee.oid = privilege.grantee
      WHERE routine.oid IN (
          'public.board_query_epoch_advance_v1(uuid)'::regprocedure,
          'public.board_query_epoch_bump_trigger_v1()'::regprocedure,
          'public.board_query_epoch_initialize_tenant_v1()'::regprocedure,
          'public.board_query_epoch_bump_v1(uuid)'::regprocedure
        )
        AND (privilege.grantee = 0 OR grantee.rolname IN ('anon', 'authenticated', 'service_role'))
    )
  THEN
    RAISE EXCEPTION 'Board query epoch postcheck failed: function EXECUTE grants differ'
      USING ERRCODE = '55000';
  END IF;

  -- The accepted census: one deferred AFTER ROW constraint trigger per table, bound to the bump.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_trigger AS trigger_record
  WHERE trigger_record.tgname = 'board_query_epoch_bump'
    AND trigger_record.tgfoid = 'public.board_query_epoch_bump_trigger_v1()'::regprocedure
    AND trigger_record.tgconstraint <> 0
    AND trigger_record.tgdeferrable
    AND trigger_record.tginitdeferred
    AND trigger_record.tgenabled = 'O'
    AND (trigger_record.tgtype & 29) = 29
    AND trigger_record.tgrelid IN (
      SELECT ('public.' || table_name)::regclass FROM pg_catalog.unnest(expected_trigger_tables) AS table_name
    );

  IF observed <> pg_catalog.cardinality(expected_trigger_tables) THEN
    RAISE EXCEPTION 'Board query epoch postcheck failed: % of % source triggers are present',
      observed, pg_catalog.cardinality(expected_trigger_tables)
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS trigger_record
    WHERE trigger_record.tgrelid = 'public.tenant'::regclass
      AND trigger_record.tgname = 'board_query_epoch_initialize_tenant'
      AND trigger_record.tgfoid = 'public.board_query_epoch_initialize_tenant_v1()'::regprocedure
      AND trigger_record.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'Board query epoch postcheck failed: the tenant initializer trigger is missing'
      USING ERRCODE = '55000';
  END IF;
END
$board_query_epoch_postcheck$;
