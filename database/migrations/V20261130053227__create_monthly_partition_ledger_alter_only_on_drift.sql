SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.create_monthly_partition_ledger(target_table text, partition_month date)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  month_start date := date_trunc('month', partition_month::timestamp)::date;
  next_month date := (month_start + interval '1 month')::date;
  child_name text := target_table || '_y' || to_char(month_start, 'YYYY') || 'm' || to_char(month_start, 'MM');
  parent_owner name;
  child_oid oid;
  entry record;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  IF target_table IS DISTINCT FROM 'heartbeat_tick_health' OR partition_month IS NULL THEN
    RAISE EXCEPTION 'Unsupported ledger partition target or month' USING ERRCODE = '22023';
  END IF;
  SELECT pg_get_userbyid(relowner) INTO STRICT parent_owner FROM pg_class WHERE oid = format('public.%I', target_table)::regclass;
  SELECT child.oid INTO child_oid
  FROM pg_inherits inheritance
  JOIN pg_class child ON child.oid = inheritance.inhrelid
  JOIN pg_namespace child_schema ON child_schema.oid = child.relnamespace
  WHERE inheritance.inhparent = format('public.%I', target_table)::regclass
    AND child_schema.nspname = 'public' AND child.relname = child_name;
  IF child_oid IS NULL THEN
    EXECUTE format('CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
      child_name, target_table, month_start::timestamp AT TIME ZONE 'UTC', next_month::timestamp AT TIME ZONE 'UTC');
    IF NOT EXISTS (SELECT 1 FROM pg_inherits WHERE inhparent = format('public.%I', target_table)::regclass AND inhrelid = format('public.%I', child_name)::regclass) THEN
      RAISE EXCEPTION 'Relation % is not a partition of %', child_name, target_table;
    END IF;
    child_oid := format('public.%I', child_name)::regclass;
  END IF;
  IF (SELECT relowner <> (SELECT relowner FROM pg_class WHERE oid = format('public.%I', target_table)::regclass) FROM pg_class WHERE oid = child_oid) THEN
    EXECUTE format('ALTER TABLE public.%I OWNER TO %I', child_name, parent_owner);
  END IF;
  IF (SELECT NOT relrowsecurity FROM pg_class WHERE oid = child_oid) THEN
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', child_name);
  END IF;
  IF (SELECT NOT relforcerowsecurity FROM pg_class WHERE oid = child_oid) THEN
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', child_name);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', child_name)::regclass AND polname = 'privileged_only') THEN
    EXECUTE format('CREATE POLICY privileged_only ON public.%I USING (current_user = ANY (ARRAY[''postgres''::name, ''service_role''::name, ''supabase_admin''::name, ''supabase_auth_admin''::name])) WITH CHECK (current_user = ANY (ARRAY[''postgres''::name, ''service_role''::name, ''supabase_admin''::name, ''supabase_auth_admin''::name]))', child_name);
    EXECUTE format('CREATE POLICY sara_app_runtime_global_access ON public.%I TO sara_app USING (true) WITH CHECK (true)', child_name);
  END IF;
  FOR entry IN SELECT a.*, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS grantee_name
    FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
    WHERE c.oid = format('public.%I', target_table)::regclass AND a.grantee <> c.relowner
      AND NOT EXISTS (
        SELECT 1 FROM pg_class child
        CROSS JOIN LATERAL aclexplode(coalesce(child.relacl, acldefault('r', child.relowner))) child_acl
        WHERE child.oid = child_oid AND child_acl.grantee = a.grantee
          AND child_acl.privilege_type = a.privilege_type
          AND (NOT a.is_grantable OR child_acl.is_grantable)
      )
  LOOP
    EXECUTE format('GRANT %s ON TABLE public.%I TO %s%s', entry.privilege_type, child_name, entry.grantee_name, CASE WHEN entry.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
  END LOOP;
END $$;
REVOKE EXECUTE ON FUNCTION public.create_monthly_partition_ledger(text, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_monthly_partition_ledger(text, date) TO sara_app, service_role;
