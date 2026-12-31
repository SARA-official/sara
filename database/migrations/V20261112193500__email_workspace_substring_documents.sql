-- Complete normalized substring projection. Missing rows use the original scoped predicate.
-- GIN is built on this new empty table before capture/backfill: no source-table scan or lock.
-- Populate separately in bounded owner-approved batches; missing rows keep the complete fallback.
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='60s';
DO $check$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_extension WHERE extname='pg_trgm' AND extnamespace='public'::regnamespace)
 THEN RAISE EXCEPTION 'Install pg_trgm in public as database owner before this migration';END IF;
END $check$;
CREATE TABLE public.email_workspace_search_document (
 message_id uuid PRIMARY KEY REFERENCES public.email_message(id) ON DELETE CASCADE,
 content text NOT NULL
);
ALTER TABLE public.email_workspace_search_document OWNER TO sara_migration_admin;
ALTER TABLE public.email_workspace_search_document ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_workspace_search_document FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_indirect_tenant_isolation ON public.email_workspace_search_document TO sara_app
 USING(EXISTS(SELECT 1 FROM public.email_message m WHERE m.id=email_workspace_search_document.message_id AND public.app_can_access_tenant(m.tenant_id)))
 WITH CHECK(EXISTS(SELECT 1 FROM public.email_message m WHERE m.id=email_workspace_search_document.message_id AND public.app_can_access_tenant(m.tenant_id)));
REVOKE ALL ON public.email_workspace_search_document FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE ON public.email_workspace_search_document TO sara_app;
GRANT SELECT ON public.email_workspace_search_document TO sara_rls_definer;
CREATE INDEX idx_email_workspace_search_keys_gin
 ON public.email_workspace_search_document USING gin(public.show_trgm(content));
-- Do not re-tokenize all large bodies during ANALYZE. Candidate-first lookups
-- use the measured default array selectivity; real result counts remain exact.
ALTER INDEX public.idx_email_workspace_search_keys_gin ALTER COLUMN 1 SET STATISTICS 0;
CREATE FUNCTION public.refresh_email_workspace_search_document(p_id uuid,p_subject text,p_snippet text,p_from_name text,p_from_email text,p_from_addr text,p_clean text,p_text text,p_html text) RETURNS void
LANGUAGE sql SET search_path=pg_catalog,public AS $function$
 INSERT INTO public.email_workspace_search_document(message_id,content)
 VALUES(p_id,lower(coalesce(p_subject,''))||E'\n'||lower(coalesce(p_snippet,''))||E'\n'||
  lower(coalesce(p_from_name,''))||E'\n'||lower(coalesce(p_from_email,''))||E'\n'||
  lower(coalesce(p_from_addr,''))||E'\n'||lower(coalesce(p_clean,''))||E'\n'||
  lower(coalesce(p_text,''))||E'\n'||lower(coalesce(p_html,'')))
 ON CONFLICT(message_id) DO UPDATE SET content=EXCLUDED.content;
