-- Human-recipient attachment access is exact-version and read-only. Processing consent is separate.
-- Agent media access is deferred: no agent grant can be inserted by this migration.
SET LOCAL lock_timeout = '2s';
CREATE TABLE public.work_capture_attachment_grant (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 capture_id uuid NOT NULL REFERENCES public.work_capture(id) ON DELETE CASCADE,
 request_id uuid NOT NULL,
 tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
 owner_user_id uuid NOT NULL,
 task_id uuid NOT NULL REFERENCES public.task(id) ON DELETE CASCADE,
 asset_id uuid NOT NULL REFERENCES public.assets(id) ON DELETE CASCADE,
 asset_version_id uuid NOT NULL REFERENCES public.asset_versions(id) ON DELETE CASCADE,
 recipient_user_id uuid NOT NULL,
 granted_at timestamptz NOT NULL DEFAULT now(),
 revoked_at timestamptz,
 CHECK (revoked_at IS NULL OR revoked_at >= granted_at)
);
ALTER TABLE public.work_capture_attachment_grant OWNER TO sara_migration_admin;
ALTER TABLE public.work_capture_attachment_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.work_capture_attachment_grant FORCE ROW LEVEL SECURITY;
CREATE INDEX work_capture_attachment_grant_receipt_idx
 ON public.work_capture_attachment_grant (capture_id,request_id);
CREATE UNIQUE INDEX work_capture_attachment_grant_active_pair_idx
 ON public.work_capture_attachment_grant (capture_id,request_id,asset_version_id) WHERE revoked_at IS NULL;
CREATE INDEX work_capture_attachment_grant_active_recipient_idx
 ON public.work_capture_attachment_grant (tenant_id, recipient_user_id, asset_id, asset_version_id)
 WHERE revoked_at IS NULL;
CREATE INDEX work_capture_attachment_grant_asset_version_idx
 ON public.work_capture_attachment_grant (asset_id, asset_version_id);
CREATE INDEX work_capture_attachment_grant_active_task_idx
 ON public.work_capture_attachment_grant (task_id) WHERE revoked_at IS NULL;
GRANT SELECT ON public.work_capture_attachment_grant TO sara_app;
GRANT INSERT (capture_id,request_id,tenant_id,owner_user_id,task_id,asset_id,asset_version_id,recipient_user_id)
 ON public.work_capture_attachment_grant TO sara_app;
GRANT UPDATE (revoked_at) ON public.work_capture_attachment_grant TO sara_app;
CREATE POLICY capture_attachment_owner_select_v1 ON public.work_capture_attachment_grant
 FOR SELECT TO sara_app USING (public.app_can_access_tenant(tenant_id)
 AND (owner_user_id = public.app_current_user_id() OR
  (recipient_user_id = public.app_current_user_id() AND revoked_at IS NULL)));
CREATE POLICY capture_attachment_owner_insert_v1 ON public.work_capture_attachment_grant
 FOR INSERT TO sara_app WITH CHECK (public.app_can_access_tenant(tenant_id)
 AND owner_user_id = public.app_current_user_id());
CREATE POLICY capture_attachment_owner_revoke_v1 ON public.work_capture_attachment_grant
 FOR UPDATE TO sara_app USING (public.app_can_access_tenant(tenant_id)
 AND owner_user_id = public.app_current_user_id())
 WITH CHECK (public.app_can_access_tenant(tenant_id) AND owner_user_id = public.app_current_user_id());
CREATE POLICY capture_attachment_definer_v1 ON public.work_capture_attachment_grant
 TO sara_migration_admin USING (public.app_can_access_tenant(tenant_id))
 WITH CHECK (public.app_can_access_tenant(tenant_id));
-- These migration-role SELECT policies are needed only for the validated boolean/trigger functions.
CREATE POLICY capture_attachment_authority_v1 ON public.work_capture FOR SELECT TO sara_migration_admin
 USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY capture_attachment_authority_v1 ON public.task FOR SELECT TO sara_migration_admin
 USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY capture_attachment_authority_v1 ON public.user_profiles FOR SELECT TO sara_migration_admin
 USING (public.app_can_access_tenant(tenant_id));

