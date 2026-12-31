-- 10.78: inherit the existing cached Start privacy invalidation for Today.
-- No new trigger/owner/grant/RLS/table/column/index; all previous sections remain.
SET LOCAL lock_timeout='2s';
CREATE OR REPLACE FUNCTION public.today_saved_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  UPDATE public.lagebild_section s SET payload=NULL,source_refs='{}',state='pending',error_code=NULL,
    stale_since=coalesce(s.stale_since,clock_timestamp()),dirty_version=s.dirty_version+1
  WHERE s.section IN ('start_continue','start_workforce','start_learnings','start_context','today')
    AND public.app_can_access_tenant(s.tenant_id)
    AND EXISTS (SELECT 1 FROM today_new n WHERE n.tenant_id=s.tenant_id
      AND (n.no_ai_usage OR n.deleted_at IS NOT NULL));
  RETURN NULL;
END $$;
