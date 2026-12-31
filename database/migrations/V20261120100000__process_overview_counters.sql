-- Projections are maintained in the source transaction.
-- Integration must prebuild these indexes concurrently before applying the migration:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_counter_max_v1 ON public.sync_run (tenant_id, (coalesce(status,'')), (coalesce(finished_at,started_at)) DESC);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_email_message_counter_max_v1 ON public.email_message (tenant_id,source_account_id,ingested_at DESC) WHERE source_account_id IS NOT NULL;
SET LOCAL lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS idx_sync_run_counter_max_v1 ON public.sync_run (tenant_id, (coalesce(status,'')), (coalesce(finished_at,started_at)) DESC);
CREATE INDEX IF NOT EXISTS idx_email_message_counter_max_v1 ON public.email_message (tenant_id,source_account_id,ingested_at DESC) WHERE source_account_id IS NOT NULL;
SET LOCAL search_path = pg_catalog, public;

-- Keep writers out between the backfill and installation of the triggers.
ALTER TABLE public.sync_run NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.email_message NO FORCE ROW LEVEL SECURITY;

CREATE TABLE public.sync_run_counter (
  tenant_id uuid NOT NULL, status text NOT NULL, run_count bigint NOT NULL,
  last_activity_at timestamptz, last_error_at timestamptz, last_error_message text,
  PRIMARY KEY (tenant_id, status)
);
CREATE TABLE public.email_message_account_counter (
  tenant_id uuid NOT NULL, source_account_id uuid NOT NULL, row_count bigint NOT NULL,
  latest_ingested_at timestamptz, PRIMARY KEY (tenant_id, source_account_id)
);
ALTER TABLE public.sync_run_counter OWNER TO sara_migration_admin;
ALTER TABLE public.email_message_account_counter OWNER TO sara_migration_admin;
ALTER TABLE public.sync_run_counter ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_account_counter ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.sync_run_counter, public.email_message_account_counter FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.sync_run_counter, public.email_message_account_counter TO sara_app, service_role;
CREATE POLICY sync_counter_read ON public.sync_run_counter FOR SELECT TO sara_app, service_role USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY email_counter_read ON public.email_message_account_counter FOR SELECT TO sara_app, service_role USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY sync_counter_owner ON public.sync_run_counter FOR ALL TO sara_migration_admin USING (true) WITH CHECK (true);
CREATE POLICY email_counter_owner ON public.email_message_account_counter FOR ALL TO sara_migration_admin USING (true) WITH CHECK (true);
ALTER TABLE public.sync_run_counter FORCE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_account_counter FORCE ROW LEVEL SECURITY;

INSERT INTO public.sync_run_counter (tenant_id,status,run_count,last_activity_at,last_error_at,last_error_message)
SELECT tenant_id, coalesce(status,''), count(*), max(coalesce(finished_at,started_at)),
  max(coalesce(finished_at,started_at)) FILTER (WHERE status IN ('error','failed','dead_letter','permanent_error','blocked')),
  (array_agg(left(coalesce(error->>'code',error->>'error_code',error->>'message',error->>'error','sync error'),280)
     ORDER BY coalesce(finished_at,started_at) DESC) FILTER (WHERE status IN ('error','failed','dead_letter','permanent_error','blocked')))[1]
FROM public.sync_run GROUP BY tenant_id,coalesce(status,'');
INSERT INTO public.email_message_account_counter (tenant_id,source_account_id,row_count,latest_ingested_at)
SELECT tenant_id,source_account_id,count(*),max(ingested_at) FROM public.email_message
WHERE source_account_id IS NOT NULL GROUP BY tenant_id,source_account_id;

-- Definer reads are available only while a source trigger is running. This covers
-- writers without a tenant session context without opening ordinary owner reads.
CREATE POLICY sync_run_counter_owner_read ON public.sync_run FOR SELECT TO sara_migration_admin
  USING (pg_trigger_depth() > 0);
CREATE POLICY email_message_counter_owner_read ON public.email_message FOR SELECT TO sara_migration_admin USING (pg_trigger_depth() > 0);

