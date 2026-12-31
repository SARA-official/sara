-- Remove the per-tenant commit hot row without changing the transactional cursor fence.
-- Readers add the immutable legacy base to committed, backend-owned contributions in ONE
-- MVCC snapshot. A sequence/MAX is unsafe: a late commit of a lower allocation can leave
-- MAX unchanged. SUM includes every committed contribution, in either commit order.
-- SARA does not use two-phase transactions (measured max_prepared_transactions=0 on Demo).
-- Its backend cannot run overlapping transactions; even a reused PID starts after its previous
-- backend ended. Consequently its counter's preceding commit predates its next RR snapshot.
-- Counters persist after disconnect: their contributions must never disappear from SUM.
-- Growth is per (tenant, backend PID), not per write; no speculative cleanup job is added.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5min';
DO $$ BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'Board epoch writer migration requires sara_migration_admin' USING ERRCODE='42501';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_trigger
      WHERE tgfoid='public.board_query_epoch_bump_trigger_v1()'::regprocedure
        AND NOT tgisinternal) <> 25 THEN
    RAISE EXCEPTION 'Board epoch source census differs from the reviewed 25 tables';
  END IF;
END $$;

CREATE TABLE public.board_query_epoch_writer_counter (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  backend_pid integer NOT NULL CHECK (backend_pid > 0),
  epoch bigint NOT NULL CHECK (epoch > 0),
  PRIMARY KEY (tenant_id, backend_pid)
);
ALTER TABLE public.board_query_epoch_writer_counter OWNER TO sara_migration_admin;
ALTER TABLE public.board_query_epoch_writer_counter ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_query_epoch_writer_counter FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.board_query_epoch_writer_counter FROM PUBLIC,anon,authenticated,service_role,sara_app;
GRANT SELECT ON public.board_query_epoch_writer_counter TO sara_app;
CREATE POLICY board_query_epoch_writer_tenant_select_v1
  ON public.board_query_epoch_writer_counter FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));
-- The source statement already passed its own authorization. Source triggers must also work
-- for privileged importers without an application tenant context. Direct calls remain scoped.
CREATE POLICY board_query_epoch_writer_owner_v1
  ON public.board_query_epoch_writer_counter TO sara_migration_admin
  USING (pg_catalog.pg_trigger_depth()>0 OR public.app_can_access_tenant(tenant_id))
  WITH CHECK (pg_catalog.pg_trigger_depth()>0 OR public.app_can_access_tenant(tenant_id));

CREATE VIEW public.board_query_epoch_current WITH (security_invoker=true) AS
  SELECT base.tenant_id,(base.epoch + coalesce((
    SELECT sum(writer.epoch) FROM public.board_query_epoch_writer_counter writer
    WHERE writer.tenant_id=base.tenant_id
  ),0))::bigint AS epoch
  FROM public.board_query_epoch base;
ALTER VIEW public.board_query_epoch_current OWNER TO sara_migration_admin;
REVOKE ALL ON public.board_query_epoch_current FROM PUBLIC,anon,authenticated,service_role,sara_app;
GRANT SELECT ON public.board_query_epoch_current TO sara_app;

