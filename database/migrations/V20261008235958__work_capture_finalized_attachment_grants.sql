-- Finalized private uploads remain uploaded without processing consent.
-- Keep exact-current-version and complete stored-object authority in both grant paths.
-- Replaces function bodies only; ownership, ACLs, roles, policies and receipts are unchanged.
SET LOCAL lock_timeout = '2s';
CREATE OR REPLACE FUNCTION public.can_read_work_capture_attachment_v1(p_asset uuid, p_version uuid DEFAULT NULL)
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
   AND a.status IN ('uploaded','processing','ready') AND v.status IN ('uploaded','processing','ready')
   AND v.size_bytes > 0 AND v.checksum IS NOT NULL AND v.checksum <> ''
   AND v.storage_path <> ''
   AND c.tenant_id = g.tenant_id AND c.owner_user_id = g.owner_user_id
   AND c.deleted_at IS NULL AND c.state = 'handed_over' AND c.destination_task_id = t.id
   AND t.tenant_id = g.tenant_id AND t.deleted_at IS NULL AND t.assigned_agent_id IS NULL
   AND u.tenant_id = g.tenant_id AND u.user_id = g.recipient_user_id AND u.is_active IS DISTINCT FROM false
   AND t.work_capture_handover ->> 'capture_id' = g.capture_id::text
   AND t.work_capture_handover ->> 'request_id' = g.request_id::text
 );
$$;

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
    AND a.current_version=v.version_number AND a.status IN ('uploaded','processing','ready') AND v.status IN ('uploaded','processing','ready')
   AND v.size_bytes > 0 AND v.checksum IS NOT NULL AND v.checksum <> ''
   AND v.storage_path <> '') THEN
  RAISE EXCEPTION 'Attachment receipt, recipient or accepted version unavailable' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
