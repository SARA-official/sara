-- A due capture with an external asset reference remains in Trash as a terminal,
-- user-visible retained receipt. Purge never removes an object before checking this.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.work_capture
  ADD COLUMN retained_reason text,
  ADD CONSTRAINT work_capture_retained_reason_check
    CHECK (retained_reason IS NULL OR (retained_reason = 'linked_asset_reference'
      AND deleted_at IS NOT NULL AND state = 'in_box'));

COMMENT ON COLUMN public.work_capture.retained_reason IS
  'Terminal reason a due trashed capture and its bytes remain retained because an external reference still uses an attached asset.';

DROP POLICY work_capture_due_purge_select_v1 ON public.work_capture;
CREATE POLICY work_capture_due_purge_select_v1 ON public.work_capture FOR SELECT TO sara_migration_admin
 USING (deleted_at IS NOT NULL AND state = 'in_box' AND purge_at <= clock_timestamp());
DROP POLICY work_capture_due_purge_update_v1 ON public.work_capture;
CREATE POLICY work_capture_due_purge_update_v1 ON public.work_capture FOR UPDATE TO sara_migration_admin
 USING (deleted_at IS NOT NULL AND state = 'in_box' AND purge_at <= clock_timestamp() AND retained_reason IS NULL)
 WITH CHECK (deleted_at IS NOT NULL AND state = 'in_box' AND purge_at <= clock_timestamp());
DROP POLICY work_capture_due_purge_delete_v1 ON public.work_capture;
CREATE POLICY work_capture_due_purge_delete_v1 ON public.work_capture FOR DELETE TO sara_migration_admin
 USING (deleted_at IS NOT NULL AND state = 'in_box' AND purge_at <= clock_timestamp() AND retained_reason IS NULL);

CREATE POLICY delivery_acceptance_evidence_capture_purge_select_v1
 ON public.delivery_acceptance_evidence FOR SELECT TO sara_migration_admin
 USING (EXISTS (
  SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id = a.work_capture_id
  WHERE a.tenant_id = delivery_acceptance_evidence.tenant_id
   AND a.id = delivery_acceptance_evidence.asset_id
   AND c.deleted_at IS NOT NULL AND c.state = 'in_box'
   AND c.purge_at <= clock_timestamp() AND c.retained_reason IS NULL
 ));

