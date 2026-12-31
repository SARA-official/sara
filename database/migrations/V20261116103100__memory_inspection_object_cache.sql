-- Per-actor/type complete sorted object lists. A NULL computation time marks the saved rows stale without
-- discarding them; no computation or external effect runs in a source write transaction.
SET LOCAL lock_timeout = '2s';
CREATE TABLE public.memory_inspection_object_cache (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  object_type text NOT NULL,
  objects jsonb NOT NULL CHECK (jsonb_typeof(objects) = 'array'),
  total int NOT NULL CHECK (total >= 0 AND total = jsonb_array_length(objects)),
  computed_at timestamptz,
  PRIMARY KEY (tenant_id, user_id, object_type)
);
ALTER TABLE public.memory_inspection_object_cache OWNER TO sara_migration_admin;
ALTER TABLE public.memory_inspection_object_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_inspection_object_cache FORCE ROW LEVEL SECURITY;
CREATE POLICY memory_inspection_object_cache_actor ON public.memory_inspection_object_cache
  TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND user_id = public.app_current_user_id());
CREATE POLICY memory_inspection_object_cache_source_trigger ON public.memory_inspection_object_cache
  TO sara_migration_admin
  USING (pg_trigger_depth() > 0 AND public.app_can_access_tenant(tenant_id))
  WITH CHECK (pg_trigger_depth() > 0 AND public.app_can_access_tenant(tenant_id));
REVOKE ALL ON public.memory_inspection_object_cache FROM PUBLIC, anon, authenticated, service_role, sara_migration_executor;
GRANT SELECT, INSERT, UPDATE ON public.memory_inspection_object_cache TO sara_app;

CREATE FUNCTION public.memory_inspection_object_invalidate_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.memory_inspection_object_cache SET computed_at = NULL
    WHERE tenant_id = CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
  RETURN NULL;
END $$;
ALTER FUNCTION public.memory_inspection_object_invalidate_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.memory_inspection_object_invalidate_v1() FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;
CREATE TRIGGER memory_inspection_object_head_dirty
  AFTER INSERT OR UPDATE OR DELETE ON public.atomic_unit_head
  FOR EACH ROW EXECUTE FUNCTION public.memory_inspection_object_invalidate_v1();
-- A relink changes the same displayed lists even when its immutable unit/head stays put.
CREATE TRIGGER memory_inspection_object_link_dirty
  AFTER INSERT ON public.atomic_unit_object_link
  FOR EACH ROW EXECUTE FUNCTION public.memory_inspection_object_invalidate_v1();