CREATE FUNCTION public.can_read_work_capture_attachment_v1(p_asset uuid, p_version uuid DEFAULT NULL)
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
 SELECT public.app_current_user_id() IS NOT NULL AND EXISTS (
  SELECT 1 FROM public.work_capture_attachment_grant g
  JOIN public.assets a ON a.id = g.asset_id
  JOIN public.asset_versions v ON v.id = g.asset_version_id AND v.asset_id = a.id
  JOIN public.work_capture c ON c.id = g.capture_id
  JOIN public.task t ON t.id = g.task_id
  JOIN public.user_profiles u ON u.id = t.assignee_user_profile_id
  WHERE g.asset_id = p_asset AND (p_version IS NULL OR g.asset_version_id = p_version)
   AND g.recipient_user_id = public.app_current_user_id() AND g.revoked_at IS NULL
   AND public.app_can_access_tenant(g.tenant_id)
   AND a.tenant_id = g.tenant_id AND a.owner_id = g.owner_user_id
   AND a.work_capture_id = g.capture_id AND a.deleted_at IS NULL
   AND a.current_version = v.version_number AND v.deleted_at IS NULL
   AND a.status = 'ready' AND v.status = 'ready'
   AND c.tenant_id = g.tenant_id AND c.owner_user_id = g.owner_user_id
   AND c.deleted_at IS NULL AND c.state = 'handed_over' AND c.destination_task_id = t.id
   AND t.tenant_id = g.tenant_id AND t.deleted_at IS NULL AND t.assigned_agent_id IS NULL
   AND u.tenant_id = g.tenant_id AND u.user_id = g.recipient_user_id AND u.is_active IS DISTINCT FROM false
   AND t.work_capture_handover ->> 'capture_id' = g.capture_id::text
   AND t.work_capture_handover ->> 'request_id' = g.request_id::text
 );
