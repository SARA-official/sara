-- Retain the byte-identical speaker identity when HTML moves out of the row.
-- No source backfill, HTML offload, search refresh, or permission expansion runs here.
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='60s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

-- Nullable with no default: adding the column does not rewrite existing messages.
ALTER TABLE public.email_message ADD COLUMN speaker_source_hash text;

-- Same invoker authority as the existing message/vector/document triggers.
CREATE FUNCTION public.email_message_set_speaker_source_hash_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public,pg_temp AS $source$
BEGIN
  IF TG_OP='UPDATE' AND current_setting('sara.body_html_offload',true)='on' THEN
    NEW.speaker_source_hash := COALESCE(OLD.speaker_source_hash,encode(sha256(convert_to(jsonb_build_array(
      OLD.body_html,OLD.body_text,OLD.from_email_norm,OLD.from_name,OLD.from_addr,
      (OLD.sent_at AT TIME ZONE 'UTC'),(OLD.received_at AT TIME ZONE 'UTC'),
      (OLD.ingested_at AT TIME ZONE 'UTC'),OLD.in_reply_to,OLD.references,OLD.message_id_header
    )::text,'UTF8')),'hex'));
  ELSE
    NEW.speaker_source_hash := encode(sha256(convert_to(jsonb_build_array(
      NEW.body_html,NEW.body_text,NEW.from_email_norm,NEW.from_name,NEW.from_addr,
      (NEW.sent_at AT TIME ZONE 'UTC'),(NEW.received_at AT TIME ZONE 'UTC'),
      (NEW.ingested_at AT TIME ZONE 'UTC'),NEW.in_reply_to,NEW.references,NEW.message_id_header
    )::text,'UTF8')),'hex');
  END IF;
  RETURN NEW;
END;
$source$;
ALTER FUNCTION public.email_message_set_speaker_source_hash_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_set_speaker_source_hash_v1()
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.email_message_set_speaker_source_hash_v1() TO sara_app;

-- PostgreSQL runs same-kind triggers alphabetically; identity must precede the vector.
CREATE TRIGGER email_message_a_speaker_source_hash_v1
BEFORE INSERT OR UPDATE OF body_html,body_text,from_email_norm,from_name,from_addr,
  sent_at,received_at,ingested_at,in_reply_to,"references",message_id_header
ON public.email_message FOR EACH ROW
EXECUTE FUNCTION public.email_message_set_speaker_source_hash_v1();

CREATE OR REPLACE FUNCTION public.email_message_set_search_vector()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_view_text text;
  v_attachment_filenames text;
  v_attachment_filename_words text;
