-- Isolate a single malformed or contended capture so one row cannot abort a due batch.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.prepare_work_capture_purge_v1(p_tenant_id uuid,p_limit integer DEFAULT 25)
RETURNS TABLE(tenant_id uuid,capture_id uuid,status text,paths jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE selected public.work_capture%ROWTYPE; object_paths jsonb; capture_failed boolean;
BEGIN
 IF public.app_current_user_id() IS NOT NULL OR (
  (public.app_current_tenant_role()='worker' AND NOT public.app_is_platform_admin()
   AND p_tenant_id IS NOT NULL AND public.app_current_tenant_id()=p_tenant_id)
  OR (public.app_current_tenant_role()='platform_worker' AND public.app_is_platform_admin()
   AND public.app_current_tenant_id() IS NULL)) IS NOT TRUE THEN
  RAISE EXCEPTION 'Capture purge requires canonical worker context' USING ERRCODE='42501';
 END IF;
 IF p_tenant_id IS NOT NULL AND NOT public.app_can_access_tenant(p_tenant_id) THEN
  RAISE EXCEPTION 'Capture purge tenant denied' USING ERRCODE='42501';
 END IF;
 FOR selected IN SELECT c.* FROM public.work_capture c
 WHERE c.deleted_at IS NOT NULL AND c.state='in_box' AND c.purge_at<=clock_timestamp()
 AND (p_tenant_id IS NULL OR c.tenant_id=p_tenant_id)
 ORDER BY c.updated_at,c.purge_at,c.id LIMIT greatest(1,least(COALESCE(p_limit,25),100))
 FOR UPDATE SKIP LOCKED LOOP
  capture_failed := false;
  BEGIN
  PERFORM a.id FROM public.assets a WHERE a.work_capture_id=selected.id ORDER BY a.id FOR UPDATE;
  PERFORM v.id FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id ORDER BY v.id FOR UPDATE OF v;
  PERFORM d.id FROM public.asset_derivatives d JOIN public.asset_versions v ON v.id=d.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id ORDER BY d.id FOR UPDATE OF d;
  UPDATE public.work_capture c SET updated_at=clock_timestamp() WHERE c.id=selected.id;

  -- Only durable user-visible references set the terminal reason. Revoked evidence remains
  -- a durable audit reference until its row is removed, just like active evidence.
  IF EXISTS (SELECT 1 FROM public.chat_message_attachments x JOIN public.asset_versions v ON v.id=x.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
   OR EXISTS (SELECT 1 FROM public.notes x JOIN public.assets a ON a.id=x.current_asset_id WHERE a.work_capture_id=selected.id)
   OR EXISTS (SELECT 1 FROM public.notes x JOIN public.asset_versions v ON v.id=x.current_asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
   OR EXISTS (SELECT 1 FROM public.note_versions x JOIN public.asset_versions v ON v.id=x.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
   OR EXISTS (SELECT 1 FROM public.delivery_acceptance_evidence e JOIN public.assets a ON a.tenant_id=e.tenant_id AND a.id=e.asset_id WHERE a.work_capture_id=selected.id) THEN
   UPDATE public.work_capture c SET retained_reason='linked_asset_reference',updated_at=clock_timestamp()
    WHERE c.id=selected.id AND c.retained_reason IS DISTINCT FROM 'linked_asset_reference';
   RETURN QUERY SELECT selected.tenant_id,selected.id,'retained'::text,'[]'::jsonb;
   CONTINUE;
  END IF;

  -- A previous durable reference is gone. Clear the terminal marker before considering
  -- retryable state, so this row remains eligible for the next due scan.
  IF selected.retained_reason IS NOT NULL THEN
   UPDATE public.work_capture c SET retained_reason=NULL,updated_at=clock_timestamp()
    WHERE c.id=selected.id AND c.retained_reason IS NOT NULL;
  END IF;

  -- Drafts, asset provenance, shared lifecycle reservations and shared object paths are
  -- retryable storage/lifecycle state, not durable user references. Never mark them terminal.
  IF EXISTS (SELECT 1 FROM public.chat_upload_draft x JOIN public.assets a ON a.id=x.asset_id WHERE a.work_capture_id=selected.id)
   OR EXISTS (SELECT 1 FROM public.chat_upload_draft x JOIN public.asset_versions v ON v.id=x.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
   OR EXISTS (SELECT 1 FROM public.asset_sources x JOIN public.assets a ON a.id=x.asset_id WHERE a.work_capture_id=selected.id)
   OR EXISTS (SELECT 1 FROM public.upload_resource_lifecycle l JOIN public.assets a ON a.id=l.asset_id WHERE a.work_capture_id=selected.id AND NOT l.exclusive_object)
   OR EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id JOIN public.asset_versions other ON other.storage_bucket=v.storage_bucket AND other.storage_path=v.storage_path WHERE a.work_capture_id=selected.id AND other.asset_id<>a.id) THEN
   RETURN QUERY SELECT selected.tenant_id,selected.id,'retained'::text,'[]'::jsonb;
   CONTINUE;
  END IF;

  SELECT (SELECT COALESCE(jsonb_agg(jsonb_build_object('bucket',q.bucket,'path',q.path) ORDER BY q.bucket,q.path),'[]'::jsonb) FROM (
   SELECT v.storage_bucket bucket,v.storage_path path FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id
   UNION
   SELECT l.storage_bucket,l.storage_path FROM public.upload_resource_lifecycle l JOIN public.assets a ON a.id=l.asset_id WHERE a.work_capture_id=selected.id
   UNION
   SELECT d.storage_bucket,d.storage_path FROM public.asset_derivatives d JOIN public.asset_versions v ON v.id=d.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id
  ) q) INTO object_paths;
  UPDATE public.assets a SET processing_authorized_at=NULL,status='deleted',deleted_at=COALESCE(a.deleted_at,clock_timestamp()),updated_at=clock_timestamp() WHERE a.work_capture_id=selected.id;
  UPDATE public.asset_versions v SET status='deleted',deleted_at=COALESCE(v.deleted_at,clock_timestamp()),updated_at=clock_timestamp() FROM public.assets a WHERE a.id=v.asset_id AND a.work_capture_id=selected.id;
  UPDATE public.upload_resource_lifecycle l SET state='reclaim_pending',retention_until=clock_timestamp(),last_error_code=NULL,updated_at=clock_timestamp() FROM public.assets a WHERE a.id=l.asset_id AND a.work_capture_id=selected.id;
  RETURN QUERY SELECT selected.tenant_id,selected.id,'prepared'::text,object_paths;
  EXCEPTION WHEN OTHERS THEN
   -- Roll back this capture's work, then let the loop expose its failure below.
   capture_failed := true;
  END;
  IF capture_failed THEN
   -- Keep failed captures moving through the existing oldest-first retry scan where possible.
   -- This is outside the subtransaction that rolled back its preparation changes.
   BEGIN
    UPDATE public.work_capture c SET updated_at=clock_timestamp() WHERE c.id=selected.id;
   EXCEPTION WHEN OTHERS THEN
    -- Preserve batch isolation even if the retry rotation itself cannot be written.
    NULL;
   END;
   RETURN QUERY SELECT selected.tenant_id,selected.id,'failed'::text,'[]'::jsonb;
  END IF;
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.prepare_work_capture_purge_v1(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.prepare_work_capture_purge_v1(uuid,integer) TO sara_app;