$$;
ALTER FUNCTION public.can_read_work_capture_attachment_v1(uuid,uuid) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.can_read_work_capture_attachment_v1(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.can_read_work_capture_attachment_v1(uuid,uuid) TO sara_app;

CREATE FUNCTION public.guard_work_capture_attachment_grant_v1() RETURNS trigger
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
 SELECT entry INTO receipt FROM jsonb_array_elements(c.handover_history) entry
  WHERE entry->>'request_id'=NEW.request_id::text;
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
CREATE TRIGGER guard_work_capture_attachment_grant_v1 BEFORE INSERT OR UPDATE
 ON public.work_capture_attachment_grant FOR EACH ROW EXECUTE FUNCTION public.guard_work_capture_attachment_grant_v1();

-- Revocation is in the canonical parent transaction, including Undo and reassignment.
CREATE FUNCTION public.revoke_work_capture_attachment_grants_v1() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
 IF TG_TABLE_NAME='task' THEN
  IF NEW.deleted_at IS NOT NULL OR NEW.assignee_user_profile_id IS DISTINCT FROM OLD.assignee_user_profile_id
   OR NEW.assigned_agent_id IS DISTINCT FROM OLD.assigned_agent_id THEN
   UPDATE public.work_capture_attachment_grant SET revoked_at=clock_timestamp()
    WHERE task_id=NEW.id AND revoked_at IS NULL;
  END IF;
 ELSIF TG_TABLE_NAME='work_capture' THEN
  IF NEW.deleted_at IS NOT NULL OR NEW.state <> 'handed_over'
   OR NEW.destination_task_id IS DISTINCT FROM OLD.destination_task_id THEN
   UPDATE public.work_capture_attachment_grant SET revoked_at=clock_timestamp()
    WHERE capture_id=NEW.id AND revoked_at IS NULL;
  END IF;
 ELSIF TG_TABLE_NAME='assets' THEN
  IF NEW.deleted_at IS NOT NULL OR NEW.current_version IS DISTINCT FROM OLD.current_version THEN
   UPDATE public.work_capture_attachment_grant SET revoked_at=clock_timestamp()
    WHERE asset_id=NEW.id AND revoked_at IS NULL;
  END IF;
 ELSIF TG_TABLE_NAME='asset_versions' AND NEW.deleted_at IS NOT NULL THEN
  UPDATE public.work_capture_attachment_grant SET revoked_at=clock_timestamp()
   WHERE asset_version_id=NEW.id AND revoked_at IS NULL;
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION public.revoke_work_capture_attachment_grants_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.revoke_work_capture_attachment_grants_v1() FROM PUBLIC;
CREATE TRIGGER revoke_capture_attachment_task_v1 AFTER UPDATE OF deleted_at,assignee_user_profile_id,assigned_agent_id
 ON public.task FOR EACH ROW EXECUTE FUNCTION public.revoke_work_capture_attachment_grants_v1();
CREATE TRIGGER revoke_capture_attachment_capture_v1 AFTER UPDATE OF deleted_at,state,destination_task_id
 ON public.work_capture FOR EACH ROW EXECUTE FUNCTION public.revoke_work_capture_attachment_grants_v1();
CREATE TRIGGER revoke_capture_attachment_asset_v1 AFTER UPDATE OF deleted_at,current_version
 ON public.assets FOR EACH ROW EXECUTE FUNCTION public.revoke_work_capture_attachment_grants_v1();
CREATE TRIGGER revoke_capture_attachment_version_v1 AFTER UPDATE OF deleted_at
 ON public.asset_versions FOR EACH ROW EXECUTE FUNCTION public.revoke_work_capture_attachment_grants_v1();

-- Separate read grants from owner/consented-worker mutation authority.
DROP POLICY assets_work_capture_private_v1 ON public.assets;
CREATE POLICY assets_capture_private_v2_select ON public.assets AS RESTRICTIVE FOR SELECT TO sara_app USING ((work_capture_id IS NULL OR (owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND processing_authorized_at IS NOT NULL AND NOT no_ai_usage))) OR public.can_read_work_capture_attachment_v1(id,NULL));
CREATE POLICY assets_capture_private_v2_insert ON public.assets AS RESTRICTIVE FOR INSERT TO sara_app WITH CHECK ((work_capture_id IS NULL OR (owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND processing_authorized_at IS NOT NULL AND NOT no_ai_usage))));
CREATE POLICY assets_capture_private_v2_update ON public.assets AS RESTRICTIVE FOR UPDATE TO sara_app USING ((work_capture_id IS NULL OR (owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND processing_authorized_at IS NOT NULL AND NOT no_ai_usage)))) WITH CHECK ((work_capture_id IS NULL OR (owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND processing_authorized_at IS NOT NULL AND NOT no_ai_usage))));
CREATE POLICY assets_capture_private_v2_delete ON public.assets AS RESTRICTIVE FOR DELETE TO sara_app USING ((work_capture_id IS NULL OR (owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND processing_authorized_at IS NOT NULL AND NOT no_ai_usage))));

DROP POLICY asset_versions_work_capture_private_v1 ON public.asset_versions;
CREATE POLICY asset_versions_work_capture_private_v1_v2_select ON public.asset_versions AS RESTRICTIVE FOR SELECT TO sara_app USING ((CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_versions.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) OR public.can_read_work_capture_attachment_v1(asset_id,id));
CREATE POLICY asset_versions_work_capture_private_v1_v2_insert ON public.asset_versions AS RESTRICTIVE FOR INSERT TO sara_app WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_versions.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_versions_work_capture_private_v1_v2_update ON public.asset_versions AS RESTRICTIVE FOR UPDATE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_versions.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_versions.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_versions_work_capture_private_v1_v2_delete ON public.asset_versions AS RESTRICTIVE FOR DELETE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_versions.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_processing_jobs_work_capture_private_v1 ON public.asset_processing_jobs;
CREATE POLICY asset_processing_jobs_work_capture_private_v1 ON public.asset_processing_jobs AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_processing_jobs.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_processing_jobs.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_text_work_capture_private_v1 ON public.asset_text;
CREATE POLICY asset_text_work_capture_private_v1_v2_select ON public.asset_text AS RESTRICTIVE FOR SELECT TO sara_app USING ((CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) OR EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id
   WHERE v.id=asset_text.asset_version_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage
   AND public.can_read_work_capture_attachment_v1(a.id,v.id)));
