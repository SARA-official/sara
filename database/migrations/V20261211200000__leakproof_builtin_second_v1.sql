-- The five functions S13 deliberately left out, plus the two RLS policy functions, now LEAKPROOF.
--
-- Problem: under forced RLS a user predicate can only become an INDEX CONDITION when every function in it is
-- LEAKPROOF; otherwise Postgres scans all rows the tenant may see and applies the predicate as a filter (S13,
-- V20261211180000). S13 vetted five built-ins (lower, btrim, enum_eq, jsonb_object_field_text, ts_match_vq).
-- Still not leakproof afterwards and measured as a filter on Demo: jsonb_contains (@>), textlike (~~/LIKE) and
-- arraycontains (@> on arrays); additionally app_current_tenant_id() and app_is_platform_admin() stand in the
-- USING expression of the tenant policy on ~759 tables. decided 11.12.2026 05:44 Vienna, verbatim:
--   "Es gibt keine echten User, noch haben wir kein Risiko."
-- The risk accepted here is theoretical and data dependent. Before the first real customer this is decided anew
-- (an internal task step S16): then either these flags are taken back and path B is built, or they stay.
--
-- LEAKPROOF means: no side effects and no error whose text or occurrence depends on the DATA passed in (that would
-- be the leak channel a caller could use to learn about rows before the policy filter). Per function, the
-- theoretical data-dependent error and why it is acceptable for Demo today:
--   pg_catalog.jsonb_contains(jsonb, jsonb)   the @> operator for jsonb. Recurses into the stored value: when both
--                                             sides nest about 10,000 levels it raises "stack depth limit exceeded",
--                                             i.e. the error depends on stored nesting depth (5,000 levels pass).
--   pg_catalog.textlike(text, text)           the ~~ / LIKE operator. Raises "LIKE pattern must not end with escape
--                                             character" only once the match has advanced to the end of the pattern in
--                                             the row, so whether it fires depends on row content and pattern speed.
--   pg_catalog.arraycontains(anyarray, anyarray)  the @> operator for arrays. Polymorphic: it calls the equality
--                                             operator of the element type, and any element type may raise.
--   public.app_current_tenant_id()            reads current_setting('app.tenant_id', true) and casts it to UUID; an
--                                             invalid UUID text raises invalid_text_representation. The caller sets
--                                             that GUC itself in the same session, so the only channel is the caller's
--                                             own input, not stored row data.
--   public.app_is_platform_admin()             compares session_user with the literal 'sara_platform_admin'; it reads
--                                             no row data and has no data-dependent error path. Included because it is
--                                             the other half of the same policy expression (a non-leakproof function
--                                             there makes the whole OR a barrier).
-- Deliberately NOT included (still measured/decided elsewhere): enum_ne/enum_lt/enum_gt (sort-order catalog lookups),
-- arrayoverlap, pg_trgm operators (extension, not pg_catalog), and no policy, role or grant changes.
--
-- Privilege: pg_catalog functions are owned by supabase_admin, and only a superuser may set LEAKPROOF. Flyway runs
-- as sara_migration_admin (not a superuser), so the ALTERs below only take effect when this file is applied by a
-- superuser: the maintainer runs it once with
--   docker exec -i sara-demo-db-1 psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f V20261211200000__leakproof_builtin_second_v1.sql
-- before/with the Flyway apply. Under Flyway it only reports (NOTICE) and records the version. The file is idempotent.
-- Verify after applying (expect 5):
--   SELECT count(*) FROM pg_proc WHERE proleakproof
--     AND proname IN ('jsonb_contains','textlike','arraycontains','app_current_tenant_id','app_is_platform_admin')
--     AND oid IN ('pg_catalog.jsonb_contains(jsonb,jsonb)'::regprocedure, 'pg_catalog.textlike(text,text)'::regprocedure,
--                 'pg_catalog.arraycontains(anyarray,anyarray)'::regprocedure, 'public.app_current_tenant_id()'::regprocedure,
--                 'public.app_is_platform_admin()'::regprocedure);
-- Rollback (one line per function, as supabase_admin):
--   ALTER FUNCTION pg_catalog.jsonb_contains(jsonb, jsonb) NOT LEAKPROOF;
--   ALTER FUNCTION pg_catalog.textlike(text, text) NOT LEAKPROOF;
--   ALTER FUNCTION pg_catalog.arraycontains(anyarray, anyarray) NOT LEAKPROOF;
--   ALTER FUNCTION public.app_current_tenant_id() NOT LEAKPROOF;
--   ALTER FUNCTION public.app_is_platform_admin() NOT LEAKPROOF;
DO $leakproof$
BEGIN
  IF (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
    ALTER FUNCTION pg_catalog.jsonb_contains(jsonb, jsonb) LEAKPROOF;
    ALTER FUNCTION pg_catalog.textlike(text, text) LEAKPROOF;
    ALTER FUNCTION pg_catalog.arraycontains(anyarray, anyarray) LEAKPROOF;
    ALTER FUNCTION public.app_current_tenant_id() LEAKPROOF;
    ALTER FUNCTION public.app_is_platform_admin() LEAKPROOF;
  ELSE
    RAISE NOTICE '21.70 S15: not a superuser (%): LEAKPROOF flags NOT changed here; apply this file as supabase_admin (see header)', current_user;
  END IF;
END
$leakproof$;