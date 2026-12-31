-- Candidate identities/ordering metadata only. This is a COMPLETE superset, never
-- product matches or totals. The existing actor-owned reader verifies the ORIGINAL
-- literal predicate and visibility before returning any row; batches are not caps.
-- No source data, projection, index, existing function or grant is changed.
SET LOCAL lock_timeout='2s';
SET LOCAL ROLE sara_rls_definer;
CREATE FUNCTION public.sara_email_workspace_search_key_candidates(
 p_tenant_id uuid,p_actor_user_id uuid,p_literal text,p_account_ids uuid[],p_from timestamptz,p_to_exclusive timestamptz
) RETURNS TABLE(id uuid,received_at timestamptz,ingested_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $function$
DECLARE needle text; required_keys text[];
BEGIN
 IF p_tenant_id IS NULL OR p_actor_user_id IS NULL
  OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id()
  OR p_actor_user_id IS DISTINCT FROM public.app_current_user_id()
 THEN RAISE EXCEPTION 'Workspace mail search requires the authenticated tenant and actor' USING ERRCODE='42501';END IF;
 IF p_literal IS NULL THEN RETURN;END IF;
 needle:=lower(p_literal);
 SELECT array_agg(DISTINCT gram) INTO required_keys FROM (
  SELECT substr(needle,i,3) AS gram FROM generate_series(1,length(needle)-2) i
 ) grams WHERE gram COLLATE "C" ~ '^[a-z0-9]{3}$';
 RETURN QUERY EXECUTE $query$
  WITH keyed AS MATERIALIZED (
   SELECT d.message_id FROM public.email_workspace_search_document d
    WHERE public.show_trgm(d.content) @> $6
  ), scoped AS MATERIALIZED (
   SELECT m.id,m.received_at,m.ingested_at FROM public.email_message m
    WHERE m.tenant_id=$1 AND m.user_id=$2
    AND (coalesce(cardinality($3),0)=0 OR m.source_account_id=ANY($3))
    AND ($4::timestamptz IS NULL OR m.received_at>=$4)
    AND ($5::timestamptz IS NULL OR m.received_at<$5)
  ), ready AS MATERIALIZED (
   SELECT owned.id,owned.received_at,owned.ingested_at FROM keyed CROSS JOIN LATERAL (
    SELECT m.id,m.tenant_id,m.user_id,m.source_account_id,m.received_at,m.ingested_at
    FROM public.email_message m WHERE m.id=keyed.message_id OFFSET 0
   ) owned WHERE $6::text[] IS NOT NULL
    AND owned.tenant_id=$1 AND owned.user_id=$2
    AND (coalesce(cardinality($3),0)=0 OR owned.source_account_id=ANY($3))
    AND ($4::timestamptz IS NULL OR owned.received_at>=$4)
    AND ($5::timestamptz IS NULL OR owned.received_at<$5)
   UNION ALL SELECT scoped.id,scoped.received_at,scoped.ingested_at FROM scoped WHERE $6::text[] IS NULL
  ), missing AS MATERIALIZED (
   SELECT scoped.id,scoped.received_at,scoped.ingested_at FROM scoped WHERE NOT EXISTS(
    SELECT 1 FROM public.email_workspace_search_document d WHERE d.message_id=scoped.id)
  )
  SELECT ready.id,ready.received_at,ready.ingested_at FROM ready
  UNION SELECT missing.id,missing.received_at,missing.ingested_at FROM missing
 $query$ USING p_tenant_id,p_actor_user_id,p_account_ids,p_from,p_to_exclusive,required_keys;
END $function$;
REVOKE ALL ON FUNCTION public.sara_email_workspace_search_key_candidates(uuid,uuid,text,uuid[],timestamptz,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sara_email_workspace_search_key_candidates(uuid,uuid,text,uuid[],timestamptz,timestamptz) TO sara_app;
SET LOCAL ROLE sara_migration_admin;