CREATE POLICY asset_text_work_capture_private_v1_v2_insert ON public.asset_text AS RESTRICTIVE FOR INSERT TO sara_app WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_text_work_capture_private_v1_v2_update ON public.asset_text AS RESTRICTIVE FOR UPDATE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_text_work_capture_private_v1_v2_delete ON public.asset_text AS RESTRICTIVE FOR DELETE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_derivatives_work_capture_private_v1 ON public.asset_derivatives;
CREATE POLICY asset_derivatives_work_capture_private_v1_v2_select ON public.asset_derivatives AS RESTRICTIVE FOR SELECT TO sara_app USING ((CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_derivatives.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) OR EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id
   WHERE v.id=asset_derivatives.asset_version_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage
   AND public.can_read_work_capture_attachment_v1(a.id,v.id)));
CREATE POLICY asset_derivatives_work_capture_private_v1_v2_insert ON public.asset_derivatives AS RESTRICTIVE FOR INSERT TO sara_app WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_derivatives.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_derivatives_work_capture_private_v1_v2_update ON public.asset_derivatives AS RESTRICTIVE FOR UPDATE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_derivatives.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_derivatives.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_derivatives_work_capture_private_v1_v2_delete ON public.asset_derivatives AS RESTRICTIVE FOR DELETE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_derivatives.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_text_segment_work_capture_private_v1 ON public.asset_text_segment;
CREATE POLICY asset_text_segment_work_capture_private_v1_v2_select ON public.asset_text_segment AS RESTRICTIVE FOR SELECT TO sara_app USING ((CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text_segment.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) OR EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id
   WHERE v.id=asset_text_segment.asset_version_id AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage
   AND public.can_read_work_capture_attachment_v1(a.id,v.id)));
CREATE POLICY asset_text_segment_work_capture_private_v1_v2_insert ON public.asset_text_segment AS RESTRICTIVE FOR INSERT TO sara_app WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text_segment.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_text_segment_work_capture_private_v1_v2_update ON public.asset_text_segment AS RESTRICTIVE FOR UPDATE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text_segment.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text_segment.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_text_segment_work_capture_private_v1_v2_delete ON public.asset_text_segment AS RESTRICTIVE FOR DELETE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = asset_text_segment.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_text_extraction_attempt_work_capture_private_v1 ON public.asset_text_extraction_attempt;
CREATE POLICY asset_text_extraction_attempt_work_capture_private_v1 ON public.asset_text_extraction_attempt AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_text_extraction_attempt.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_text_extraction_attempt.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_audit_log_work_capture_private_v1 ON public.asset_audit_log;
CREATE POLICY asset_audit_capture_select_v2 ON public.asset_audit_log AS RESTRICTIVE FOR SELECT TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_audit_log.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_audit_capture_insert_v2 ON public.asset_audit_log AS RESTRICTIVE FOR INSERT TO sara_app WITH CHECK ((CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_audit_log.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) OR (actor_type='user' AND actor_id=public.app_current_user_id() AND action='download'
 AND asset_version_id IS NOT NULL AND public.can_read_work_capture_attachment_v1(asset_id,asset_version_id)
 AND metadata->>'mode'='core_signed_download'
 AND (metadata-ARRAY['ttl','mode'])='{}'::jsonb
 AND CASE WHEN jsonb_typeof(metadata->'ttl')='number' THEN (metadata->>'ttl')::numeric BETWEEN 30 AND 3600 ELSE false END));
