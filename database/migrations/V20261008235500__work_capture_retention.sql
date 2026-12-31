-- REVIEWABLE retention proposal. Final migration filename/version assigned by the maintainer.
-- Owner13:02: two migration-owned worker-only prepare/finish entrypoints.
-- Dependencies: frozen media Train29 and privacy SQL3d35382c; no lane shared apply.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.guard_work_capture_asset_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE capture public.work_capture%ROWTYPE;
BEGIN
 IF TG_OP = 'UPDATE' THEN
  IF NEW.work_capture_id IS DISTINCT FROM OLD.work_capture_id
   OR NEW.work_capture_slot_id IS DISTINCT FROM OLD.work_capture_slot_id
   OR (OLD.work_capture_id IS NOT NULL AND
    (NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id)) THEN
   RAISE EXCEPTION 'Capture asset ownership and association are immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.processing_authorized_at IS DISTINCT FROM OLD.processing_authorized_at THEN
   IF NOT (NEW.processing_authorized_at IS NULL AND current_user = 'sara_migration_admin'
    AND EXISTS (SELECT 1 FROM public.work_capture c WHERE c.id = NEW.work_capture_id
     AND c.tenant_id = NEW.tenant_id AND c.owner_user_id = NEW.owner_id
     AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()))
    AND (NEW.owner_id IS DISTINCT FROM public.app_current_user_id()
     OR NEW.tenant_id IS DISTINCT FROM public.app_current_tenant_id()
     OR (NEW.processing_authorized_at IS NOT NULL AND (NEW.status = 'uploading' OR NEW.no_ai_usage))) THEN
    RAISE EXCEPTION 'Only the owner may grant or withdraw processing consent' USING ERRCODE = '23514';
   END IF;
   IF NEW.processing_authorized_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.work_capture c WHERE c.id = NEW.work_capture_id
     AND c.tenant_id = NEW.tenant_id AND c.owner_user_id = NEW.owner_id AND c.deleted_at IS NULL
   ) THEN RAISE EXCEPTION 'Trashed capture cannot authorize processing' USING ERRCODE = '23514'; END IF;
  END IF;
 ELSIF NEW.processing_authorized_at IS NOT NULL THEN
  RAISE EXCEPTION 'New capture assets must be unread' USING ERRCODE = '23514';
 END IF;
 IF TG_OP = 'INSERT' AND NEW.work_capture_id IS NOT NULL THEN
  SELECT * INTO capture FROM public.work_capture c WHERE c.id = NEW.work_capture_id
   AND c.tenant_id = NEW.tenant_id AND c.owner_user_id = NEW.owner_id
   AND c.deleted_at IS NULL AND c.state = 'in_box'
   AND c.owner_user_id = public.app_current_user_id() AND c.tenant_id = public.app_current_tenant_id()
   FOR UPDATE;
  IF NOT FOUND OR capture.source_kind <> 'media' OR capture.triage_status NOT IN ('not_requested','failed')
   OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(capture.media_manifest) m
    WHERE (m->>'slot_id')::uuid = NEW.work_capture_slot_id) THEN
   RAISE EXCEPTION 'Owner capture slot unavailable' USING ERRCODE = '23514';
  END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE POLICY work_capture_due_purge_select_v1 ON public.work_capture FOR SELECT TO sara_migration_admin
 USING (deleted_at IS NOT NULL AND state = 'in_box' AND purge_at <= clock_timestamp());
CREATE POLICY work_capture_due_purge_update_v1 ON public.work_capture FOR UPDATE TO sara_migration_admin
 USING (deleted_at IS NOT NULL AND state = 'in_box' AND purge_at <= clock_timestamp()) WITH CHECK (deleted_at IS NOT NULL AND state = 'in_box' AND purge_at <= clock_timestamp());
CREATE POLICY work_capture_due_purge_delete_v1 ON public.work_capture FOR DELETE TO sara_migration_admin
 USING (deleted_at IS NOT NULL AND state = 'in_box' AND purge_at <= clock_timestamp());
