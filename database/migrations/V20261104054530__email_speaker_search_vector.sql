-- Keep the existing vector/GIN and lexical weights. No data refresh runs during DDL install:
-- sara_migration_admin is NOBYPASSRLS, and existing generations are refreshed separately by
-- the authorized mailbox owner. Original bodies, source hashes and source timestamps stay put.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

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
  -- Exactly the canonical source identity used by EmailMessageSpeakerViewService. Never use
  -- a generation for another mailbox owner, account, raw source, parser version or view hash.
  IF has_table_privilege(current_user,'public.email_message_speaker_view','SELECT') THEN
  SELECT latest.view_text INTO v_view_text FROM (
  SELECT view.view_text,view.view_hash
  FROM public.email_message_speaker_view AS view
  WHERE view.tenant_id=NEW.tenant_id AND view.email_message_id=NEW.id
    AND view.user_id=NEW.user_id AND view.source_account_id=NEW.source_account_id
    AND view.segments_version=3
    AND view.source_hash=encode(sha256(convert_to(jsonb_build_array(
      NEW.body_html,NEW.body_text,NEW.from_email_norm,NEW.from_name,NEW.from_addr,
      (NEW.sent_at AT TIME ZONE 'UTC'),(NEW.received_at AT TIME ZONE 'UTC'),
      (NEW.ingested_at AT TIME ZONE 'UTC'),NEW.in_reply_to,NEW.references,NEW.message_id_header
    )::text,'UTF8')),'hex')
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

-- Preserve the existing inputs and invalidate on every canonical raw/scope identity change.
DROP TRIGGER email_message_search_vector_trg ON public.email_message;
CREATE TRIGGER email_message_search_vector_trg
BEFORE INSERT OR UPDATE OF subject,snippet,body_text,from_addr,search_vector,
  body_html,from_email_norm,from_name,sent_at,received_at,ingested_at,in_reply_to,"references",message_id_header,
  tenant_id,user_id,source_account_id ON public.email_message
FOR EACH ROW EXECUTE FUNCTION public.email_message_set_search_vector();

-- Ingest bookkeeping was already excluded; exclude only this additional derived column.
DROP TRIGGER email_message_set_updated_at ON public.email_message;
CREATE TRIGGER email_message_set_updated_at
BEFORE UPDATE ON public.email_message FOR EACH ROW
WHEN ((to_jsonb(OLD) - ARRAY['ingested_at','search_vector']) IS DISTINCT FROM
      (to_jsonb(NEW) - ARRAY['ingested_at','search_vector']))
EXECUTE FUNCTION public.set_updated_at();

-- Same invoker authority and existing execute privileges as the attachment refresh helper.
CREATE OR REPLACE FUNCTION public.email_message_refresh_search_vector_for_message(
  p_tenant_id uuid,p_email_message_id uuid
)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  UPDATE public.email_message AS em SET search_vector=em.search_vector
  WHERE em.tenant_id=p_tenant_id AND em.id=p_email_message_id;
END;
$$;

-- One migration marker/API. Deferred execution sees the completed saved_email -> saved_view ->
-- segments import statement and avoids updating its email tuple twice in one DML command.
CREATE FUNCTION public.email_message_refresh_search_vector_for_speaker_view_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  UPDATE public.email_message AS em SET search_vector=em.search_vector
  WHERE em.tenant_id=NEW.tenant_id AND em.id=NEW.email_message_id
    AND em.user_id=NEW.user_id AND em.source_account_id=NEW.source_account_id;
  RETURN NULL;
END;
$$;
ALTER FUNCTION public.email_message_refresh_search_vector_for_speaker_view_v1()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_refresh_search_vector_for_speaker_view_v1() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER email_message_speaker_view_refresh_search_vector
AFTER INSERT OR UPDATE OF observed_at ON public.email_message_speaker_view
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION public.email_message_refresh_search_vector_for_speaker_view_v1();
