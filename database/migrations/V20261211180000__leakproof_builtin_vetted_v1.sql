-- Let the planner use indexes under forced RLS for five vetted built-in functions.
--
-- Problem: public has forced RLS on ~760 tables (sara_app reads through `tenant_id = app_current_tenant_id()` policies).
-- Under RLS a user predicate can only become an INDEX CONDITION when every function in it is LEAKPROOF; otherwise
-- Postgres scans all rows the tenant may see and applies the predicate as a filter. Measured on Demo 11.12.2026:
-- mail search `search_vector @@` > 20 s as sara_app vs 106 ms as admin; internet-id lookup `lower(btrim())` 267-445 ms vs 4.6 ms;
-- `source_provider = $::provider_enum` / `sync_state = $::sync_state_enum` in index keys lose their index condition.
--
-- LEAKPROOF means: the function has no side effects and cannot raise an error or otherwise reveal anything about its
-- arguments depending on the DATA it is given (an error text/occurrence is the leak channel). Vetted list, per function:
--   lower(text)                      case mapping (ICU, DB encoding UTF8). Probed over all 1.1M valid code points and edge strings: no error.
--                                    Stored text is encoding-validated at input, the only failure path is out of memory.
--   btrim(text, text)                pure character trimming of valid UTF8; probed over all code points: no error.
--   enum_eq(anyenum, anyenum)        compares two enum OIDs, no catalog lookup, no data-dependent path (enum_ne/lt/gt are NOT included: sort-order lookups).
--   jsonb_object_field_text(jsonb,text)  the ->> operator: non-recursive key lookup, returns NULL for non-objects; no error for any top-level kind.
--   ts_match_vq(tsvector, tsquery)   the @@ operator (GIN opclass operator). Probed: vector without positions + phrase query, 20,000-term query,
--                                    deepest accepted nesting (7,600) with the vector containing / not containing the short-circuit term: no error;
--                                    the only error source (stack depth) depends on the query, which parse already bounds below the evaluation limit.
-- Deliberately NOT included (measured, would be a data-dependent error): jsonb_contains (@>) raises "stack depth limit exceeded"
-- when both sides nest ~10,000 levels, i.e. depending on stored nesting; textlike (~~: "LIKE pattern must not end with escape
-- character" depends on how far the match proceeds in the row); arraycontains/arrayoverlap (polymorphic over every element type's equality).
-- RLS policies, roles and grants are unchanged. Cost: none at write time; the flag only widens what the planner may push into index conditions.
--
-- Privilege: pg_catalog functions are owned by supabase_admin. Flyway runs as sara_migration_admin (not a superuser), so the ALTERs
-- below only take effect when this file is applied by a superuser: the maintainer runs it once with
--   docker exec -i sara-demo-db-1 psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -f V20261211170000__leakproof_builtin_vetted_v1.sql
-- before/with the Flyway apply. Under Flyway it only reports (NOTICE) and records the version. Verify:
--   SELECT count(*) FROM pg_proc WHERE pronamespace = 'pg_catalog'::regnamespace AND proleakproof
--     AND proname IN ('lower','btrim','enum_eq','jsonb_object_field_text','ts_match_vq');   -- expect 5 rows (lower(text), btrim(text,text), enum_eq, jsonb_object_field_text, ts_match_vq)
DO $leakproof$
BEGIN
  IF (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
    ALTER FUNCTION pg_catalog.lower(text) LEAKPROOF;
    ALTER FUNCTION pg_catalog.btrim(text, text) LEAKPROOF;
    ALTER FUNCTION pg_catalog.enum_eq(anyenum, anyenum) LEAKPROOF;
    ALTER FUNCTION pg_catalog.jsonb_object_field_text(jsonb, text) LEAKPROOF;
    ALTER FUNCTION pg_catalog.ts_match_vq(tsvector, tsquery) LEAKPROOF;
  ELSE
    RAISE NOTICE '21.70 S13: not a superuser (%): LEAKPROOF flags NOT changed here; apply this file as supabase_admin (see header)', current_user;
  END IF;
END
$leakproof$;
