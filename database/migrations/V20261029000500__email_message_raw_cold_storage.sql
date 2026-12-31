-- B29/3.15 additive proposal; migration version allocated by the maintainer.
-- Does not delete, clear or rewrite existing raw values; backfill is a separate NIGHT operation.
SET LOCAL lock_timeout = '2s';
DO $$ BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'B29 requires sara_migration_admin' USING ERRCODE='42501';
  END IF;
END $$;

CREATE TABLE public.email_message_raw (
  email_message_id uuid PRIMARY KEY REFERENCES public.email_message(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  raw jsonb,
  source_updated_at timestamptz NOT NULL,
  copied_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.email_message_raw OWNER TO sara_migration_admin;
ALTER TABLE public.email_message_raw ALTER COLUMN raw SET STORAGE EXTENDED;
ALTER TABLE public.email_message_raw ALTER COLUMN raw SET COMPRESSION lz4;
ALTER TABLE public.email_message_raw ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_message_raw FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_message_raw TO sara_app
 USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id));
-- Admin is NOBYPASSRLS, including on its own tables. Same tenant context as the source.
CREATE POLICY email_message_raw_scoped_admin ON public.email_message_raw TO sara_migration_admin
 USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY email_message_raw_backfill_select ON public.email_message FOR SELECT TO sara_migration_admin
 USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY email_message_raw_backfill_update ON public.email_message FOR UPDATE TO sara_migration_admin
 USING (public.app_can_access_tenant(tenant_id)) WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON public.email_message_raw FROM PUBLIC,anon,authenticated,service_role,sara_migration_executor;
GRANT SELECT,INSERT,UPDATE ON public.email_message_raw TO sara_app;

CREATE FUNCTION public.email_message_raw_meta_v1(p_raw jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog,public AS $$
 SELECT CASE WHEN jsonb_typeof(p_raw) <> 'object' OR p_raw IS NULL THEN '{}'::jsonb ELSE
   COALESCE((SELECT jsonb_object_agg(key,value) FROM jsonb_each(p_raw)
     WHERE key = ANY(ARRAY['labelIds','historyId','uid','uidvalidity','modseq','folder',
       'parentFolderId','@odata.etag','@odata.type','meetingMessageType','iCalUId','isDraft',
       'hasAttachments','flags','singleValueExtendedProperties'])), '{}'::jsonb)
   || CASE WHEN p_raw#>'{event,iCalUId}' IS NOT NULL
     THEN jsonb_build_object('event',jsonb_build_object('iCalUId',p_raw#>'{event,iCalUId}')) ELSE '{}'::jsonb END
   || CASE WHEN jsonb_typeof(p_raw->'internetMessageHeaders')='array' THEN
      jsonb_build_object('internetMessageHeaders',COALESCE((SELECT jsonb_agg(h) FROM jsonb_array_elements(p_raw->'internetMessageHeaders') h
        WHERE lower(h->>'name') IN ('in-reply-to','references')),'[]'::jsonb)) ELSE '{}'::jsonb END
 END
$$;
ALTER FUNCTION public.email_message_raw_meta_v1(jsonb) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_raw_meta_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_message_raw_meta_v1(jsonb) TO sara_app;

-- SECURITY INVOKER preserves the source writer's RLS context. Tenant/mail identity is checked
-- independently of the FK so a cold row can never masquerade as another tenant's mail.
CREATE FUNCTION public.email_message_raw_scope_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.email_message m WHERE m.id=NEW.email_message_id AND m.tenant_id=NEW.tenant_id) THEN
  RAISE EXCEPTION 'Raw mail identity is outside the visible source scope' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION public.email_message_raw_scope_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_raw_scope_v1() FROM PUBLIC;
CREATE TRIGGER email_message_raw_scope_v1 BEFORE INSERT OR UPDATE ON public.email_message_raw
 FOR EACH ROW EXECUTE FUNCTION public.email_message_raw_scope_v1();

-- Backfill is a physical relocation, never a new mail/change notification. Preserve the source
-- timestamp only when the exact old payload is already safely copied and no other field changes.
CREATE FUNCTION public.email_message_zzz_raw_move_timestamp_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $$
BEGIN
 IF current_user='sara_migration_admin'
  AND current_setting('sara.email_raw_backfill',true)='on'
  AND NEW.raw IS NOT DISTINCT FROM public.email_message_raw_meta_v1(OLD.raw)
  AND (to_jsonb(NEW)-ARRAY['raw','updated_at']) IS NOT DISTINCT FROM (to_jsonb(OLD)-ARRAY['raw','updated_at'])
  AND EXISTS(SELECT 1 FROM public.email_message_raw r WHERE r.email_message_id=OLD.id
    AND r.tenant_id=OLD.tenant_id AND r.raw IS NOT DISTINCT FROM OLD.raw)
 THEN NEW.updated_at := OLD.updated_at; END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION public.email_message_zzz_raw_move_timestamp_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_zzz_raw_move_timestamp_v1() FROM PUBLIC;
CREATE TRIGGER email_message_zzz_raw_move_timestamp_v1 BEFORE UPDATE OF raw ON public.email_message
 FOR EACH ROW EXECUTE FUNCTION public.email_message_zzz_raw_move_timestamp_v1();
