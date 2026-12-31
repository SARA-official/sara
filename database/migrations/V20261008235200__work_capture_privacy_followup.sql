-- PROVISIONAL input filename; final filename/version assigned by the maintainer.
-- Follow-up to frozen applied V20261008235000; never modifies applied migration bytes.
SET LOCAL lock_timeout = '2s';
-- Existing derivation helper remains trigger-only and retains its migration-role owner.
CREATE OR REPLACE FUNCTION public.derive_asset_capture_owner_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE parent_id uuid; capture_owner uuid; row_data jsonb := to_jsonb(NEW);
BEGIN
 IF TG_ARGV[0] = 'usage_event' THEN
  SELECT r.work_capture_owner_id INTO capture_owner
   FROM public.upload_limit_reservation r WHERE r.id = NEW.reservation_id;
  NEW.work_capture_owner_id := capture_owner;
  RETURN NEW;
 END IF;
 IF TG_ARGV[0] = 'reservation' THEN
  -- The validated canonical reserve call sets privacy before an asset exists. Once private,
  -- releasing/rebinding a reservation can never turn it back into ordinary accounting.
  capture_owner := NEW.work_capture_owner_id;
  IF TG_OP = 'UPDATE' AND OLD.work_capture_owner_id IS NOT NULL THEN
   capture_owner := OLD.work_capture_owner_id;
  END IF;
  parent_id := NEW.asset_id;
  IF parent_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.assets a WHERE a.id = parent_id) THEN
   SELECT COALESCE(CASE WHEN a.work_capture_id IS NOT NULL THEN a.owner_id END, capture_owner)
    INTO capture_owner FROM public.assets a WHERE a.id = parent_id;
  END IF;
  IF capture_owner IS NOT NULL AND
   (NEW.user_id IS DISTINCT FROM capture_owner OR
    (TG_OP = 'INSERT' AND (capture_owner IS DISTINCT FROM public.app_current_user_id()
     OR NEW.tenant_id IS DISTINCT FROM public.app_current_tenant_id()))) THEN
   RAISE EXCEPTION 'Private reservation requires its authenticated owner' USING ERRCODE = '23514';
  END IF;
  NEW.work_capture_owner_id := capture_owner;
  RETURN NEW;
 END IF;
 NEW.work_capture_owner_id := NULL;
 IF TG_ARGV[0] = 'object' AND row_data->>'object_type' <> 'asset' THEN RETURN NEW; END IF;
 IF TG_ARGV[0] = 'chat' AND row_data->>'type' <> 'asset' THEN RETURN NEW; END IF;
 parent_id := (row_data->>TG_ARGV[1])::uuid;
 IF TG_ARGV[0] IN ('version','chat') THEN
  SELECT CASE WHEN a.work_capture_id IS NOT NULL THEN a.owner_id END INTO capture_owner
   FROM public.asset_versions v JOIN public.assets a ON a.id = v.asset_id
   WHERE v.id = parent_id;
 ELSE
  SELECT CASE WHEN a.work_capture_id IS NOT NULL THEN a.owner_id END INTO capture_owner
   FROM public.assets a WHERE a.id = parent_id;
 END IF;
 -- A genuinely absent parent (legacy object_ref) keeps NULL; invisible existing
 -- parents are still found by the operator-owned definer and retain their marker.
 NEW.work_capture_owner_id := capture_owner;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.derive_asset_capture_owner_v1() FROM PUBLIC;

ALTER TABLE public.upload_limit_reservation ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1
 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id, user_id ON public.upload_limit_reservation
 FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('reservation','asset_id');
CREATE POLICY upload_limit_reservation_work_capture_private_v1 ON public.upload_limit_reservation
 AS RESTRICTIVE FOR ALL TO sara_app
 USING (work_capture_owner_id IS NULL OR work_capture_owner_id = public.app_current_user_id())
 WITH CHECK (work_capture_owner_id IS NULL OR work_capture_owner_id = public.app_current_user_id());
ALTER TABLE public.upload_resource_lifecycle ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1
 BEFORE INSERT OR UPDATE OF asset_id, work_capture_owner_id, user_id ON public.upload_resource_lifecycle
 FOR EACH ROW EXECUTE FUNCTION public.derive_asset_capture_owner_v1('asset','asset_id');
CREATE POLICY upload_resource_lifecycle_work_capture_private_v1 ON public.upload_resource_lifecycle
 AS RESTRICTIVE FOR ALL TO sara_app
 USING (work_capture_owner_id IS NULL OR work_capture_owner_id = public.app_current_user_id())
 WITH CHECK (work_capture_owner_id IS NULL OR work_capture_owner_id = public.app_current_user_id());
-- Owner 12:50Z authorizes migration-role SELECT for marker derivation and numeric quota totals.
CREATE POLICY upload_limit_reservation_capture_marker_derivation_v1 ON public.upload_limit_reservation
 AS PERMISSIVE FOR SELECT TO sara_migration_admin USING (true);
