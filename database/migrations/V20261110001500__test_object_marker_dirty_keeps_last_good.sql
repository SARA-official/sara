-- 10.78 A: ordinary test-registry invalidation retains the last saved section.
-- Existing current-registry GET projection immediately hides newly marked TEST rows.
-- NoAI/deletion invalidation, owner/definer/search_path/context/grants/trigger stay unchanged.
SET LOCAL lock_timeout='2s';
CREATE OR REPLACE FUNCTION public.test_object_marker_dirty_v1() RETURNS trigger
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
      SET stale_since=coalesce(s.stale_since,clock_timestamp()),dirty_version=s.dirty_version+1
      WHERE s.tenant_id=target_tenant AND (s.payload IS NOT NULL OR s.state<>'pending');
  END LOOP;
  PERFORM set_config('app.tenant_id',coalesce(previous_tenant,''),true);
  RETURN NULL;
END $$;
