-- 10.21: four existing Start readers join the scoped/fenced Lagebild background job.
SET LOCAL lock_timeout='2s';
ALTER TABLE public.lagebild_section DROP CONSTRAINT lagebild_section_section_check;
ALTER TABLE public.lagebild_section ADD CONSTRAINT lagebild_section_section_check
  CHECK (section IN ('calendar','tasks','important_mail','weekly_priorities','completed',
    'start_continue','start_workforce','start_learnings','start_context')) NOT VALID;
ALTER TABLE public.lagebild_section VALIDATE CONSTRAINT lagebild_section_section_check;

-- Cached Start rows have heterogeneous source shapes. Invalidate conservatively instead of
-- guessing which permissions their old loaders depended on. No retained source data is removed.
CREATE FUNCTION public.today_saved_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  UPDATE public.lagebild_section s SET payload=NULL,source_refs='{}',state='pending',error_code=NULL,
    stale_since=coalesce(s.stale_since,clock_timestamp()),dirty_version=s.dirty_version+1
  WHERE s.section IN ('start_continue','start_workforce','start_learnings','start_context')
    AND public.app_can_access_tenant(s.tenant_id)
    AND EXISTS (SELECT 1 FROM today_new n WHERE n.tenant_id=s.tenant_id
      AND (n.no_ai_usage OR n.deleted_at IS NOT NULL));
  RETURN NULL;
END $$;
ALTER FUNCTION public.today_saved_privacy_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.today_saved_privacy_v1() FROM PUBLIC,anon,authenticated,service_role,sara_app,sara_migration_executor;
CREATE TRIGGER today_saved_privacy_insert_v1 AFTER INSERT ON public.object_ref
  REFERENCING NEW TABLE AS today_new FOR EACH STATEMENT EXECUTE FUNCTION public.today_saved_privacy_v1();
CREATE TRIGGER today_saved_privacy_update_v1 AFTER UPDATE ON public.object_ref
  REFERENCING NEW TABLE AS today_new FOR EACH STATEMENT EXECUTE FUNCTION public.today_saved_privacy_v1();
-- Existing FORCE-RLS, membership reauthorization, dirty-version fence and scoped rollout apply.
-- Deployment runs LagebildService.rolloutAllUsers() once to add missing four rows per membership.

-- Source dirty scopes already resolve the authoritative user. Reuse that scope for Start too.
CREATE OR REPLACE FUNCTION public.lagebild_invalidate_v1(p_tenant uuid,p_user uuid,p_sections text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF pg_trigger_depth()=0 THEN
    RAISE EXCEPTION 'Lagebild invalidation requires a tenant-scoped source trigger' USING ERRCODE='42501';
  END IF;
  IF public.app_can_access_tenant(p_tenant) IS NOT TRUE THEN RETURN; END IF;
  UPDATE public.lagebild_section SET stale_since=coalesce(stale_since,clock_timestamp()),dirty_version=dirty_version+1
    WHERE tenant_id=p_tenant AND user_id=p_user AND section=ANY(
      p_sections || ARRAY['start_continue','start_workforce','start_learnings','start_context']::text[]);
END $$;