CREATE POLICY assets_due_capture_purge_update_v1 ON public.assets FOR UPDATE TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.work_capture c WHERE c.id=assets.work_capture_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp())) WITH CHECK (EXISTS (SELECT 1 FROM public.work_capture c WHERE c.id=assets.work_capture_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY assets_due_capture_purge_delete_v1 ON public.assets FOR DELETE TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.work_capture c WHERE c.id=assets.work_capture_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY asset_versions_due_capture_purge_update_v1 ON public.asset_versions FOR UPDATE TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.work_capture c JOIN public.assets a ON a.work_capture_id=c.id WHERE c.id=a.work_capture_id AND a.id=asset_versions.asset_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp())) WITH CHECK (EXISTS (SELECT 1 FROM public.work_capture c JOIN public.assets a ON a.work_capture_id=c.id WHERE c.id=a.work_capture_id AND a.id=asset_versions.asset_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY asset_versions_due_capture_purge_delete_v1 ON public.asset_versions FOR DELETE TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.work_capture c JOIN public.assets a ON a.work_capture_id=c.id WHERE c.id=a.work_capture_id AND a.id=asset_versions.asset_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY upload_resource_lifecycle_due_capture_purge_update_v1 ON public.upload_resource_lifecycle FOR UPDATE TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id WHERE a.id=upload_resource_lifecycle.asset_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp())) WITH CHECK (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id WHERE a.id=upload_resource_lifecycle.asset_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY upload_resource_lifecycle_due_capture_purge_delete_v1 ON public.upload_resource_lifecycle FOR DELETE TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id WHERE a.id=upload_resource_lifecycle.asset_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY upload_limit_reservation_due_capture_purge_update_v1 ON public.upload_limit_reservation FOR UPDATE TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id WHERE a.id=upload_limit_reservation.asset_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp())) WITH CHECK (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id WHERE a.id=upload_limit_reservation.asset_id AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY asset_derivatives_due_capture_purge_select_v1 ON public.asset_derivatives FOR SELECT TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id JOIN public.asset_versions v ON v.asset_id=a.id WHERE (v.id=asset_derivatives.asset_version_id) AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY asset_derivatives_due_capture_purge_update_v1 ON public.asset_derivatives FOR UPDATE TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id JOIN public.asset_versions v ON v.asset_id=a.id WHERE (v.id=asset_derivatives.asset_version_id) AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY chat_message_attachments_due_capture_purge_select_v1 ON public.chat_message_attachments FOR SELECT TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id JOIN public.asset_versions v ON v.asset_id=a.id WHERE (v.id=chat_message_attachments.asset_version_id) AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY asset_sources_due_capture_purge_select_v1 ON public.asset_sources FOR SELECT TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id WHERE (a.id=asset_sources.asset_id) AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY notes_due_capture_purge_select_v1 ON public.notes FOR SELECT TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id WHERE (a.id=notes.current_asset_id OR EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.asset_id=a.id AND v.id=notes.current_asset_version_id)) AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY note_versions_due_capture_purge_select_v1 ON public.note_versions FOR SELECT TO sara_migration_admin USING (EXISTS (SELECT 1 FROM public.assets a JOIN public.work_capture c ON c.id=a.work_capture_id JOIN public.asset_versions v ON v.asset_id=a.id WHERE (v.id=note_versions.asset_version_id) AND c.deleted_at IS NOT NULL AND c.state = 'in_box' AND c.purge_at <= clock_timestamp()));
CREATE POLICY upload_limit_usage_event_due_capture_purge_insert_v1 ON public.upload_limit_usage_event
 FOR INSERT TO sara_migration_admin WITH CHECK (EXISTS (
 SELECT 1 FROM public.upload_limit_reservation r JOIN public.assets a ON a.id=r.asset_id
 JOIN public.work_capture c ON c.id=a.work_capture_id
 WHERE r.id=upload_limit_usage_event.reservation_id AND c.deleted_at IS NOT NULL
 AND c.state='in_box' AND c.purge_at<=clock_timestamp()));

