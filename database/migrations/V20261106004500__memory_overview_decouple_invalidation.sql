-- 1.65 U2: long mail transactions must never own the shared overview cache row.
-- Transaction-scoped marks coalesce this transaction's writes without contending with
-- another source transaction. The existing detached refresh consumes committed marks.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.memory_inspection_overview_dirty (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  source_transaction bigint NOT NULL,
  PRIMARY KEY (tenant_id, user_id, source_transaction)
);
ALTER TABLE public.memory_inspection_overview_dirty OWNER TO sara_migration_admin;
ALTER TABLE public.memory_inspection_overview_dirty ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_inspection_overview_dirty FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_inspection_overview_dirty_actor ON public.memory_inspection_overview_dirty
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id());
CREATE POLICY memory_inspection_overview_dirty_source_trigger ON public.memory_inspection_overview_dirty
  FOR INSERT TO sara_migration_admin
  WITH CHECK (pg_trigger_depth() > 0 AND public.app_can_access_tenant(tenant_id));
REVOKE ALL ON public.memory_inspection_overview_dirty FROM PUBLIC, anon, authenticated, service_role, sara_migration_executor;
-- Runtime can read/consume its own marks, never forge or alter them.
GRANT SELECT, DELETE ON public.memory_inspection_overview_dirty TO sara_app;

CREATE OR REPLACE FUNCTION public.memory_inspection_overview_invalidate_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  -- MVCC read only: no cache-row lock, nor a foreign key back to that row.
  INSERT INTO public.memory_inspection_overview_dirty (tenant_id, user_id, source_transaction)
    SELECT tenant_id, user_id, txid_current()
    FROM public.memory_inspection_overview_cache
    WHERE tenant_id = CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
ALTER FUNCTION public.memory_inspection_overview_invalidate_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.memory_inspection_overview_invalidate_v1() FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;
-- Both existing source triggers and cache policies/grants remain in force.
