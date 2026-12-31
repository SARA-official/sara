-- Retain a saved System C edition only if its full input excludes the revoked refs.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION public.today_saved_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE revoked_rows text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    revoked_rows := 'SELECT n.tenant_id,n.object_type,n.object_id FROM today_new n
      WHERE n.no_ai_usage OR n.deleted_at IS NOT NULL';
  ELSE
    revoked_rows := 'SELECT n.tenant_id,n.object_type,n.object_id FROM today_new n JOIN today_old o ON o.id=n.id
      WHERE (n.no_ai_usage IS TRUE AND o.no_ai_usage IS NOT TRUE)
        OR (n.deleted_at IS NOT NULL AND o.deleted_at IS NULL)';
  END IF;
  EXECUTE 'WITH revoked AS (' || revoked_rows || $update$)
    UPDATE public.lagebild_section s SET
      payload=CASE WHEN s.section='today' AND jsonb_typeof(s.payload->'system_c_source_refs')='array'
        AND NOT EXISTS (SELECT 1 FROM revoked r WHERE r.tenant_id=s.tenant_id
          AND (s.payload->'system_c_source_refs') ? (r.object_type || ':' || r.object_id::text))
        THEN (SELECT jsonb_object_agg(meta.key,meta.value) FROM jsonb_each(s.payload) meta
          WHERE meta.key IN ('system_c','system_c_run','system_c_request','system_c_pending','system_c_source_refs'))
        ELSE NULL END,
      source_refs='{}',state='pending',error_code=NULL,
      stale_since=coalesce(s.stale_since,clock_timestamp()),dirty_version=s.dirty_version+1
    WHERE s.section IN ('start_continue','start_workforce','start_learnings','start_context','today')
      AND public.app_can_access_tenant(s.tenant_id)
      AND EXISTS (SELECT 1 FROM revoked r WHERE r.tenant_id=s.tenant_id)$update$;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION public.lagebild_source_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE revoked_rows text;
BEGIN
  IF TG_OP='INSERT' THEN
    revoked_rows := 'SELECT n.tenant_id,n.object_type,n.object_id FROM lagebild_new n
      WHERE n.no_ai_usage OR n.deleted_at IS NOT NULL';
  ELSE
    revoked_rows := 'SELECT n.tenant_id,n.object_type,n.object_id FROM lagebild_new n JOIN lagebild_old o USING(id)
      WHERE (n.no_ai_usage OR n.deleted_at IS NOT NULL)
        AND (n.no_ai_usage IS DISTINCT FROM o.no_ai_usage OR n.deleted_at IS DISTINCT FROM o.deleted_at)';
  END IF;
  EXECUTE 'WITH revoked AS (' || revoked_rows || $update$)
    UPDATE public.lagebild_section s SET
      payload=CASE WHEN s.section='today' AND jsonb_typeof(s.payload->'system_c_source_refs')='array'
        AND NOT EXISTS (SELECT 1 FROM revoked r WHERE r.tenant_id=s.tenant_id
          AND (s.payload->'system_c_source_refs') ? (r.object_type || ':' || r.object_id::text))
        THEN (SELECT jsonb_object_agg(meta.key,meta.value) FROM jsonb_each(s.payload) meta
          WHERE meta.key IN ('system_c','system_c_run','system_c_request','system_c_pending','system_c_source_refs'))
        ELSE NULL END,
      source_refs='{}',state='pending',error_code=NULL,
      stale_since=coalesce(s.stale_since,clock_timestamp()),dirty_version=s.dirty_version+1
    WHERE public.app_can_access_tenant(s.tenant_id) AND EXISTS (
      SELECT 1 FROM revoked r WHERE r.tenant_id=s.tenant_id
        AND s.source_refs @> ARRAY[r.object_type || ':' || r.object_id::text])$update$;
  RETURN NULL;
END $$;
