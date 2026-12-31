-- B-14 maintenance seam only. No data UPDATE, scan, role change or trigger disabling.
SET LOCAL lock_timeout = '2s';

-- The existing generic timestamp trigger still runs (and may detoast large rows).
-- This later trigger preserves its original timestamp only for the admitted exact metadata shape.
CREATE FUNCTION public.email_message_zz_kind_metadata_timestamp_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE mode text := current_setting('sara.mail_kind_backfill_mode', true);
BEGIN
  IF mode='metadata' AND OLD.message_kind IS NULL
    AND NEW.message_kind IN ('received','sent','draft','sara_draft')
    AND (to_jsonb(NEW)-ARRAY['message_kind','provider_state','provider_flags','updated_at'])
      IS NOT DISTINCT FROM
        (to_jsonb(OLD)-ARRAY['message_kind','provider_state','provider_flags','updated_at']) THEN
    NEW.updated_at := OLD.updated_at;
  ELSIF mode='direction' AND OLD.direction='inbound' AND NEW.direction='outbound'
    AND public.email_message_effective_kind_v1(OLD.message_kind,OLD.direction,OLD.flags,OLD.raw,
      OLD.folder_role,OLD.source_provider::text) IN ('draft','sara_draft')
    AND (to_jsonb(NEW)-ARRAY['direction','updated_at'])
      IS NOT DISTINCT FROM (to_jsonb(OLD)-ARRAY['direction','updated_at']) THEN
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.email_message_zz_kind_metadata_timestamp_v1() OWNER TO sara_migration_admin;
CREATE TRIGGER email_message_zz_kind_metadata_timestamp_v1
BEFORE UPDATE OF message_kind,provider_state,provider_flags,direction
ON public.email_message FOR EACH ROW
WHEN (current_setting('sara.mail_kind_backfill_mode', true) IN ('metadata','direction'))
EXECUTE FUNCTION public.email_message_zz_kind_metadata_timestamp_v1();

COMMENT ON FUNCTION public.email_message_zz_kind_metadata_timestamp_v1() IS
  'Maintenance-only timestamp preservation after the normal trigger; rejects any content/deletion/identity/flags change. Existing direction invalidation triggers remain active.';