ALTER TABLE public.upload_limit_usage_event ADD COLUMN work_capture_owner_id uuid;
CREATE TRIGGER derive_asset_capture_owner_v1 BEFORE INSERT OR UPDATE OF reservation_id, work_capture_owner_id
 ON public.upload_limit_usage_event FOR EACH ROW
 EXECUTE FUNCTION public.derive_asset_capture_owner_v1('usage_event','reservation_id');
CREATE POLICY upload_limit_usage_event_work_capture_private_v1 ON public.upload_limit_usage_event
 AS RESTRICTIVE FOR ALL TO sara_app
 USING (work_capture_owner_id IS NULL OR work_capture_owner_id = public.app_current_user_id())
 WITH CHECK (work_capture_owner_id IS NULL OR work_capture_owner_id = public.app_current_user_id());

-- Owner / the maintainer 12:38Z: transient capture-linked historical marker repair only.
-- New payload is unchanged; no permanent role visibility or event mutation exception remains.
CREATE POLICY capture_marker_backfill_select ON public.upload_limit_reservation
 FOR SELECT TO sara_migration_admin USING (EXISTS (
 SELECT 1 FROM public.assets a WHERE a.id=asset_id AND a.work_capture_id IS NOT NULL));
CREATE POLICY capture_marker_backfill_update ON public.upload_limit_reservation
 FOR UPDATE TO sara_migration_admin USING (EXISTS (
 SELECT 1 FROM public.assets a WHERE a.id=asset_id AND a.work_capture_id IS NOT NULL));
CREATE POLICY capture_marker_backfill_select ON public.upload_resource_lifecycle
 FOR SELECT TO sara_migration_admin USING (EXISTS (
 SELECT 1 FROM public.assets a WHERE a.id=asset_id AND a.work_capture_id IS NOT NULL));
CREATE POLICY capture_marker_backfill_update ON public.upload_resource_lifecycle
 FOR UPDATE TO sara_migration_admin USING (EXISTS (
 SELECT 1 FROM public.assets a WHERE a.id=asset_id AND a.work_capture_id IS NOT NULL));
UPDATE public.upload_limit_reservation SET work_capture_owner_id=NULL
 WHERE work_capture_owner_id IS NULL AND EXISTS (
 SELECT 1 FROM public.assets a WHERE a.id=asset_id AND a.work_capture_id IS NOT NULL);
UPDATE public.upload_resource_lifecycle SET work_capture_owner_id=NULL
 WHERE work_capture_owner_id IS NULL AND EXISTS (
 SELECT 1 FROM public.assets a WHERE a.id=asset_id AND a.work_capture_id IS NOT NULL);
-- Event SELECT/UPDATE temporarily scoped to a marked reservation. Migration role ONLY.
CREATE POLICY capture_marker_backfill_select ON public.upload_limit_usage_event
 FOR SELECT TO sara_migration_admin USING (EXISTS (
 SELECT 1 FROM public.upload_limit_reservation r WHERE r.id=reservation_id AND r.work_capture_owner_id IS NOT NULL));
CREATE POLICY capture_marker_backfill_update ON public.upload_limit_usage_event
 FOR UPDATE TO sara_migration_admin USING (EXISTS (
 SELECT 1 FROM public.upload_limit_reservation r WHERE r.id=reservation_id AND r.work_capture_owner_id IS NOT NULL));
-- Event parent visibility for this scoped backfill is needed outside trigger too:
CREATE POLICY capture_marker_backfill_event_parent ON public.upload_limit_reservation
 FOR SELECT TO sara_migration_admin USING (work_capture_owner_id IS NOT NULL);
CREATE OR REPLACE FUNCTION public.reject_upload_limit_usage_event_mutation() RETURNS trigger
 LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
 IF current_user='sara_migration_admin' AND TG_OP='UPDATE'
  AND OLD.work_capture_owner_id IS NULL AND NEW.work_capture_owner_id IS NOT NULL
  AND (to_jsonb(NEW)-'work_capture_owner_id') = (to_jsonb(OLD)-'work_capture_owner_id') THEN
  RETURN NEW;
 END IF;
 RAISE EXCEPTION 'upload limit usage events are append-only' USING ERRCODE='55000';
END $$;
UPDATE public.upload_limit_usage_event SET work_capture_owner_id=NULL
 WHERE work_capture_owner_id IS NULL AND EXISTS (
 SELECT 1 FROM public.upload_limit_reservation r WHERE r.id=reservation_id AND r.work_capture_owner_id IS NOT NULL);
-- Restore original immutable function in the same transaction; no permanent exception.
CREATE OR REPLACE FUNCTION public.reject_upload_limit_usage_event_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'upload limit usage events are append-only' USING ERRCODE = '55000';
END;
$$;


