-- A profile upsert targets tenant_id/user_id even when only a personal field changes.
-- Moving or removing that mapping still invalidates both affected overview scopes.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.contact_overview_projection_user_profile_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.tenant_id, OLD.user_id) IS NOT DISTINCT FROM (NEW.tenant_id, NEW.user_id) THEN
      RETURN NULL;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      OLD.tenant_id, OLD.user_id, NULL, true);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM public.contact_overview_projection_invalidate_v1(
      NEW.tenant_id, NEW.user_id, NULL, TG_OP = 'UPDATE');
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION public.contact_overview_projection_user_profile_change_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_user_profile_change_v1() FROM PUBLIC;
