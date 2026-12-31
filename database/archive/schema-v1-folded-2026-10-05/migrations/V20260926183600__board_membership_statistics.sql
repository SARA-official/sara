-- =============================================================================
-- Migration train 9: extended statistics on board_membership (tenant_id, board_id).
-- =============================================================================
--
-- Version V20260926183600 is a real UTC instant (2026-09-26 18:36Z), strictly above the measured head of
-- dev (V20260925224500__board_primary_entity_type.sql). The derived artifacts (expected history,
-- its lib.test.mjs pins, the semantic inventory) are regenerated alongside it.
--
-- The Board query performance rounds 2 and 3
-- (docs/evidence/boards-rev0001-m04-query-performance-round{2,3}-2026-09-25.md) measured
-- public.board_membership (tenant_id, board_id) estimated at 4,995 rows for 10,000 actual. The
-- planner multiplies the two columns' selectivities as if they were independent, but board_id
-- determines tenant_id (a Board belongs to one tenant), so every Board query's base join
-- task x object_ref x board_membership is sized for half its rows.
--
-- Adds:
--   * public.board_membership_tenant_board_stats_v1, CREATE STATISTICS (ndistinct, dependencies)
--     ON tenant_id, board_id: the functional dependency board_id => tenant_id and the combined
--     distinct count, which the planner uses for the equality pair and for GROUP BY estimates;
--   * ANALYZE public.board_membership, so the object carries data from this commit on and not only
--     after the next autovacuum analyze.
-- No index: round 4 (docs/evidence/boards-rev0001-m04-query-performance-round4-statistics-2026-09-26.md)
-- states the EXPLAIN evidence for that decision.
--
-- -----------------------------------------------------------------------------
-- Measured ownership.
-- -----------------------------------------------------------------------------
--   public.board_membership  baseline owner supabase_admin (schema.sql:13190), transferred to
--                            sara_migration_admin by scripts/db-v1/board-ownership-transfer.sql
--                            (owner decision 5A, 2026-09-26): on the live cluster once, and by
--                            `cli.mjs fresh` before `flyway migrate`. CREATE STATISTICS and ANALYZE
--                            both require the owner (ANALYZE of a table the role may not maintain
--                            is skipped with a WARNING, not an error), so the preflight requires it.
--
-- -----------------------------------------------------------------------------
-- Apply notes.
-- -----------------------------------------------------------------------------
-- One transaction. ANALYZE runs inside a transaction block (VACUUM does not), so Flyway keeps this
-- file transactional; its statistics rows commit or roll back with the rest.
--
-- Lock: CREATE STATISTICS and ANALYZE each take SHARE UPDATE EXCLUSIVE on board_membership. The
-- one LOCK TABLE takes exactly that mode, first, before any read, and holds it to commit, so no
-- statement upgrades. The mode does not conflict with SELECT, INSERT, UPDATE or DELETE: Core keeps
-- reading and writing memberships during the apply. It conflicts only with DDL, VACUUM and another
-- ANALYZE; a running autovacuum on the table is cancelled by PostgreSQL in the lock waiter's
-- favour, and lock_timeout bounds the wait otherwise.
--
-- FORCE RLS: nothing here reads or writes rows through the executor. CREATE STATISTICS is catalog
-- DDL, and ANALYZE samples heap blocks below row security, so board_membership's FORCE ROW LEVEL
-- SECURITY needs no NO FORCE bracket and is not touched. The protection state (owner, RLS flags,
-- table ACL, column ACLs, policy set) is captured before the change and compared by the postcheck.
-- A statistics object carries no ACL; the planner reads it for any role that can query the table.
--
-- Additive only. Every statement is idempotent: a second execution finds the object in the
-- reviewed shape (the preflight refuses any other shape under the same name), creates nothing, and
-- re-analyzes the table.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';

