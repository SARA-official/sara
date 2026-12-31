-- Forward correction: 235955 is immutable and already applied. Canonical history is nested.
SET LOCAL lock_timeout = '2s';
CREATE OR REPLACE FUNCTION public.guard_work_capture_attachment_grant_v1() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE c public.work_capture%ROWTYPE; t public.task%ROWTYPE; receipt jsonb;
BEGIN
 IF TG_OP = 'UPDATE' THEN
  IF (to_jsonb(NEW)-'revoked_at') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at')
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
    OR NEW.revoked_at IS NULL THEN
   RAISE EXCEPTION 'Attachment grant identity and revocation are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
 END IF;
 IF NEW.owner_user_id IS DISTINCT FROM public.app_current_user_id()
  OR NOT public.app_can_access_tenant(NEW.tenant_id) OR NEW.revoked_at IS NOT NULL THEN
  RAISE EXCEPTION 'Attachment acceptance requires its owner' USING ERRCODE='23514';
 END IF;
 -- Same capture -> Task lock order as handover/Undo. Recheck after waiting, never validate snapshots.
 SELECT * INTO c FROM public.work_capture WHERE id=NEW.capture_id FOR UPDATE;
 SELECT * INTO t FROM public.task WHERE id=NEW.task_id FOR UPDATE;
 SELECT entry->'receipt' INTO receipt FROM jsonb_array_elements(c.handover_history) entry
  WHERE entry->'receipt'->>'request_id'=NEW.request_id::text;
 IF c.id IS NULL OR c.owner_user_id IS DISTINCT FROM NEW.owner_user_id
  OR c.tenant_id IS DISTINCT FROM NEW.tenant_id OR c.deleted_at IS NOT NULL
  OR c.state <> 'handed_over' OR c.destination_task_id IS DISTINCT FROM NEW.task_id
  OR t.id IS NULL OR t.tenant_id IS DISTINCT FROM NEW.tenant_id OR t.deleted_at IS NOT NULL
  OR t.assigned_agent_id IS NOT NULL OR receipt IS NULL OR receipt->'recipient'->>'kind' IS DISTINCT FROM 'person'
  OR receipt->>'undone_at' IS NOT NULL
  OR t.work_capture_handover->>'capture_id' IS DISTINCT FROM NEW.capture_id::text
  OR t.work_capture_handover->>'request_id' IS DISTINCT FROM NEW.request_id::text
  OR NOT EXISTS (SELECT 1 FROM public.user_profiles u WHERE u.id=t.assignee_user_profile_id
    AND u.tenant_id=NEW.tenant_id AND u.user_id=NEW.recipient_user_id AND u.is_active IS DISTINCT FROM false)
  OR NOT EXISTS (SELECT 1 FROM public.assets a JOIN public.asset_versions v ON v.asset_id=a.id
    WHERE a.id=NEW.asset_id AND v.id=NEW.asset_version_id AND a.tenant_id=NEW.tenant_id
    AND a.owner_id=NEW.owner_user_id AND a.work_capture_id=NEW.capture_id
    AND a.work_capture_slot_id IS NOT NULL AND a.deleted_at IS NULL AND v.deleted_at IS NULL
    AND a.current_version=v.version_number AND a.status='ready' AND v.status='ready') THEN
  RAISE EXCEPTION 'Attachment receipt, recipient or accepted version unavailable' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION public.guard_work_capture_attachment_grant_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.guard_work_capture_attachment_grant_v1() FROM PUBLIC;

-- Immutable capture-owner markers supply the owner fast path; tenant policies still apply.
-- Only a real active grant can enter recipient derivation. Worker consent remains parent-authoritative.
ALTER POLICY assets_capture_private_v2_select ON public.assets USING (
 CASE WHEN work_capture_id IS NULL OR owner_id=public.app_current_user_id() THEN true
 WHEN current_user='sara_app' AND public.app_current_user_id() IS NULL THEN processing_authorized_at IS NOT NULL AND NOT no_ai_usage
 WHEN EXISTS (SELECT 1 FROM public.work_capture_attachment_grant g WHERE g.asset_id=assets.id
  AND g.tenant_id=assets.tenant_id AND g.recipient_user_id=public.app_current_user_id() AND g.revoked_at IS NULL)
 THEN public.can_read_work_capture_attachment_v1(id,NULL) ELSE false END);
