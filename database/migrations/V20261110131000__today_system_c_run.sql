-- 10.84 S-02: tenant/user-scoped editorial input snapshots and run history.
SET LOCAL lock_timeout='2s';
CREATE TABLE public.today_system_c_run (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  input_hash text NOT NULL,
  snapshot_run_id uuid,
  input_snapshot jsonb,
  output jsonb,
  run jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id,user_id,id),
  FOREIGN KEY (tenant_id,user_id,snapshot_run_id) REFERENCES public.today_system_c_run(tenant_id,user_id,id),
  CHECK (input_snapshot IS NOT NULL OR snapshot_run_id IS NOT NULL)
);
CREATE INDEX today_system_c_run_owner_time ON public.today_system_c_run(tenant_id,user_id,created_at DESC);
CREATE UNIQUE INDEX today_system_c_run_one_active ON public.today_system_c_run(tenant_id,user_id) WHERE run->>'state'='running';
ALTER TABLE public.today_system_c_run OWNER TO sara_migration_admin;
ALTER TABLE public.today_system_c_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.today_system_c_run FORCE ROW LEVEL SECURITY;
CREATE POLICY today_system_c_run_owner_read ON public.today_system_c_run FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY today_system_c_run_owner_insert ON public.today_system_c_run FOR INSERT TO sara_app
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY today_system_c_run_owner_update ON public.today_system_c_run FOR UPDATE TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id())
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
REVOKE ALL ON public.today_system_c_run FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE ON public.today_system_c_run TO sara_app;
