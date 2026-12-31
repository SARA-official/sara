-- Profiles are global user identities; overview scopes belong to tenant memberships.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.contact_overview_projection_user_profile_change_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public AS $$
DECLARE
  previous_tenant text := current_setting('app.tenant_id', true);
  old_user_id uuid;
  new_user_id uuid;
  membership record;
  clear_payload boolean := TG_OP = 'DELETE';
BEGIN
  IF TG_OP <> 'INSERT' THEN old_user_id := OLD.user_id; END IF;
  IF TG_OP <> 'DELETE' THEN new_user_id := NEW.user_id; END IF;
  IF TG_OP = 'UPDATE' THEN
    -- A timestamp-only PATCH does not change the profile's presentation or ownership.
    IF (to_jsonb(OLD) - 'updated_at') IS NOT DISTINCT FROM (to_jsonb(NEW) - 'updated_at') THEN
      RETURN NULL;
    END IF;
    clear_payload := (OLD.user_id, OLD.tenant_id) IS DISTINCT FROM (NEW.user_id, NEW.tenant_id);
  END IF;

  -- Source-table RLS admits the write. Membership rows, not the profile's home tenant,
  -- determine the scopes invalidated by that write. The invoker's RLS still applies here.
  FOR membership IN
    SELECT DISTINCT roles.tenant_id, roles.user_id
    FROM public.user_roles roles
    WHERE roles.user_id IN (old_user_id, new_user_id)
    ORDER BY roles.tenant_id, roles.user_id
  LOOP
    PERFORM set_config('app.tenant_id', membership.tenant_id::text, true);
    PERFORM public.contact_overview_projection_invalidate_v1(
      membership.tenant_id, membership.user_id, NULL, clear_payload);
  END LOOP;
  PERFORM set_config('app.tenant_id', COALESCE(previous_tenant, ''), true);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.tenant_id', COALESCE(previous_tenant, ''), true);
  RAISE;
END
$$;
ALTER FUNCTION public.contact_overview_projection_user_profile_change_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_overview_projection_user_profile_change_v1() FROM PUBLIC;

DROP TRIGGER contact_overview_projection_user_profile_change ON public.user_profiles;
CREATE CONSTRAINT TRIGGER contact_overview_projection_user_profile_change
  AFTER INSERT OR DELETE OR UPDATE ON public.user_profiles
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_user_profile_change_v1();
