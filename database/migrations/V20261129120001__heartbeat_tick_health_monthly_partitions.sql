SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.create_monthly_partition_ledger(target_table text, partition_month date)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  month_start date := date_trunc('month', partition_month::timestamp)::date;
  next_month date := (month_start + interval '1 month')::date;
  child_name text := target_table || '_y' || to_char(month_start, 'YYYY') || 'm' || to_char(month_start, 'MM');
  parent_owner name;
  entry record;
BEGIN
  IF target_table IS DISTINCT FROM 'heartbeat_tick_health' OR partition_month IS NULL THEN
    RAISE EXCEPTION 'Unsupported ledger partition target or month' USING ERRCODE = '22023';
  END IF;
  SELECT pg_get_userbyid(relowner) INTO STRICT parent_owner FROM pg_class WHERE oid = format('public.%I', target_table)::regclass;
  EXECUTE format('CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
    child_name, target_table, month_start::timestamp AT TIME ZONE 'UTC', next_month::timestamp AT TIME ZONE 'UTC');
  IF NOT EXISTS (SELECT 1 FROM pg_inherits WHERE inhparent = format('public.%I', target_table)::regclass AND inhrelid = format('public.%I', child_name)::regclass) THEN
    RAISE EXCEPTION 'Relation % is not a partition of %', child_name, target_table;
  END IF;
  EXECUTE format('ALTER TABLE public.%I OWNER TO %I', child_name, parent_owner);
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', child_name);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', child_name);
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', child_name)::regclass AND polname = 'privileged_only') THEN
    EXECUTE format('CREATE POLICY privileged_only ON public.%I USING (current_user = ANY (ARRAY[''postgres''::name, ''service_role''::name, ''supabase_admin''::name, ''supabase_auth_admin''::name])) WITH CHECK (current_user = ANY (ARRAY[''postgres''::name, ''service_role''::name, ''supabase_admin''::name, ''supabase_auth_admin''::name]))', child_name);
    EXECUTE format('CREATE POLICY sara_app_runtime_global_access ON public.%I TO sara_app USING (true) WITH CHECK (true)', child_name);
  END IF;
  FOR entry IN SELECT a.*, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS grantee_name
    FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
    WHERE c.oid = format('public.%I', target_table)::regclass AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT %s ON TABLE public.%I TO %s%s', entry.privilege_type, child_name, entry.grantee_name, CASE WHEN entry.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END $$;