DO $board_membership_statistics_preflight$
DECLARE
  actual_owner NAME;
  observed INTEGER;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board membership statistics preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.board_membership') IS NULL THEN
    RAISE EXCEPTION
      'Board membership statistics preflight failed: required relation public.board_membership is missing'
      USING ERRCODE = '42P01';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(relation.relowner)
  INTO actual_owner
  FROM pg_catalog.pg_class AS relation
  WHERE relation.oid = 'public.board_membership'::regclass;

  IF actual_owner IS DISTINCT FROM 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Board membership statistics preflight failed: public.board_membership is owned by %, expected sara_migration_admin (run scripts/db-v1/board-ownership-transfer.sql first)',
      actual_owner
      USING ERRCODE = '42501';
  END IF;

  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_attribute AS attribute
  WHERE attribute.attrelid = 'public.board_membership'::regclass
    AND attribute.attname IN ('tenant_id', 'board_id')
    AND attribute.atttypid = 'uuid'::regtype
    AND attribute.attnotnull
    AND NOT attribute.attisdropped;

  IF observed <> 2 THEN
    RAISE EXCEPTION
      'Board membership statistics preflight failed: % of 2 board_membership columns (tenant_id, board_id) are NOT NULL uuid',
      observed
      USING ERRCODE = '42804';
  END IF;

  -- A re-execution must meet the shape this file creates, never a different one under its name.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_statistic_ext AS statistics_object
    WHERE statistics_object.stxnamespace = 'public'::regnamespace
      AND statistics_object.stxname = 'board_membership_tenant_board_stats_v1'
      AND (
        statistics_object.stxrelid <> 'public.board_membership'::regclass
        OR statistics_object.stxkind::TEXT <> '{d,f}'
        OR statistics_object.stxexprs IS NOT NULL
        OR (
          SELECT pg_catalog.array_agg(attribute.attname::TEXT ORDER BY attribute.attname)
          FROM pg_catalog.pg_attribute AS attribute
          WHERE attribute.attrelid = statistics_object.stxrelid
            AND attribute.attnum = ANY (statistics_object.stxkeys::INT2[])
        ) IS DISTINCT FROM ARRAY['board_id', 'tenant_id']
      )
  ) THEN
    RAISE EXCEPTION
      'Board membership statistics preflight failed: public.board_membership_tenant_board_stats_v1 exists with an unexpected shape'
      USING ERRCODE = '42710';
  END IF;
END
$board_membership_statistics_preflight$;

-- The one lock, first, held to commit; CREATE STATISTICS and ANALYZE need no stronger mode.
LOCK TABLE public.board_membership IN SHARE UPDATE EXCLUSIVE MODE;

-- Protection state before any change, compared by the postcheck.
SET LOCAL search_path = pg_catalog, public;

CREATE TEMP TABLE board_membership_statistics_protection_before ON COMMIT DROP AS
SELECT
  relation.relname::TEXT AS relation_name,
  pg_catalog.pg_get_userbyid(relation.relowner)::TEXT AS owner_name,
  relation.relrowsecurity AS row_security,
  relation.relforcerowsecurity AS force_row_security,
  COALESCE(relation.relacl::TEXT, '') AS table_acl,
  COALESCE((
    SELECT pg_catalog.string_agg(
      attribute.attname || '=' || attribute.attacl::TEXT, ';' ORDER BY attribute.attname
    )
    FROM pg_catalog.pg_attribute AS attribute
    WHERE attribute.attrelid = relation.oid
      AND attribute.attacl IS NOT NULL
      AND NOT attribute.attisdropped
  ), '') AS column_acl,
  COALESCE((
    SELECT pg_catalog.string_agg(
      policy.polname || '|' || policy.polcmd::TEXT || '|' || policy.polpermissive::TEXT || '|'
        || policy.polroles::TEXT || '|'
        || COALESCE(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE), '') || '|'
        || COALESCE(pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE), ''),
      ';' ORDER BY policy.polname
    )
    FROM pg_catalog.pg_policy AS policy
    WHERE policy.polrelid = relation.oid
  ), '') AS policies
FROM pg_catalog.pg_class AS relation
WHERE relation.oid = 'public.board_membership'::regclass;

-- -----------------------------------------------------------------------------
-- Statistics object, then its data.
-- -----------------------------------------------------------------------------
CREATE STATISTICS IF NOT EXISTS public.board_membership_tenant_board_stats_v1 (ndistinct, dependencies)
  ON tenant_id, board_id
  FROM public.board_membership;

COMMENT ON STATISTICS public.board_membership_tenant_board_stats_v1 IS
  'Board query planning: board_id determines tenant_id, so the (tenant_id, board_id) equality pair must not be estimated as two independent selectivities (round 2/3 measured 4,995 estimated for 10,000 actual).';

ANALYZE public.board_membership;