$function$;
ALTER FUNCTION public.refresh_email_workspace_search_document(uuid,text,text,text,text,text,text,text,text) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.refresh_email_workspace_search_document(uuid,text,text,text,text,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.refresh_email_workspace_search_document(uuid,text,text,text,text,text,text,text,text) TO sara_app;
CREATE FUNCTION public.capture_email_workspace_search_document() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $function$
BEGIN
 IF TG_OP='UPDATE' AND ROW(OLD.subject,OLD.snippet,OLD.from_name,OLD.from_email_norm,OLD.from_addr,
  OLD.body_clean_text,OLD.body_text,OLD.body_html) IS NOT DISTINCT FROM
  ROW(NEW.subject,NEW.snippet,NEW.from_name,NEW.from_email_norm,NEW.from_addr,
  NEW.body_clean_text,NEW.body_text,NEW.body_html) THEN RETURN NEW;END IF;
 PERFORM public.refresh_email_workspace_search_document(NEW.id,NEW.subject,NEW.snippet,NEW.from_name,NEW.from_email_norm,NEW.from_addr::text,NEW.body_clean_text,NEW.body_text,NEW.body_html);
 RETURN NEW;
END $function$;
ALTER FUNCTION public.capture_email_workspace_search_document() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.capture_email_workspace_search_document() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.capture_email_workspace_search_document() TO sara_app;
CREATE TRIGGER email_workspace_search_document_capture
 AFTER INSERT OR UPDATE OF subject,snippet,from_name,from_email_norm,from_addr,body_clean_text,body_text,body_html
 ON public.email_message FOR EACH ROW EXECUTE FUNCTION public.capture_email_workspace_search_document();

SET LOCAL ROLE sara_rls_definer;
CREATE FUNCTION public.sara_email_workspace_search_candidates(
 p_tenant_id uuid,p_actor_user_id uuid,p_literal text,p_account_ids uuid[],p_from timestamptz,p_to_exclusive timestamptz
) RETURNS TABLE(id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $function$
DECLARE needle text; required_keys text[];
BEGIN
 IF p_tenant_id IS NULL OR p_actor_user_id IS NULL
  OR p_tenant_id IS DISTINCT FROM public.app_current_tenant_id()
  OR p_actor_user_id IS DISTINCT FROM public.app_current_user_id()
 THEN RAISE EXCEPTION 'Workspace mail search requires the authenticated tenant and actor' USING ERRCODE='42501';END IF;
 IF p_literal IS NULL THEN RETURN;END IF;
 needle:=lower(p_literal);
 -- Only internal ASCII alphanumeric trigrams are necessary native show_trgm keys.
 -- Unicode/punctuation without such keys still takes the complete scoped scan.
 SELECT array_agg(DISTINCT gram) INTO required_keys FROM (
  SELECT substr(needle,i,3) AS gram FROM generate_series(1,length(needle)-2) i
 ) grams WHERE gram COLLATE "C" ~ '^[a-z0-9]{3}$';
 RETURN QUERY EXECUTE $query$
  WITH keyed AS MATERIALIZED (
   SELECT d.message_id FROM public.email_workspace_search_document d
    WHERE public.show_trgm(d.content) @> $8
  ), scoped AS MATERIALIZED (
   SELECT m.id FROM public.email_message m WHERE m.tenant_id=$1 AND m.user_id=$2
    AND (coalesce(cardinality($4),0)=0 OR m.source_account_id=ANY($4))
    AND ($5::timestamptz IS NULL OR m.received_at>=$5)
    AND ($6::timestamptz IS NULL OR m.received_at<$6)
  ), ready AS MATERIALIZED (
   SELECT owned.id FROM keyed CROSS JOIN LATERAL (
    SELECT m.id,m.tenant_id,m.user_id,m.source_account_id,m.received_at
    FROM public.email_message m WHERE m.id=keyed.message_id OFFSET 0
   ) owned WHERE $8::text[] IS NOT NULL
    AND owned.tenant_id=$1 AND owned.user_id=$2
    AND (coalesce(cardinality($4),0)=0 OR owned.source_account_id=ANY($4))
    AND ($5::timestamptz IS NULL OR owned.received_at>=$5)
    AND ($6::timestamptz IS NULL OR owned.received_at<$6)
   UNION ALL SELECT scoped.id FROM scoped WHERE $8::text[] IS NULL
  ), literal_matches AS MATERIALIZED (
   SELECT ready.id FROM ready CROSS JOIN LATERAL (
    SELECT d.content FROM public.email_workspace_search_document d WHERE d.message_id=ready.id OFFSET 0
   ) document WHERE strpos(document.content,$7)>0
  ), missing AS MATERIALIZED (
   SELECT scoped.id FROM scoped WHERE NOT EXISTS(
    SELECT 1 FROM public.email_workspace_search_document d WHERE d.message_id=scoped.id)
  ), candidates AS MATERIALIZED (
   SELECT id FROM literal_matches UNION SELECT id FROM missing
  )
  SELECT m.id FROM candidates c CROSS JOIN LATERAL (
   SELECT source.id,source.subject,source.snippet,source.from_name,source.from_email_norm,
    source.from_addr,source.body_clean_text,source.body_text,source.body_html
   FROM public.email_message source WHERE source.id=c.id OFFSET 0
  ) m WHERE m.subject ILIKE $3 OR m.snippet ILIKE $3 OR m.from_name ILIKE $3
   OR m.from_email_norm ILIKE $3 OR m.from_addr::text ILIKE $3 OR m.body_clean_text ILIKE $3
   OR m.body_text ILIKE $3 OR m.body_html ILIKE $3
 $query$ USING p_tenant_id,p_actor_user_id,
  '%'||replace(replace(replace(p_literal,E'\\',E'\\\\'),'%',E'\\%'),'_',E'\\_')||'%',
  p_account_ids,p_from,p_to_exclusive,needle,required_keys;
END $function$;
REVOKE ALL ON FUNCTION public.sara_email_workspace_search_candidates(uuid,uuid,text,uuid[],timestamptz,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.sara_email_workspace_search_candidates(uuid,uuid,text,uuid[],timestamptz,timestamptz) TO sara_app;
SET LOCAL ROLE sara_migration_admin;
