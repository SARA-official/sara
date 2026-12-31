-- A newly generated epoch has no useful per-value statistics. On Demo the
-- custom plan expected one route and one symbol, scanned the entire symbol
-- set per route at finish, and scanned every route per cascading symbol
-- delete. A parameterized plan uses both existing key columns for the FK
-- checks and deletes, and builds one member hash for the final aggregate.
-- Apply the setting only inside this publisher, including its FK triggers.
-- PostgreSQL restores the caller's setting on return or error.
SET LOCAL ROLE sara_migration_admin;
SET LOCAL search_path = pg_catalog, public, pg_temp;

DO $migration$
DECLARE
  publisher constant regprocedure :=
    'public.publish_knowledge_read_epoch(uuid,bigint,bigint,integer,timestamptz,text,jsonb)'::regprocedure;
  body_hash constant text := 'ef0a62a820570de4d601edbcb3fa1ea4';
  prior_acl aclitem[];
BEGIN
  -- V20261222123000. Refuse an unknown publisher or security configuration.
  SELECT p.proacl INTO STRICT prior_acl
    FROM pg_proc p
    WHERE p.oid=publisher AND p.proowner=current_user::regrole AND p.prosecdef
      AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp']
      AND md5(p.prosrc)=body_hash;

  ALTER FUNCTION public.publish_knowledge_read_epoch(uuid,bigint,bigint,integer,timestamptz,text,jsonb)
    SET plan_cache_mode = force_generic_plan;

  IF NOT EXISTS (
    SELECT FROM pg_proc p
    WHERE p.oid=publisher AND p.proowner=current_user::regrole AND p.prosecdef
      AND p.proconfig=ARRAY['search_path=pg_catalog, pg_temp','plan_cache_mode=force_generic_plan']
      AND md5(p.prosrc)=body_hash AND p.proacl IS NOT DISTINCT FROM prior_acl
  ) THEN
    RAISE EXCEPTION 'Unexpected knowledge epoch publisher definition or permissions';
  END IF;
END
$migration$;