REVOKE EXECUTE ON FUNCTION public.create_monthly_partition_ledger(text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_monthly_partition_ledger(text, date) TO sara_app, service_role;

DO $$
DECLARE old_count bigint; new_count bigint; projection_count bigint; new_projection_count bigint; m date;
BEGIN
  IF (SELECT relkind = 'p' FROM pg_class WHERE oid = 'public.heartbeat_tick_health'::regclass) THEN RETURN; END IF;
  LOCK TABLE public.heartbeat_tick_health, public.heartbeat_tick_lane_v1 IN ACCESS EXCLUSIVE MODE;
  -- The migration owner is subject to FORCE RLS; hold both locks while copying as owner.
  ALTER TABLE public.heartbeat_tick_health NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.heartbeat_tick_lane_v1 NO FORCE ROW LEVEL SECURITY;
  SELECT count(*) INTO old_count FROM public.heartbeat_tick_health;
  SELECT count(*) INTO projection_count FROM public.heartbeat_tick_lane_v1;
  ALTER TABLE public.heartbeat_tick_health RENAME TO heartbeat_tick_health_legacy;
  ALTER INDEX public.heartbeat_tick_health_pkey RENAME TO heartbeat_tick_health_legacy_pkey;
  ALTER INDEX public.idx_heartbeat_tick_health_activity RENAME TO idx_heartbeat_tick_health_activity_old;
  ALTER INDEX public.idx_heartbeat_tick_health_created RENAME TO idx_heartbeat_tick_health_created_old;
  ALTER INDEX public.idx_heartbeat_tick_health_worker_tick RENAME TO idx_heartbeat_tick_health_worker_tick_old;
  CREATE TABLE public.heartbeat_tick_health (LIKE public.heartbeat_tick_health_legacy INCLUDING DEFAULTS INCLUDING CONSTRAINTS, PRIMARY KEY (id, created_at)) PARTITION BY RANGE (created_at);
  CREATE INDEX idx_heartbeat_tick_health_activity ON public.heartbeat_tick_health ((COALESCE(finished_at, created_at)) DESC);
  CREATE INDEX idx_heartbeat_tick_health_created ON public.heartbeat_tick_health (created_at DESC);
  CREATE INDEX idx_heartbeat_tick_health_worker_tick ON public.heartbeat_tick_health (worker_id, tick_number DESC);
  ALTER TABLE public.heartbeat_tick_health ENABLE ROW LEVEL SECURITY;
  CREATE POLICY privileged_only ON public.heartbeat_tick_health USING (current_user = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name])) WITH CHECK (current_user = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]));
  CREATE POLICY sara_app_runtime_global_access ON public.heartbeat_tick_health TO sara_app USING (true) WITH CHECK (true);
  GRANT ALL ON public.heartbeat_tick_health TO service_role;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.heartbeat_tick_health TO sara_app;
  FOR m IN SELECT generate_series('2026-02-01'::timestamp, '2027-01-01'::timestamp, '1 month'::interval)::date LOOP
    PERFORM public.create_monthly_partition_ledger('heartbeat_tick_health', m);
  END LOOP;
  CREATE TABLE public.heartbeat_tick_health_default PARTITION OF public.heartbeat_tick_health DEFAULT;
  ALTER TABLE public.heartbeat_tick_health_default ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.heartbeat_tick_health_default FORCE ROW LEVEL SECURITY;
  CREATE POLICY privileged_only ON public.heartbeat_tick_health_default USING (current_user = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name])) WITH CHECK (current_user = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]));
  CREATE POLICY sara_app_runtime_global_access ON public.heartbeat_tick_health_default TO sara_app USING (true) WITH CHECK (true);
  GRANT ALL ON public.heartbeat_tick_health_default TO service_role;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.heartbeat_tick_health_default TO sara_app;
  INSERT INTO public.heartbeat_tick_health SELECT * FROM public.heartbeat_tick_health_legacy;
  SELECT count(*) INTO new_count FROM public.heartbeat_tick_health;
  IF old_count <> new_count THEN RAISE EXCEPTION 'ROW COUNT MISMATCH old=% new=%', old_count, new_count; END IF;
  RAISE NOTICE 'ROWS OK old=% new=%', old_count, new_count;
  ALTER TABLE public.heartbeat_tick_lane_v1 ADD COLUMN tick_created_at timestamptz;
  UPDATE public.heartbeat_tick_lane_v1 l SET tick_created_at = h.created_at FROM public.heartbeat_tick_health h WHERE h.id = l.tick_id;
  ALTER TABLE public.heartbeat_tick_lane_v1 ALTER COLUMN tick_created_at SET NOT NULL;
  ALTER TABLE public.heartbeat_tick_lane_v1 DROP CONSTRAINT heartbeat_tick_lane_v1_tick_id_fkey;
  ALTER TABLE public.heartbeat_tick_lane_v1 ADD CONSTRAINT heartbeat_tick_lane_v1_tick_id_fkey FOREIGN KEY (tick_id, tick_created_at) REFERENCES public.heartbeat_tick_health(id, created_at) ON DELETE CASCADE;
  SELECT count(*) INTO new_projection_count FROM public.heartbeat_tick_lane_v1;
  IF projection_count <> new_projection_count THEN RAISE EXCEPTION 'PROJECTION ROW COUNT MISMATCH old=% new=%', projection_count, new_projection_count; END IF;
  RAISE NOTICE 'PROJECTION ROWS OK old=% new=%', projection_count, new_projection_count;
  DROP TRIGGER project_heartbeat_tick_lanes_v1 ON public.heartbeat_tick_health_legacy;
  CREATE TRIGGER project_heartbeat_tick_lanes_v1 AFTER INSERT OR UPDATE OF lanes ON public.heartbeat_tick_health FOR EACH ROW EXECUTE FUNCTION public.project_heartbeat_tick_lanes_v1();
  ALTER TABLE public.heartbeat_tick_health_legacy FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.heartbeat_tick_health FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.heartbeat_tick_lane_v1 FORCE ROW LEVEL SECURITY;
  ANALYZE public.heartbeat_tick_health;
END $$;

CREATE OR REPLACE FUNCTION public.project_heartbeat_tick_lanes_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  DELETE FROM public.heartbeat_tick_lane_v1 WHERE tick_id = NEW.id;
  INSERT INTO public.heartbeat_tick_lane_v1 (tick_id, tick_created_at, created_at, lane, status, claimed, errors, skip_reason)
  SELECT NEW.id, NEW.created_at, NEW.created_at, l->>'lane', l->>'status', l->>'claimed', l->>'errors', l->>'skip_reason'
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.lanes) = 'array' THEN NEW.lanes ELSE '[]'::jsonb END) l;
  UPDATE public.heartbeat_tick_health SET lanes_projected = true WHERE id = NEW.id;
  RETURN NEW;
END $$;