CREATE FUNCTION public.prepare_work_capture_purge_v1(p_tenant_id uuid,p_limit integer DEFAULT 25)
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
 AND (p_tenant_id IS NULL OR c.tenant_id=p_tenant_id)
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
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.prepare_work_capture_purge_v1(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.prepare_work_capture_purge_v1(uuid,integer) TO sara_app;

CREATE FUNCTION public.finish_work_capture_purge_v1(p_tenant_id uuid,p_capture_id uuid,p_paths jsonb,p_succeeded boolean)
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
 AND c.deleted_at IS NOT NULL AND c.state='in_box' AND c.purge_at<=clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM a.id FROM public.assets a WHERE a.work_capture_id=selected.id ORDER BY a.id FOR UPDATE;
 PERFORM v.id FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id ORDER BY v.id FOR UPDATE OF v;
  PERFORM d.id FROM public.asset_derivatives d JOIN public.asset_versions v ON v.id=d.asset_version_id JOIN public.assets a ON a.id=v.asset_id WHERE a.work_capture_id=selected.id ORDER BY d.id FOR UPDATE OF d;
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

-- Owner13:26 Option1: expiry releases only the quota attempt. Capture bytes and all asset,
-- version and lifecycle paths remain until the parent's own due trash boundary.
CREATE POLICY upload_limit_reservation_capture_attempt_expiry_update_v1
 ON public.upload_limit_reservation FOR UPDATE TO sara_migration_admin
 USING (work_capture_owner_id IS NOT NULL AND state='reserved' AND expires_at<=clock_timestamp())
 WITH CHECK (work_capture_owner_id IS NOT NULL AND state='expired' AND reserved_concurrency=0
  AND released_at IS NOT NULL AND expires_at<=clock_timestamp());
CREATE POLICY upload_limit_usage_event_capture_attempt_expiry_insert_v1
 ON public.upload_limit_usage_event FOR INSERT TO sara_migration_admin
 WITH CHECK (event_type='expired' AND reason_code='capture_quota_attempt_expired'
  AND EXISTS (SELECT 1 FROM public.upload_limit_reservation r
   WHERE r.id=upload_limit_usage_event.reservation_id AND r.tenant_id=upload_limit_usage_event.tenant_id
    AND r.work_capture_owner_id IS NOT NULL AND r.state='expired' AND r.released_at IS NOT NULL));
CREATE FUNCTION public.expire_work_capture_upload_attempts_v1(p_tenant_id uuid,p_limit integer DEFAULT 25)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE reservation public.upload_limit_reservation%ROWTYPE; expired_count integer:=0;
BEGIN
 IF public.app_current_user_id() IS NOT NULL OR (
  (public.app_current_tenant_role()='worker' AND NOT public.app_is_platform_admin()
   AND p_tenant_id IS NOT NULL AND public.app_current_tenant_id()=p_tenant_id)
  OR (public.app_current_tenant_role()='platform_worker' AND public.app_is_platform_admin()
   AND public.app_current_tenant_id() IS NULL)) IS NOT TRUE THEN
  RAISE EXCEPTION 'Capture attempt expiry requires canonical worker context' USING ERRCODE='42501';
 END IF;
 IF p_tenant_id IS NOT NULL AND public.app_can_access_tenant(p_tenant_id) IS NOT TRUE THEN
  RAISE EXCEPTION 'Capture attempt expiry tenant denied' USING ERRCODE='42501';
 END IF;
 FOR reservation IN SELECT r.* FROM public.upload_limit_reservation r
  WHERE r.work_capture_owner_id IS NOT NULL AND r.state='reserved' AND r.expires_at<=clock_timestamp()
   AND (p_tenant_id IS NULL OR r.tenant_id=p_tenant_id) AND public.app_can_access_tenant(r.tenant_id)
  ORDER BY r.updated_at,r.id LIMIT greatest(1,least(coalesce(p_limit,25),100))
  FOR UPDATE SKIP LOCKED
 LOOP
  UPDATE public.upload_limit_reservation SET state='expired',reserved_concurrency=0,
   released_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=reservation.id;
  INSERT INTO public.upload_limit_usage_event(tenant_id,user_id,reservation_id,event_type,
   bytes,objects,drafts,reason_code,resource_id)
   VALUES(reservation.tenant_id,reservation.user_id,reservation.id,'expired',reservation.reserved_bytes,
    reservation.reserved_objects,reservation.reserved_drafts,'capture_quota_attempt_expired',reservation.asset_version_id);
  expired_count:=expired_count+1;
 END LOOP;
 RETURN expired_count;
END $$;
REVOKE ALL ON FUNCTION public.expire_work_capture_upload_attempts_v1(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.expire_work_capture_upload_attempts_v1(uuid,integer) TO sara_app;