BEGIN
  IF TG_OP='UPDATE' AND current_setting('sara.body_html_offload',true)='on' THEN
    NEW.search_vector := OLD.search_vector;
    RETURN NEW;
  END IF;

  -- Exactly the canonical source identity used by EmailMessageSpeakerViewService. Never use
  -- a generation for another mailbox owner, account, raw source, parser version or view hash.
  IF has_table_privilege(current_user,'public.email_message_speaker_view','SELECT') THEN
  SELECT latest.view_text INTO v_view_text FROM (
  SELECT view.view_text,view.view_hash
  FROM public.email_message_speaker_view AS view
  WHERE view.tenant_id=NEW.tenant_id AND view.email_message_id=NEW.id
    AND view.user_id=NEW.user_id AND view.source_account_id=NEW.source_account_id
    AND view.segments_version=3
    AND view.source_hash=COALESCE(NEW.speaker_source_hash,encode(sha256(convert_to(jsonb_build_array(
      NEW.body_html,NEW.body_text,NEW.from_email_norm,NEW.from_name,NEW.from_addr,
      (NEW.sent_at AT TIME ZONE 'UTC'),(NEW.received_at AT TIME ZONE 'UTC'),
      (NEW.ingested_at AT TIME ZONE 'UTC'),NEW.in_reply_to,NEW.references,NEW.message_id_header
    )::text,'UTF8')),'hex'))
  ORDER BY view.observed_at DESC,view.id DESC LIMIT 1
  ) AS latest
  WHERE latest.view_hash=encode(sha256(convert_to(latest.view_text,'UTF8')),'hex');
  END IF;

  SELECT
    string_agg(ea.filename, ' ' ORDER BY ea.id),
    string_agg(
      regexp_replace(
        regexp_replace(
          ea.filename,
          '([[:lower:][:digit:]])([[:upper:]])',
          E'\\1 \\2',
          'g'
        ),
        '[_./-]+',
        ' ',
        'g'
      ),
      ' ' ORDER BY ea.id
    )
    INTO v_attachment_filenames, v_attachment_filename_words
  FROM public.email_attachment AS ea
  WHERE ea.tenant_id = NEW.tenant_id
    AND ea.user_id = NEW.user_id
    AND ea.email_message_id = NEW.id
    AND ea.source_provider = NEW.source_provider
    AND ea.source_account_id = NEW.source_account_id
    AND ea.deleted_at IS NULL
    AND ea.is_inline = FALSE
    AND (ea.disposition IS NULL OR ea.disposition <> 'inline')
    AND ea.filename IS NOT NULL
    AND btrim(ea.filename) <> ''
    AND NOT EXISTS (
      SELECT 1
      FROM public.object_ref AS attachment_ref
      WHERE attachment_ref.tenant_id = ea.tenant_id
        AND attachment_ref.object_type = 'email_attachment'
        AND attachment_ref.object_id = ea.id
        AND (attachment_ref.no_ai_usage = TRUE OR attachment_ref.deleted_at IS NOT NULL)
    );

  NEW.search_vector :=
      setweight(to_tsvector('simple', unaccent(COALESCE(NEW.subject, ''))), 'A')
    || setweight(to_tsvector('simple', unaccent(COALESCE(NEW.snippet, ''))), 'B')
    || setweight(to_tsvector('simple', unaccent(COALESCE(v_view_text, NEW.body_text, ''))), 'C')
    || setweight(to_tsvector('simple', unaccent(COALESCE(NEW.from_addr::text, ''))), 'A')
    || setweight(to_tsvector('simple', unaccent(COALESCE(v_attachment_filenames, ''))), 'D')
    || setweight(to_tsvector('simple', unaccent(COALESCE(v_attachment_filename_words, ''))), 'D');
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.email_visible_search_text(p_message public.email_message)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER
SET search_path=pg_catalog,public AS $visible$
  SELECT coalesce((
    SELECT latest.view_text FROM (
      SELECT v.view_text,v.view_hash FROM public.email_message_speaker_view v
      WHERE v.tenant_id=p_message.tenant_id AND v.user_id=p_message.user_id
        AND v.source_account_id=p_message.source_account_id AND v.email_message_id=p_message.id
        AND v.segments_version=3
        AND v.source_hash=COALESCE(p_message.speaker_source_hash,encode(sha256(convert_to(jsonb_build_array(
          p_message.body_html,p_message.body_text,p_message.from_email_norm,p_message.from_name,p_message.from_addr,
          (p_message.sent_at AT TIME ZONE 'UTC'),(p_message.received_at AT TIME ZONE 'UTC'),
          (p_message.ingested_at AT TIME ZONE 'UTC'),p_message.in_reply_to,p_message.references,p_message.message_id_header
        )::text,'UTF8')),'hex'))
      ORDER BY v.observed_at DESC,v.id DESC LIMIT 1
    ) latest WHERE latest.view_hash=encode(sha256(convert_to(latest.view_text,'UTF8')),'hex')
  ), p_message.body_text,p_message.body_clean_text,'');
$visible$;

CREATE OR REPLACE FUNCTION public.capture_email_workspace_search_document() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,public AS $function$
BEGIN
 IF TG_OP='UPDATE' AND current_setting('sara.body_html_offload',true)='on' THEN
  RETURN NEW;
 END IF;
 IF TG_OP='UPDATE' AND ROW(OLD.subject,OLD.snippet,OLD.from_name,OLD.from_email_norm,OLD.from_addr,
  OLD.body_clean_text,OLD.body_text,OLD.body_html) IS NOT DISTINCT FROM
  ROW(NEW.subject,NEW.snippet,NEW.from_name,NEW.from_email_norm,NEW.from_addr,
  NEW.body_clean_text,NEW.body_text,NEW.body_html) THEN RETURN NEW;END IF;
 PERFORM public.refresh_email_workspace_search_document(NEW.id,NEW.subject,NEW.snippet,NEW.from_name,NEW.from_email_norm,NEW.from_addr::text,NEW.body_clean_text,NEW.body_text,NEW.body_html);
 RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.capture_email_workspace_visible_document()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path=pg_catalog,public AS $capture$
BEGIN
 IF TG_OP='UPDATE' AND current_setting('sara.body_html_offload',true)='on' THEN
  RETURN NEW;
 END IF;
  PERFORM public.refresh_email_workspace_visible_document(NEW.id);
  RETURN NEW;
END;
$capture$;

-- CREATE OR REPLACE retains each existing function's owner and execute ACL.
-- email_message and both document tables keep their existing FORCE RLS and grants.
