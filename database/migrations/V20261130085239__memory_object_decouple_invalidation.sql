-- Transaction-specific marks avoid holding a shared object-cache row during source writes.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.memory_inspection_object_dirty (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  object_type text NOT NULL,
  source_transaction bigint NOT NULL,
  PRIMARY KEY (tenant_id, user_id, object_type, source_transaction)
);
ALTER TABLE public.memory_inspection_object_dirty OWNER TO sara_migration_admin;
ALTER TABLE public.memory_inspection_object_dirty ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_inspection_object_dirty FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_inspection_object_dirty_actor ON public.memory_inspection_object_dirty
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id());
CREATE POLICY memory_inspection_object_dirty_source_trigger ON public.memory_inspection_object_dirty
  FOR INSERT TO sara_migration_admin
  WITH CHECK (pg_trigger_depth() > 0 AND public.app_can_access_tenant(tenant_id));
REVOKE ALL ON public.memory_inspection_object_dirty FROM PUBLIC, anon, authenticated, service_role, sara_migration_executor;
GRANT SELECT, DELETE ON public.memory_inspection_object_dirty TO sara_app;

CREATE OR REPLACE FUNCTION public.memory_inspection_object_invalidate_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  INSERT INTO public.memory_inspection_object_dirty (tenant_id, user_id, object_type, source_transaction)
    SELECT tenant_id, user_id, object_type, txid_current()
    FROM public.memory_inspection_object_cache
    WHERE tenant_id = CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
ALTER FUNCTION public.memory_inspection_object_invalidate_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.memory_inspection_object_invalidate_v1() FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;