-- Lock the counter row before a repair SELECT. Concurrent changes in the same group
-- serialize on that row; the subsequent volatile SQL statement sees committed changes.
CREATE FUNCTION public.process_sync_counter_delta(p_tenant uuid, p_status text, p_delta bigint,
  p_old_activity timestamptz, p_new_activity timestamptz, p_error text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $fn$
DECLARE current_max timestamptz; repaired timestamptz;
BEGIN
  INSERT INTO public.sync_run_counter AS c(tenant_id,status,run_count,last_activity_at,last_error_at,last_error_message)
  VALUES(p_tenant,coalesce(p_status,''),p_delta,p_new_activity,
    CASE WHEN p_error IS NOT NULL THEN p_new_activity END,p_error)
  ON CONFLICT (tenant_id,status) DO UPDATE SET
    run_count = c.run_count + EXCLUDED.run_count,
    last_activity_at = greatest(c.last_activity_at,EXCLUDED.last_activity_at),
    last_error_message = CASE WHEN EXCLUDED.last_error_at IS NOT NULL AND
       (c.last_error_at IS NULL OR EXCLUDED.last_error_at >= c.last_error_at)
       THEN EXCLUDED.last_error_message ELSE c.last_error_message END,
    last_error_at = greatest(c.last_error_at,EXCLUDED.last_error_at)
  RETURNING last_activity_at INTO current_max;
  IF p_old_activity IS NOT NULL AND p_old_activity = current_max THEN
    SELECT max(coalesce(finished_at,started_at)) INTO repaired FROM public.sync_run
      WHERE tenant_id=p_tenant AND coalesce(status,'')=coalesce(p_status,'');
    UPDATE public.sync_run_counter SET last_activity_at=repaired
      WHERE tenant_id=p_tenant AND status=coalesce(p_status,'');
  END IF;
  DELETE FROM public.sync_run_counter WHERE tenant_id=p_tenant AND status=coalesce(p_status,'') AND run_count=0;
END $fn$;
CREATE FUNCTION public.process_email_counter_delta(p_tenant uuid, p_account uuid, p_delta bigint,
  p_old_activity timestamptz, p_new_activity timestamptz) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $fn$
DECLARE current_max timestamptz; repaired timestamptz;
BEGIN
  IF p_account IS NULL THEN RETURN; END IF;
  INSERT INTO public.email_message_account_counter AS c(tenant_id,source_account_id,row_count,latest_ingested_at)
  VALUES(p_tenant,p_account,p_delta,p_new_activity)
  ON CONFLICT (tenant_id,source_account_id) DO UPDATE SET
    row_count=c.row_count+EXCLUDED.row_count,
    latest_ingested_at=greatest(c.latest_ingested_at,EXCLUDED.latest_ingested_at)
  RETURNING latest_ingested_at INTO current_max;
  IF p_old_activity IS NOT NULL AND p_old_activity=current_max THEN
    SELECT max(ingested_at) INTO repaired FROM public.email_message
      WHERE tenant_id=p_tenant AND source_account_id=p_account;
    UPDATE public.email_message_account_counter SET latest_ingested_at=repaired
      WHERE tenant_id=p_tenant AND source_account_id=p_account;
  END IF;
  DELETE FROM public.email_message_account_counter WHERE tenant_id=p_tenant AND source_account_id=p_account AND row_count=0;
END $fn$;

CREATE FUNCTION public.process_sync_insert() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE g record;
BEGIN
  FOR g IN SELECT tenant_id,status,count(*) n,max(coalesce(finished_at,started_at)) activity,
    (array_agg(left(coalesce(error->>'code',error->>'error_code',error->>'message',error->>'error','sync error'),280)
      ORDER BY coalesce(finished_at,started_at) DESC))[1] err
    FROM new_rows GROUP BY tenant_id,status ORDER BY tenant_id,status NULLS FIRST
  LOOP
    PERFORM public.process_sync_counter_delta(g.tenant_id,g.status,g.n,NULL,g.activity,
      CASE WHEN g.status IN ('error','failed','dead_letter','permanent_error','blocked') THEN g.err END);
  END LOOP;
  RETURN NULL;
END $fn$;
CREATE FUNCTION public.process_sync_delete() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE g record;
BEGIN
  FOR g IN SELECT tenant_id,status,count(*) n,max(coalesce(finished_at,started_at)) activity
    FROM old_rows GROUP BY tenant_id,status ORDER BY tenant_id,status NULLS FIRST
  LOOP PERFORM public.process_sync_counter_delta(g.tenant_id,g.status,-g.n,g.activity,NULL,NULL); END LOOP;
  RETURN NULL;
END $fn$;
CREATE FUNCTION public.process_sync_update() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE old_key text := OLD.tenant_id::text || ':' || coalesce(OLD.status,'');
        new_key text := NEW.tenant_id::text || ':' || coalesce(NEW.status,'');
        err text := CASE WHEN NEW.status IN ('error','failed','dead_letter','permanent_error','blocked')
          THEN left(coalesce(NEW.error->>'code',NEW.error->>'error_code',NEW.error->>'message',NEW.error->>'error','sync error'),280) END;
BEGIN
  IF old_key = new_key THEN
    PERFORM public.process_sync_counter_delta(NEW.tenant_id,NEW.status,0,coalesce(OLD.finished_at,OLD.started_at),coalesce(NEW.finished_at,NEW.started_at),NULL);
  ELSIF old_key < new_key THEN
    PERFORM public.process_sync_counter_delta(OLD.tenant_id,OLD.status,-1,coalesce(OLD.finished_at,OLD.started_at),NULL,NULL);
    PERFORM public.process_sync_counter_delta(NEW.tenant_id,NEW.status,1,NULL,coalesce(NEW.finished_at,NEW.started_at),err);
  ELSE
    PERFORM public.process_sync_counter_delta(NEW.tenant_id,NEW.status,1,NULL,coalesce(NEW.finished_at,NEW.started_at),err);
    PERFORM public.process_sync_counter_delta(OLD.tenant_id,OLD.status,-1,coalesce(OLD.finished_at,OLD.started_at),NULL,NULL);
  END IF;
  RETURN NULL;
END $fn$;
CREATE FUNCTION public.process_sync_truncate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
BEGIN DELETE FROM public.sync_run_counter; RETURN NULL; END $fn$;

CREATE FUNCTION public.process_email_insert() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE g record;
BEGIN
  FOR g IN SELECT tenant_id,source_account_id,count(*) n,max(ingested_at) activity FROM new_rows
    WHERE source_account_id IS NOT NULL GROUP BY tenant_id,source_account_id ORDER BY tenant_id,source_account_id
  LOOP PERFORM public.process_email_counter_delta(g.tenant_id,g.source_account_id,g.n,NULL,g.activity); END LOOP;
  RETURN NULL;
END $fn$;
CREATE FUNCTION public.process_email_delete() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE g record;
BEGIN
  FOR g IN SELECT tenant_id,source_account_id,count(*) n,max(ingested_at) activity FROM old_rows
    WHERE source_account_id IS NOT NULL GROUP BY tenant_id,source_account_id ORDER BY tenant_id,source_account_id
  LOOP PERFORM public.process_email_counter_delta(g.tenant_id,g.source_account_id,-g.n,g.activity,NULL); END LOOP;
  RETURN NULL;
END $fn$;
CREATE FUNCTION public.process_email_update() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
DECLARE old_key text := OLD.tenant_id::text || ':' || coalesce(OLD.source_account_id::text,'');
        new_key text := NEW.tenant_id::text || ':' || coalesce(NEW.source_account_id::text,'');
BEGIN
  IF old_key = new_key THEN
    PERFORM public.process_email_counter_delta(NEW.tenant_id,NEW.source_account_id,0,OLD.ingested_at,NEW.ingested_at);
  ELSIF old_key < new_key THEN
    PERFORM public.process_email_counter_delta(OLD.tenant_id,OLD.source_account_id,-1,OLD.ingested_at,NULL);
    PERFORM public.process_email_counter_delta(NEW.tenant_id,NEW.source_account_id,1,NULL,NEW.ingested_at);
  ELSE
    PERFORM public.process_email_counter_delta(NEW.tenant_id,NEW.source_account_id,1,NULL,NEW.ingested_at);
    PERFORM public.process_email_counter_delta(OLD.tenant_id,OLD.source_account_id,-1,OLD.ingested_at,NULL);
  END IF;
  RETURN NULL;
END $fn$;
CREATE FUNCTION public.process_email_truncate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $fn$
BEGIN DELETE FROM public.email_message_account_counter; RETURN NULL; END $fn$;

-- Only trigger entry points execute as definer; helpers cannot be called by runtime roles.
ALTER FUNCTION public.process_sync_counter_delta(uuid,text,bigint,timestamptz,timestamptz,text) OWNER TO sara_migration_admin;
ALTER FUNCTION public.process_email_counter_delta(uuid,uuid,bigint,timestamptz,timestamptz) OWNER TO sara_migration_admin;
ALTER FUNCTION public.process_sync_insert() OWNER TO sara_migration_admin;
ALTER FUNCTION public.process_sync_delete() OWNER TO sara_migration_admin;
ALTER FUNCTION public.process_sync_update() OWNER TO sara_migration_admin;
ALTER FUNCTION public.process_sync_truncate() OWNER TO sara_migration_admin;
ALTER FUNCTION public.process_email_insert() OWNER TO sara_migration_admin;
ALTER FUNCTION public.process_email_delete() OWNER TO sara_migration_admin;
ALTER FUNCTION public.process_email_update() OWNER TO sara_migration_admin;
ALTER FUNCTION public.process_email_truncate() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.process_sync_counter_delta(uuid,text,bigint,timestamptz,timestamptz,text), public.process_email_counter_delta(uuid,uuid,bigint,timestamptz,timestamptz), public.process_sync_insert(), public.process_sync_delete(), public.process_sync_update(), public.process_sync_truncate(), public.process_email_insert(), public.process_email_delete(), public.process_email_update(), public.process_email_truncate() FROM PUBLIC, anon, authenticated, service_role, sara_app;

CREATE TRIGGER process_sync_insert AFTER INSERT ON public.sync_run REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.process_sync_insert();
CREATE TRIGGER process_sync_delete AFTER DELETE ON public.sync_run REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.process_sync_delete();
CREATE TRIGGER process_sync_update AFTER UPDATE ON public.sync_run FOR EACH ROW
  WHEN (OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR OLD.status IS DISTINCT FROM NEW.status OR OLD.started_at IS DISTINCT FROM NEW.started_at OR OLD.finished_at IS DISTINCT FROM NEW.finished_at)
  EXECUTE FUNCTION public.process_sync_update();
CREATE TRIGGER process_sync_truncate AFTER TRUNCATE ON public.sync_run FOR EACH STATEMENT EXECUTE FUNCTION public.process_sync_truncate();
CREATE TRIGGER process_email_insert AFTER INSERT ON public.email_message REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.process_email_insert();
CREATE TRIGGER process_email_delete AFTER DELETE ON public.email_message REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.process_email_delete();
CREATE TRIGGER process_email_update AFTER UPDATE ON public.email_message FOR EACH ROW
  WHEN (OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR OLD.source_account_id IS DISTINCT FROM NEW.source_account_id OR OLD.ingested_at IS DISTINCT FROM NEW.ingested_at)
  EXECUTE FUNCTION public.process_email_update();
CREATE TRIGGER process_email_truncate AFTER TRUNCATE ON public.email_message FOR EACH STATEMENT EXECUTE FUNCTION public.process_email_truncate();
ALTER TABLE public.sync_run FORCE ROW LEVEL SECURITY;
ALTER TABLE public.email_message FORCE ROW LEVEL SECURITY;

-- Invoker rights preserve the reader's existing tenant scope. Compare in both directions.
CREATE FUNCTION public.process_overview_counter_drift()
RETURNS TABLE (source text, tenant_id uuid, group_key text, counter_count bigint, live_count bigint, counter_time timestamptz, live_time timestamptz)
LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $fn$
  WITH sync_live AS (
    SELECT s.tenant_id,coalesce(s.status,'') status,count(*) n,max(coalesce(s.finished_at,s.started_at)) activity
    FROM public.sync_run s GROUP BY s.tenant_id,coalesce(s.status,'')
  ), email_live AS (
    SELECT e.tenant_id,e.source_account_id,count(*) n,max(e.ingested_at) activity
    FROM public.email_message e WHERE e.source_account_id IS NOT NULL GROUP BY e.tenant_id,e.source_account_id
  )
  SELECT 'sync_run'::text,coalesce(c.tenant_id,l.tenant_id),coalesce(c.status,l.status),c.run_count,l.n,c.last_activity_at,l.activity
  FROM public.sync_run_counter c FULL JOIN sync_live l ON c.tenant_id=l.tenant_id AND c.status=l.status
  WHERE c.run_count IS DISTINCT FROM l.n OR c.last_activity_at IS DISTINCT FROM l.activity
  UNION ALL
  SELECT 'email_message'::text,coalesce(c.tenant_id,l.tenant_id),coalesce(c.source_account_id,l.source_account_id)::text,c.row_count,l.n,c.latest_ingested_at,l.activity
  FROM public.email_message_account_counter c FULL JOIN email_live l ON c.tenant_id=l.tenant_id AND c.source_account_id=l.source_account_id
  WHERE c.row_count IS DISTINCT FROM l.n OR c.latest_ingested_at IS DISTINCT FROM l.activity
$fn$;
ALTER FUNCTION public.process_overview_counter_drift() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.process_overview_counter_drift() FROM PUBLIC,anon,authenticated,service_role,sara_app;
GRANT EXECUTE ON FUNCTION public.process_overview_counter_drift() TO sara_app,service_role;