ALTER FUNCTION public.reject_upload_limit_usage_event_mutation() RESET ALL;
DROP POLICY capture_marker_backfill_select ON public.upload_limit_usage_event;
DROP POLICY capture_marker_backfill_update ON public.upload_limit_usage_event;
DROP POLICY capture_marker_backfill_event_parent ON public.upload_limit_reservation;
DROP POLICY capture_marker_backfill_select ON public.upload_resource_lifecycle;
DROP POLICY capture_marker_backfill_update ON public.upload_resource_lifecycle;
DROP POLICY capture_marker_backfill_select ON public.upload_limit_reservation;
DROP POLICY capture_marker_backfill_update ON public.upload_limit_reservation;


-- Owner / the maintainer 12:50Z replaces the earlier GUC/narrowing proposal.
-- Existing train29 assets/versions SELECT policies remain unchanged.
-- All six actual read tables permit SELECT to sara_migration_admin only; no app row access added.
CREATE POLICY upload_limit_usage_event_internal_quota_aggregate_v1 ON public.upload_limit_usage_event
 AS PERMISSIVE FOR SELECT TO sara_migration_admin
 USING (true);
CREATE POLICY upload_resource_lifecycle_internal_quota_aggregate_v1 ON public.upload_resource_lifecycle
 AS PERMISSIVE FOR SELECT TO sara_migration_admin
 USING (true);
CREATE POLICY chat_upload_draft_internal_quota_aggregate_v1 ON public.chat_upload_draft
 AS PERMISSIVE FOR SELECT TO sara_migration_admin
 USING (true);
CREATE FUNCTION public.sara_upload_quota_totals_v1(p_tenant_id uuid)
RETURNS TABLE (
 stored_bytes bigint, stored_objects bigint, logical_bytes bigint, object_count bigint,
 reserved_bytes bigint, reserved_objects bigint, reserved_draft_bytes bigint, reserved_drafts bigint,
 concurrent_requests bigint, active_draft_bytes bigint, active_draft_count bigint,
 ingress_24h bigint, reclaim_pending bigint, reclaim_failed bigint
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
 IF public.app_can_access_tenant(p_tenant_id) IS NOT TRUE THEN RETURN; END IF;
 RETURN QUERY
 WITH versions AS MATERIALIZED (
  SELECT v.id, v.size_bytes FROM public.asset_versions v
  JOIN public.assets a ON a.id = v.asset_id
  WHERE a.tenant_id = p_tenant_id AND a.deleted_at IS NULL AND v.deleted_at IS NULL
   AND v.status NOT IN ('failed','deleted')
 ), reserved AS MATERIALIZED (
  SELECT r.asset_version_id, r.reserved_bytes, r.reserved_objects, r.reserved_drafts, r.reserved_concurrency
  FROM public.upload_limit_reservation r WHERE r.tenant_id = p_tenant_id
   AND r.state = 'reserved' AND r.expires_at > now()
 ), drafts AS MATERIALIZED (
  SELECT d.size_bytes FROM public.chat_upload_draft d WHERE d.tenant_id = p_tenant_id
   AND d.consumed_at IS NULL AND d.expires_at > now()
   AND d.status IN ('ready','preparing','blocked','unsupported','failed')
 )
 SELECT
  (SELECT COALESCE(sum(v.size_bytes),0)::bigint FROM versions v
   WHERE NOT EXISTS (SELECT 1 FROM reserved r WHERE r.asset_version_id=v.id)),
  (SELECT count(*) FROM versions v
   WHERE NOT EXISTS (SELECT 1 FROM reserved r WHERE r.asset_version_id=v.id)),
  (SELECT COALESCE(sum(v.size_bytes),0)::bigint FROM versions v),
  (SELECT count(*) FROM versions),
  (SELECT COALESCE(sum(r.reserved_bytes),0)::bigint FROM reserved r),
  (SELECT COALESCE(sum(r.reserved_objects),0)::bigint FROM reserved r),
  (SELECT COALESCE(sum(r.reserved_bytes) FILTER (WHERE r.reserved_drafts>0),0)::bigint FROM reserved r),
  (SELECT COALESCE(sum(r.reserved_drafts),0)::bigint FROM reserved r),
  (SELECT COALESCE(sum(r.reserved_concurrency),0)::bigint FROM reserved r),
  (SELECT COALESCE(sum(d.size_bytes),0)::bigint FROM drafts d),
  (SELECT count(*) FROM drafts),
  (SELECT COALESCE(sum(e.bytes),0)::bigint FROM public.upload_limit_usage_event e
   WHERE e.tenant_id=p_tenant_id AND e.event_type='settled' AND e.created_at>=now()-interval '24 hours'),
  (SELECT count(*) FROM public.upload_resource_lifecycle l
   WHERE l.tenant_id=p_tenant_id AND l.state='reclaim_pending'),
  (SELECT count(*) FROM public.upload_resource_lifecycle l
   WHERE l.tenant_id=p_tenant_id AND l.state='reclaim_failed');
END $$;
REVOKE ALL ON FUNCTION public.sara_upload_quota_totals_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sara_upload_quota_totals_v1(uuid) TO sara_app;