-- -----------------------------------------------------------------------------
-- Postcheck.
-- -----------------------------------------------------------------------------
DO $board_membership_statistics_postcheck$
DECLARE
  observed INTEGER;
  differing TEXT;
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, public', TRUE);

  -- Exactly one object under the name, on board_membership, with exactly the two kinds and the two
  -- columns, no expressions, owned by the migration role.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_statistic_ext AS statistics_object
  WHERE statistics_object.stxnamespace = 'public'::regnamespace
    AND statistics_object.stxname = 'board_membership_tenant_board_stats_v1'
    AND statistics_object.stxrelid = 'public.board_membership'::regclass
    AND statistics_object.stxkind::TEXT = '{d,f}'
    AND statistics_object.stxexprs IS NULL
    AND pg_catalog.pg_get_userbyid(statistics_object.stxowner) = 'sara_migration_admin'
    AND (
      SELECT pg_catalog.array_agg(attribute.attname::TEXT ORDER BY attribute.attname)
      FROM pg_catalog.pg_attribute AS attribute
      WHERE attribute.attrelid = statistics_object.stxrelid
        AND attribute.attnum = ANY (statistics_object.stxkeys::INT2[])
    ) = ARRAY['board_id', 'tenant_id'];

  IF observed <> 1 THEN
    RAISE EXCEPTION
      'Board membership statistics postcheck failed: % of 1 statistics objects have the reviewed name, relation, kinds (ndistinct, dependencies), columns and owner',
      observed
      USING ERRCODE = '55000';
  END IF;

  -- No second, differently named object duplicates the column pair.
  SELECT count(*)
  INTO observed
  FROM pg_catalog.pg_statistic_ext AS statistics_object
  WHERE statistics_object.stxrelid = 'public.board_membership'::regclass;

  IF observed <> 1 THEN
    RAISE EXCEPTION
      'Board membership statistics postcheck failed: board_membership carries % statistics objects, expected 1',
      observed
      USING ERRCODE = '55000';
  END IF;

  -- ANALYZE ran: it sets reltuples (-1 means never analyzed or vacuumed). The statistics data rows
  -- themselves are not readable here: pg_statistic_ext_data is superuser-only, and pg_stats_ext
  -- hides relations with active row security, which FORCE makes true for this owner.
  IF (
    SELECT relation.reltuples
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.board_membership'::regclass
  ) < 0 THEN
    RAISE EXCEPTION
      'Board membership statistics postcheck failed: board_membership has never been analyzed'
      USING ERRCODE = '55000';
  END IF;

  -- Protection unchanged: owner, both RLS flags, table ACL, column ACLs and the policy set equal
  -- the state captured before the first change.
  SELECT pg_catalog.string_agg(before_state.relation_name, ', ' ORDER BY before_state.relation_name)
  INTO differing
  FROM board_membership_statistics_protection_before AS before_state
  JOIN pg_catalog.pg_class AS relation
    ON relation.oid = ('public.' || before_state.relation_name)::regclass
  WHERE before_state.owner_name IS DISTINCT FROM pg_catalog.pg_get_userbyid(relation.relowner)::TEXT
     OR before_state.row_security IS DISTINCT FROM relation.relrowsecurity
     OR before_state.force_row_security IS DISTINCT FROM relation.relforcerowsecurity
     OR before_state.table_acl IS DISTINCT FROM COALESCE(relation.relacl::TEXT, '')
     OR before_state.column_acl IS DISTINCT FROM COALESCE((
          SELECT pg_catalog.string_agg(
            attribute.attname || '=' || attribute.attacl::TEXT, ';' ORDER BY attribute.attname
          )
          FROM pg_catalog.pg_attribute AS attribute
          WHERE attribute.attrelid = relation.oid
            AND attribute.attacl IS NOT NULL
            AND NOT attribute.attisdropped
        ), '')
     OR before_state.policies IS DISTINCT FROM COALESCE((
          SELECT pg_catalog.string_agg(
            policy.polname || '|' || policy.polcmd::TEXT || '|' || policy.polpermissive::TEXT || '|'
              || policy.polroles::TEXT || '|'
              || COALESCE(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid, TRUE), '') || '|'
              || COALESCE(pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid, TRUE), ''),
            ';' ORDER BY policy.polname
          )
          FROM pg_catalog.pg_policy AS policy
          WHERE policy.polrelid = relation.oid
        ), '');

  IF differing IS NOT NULL THEN
    RAISE EXCEPTION
      'Board membership statistics postcheck failed: owner, RLS, ACL or policies changed on %', differing
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*) INTO observed FROM board_membership_statistics_protection_before;
  IF observed <> 1 THEN
    RAISE EXCEPTION
      'Board membership statistics postcheck failed: protection was captured for % of 1 relations', observed
      USING ERRCODE = '55000';
  END IF;

  -- FORCE RLS is still in force under the migration owner (also covered above; asserted by name so
  -- a failure says which flag moved).
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.board_membership'::regclass
      AND relation.relrowsecurity
      AND relation.relforcerowsecurity
      AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION
      'Board membership statistics postcheck failed: board_membership is not FORCE RLS under the migration owner'
      USING ERRCODE = '55000';
  END IF;
END
$board_membership_statistics_postcheck$;