CREATE OR REPLACE FUNCTION public.prepare_work_capture_purge_v1(p_tenant_id uuid,p_limit integer DEFAULT 25)
RETURNS TABLE(tenant_id uuid,capture_id uuid,status text,paths jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE selected public.work_capture%ROWTYPE; object_paths jsonb;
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
 AND c.retained_reason IS NULL AND (p_tenant_id IS NULL OR c.tenant_id=p_tenant_id)
 ORDER BY c.updated_at,c.purge_at,c.id LIMIT greatest(1,least(COALESCE(p_limit,25),100))
 FOR UPDATE SKIP LOCKED LOOP
  PERFORM a.id FROM public.assets a WHERE a.work_capture_id=selected.id ORDER BY a.id FOR UPDATE;
  PERFORM v.id FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id ORDER BY v.id FOR UPDATE OF v;
  PERFORM d.id FROM public.asset_derivatives d JOIN public.asset_versions v ON v.id=d.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id ORDER BY d.id FOR UPDATE OF d;
  UPDATE public.work_capture c SET updated_at=clock_timestamp() WHERE c.id=selected.id;
  IF EXISTS (SELECT 1 FROM public.chat_message_attachments x JOIN public.asset_versions v ON v.id=x.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.chat_upload_draft x JOIN public.assets a ON a.id=x.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.chat_upload_draft x JOIN public.asset_versions v ON v.id=x.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.asset_sources x JOIN public.assets a ON a.id=x.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.notes x JOIN public.assets a ON a.id=x.current_asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.notes x JOIN public.asset_versions v ON v.id=x.current_asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.note_versions x JOIN public.asset_versions v ON v.id=x.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.delivery_acceptance_evidence e JOIN public.assets a ON a.tenant_id=e.tenant_id AND a.id=e.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.upload_resource_lifecycle l JOIN public.assets a ON a.id=l.asset_id WHERE a.work_capture_id=selected.id AND NOT l.exclusive_object)
 OR EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id JOIN public.asset_versions other ON other.storage_bucket=v.storage_bucket AND other.storage_path=v.storage_path WHERE a.work_capture_id=selected.id AND other.asset_id<>a.id) THEN
   UPDATE public.work_capture c SET retained_reason='linked_asset_reference',updated_at=clock_timestamp()
    WHERE c.id=selected.id AND c.retained_reason IS NULL;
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
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.prepare_work_capture_purge_v1(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.prepare_work_capture_purge_v1(uuid,integer) TO sara_app;

CREATE OR REPLACE FUNCTION public.finish_work_capture_purge_v1(p_tenant_id uuid,p_capture_id uuid,p_paths jsonb,p_succeeded boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE selected public.work_capture%ROWTYPE; current_paths jsonb;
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
 SELECT c.* INTO selected FROM public.work_capture c WHERE c.id=p_capture_id AND c.tenant_id=p_tenant_id
 AND c.deleted_at IS NOT NULL AND c.state='in_box' AND c.purge_at<=clock_timestamp() AND c.retained_reason IS NULL FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM a.id FROM public.assets a WHERE a.work_capture_id=selected.id ORDER BY a.id FOR UPDATE;
 PERFORM v.id FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id ORDER BY v.id FOR UPDATE OF v;
 PERFORM d.id FROM public.asset_derivatives d JOIN public.asset_versions v ON v.id=d.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id ORDER BY d.id FOR UPDATE OF d;
 IF EXISTS (SELECT 1 FROM public.delivery_acceptance_evidence e JOIN public.assets a ON a.tenant_id=e.tenant_id AND a.id=e.asset_id WHERE a.work_capture_id=selected.id) THEN
  UPDATE public.work_capture SET retained_reason='linked_asset_reference',updated_at=clock_timestamp()
   WHERE id=selected.id AND retained_reason IS NULL;
  RETURN false;
 END IF;
 SELECT (SELECT COALESCE(jsonb_agg(jsonb_build_object('bucket',q.bucket,'path',q.path) ORDER BY q.bucket,q.path),'[]'::jsonb) FROM (
 SELECT v.storage_bucket bucket,v.storage_path path FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id
 UNION
 SELECT l.storage_bucket,l.storage_path FROM public.upload_resource_lifecycle l JOIN public.assets a ON a.id=l.asset_id WHERE a.work_capture_id=selected.id
 UNION
 SELECT d.storage_bucket,d.storage_path FROM public.asset_derivatives d JOIN public.asset_versions v ON v.id=d.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id
 ) q) INTO current_paths;
 IF NOT COALESCE(p_succeeded,false) OR current_paths IS DISTINCT FROM p_paths OR EXISTS (SELECT 1 FROM public.chat_message_attachments x JOIN public.asset_versions v ON v.id=x.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.chat_upload_draft x JOIN public.assets a ON a.id=x.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.chat_upload_draft x JOIN public.asset_versions v ON v.id=x.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.asset_sources x JOIN public.assets a ON a.id=x.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.notes x JOIN public.assets a ON a.id=x.current_asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.notes x JOIN public.asset_versions v ON v.id=x.current_asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.note_versions x JOIN public.asset_versions v ON v.id=x.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id)
 OR EXISTS (SELECT 1 FROM public.upload_resource_lifecycle l JOIN public.assets a ON a.id=l.asset_id WHERE a.work_capture_id=selected.id AND NOT l.exclusive_object)
 OR EXISTS (SELECT 1 FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id JOIN public.asset_versions other ON other.storage_bucket=v.storage_bucket AND other.storage_path=v.storage_path WHERE a.work_capture_id=selected.id AND other.asset_id<>a.id) THEN
  UPDATE public.upload_resource_lifecycle l SET state='reclaim_failed',last_error_code='CAPTURE_STORAGE_REMOVE_FAILED',updated_at=clock_timestamp() FROM public.assets a WHERE a.id=l.asset_id AND a.work_capture_id=selected.id;
  UPDATE public.work_capture c SET updated_at=clock_timestamp() WHERE c.id=selected.id;
  RETURN false;
 END IF;
 INSERT INTO public.upload_limit_usage_event(tenant_id,user_id,reservation_id,event_type,bytes,objects,drafts,reason_code,resource_id)
 SELECT r.tenant_id,r.user_id,r.id,'reclaimed',COALESCE(r.observed_bytes,r.reserved_bytes),1,0,'capture_retention_storage_removed',r.asset_version_id
 FROM public.upload_limit_reservation r JOIN public.assets a ON a.id=r.asset_id WHERE a.work_capture_id=selected.id;
 UPDATE public.upload_limit_reservation r SET state='released',reserved_concurrency=0,released_at=clock_timestamp(),updated_at=clock_timestamp()
 FROM public.assets a WHERE a.id=r.asset_id AND a.work_capture_id=selected.id;
 DELETE FROM public.upload_resource_lifecycle l USING public.assets a WHERE a.id=l.asset_id AND a.work_capture_id=selected.id;
 DELETE FROM public.asset_versions v USING public.assets a WHERE a.id=v.asset_id AND a.work_capture_id=selected.id;
 DELETE FROM public.assets a WHERE a.work_capture_id=selected.id;
 DELETE FROM public.work_capture c WHERE c.id=selected.id;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.finish_work_capture_purge_v1(uuid,uuid,jsonb,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.finish_work_capture_purge_v1(uuid,uuid,jsonb,boolean) TO sara_app;
