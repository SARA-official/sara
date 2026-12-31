-- 22.4 S33: preserve cached Today data when an unrelated object_ref field changes.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.today_saved_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.lagebild_section s SET payload=NULL,source_refs='{}',state='pending',error_code=NULL,
      stale_since=coalesce(s.stale_since,clock_timestamp()),dirty_version=s.dirty_version+1
    WHERE s.section IN ('start_continue','start_workforce','start_learnings','start_context','today')
      AND public.app_can_access_tenant(s.tenant_id)
      AND EXISTS (SELECT 1 FROM today_new n WHERE n.tenant_id=s.tenant_id
        AND (n.no_ai_usage OR n.deleted_at IS NOT NULL));
  ELSE
    UPDATE public.lagebild_section s SET payload=NULL,source_refs='{}',state='pending',error_code=NULL,
      stale_since=coalesce(s.stale_since,clock_timestamp()),dirty_version=s.dirty_version+1
    WHERE s.section IN ('start_continue','start_workforce','start_learnings','start_context','today')
      AND public.app_can_access_tenant(s.tenant_id)
      AND EXISTS (SELECT 1 FROM today_new n JOIN today_old o ON o.id=n.id
        WHERE n.tenant_id=s.tenant_id
          AND ((n.no_ai_usage IS TRUE AND o.no_ai_usage IS NOT TRUE)
            OR (n.deleted_at IS NOT NULL AND o.deleted_at IS NULL)));
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER today_saved_privacy_update_v1 ON public.object_ref;
CREATE TRIGGER today_saved_privacy_update_v1 AFTER UPDATE ON public.object_ref
  REFERENCING OLD TABLE AS today_old NEW TABLE AS today_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.today_saved_privacy_v1();

ALTER TABLE public.object_ref ADD COLUMN chat_visibility text;
ALTER TABLE public.object_ref ADD COLUMN ai_context_enabled boolean;

CREATE FUNCTION public.object_ref_privacy_columns_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  NEW.chat_visibility := NEW.privacy_flags->>'chat_visibility';
  NEW.ai_context_enabled := CASE NEW.privacy_flags->>'ai_context_enabled'
    WHEN 'true' THEN true WHEN 'false' THEN false ELSE NULL END;
  RETURN NEW;
END $$;

CREATE TRIGGER object_ref_privacy_columns_v1 BEFORE INSERT OR UPDATE ON public.object_ref
  FOR EACH ROW EXECUTE FUNCTION public.object_ref_privacy_columns_v1();

UPDATE public.object_ref SET chat_visibility=privacy_flags->>'chat_visibility'
WHERE privacy_flags->>'chat_visibility' IS NOT NULL
   OR privacy_flags->>'ai_context_enabled' IS NOT NULL;
