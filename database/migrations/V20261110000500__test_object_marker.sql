-- Explicit, reversible display classification; never execution provenance.
-- Planner decision 2026-11-09 22:31Z. No business rows/titles are changed.
SET LOCAL lock_timeout = '2s';
CREATE TABLE public.test_object_marker (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  object_ref text NOT NULL CHECK (object_ref ~ '^[a-z][a-z_]*:[^[:space:]]+$'),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  marked_by text NOT NULL CHECK (btrim(marked_by) <> ''),
  marked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, object_ref)
);
COMMENT ON TABLE public.test_object_marker IS
  'Reviewed display-only test candidates; delete an exact tenant/object row to unmark. Not creator or execution provenance.';
ALTER TABLE public.test_object_marker OWNER TO sara_migration_admin;
ALTER TABLE public.test_object_marker ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.test_object_marker FORCE ROW LEVEL SECURITY;
CREATE POLICY test_object_marker_tenant_read ON public.test_object_marker
  FOR SELECT TO sara_app USING (public.app_can_access_tenant(tenant_id));
-- Review/apply authority only. Runtime can read, but cannot mark/unmark objects.
CREATE POLICY test_object_marker_review ON public.test_object_marker
  FOR ALL TO sara_migration_admin USING (true) WITH CHECK (true);
REVOKE ALL ON public.test_object_marker FROM PUBLIC;
GRANT SELECT ON public.test_object_marker TO sara_app;

-- Reuse the existing derived-snapshot invalidation/dirty-version mechanism. A cached
-- pre-mark title must not escape the registry, and unmark must rebuild complete facts
-- instead of inventing them from the intentionally lossy Testdaten inventory.
CREATE FUNCTION public.test_object_marker_dirty_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  target_tenant uuid;
  affected_tenants uuid[];
  previous_tenant text := current_setting('app.tenant_id',true);
BEGIN
  IF TG_OP='DELETE' THEN affected_tenants:=ARRAY[OLD.tenant_id];
  ELSIF TG_OP='INSERT' THEN affected_tenants:=ARRAY[NEW.tenant_id];
  ELSE affected_tenants:=ARRAY[OLD.tenant_id,NEW.tenant_id]; END IF;
  FOR target_tenant IN SELECT DISTINCT value FROM unnest(affected_tenants) AS valueset(value) LOOP
    PERFORM set_config('app.tenant_id',target_tenant::text,true);
    UPDATE public.lagebild_section s
      SET payload=NULL,state='pending',error_code=NULL,
          stale_since=coalesce(s.stale_since,clock_timestamp()),dirty_version=s.dirty_version+1
      WHERE s.tenant_id=target_tenant AND (s.payload IS NOT NULL OR s.state<>'pending');
  END LOOP;
  PERFORM set_config('app.tenant_id',coalesce(previous_tenant,''),true);
  RETURN NULL;
END $$;
ALTER FUNCTION public.test_object_marker_dirty_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.test_object_marker_dirty_v1() FROM PUBLIC;
CREATE TRIGGER test_object_marker_dirty_v1
  AFTER INSERT OR UPDATE OR DELETE ON public.test_object_marker
  FOR EACH ROW EXECUTE FUNCTION public.test_object_marker_dirty_v1();