-- Preserve the savepoint-aware, once-per-tenant-per-transaction guard and explicit helper.
-- This replaces only the contended write target; no tenant source row or legacy base is changed.
CREATE OR REPLACE FUNCTION public.board_query_epoch_advance_v1(p_tenant_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE guard_name text;
BEGIN
  IF p_tenant_id IS NULL THEN RETURN; END IF;
  guard_name := 'sara_board_query_epoch.t' || pg_catalog.replace(p_tenant_id::text,'-','');
  IF pg_catalog.current_setting(guard_name,true)='1' THEN RETURN; END IF;
  BEGIN
    INSERT INTO public.board_query_epoch_writer_counter AS current_counter(tenant_id,backend_pid,epoch)
      VALUES(p_tenant_id,pg_catalog.pg_backend_pid(),1)
      ON CONFLICT (tenant_id,backend_pid) DO UPDATE SET epoch=current_counter.epoch+1;
  EXCEPTION WHEN foreign_key_violation THEN
    -- A tenant deleted in this transaction has no remaining Board snapshot to invalidate.
    RETURN;
  END;
  PERFORM pg_catalog.set_config(guard_name,'1',true);
END $$;
ALTER FUNCTION public.board_query_epoch_advance_v1(uuid) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.board_query_epoch_advance_v1(uuid)
  FROM PUBLIC,anon,authenticated,service_role,sara_app;

-- Three statement triggers per source are required for PostgreSQL transition tables. They read
-- only their transition relations, so source writers need no newly granted source SELECT rights.
CREATE OR REPLACE FUNCTION public.board_query_epoch_bump_trigger_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE affected record; tenants_sql text;
BEGIN
  IF TG_OP='INSERT' THEN
    tenants_sql := 'SELECT DISTINCT tenant_id FROM board_epoch_new';
  ELSIF TG_OP='DELETE' THEN
    tenants_sql := 'SELECT DISTINCT tenant_id FROM board_epoch_old';
  ELSIF TG_TABLE_NAME='user_profiles' THEN
    -- Profile content never affected the old access epoch; preserve that exact column scope.
    tenants_sql := 'SELECT n.tenant_id FROM board_epoch_new n FULL JOIN board_epoch_old o USING(id)
      WHERE ROW(n.tenant_id,n.role,n.user_id) IS DISTINCT FROM ROW(o.tenant_id,o.role,o.user_id)
      UNION SELECT o.tenant_id FROM board_epoch_old o FULL JOIN board_epoch_new n USING(id)
      WHERE ROW(n.tenant_id,n.role,n.user_id) IS DISTINCT FROM ROW(o.tenant_id,o.role,o.user_id)';
  ELSE
    tenants_sql := 'SELECT tenant_id FROM board_epoch_new UNION SELECT tenant_id FROM board_epoch_old';
  END IF;
  FOR affected IN EXECUTE tenants_sql LOOP
    PERFORM public.board_query_epoch_advance_v1(affected.tenant_id);
  END LOOP;
  RETURN NULL;
END $$;
ALTER FUNCTION public.board_query_epoch_bump_trigger_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.board_query_epoch_bump_trigger_v1()
  FROM PUBLIC,anon,authenticated,service_role,sara_app;

DO $$
DECLARE source record;
BEGIN
  -- Capture the measured bindings, including board_view_config added after the initial epoch
  -- migration. No source is inferred from names and no unrelated trigger is touched.
  FOR source IN SELECT relation.relname,namespace.nspname,trigger.tgname
    FROM pg_catalog.pg_trigger trigger JOIN pg_catalog.pg_class relation ON relation.oid=trigger.tgrelid
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid=relation.relnamespace
    WHERE trigger.tgfoid='public.board_query_epoch_bump_trigger_v1()'::regprocedure
      AND NOT trigger.tgisinternal
    ORDER BY namespace.nspname,relation.relname
  LOOP
    EXECUTE format('DROP TRIGGER %I ON %I.%I',source.tgname,source.nspname,source.relname);
    EXECUTE format('CREATE TRIGGER board_query_epoch_insert_v1 AFTER INSERT ON %I.%I
      REFERENCING NEW TABLE AS board_epoch_new FOR EACH STATEMENT
      EXECUTE FUNCTION public.board_query_epoch_bump_trigger_v1()',source.nspname,source.relname);
    EXECUTE format('CREATE TRIGGER board_query_epoch_update_v1 AFTER UPDATE ON %I.%I
      REFERENCING OLD TABLE AS board_epoch_old NEW TABLE AS board_epoch_new FOR EACH STATEMENT
      EXECUTE FUNCTION public.board_query_epoch_bump_trigger_v1()',source.nspname,source.relname);
    EXECUTE format('CREATE TRIGGER board_query_epoch_delete_v1 AFTER DELETE ON %I.%I
      REFERENCING OLD TABLE AS board_epoch_old FOR EACH STATEMENT
      EXECUTE FUNCTION public.board_query_epoch_bump_trigger_v1()',source.nspname,source.relname);
  END LOOP;
END $$;

COMMENT ON TABLE public.board_query_epoch_writer_counter IS
  'Transactional per-tenant/backend epoch contributions. Never delete contributions without atomically preserving their sum in the base.';
COMMENT ON TABLE public.board_query_epoch IS
  'Frozen legacy Board epoch base plus tenant initializer. Runtime readers use board_query_epoch_current.';
COMMENT ON VIEW public.board_query_epoch_current IS
  'Tenant-RLS scoped, same-MVCC-snapshot legacy base plus SUM of committed backend contributions; Board cursor and contact-cache fence.';
DO $$ BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_trigger
      WHERE tgfoid='public.board_query_epoch_bump_trigger_v1()'::regprocedure
        AND NOT tgisinternal AND (tgtype & 1)=0
        AND (tgoldtable IS NOT NULL OR tgnewtable IS NOT NULL)) <> 75 THEN
    RAISE EXCEPTION 'Board epoch writer migration statement trigger census failed';
  END IF;
END $$;
