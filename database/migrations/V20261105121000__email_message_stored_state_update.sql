-- 10.20: keep the persisted state as conservative as the canonical read on every
-- metadata-changing write. History remains NULL-kind until the existing audited
-- metadata backfill resolves kind and state together; no data is rewritten here.
SET LOCAL lock_timeout = '2s';

CREATE FUNCTION public.email_message_refresh_stored_state_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  -- Do not turn an unrelated update into the historical kind/direction backfill.
  -- The INSERT initializer and connector already populate new kinds. In particular,
  -- metadata maintenance must not change direction, body, provenance or timestamps.
  NEW.provider_state := public.email_message_effective_provider_state_v1(
    NEW.provider_state,NEW.deleted_at,NEW.flags,NEW.raw,NEW.folder_role,NEW.message_kind);
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.email_message_refresh_stored_state_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_refresh_stored_state_v1() FROM PUBLIC;
CREATE TRIGGER email_message_refresh_stored_state_v1
BEFORE UPDATE OF provider_state,deleted_at,flags,raw,folder_role,message_kind
ON public.email_message FOR EACH ROW
EXECUTE FUNCTION public.email_message_refresh_stored_state_v1();