ALTER POLICY asset_versions_work_capture_private_v1_v2_select ON public.asset_versions USING (
 CASE WHEN work_capture_owner_id IS NULL OR work_capture_owner_id=public.app_current_user_id() THEN true
 WHEN current_user='sara_app' AND public.app_current_user_id() IS NULL THEN EXISTS (
  SELECT 1 FROM public.assets a WHERE a.id=asset_versions.asset_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage)
 WHEN EXISTS (SELECT 1 FROM public.work_capture_attachment_grant g WHERE g.asset_version_id=asset_versions.id
  AND g.recipient_user_id=public.app_current_user_id() AND g.revoked_at IS NULL)
 THEN public.can_read_work_capture_attachment_v1(asset_id,id) ELSE false END);
ALTER POLICY asset_text_work_capture_private_v1_v2_select ON public.asset_text USING (
 CASE WHEN work_capture_owner_id IS NULL OR work_capture_owner_id=public.app_current_user_id() THEN true
 WHEN current_user='sara_app' AND public.app_current_user_id() IS NULL THEN EXISTS (
  SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id
  WHERE v.id=asset_text.asset_version_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage)
 WHEN EXISTS (SELECT 1 FROM public.work_capture_attachment_grant g WHERE g.asset_version_id=asset_text.asset_version_id
  AND g.recipient_user_id=public.app_current_user_id() AND g.revoked_at IS NULL)
 THEN EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id
  WHERE v.id=asset_text.asset_version_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage
   AND public.can_read_work_capture_attachment_v1(a.id,v.id)) ELSE false END);
ALTER POLICY asset_text_segment_work_capture_private_v1_v2_select ON public.asset_text_segment USING (
 CASE WHEN work_capture_owner_id IS NULL OR work_capture_owner_id=public.app_current_user_id() THEN true
 WHEN current_user='sara_app' AND public.app_current_user_id() IS NULL THEN EXISTS (
  SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id
  WHERE v.id=asset_text_segment.asset_version_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage)
 WHEN EXISTS (SELECT 1 FROM public.work_capture_attachment_grant g WHERE g.asset_version_id=asset_text_segment.asset_version_id
  AND g.recipient_user_id=public.app_current_user_id() AND g.revoked_at IS NULL)
 THEN EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id
  WHERE v.id=asset_text_segment.asset_version_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage
   AND public.can_read_work_capture_attachment_v1(a.id,v.id)) ELSE false END);
ALTER POLICY asset_derivatives_work_capture_private_v1_v2_select ON public.asset_derivatives USING (
 CASE WHEN work_capture_owner_id IS NULL OR work_capture_owner_id=public.app_current_user_id() THEN true
 WHEN current_user='sara_app' AND public.app_current_user_id() IS NULL THEN EXISTS (
  SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id
  WHERE v.id=asset_derivatives.asset_version_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage)
 WHEN EXISTS (SELECT 1 FROM public.work_capture_attachment_grant g WHERE g.asset_version_id=asset_derivatives.asset_version_id
  AND g.recipient_user_id=public.app_current_user_id() AND g.revoked_at IS NULL)
 THEN EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id
  WHERE v.id=asset_derivatives.asset_version_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage
   AND public.can_read_work_capture_attachment_v1(a.id,v.id)) ELSE false END);

-- The guard is INVOKER. Definers need only the requesting human's own profile/current Task;
-- capture details are read solely for that caller's exact active grants. Revocation touches only
-- grant rows under the existing tenant policy and needs no parent SELECT authority.
ALTER POLICY capture_attachment_authority_v1 ON public.user_profiles USING (
 public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
ALTER POLICY capture_attachment_authority_v1 ON public.task USING (
 public.app_can_access_tenant(tenant_id) AND assigned_agent_id IS NULL AND EXISTS (
  SELECT 1 FROM public.user_profiles u WHERE u.id=task.assignee_user_profile_id
   AND u.tenant_id=task.tenant_id AND u.user_id=public.app_current_user_id()
 ));
ALTER POLICY capture_attachment_authority_v1 ON public.work_capture USING (
 public.app_can_access_tenant(tenant_id) AND EXISTS (
  SELECT 1 FROM public.work_capture_attachment_grant g WHERE g.capture_id=work_capture.id
   AND g.tenant_id=work_capture.tenant_id AND g.recipient_user_id=public.app_current_user_id()
   AND g.revoked_at IS NULL
 ));