CREATE POLICY asset_audit_capture_update_v2 ON public.asset_audit_log AS RESTRICTIVE FOR UPDATE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_audit_log.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_audit_log.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);
CREATE POLICY asset_audit_capture_delete_v2 ON public.asset_audit_log AS RESTRICTIVE FOR DELETE TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_audit_log.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_entity_links_work_capture_private_v1 ON public.asset_entity_links;
CREATE POLICY asset_entity_links_work_capture_private_v1 ON public.asset_entity_links AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_entity_links.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_entity_links.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_folder_map_work_capture_private_v1 ON public.asset_folder_map;
CREATE POLICY asset_folder_map_work_capture_private_v1 ON public.asset_folder_map AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_folder_map.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_folder_map.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_sources_work_capture_private_v1 ON public.asset_sources;
CREATE POLICY asset_sources_work_capture_private_v1 ON public.asset_sources AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_sources.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_sources.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY asset_tag_map_work_capture_private_v1 ON public.asset_tag_map;
CREATE POLICY asset_tag_map_work_capture_private_v1 ON public.asset_tag_map AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_tag_map.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_tag_map.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY prepared_visual_evidence_page_work_capture_private_v1 ON public.prepared_visual_evidence_page;
CREATE POLICY prepared_visual_evidence_page_work_capture_private_v1 ON public.prepared_visual_evidence_page AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = prepared_visual_evidence_page.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.assets a WHERE a.id = prepared_visual_evidence_page.asset_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

DROP POLICY chat_message_attachments_work_capture_private_v1 ON public.chat_message_attachments;
CREATE POLICY chat_message_attachments_work_capture_private_v1 ON public.chat_message_attachments AS RESTRICTIVE FOR ALL TO sara_app USING (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = chat_message_attachments.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END) WITH CHECK (CASE WHEN work_capture_owner_id IS NULL THEN true ELSE EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE v.id = chat_message_attachments.asset_version_id AND (a.owner_id = public.app_current_user_id() OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND a.processing_authorized_at IS NOT NULL AND NOT a.no_ai_usage))) END);

COMMENT ON TABLE public.work_capture_attachment_grant IS
 'Owner-accepted exact-version read access for a selected human recipient only. Agent attachment access is deferred. Grants never imply processing, mutation, outbound sending or owner receipt/metadata authority.';

-- The current human Task recipient may learn only numeric attachment availability for that Task
-- attachments after revocation. No asset ids, capture ids, owner history or colleague grants return.
CREATE FUNCTION public.work_capture_task_attachment_summary_v1(p_task uuid)
 RETURNS TABLE (available_count bigint, unavailable_count bigint)
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
 SELECT count(*) FILTER (WHERE readable), count(*) FILTER (WHERE NOT readable)
 FROM (
  SELECT g.asset_version_id,
   bool_or(public.can_read_work_capture_attachment_v1(g.asset_id,g.asset_version_id)) AS readable
  FROM public.work_capture_attachment_grant g JOIN public.task t ON t.id=g.task_id
  JOIN public.user_profiles u ON u.id=t.assignee_user_profile_id
  WHERE g.task_id=p_task
   AND public.app_current_user_id() IS NOT NULL AND public.app_can_access_tenant(g.tenant_id)
   AND t.tenant_id=g.tenant_id AND t.deleted_at IS NULL AND t.assigned_agent_id IS NULL
   AND u.tenant_id=g.tenant_id AND u.user_id=public.app_current_user_id() AND u.is_active IS DISTINCT FROM false
  GROUP BY g.asset_version_id
 ) versions HAVING count(*) > 0;
$$;
ALTER FUNCTION public.work_capture_task_attachment_summary_v1(uuid) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.work_capture_task_attachment_summary_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.work_capture_task_attachment_summary_v1(uuid) TO sara_app;
