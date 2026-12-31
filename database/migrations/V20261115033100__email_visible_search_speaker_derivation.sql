-- 8.44 Nachtrag 04:30, solution 1. No data/backfill/caller/trigger changes.
-- Keep the current version-3 speaker/source/view hash checks. HTML is derived
-- only by the existing app normalizer and speaker-view backfill, never in SQL.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION public.email_visible_search_text(p_message public.email_message)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER
SET search_path=pg_catalog,public AS $visible$
  SELECT coalesce((
    SELECT latest.view_text FROM (
      SELECT v.view_text,v.view_hash FROM public.email_message_speaker_view v
      WHERE v.tenant_id=p_message.tenant_id AND v.user_id=p_message.user_id
        AND v.source_account_id=p_message.source_account_id AND v.email_message_id=p_message.id
        AND v.segments_version=3
        AND v.source_hash=encode(sha256(convert_to(jsonb_build_array(
          p_message.body_html,p_message.body_text,p_message.from_email_norm,p_message.from_name,p_message.from_addr,
          (p_message.sent_at AT TIME ZONE 'UTC'),(p_message.received_at AT TIME ZONE 'UTC'),
          (p_message.ingested_at AT TIME ZONE 'UTC'),p_message.in_reply_to,p_message.references,p_message.message_id_header
        )::text,'UTF8')),'hex')
      ORDER BY v.observed_at DESC,v.id DESC LIMIT 1
    ) latest WHERE latest.view_hash=encode(sha256(convert_to(latest.view_text,'UTF8')),'hex')
  ), p_message.body_text,p_message.body_clean_text,'');
$visible$;

-- SQL string bodies do not necessarily produce pg_depend edges. The source
-- call sites were also checked with git grep; the remaining references are
-- immutable migration history. RESTRICT is the final database dependency guard.
DO $dependencies$
DECLARE
  helpers oid[] := ARRAY[
    'public.email_visible_html_text(text)'::regprocedure::oid,
    'public.email_visible_decode_reference(text)'::regprocedure::oid
  ];
  dependents text;
BEGIN
  SELECT string_agg(DISTINCT pg_describe_object(d.classid,d.objid,d.objsubid), E'\n')
    INTO dependents
  FROM pg_depend d
  WHERE d.refclassid='pg_proc'::regclass AND d.refobjid=ANY(helpers)
    -- The HTML helper may itself depend on the decoder; both are removed below.
    AND NOT (d.classid='pg_proc'::regclass AND d.objid=ANY(helpers));
  IF dependents IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot remove SQL HTML helpers: dependent objects remain: %', dependents;
  END IF;
END;
$dependencies$;

DROP FUNCTION public.email_visible_html_text(text) RESTRICT;
DROP FUNCTION public.email_visible_decode_reference(text) RESTRICT;
