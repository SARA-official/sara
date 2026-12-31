-- Schema V1 migration; Flyway applies this transactionally.
-- Scope: add authorized attachment filenames to the existing message search vector and GIN
-- index, and refresh it when attachment visibility or its object reference changes.
-- Lock/statement bounds: 2s / 60s. Existing rows need one separately scheduled set-based backfill;
-- no attachment/message rows are rewritten during migration installation.
-- Rollback: drop both refresh triggers and their three functions, then restore the previous body
-- of email_message_set_search_vector() (subject A, snippet B, body C, from A only).
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

-- Keep only the message's tenant/user/account/provider-matching, live, non-inline attachments
-- with no retired or no-AI attachment object reference.
CREATE OR REPLACE FUNCTION public.email_message_set_search_vector()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_attachment_filenames text;
  v_attachment_filename_words text;
BEGIN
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
    || setweight(to_tsvector('simple', unaccent(COALESCE(NEW.body_text, ''))), 'C')
    || setweight(to_tsvector('simple', unaccent(COALESCE(NEW.from_addr::text, ''))), 'A')
    || setweight(to_tsvector('simple', unaccent(COALESCE(v_attachment_filenames, ''))), 'D')
    || setweight(to_tsvector('simple', unaccent(COALESCE(v_attachment_filename_words, ''))), 'D');
  RETURN NEW;
END;
$$;

-- Reuse the canonical email-message trigger to recompute its existing vector. The tenant and
-- message-id predicates retain the same RLS boundary; these are invoker-rights trigger functions.
CREATE FUNCTION public.email_message_refresh_search_vector_for_message(
  p_tenant_id uuid,
  p_email_message_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  UPDATE public.email_message AS em
  SET subject = em.subject
  WHERE em.tenant_id = p_tenant_id
    AND em.id = p_email_message_id;
END;
$$;

ALTER FUNCTION public.email_message_refresh_search_vector_for_message(uuid, uuid)
  OWNER TO sara_migration_admin;

REVOKE ALL ON FUNCTION public.email_message_refresh_search_vector_for_message(uuid, uuid)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.email_message_refresh_search_vector_for_message(uuid, uuid)
  TO sara_app, service_role;

CREATE FUNCTION public.email_attachment_refresh_message_search_vector()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.email_message_refresh_search_vector_for_message(
      NEW.tenant_id,
      NEW.email_message_id
    );
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM public.email_message_refresh_search_vector_for_message(
      OLD.tenant_id,
      OLD.email_message_id
    );
    RETURN OLD;
  END IF;

  IF ROW(
       OLD.tenant_id,
       OLD.user_id,
       OLD.email_message_id,
       OLD.source_provider,
       OLD.source_account_id,
       OLD.filename,
       OLD.deleted_at,
       OLD.is_inline,
       OLD.disposition
     ) IS NOT DISTINCT FROM ROW(
       NEW.tenant_id,
       NEW.user_id,
       NEW.email_message_id,
       NEW.source_provider,
       NEW.source_account_id,
       NEW.filename,
       NEW.deleted_at,
       NEW.is_inline,
       NEW.disposition
     ) THEN
    RETURN NEW;
  END IF;

  IF (OLD.tenant_id, OLD.email_message_id) IS DISTINCT FROM
     (NEW.tenant_id, NEW.email_message_id) THEN
    PERFORM public.email_message_refresh_search_vector_for_message(
      OLD.tenant_id,
      OLD.email_message_id
    );
  END IF;
  PERFORM public.email_message_refresh_search_vector_for_message(
    NEW.tenant_id,
    NEW.email_message_id
  );
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.email_attachment_refresh_message_search_vector()
  OWNER TO sara_migration_admin;

CREATE TRIGGER email_attachment_search_vector_refresh_trg
AFTER INSERT OR DELETE OR UPDATE OF
  tenant_id,
  user_id,
  email_message_id,
  source_provider,
  source_account_id,
  filename,
  deleted_at,
  is_inline,
  disposition
ON public.email_attachment
FOR EACH ROW
EXECUTE FUNCTION public.email_attachment_refresh_message_search_vector();

CREATE FUNCTION public.object_ref_refresh_email_attachment_search_vector()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_email_message_id uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.object_type = 'email_attachment' THEN
      SELECT ea.email_message_id
        INTO v_email_message_id
      FROM public.email_attachment AS ea
      WHERE ea.tenant_id = NEW.tenant_id
        AND ea.id = NEW.object_id;
      IF v_email_message_id IS NOT NULL THEN
        PERFORM public.email_message_refresh_search_vector_for_message(
          NEW.tenant_id,
          v_email_message_id
        );
      END IF;
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.object_type = 'email_attachment' THEN
      SELECT ea.email_message_id
        INTO v_email_message_id
      FROM public.email_attachment AS ea
      WHERE ea.tenant_id = OLD.tenant_id
        AND ea.id = OLD.object_id;
      IF v_email_message_id IS NOT NULL THEN
        PERFORM public.email_message_refresh_search_vector_for_message(
          OLD.tenant_id,
          v_email_message_id
        );
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  IF ROW(
       OLD.tenant_id,
       OLD.object_type,
       OLD.object_id,
       OLD.no_ai_usage,
       OLD.deleted_at
     ) IS NOT DISTINCT FROM ROW(
       NEW.tenant_id,
       NEW.object_type,
       NEW.object_id,
       NEW.no_ai_usage,
       NEW.deleted_at
     ) THEN
    RETURN NEW;
  END IF;

  IF OLD.tenant_id = NEW.tenant_id
     AND OLD.object_type = NEW.object_type
     AND OLD.object_id = NEW.object_id THEN
    IF NEW.object_type = 'email_attachment' THEN
      SELECT ea.email_message_id
        INTO v_email_message_id
      FROM public.email_attachment AS ea
      WHERE ea.tenant_id = NEW.tenant_id
        AND ea.id = NEW.object_id;
      IF v_email_message_id IS NOT NULL THEN
        PERFORM public.email_message_refresh_search_vector_for_message(
          NEW.tenant_id,
          v_email_message_id
        );
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.object_type = 'email_attachment' THEN
    SELECT ea.email_message_id
      INTO v_email_message_id
    FROM public.email_attachment AS ea
    WHERE ea.tenant_id = OLD.tenant_id
      AND ea.id = OLD.object_id;
    IF v_email_message_id IS NOT NULL THEN
      PERFORM public.email_message_refresh_search_vector_for_message(
        OLD.tenant_id,
        v_email_message_id
      );
    END IF;
  END IF;

  IF NEW.object_type = 'email_attachment' THEN
    SELECT ea.email_message_id
      INTO v_email_message_id
    FROM public.email_attachment AS ea
    WHERE ea.tenant_id = NEW.tenant_id
      AND ea.id = NEW.object_id;
    IF v_email_message_id IS NOT NULL THEN
      PERFORM public.email_message_refresh_search_vector_for_message(
        NEW.tenant_id,
        v_email_message_id
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.object_ref_refresh_email_attachment_search_vector()
  OWNER TO sara_migration_admin;

CREATE TRIGGER object_ref_email_attachment_search_vector_refresh_trg
AFTER INSERT OR DELETE OR UPDATE OF tenant_id, object_type, object_id, no_ai_usage, deleted_at
ON public.object_ref
FOR EACH ROW
EXECUTE FUNCTION public.object_ref_refresh_email_attachment_search_vector();

-- Existing rows need one separately authorized, root-scheduled, keyset-batched backfill.
-- Run the following prepared statement once per owner with $1 = tenant UUID, $2 = user UUID,
-- $3 = prior next_cursor (NULL for the first batch), and $4 = a positive batch size. Continue
-- with the returned next_cursor while may_have_more is true. selected_count != updated_count is a stop
-- condition to investigate under the authorized owner context, not a reason to skip rows.
-- The SET invokes the canonical message trigger and recomputes the same vector idempotently;
-- email_message's existing updated_at trigger also advances updated_at for each touched row.
-- Do not replay completed batches just to verify them. This migration itself performs no backfill.
--
-- WITH batch AS MATERIALIZED (
--   SELECT em.tenant_id, em.id
--   FROM public.email_message AS em
--   WHERE em.tenant_id = $1::uuid
--     AND em.user_id = $2::uuid
--     AND ($3::uuid IS NULL OR em.id > $3::uuid)
--     AND EXISTS (
--       SELECT 1
--       FROM public.email_attachment AS ea
--       WHERE ea.tenant_id = em.tenant_id
--         AND ea.user_id = em.user_id
--         AND ea.email_message_id = em.id
--         AND ea.source_provider = em.source_provider
--         AND ea.source_account_id = em.source_account_id
--         AND ea.deleted_at IS NULL
--         AND ea.is_inline = FALSE
--         AND (ea.disposition IS NULL OR ea.disposition <> 'inline')
--         AND ea.filename IS NOT NULL
--         AND btrim(ea.filename) <> ''
--         AND NOT EXISTS (
--           SELECT 1
--           FROM public.object_ref AS attachment_ref
--           WHERE attachment_ref.tenant_id = ea.tenant_id
--             AND attachment_ref.object_type = 'email_attachment'
--             AND attachment_ref.object_id = ea.id
--             AND (attachment_ref.no_ai_usage = TRUE OR attachment_ref.deleted_at IS NOT NULL)
--         )
--     )
--   ORDER BY em.id
--   LIMIT $4::integer
-- ), updated AS (
--   UPDATE public.email_message AS em
--   SET subject = em.subject
--   FROM batch
--   WHERE em.tenant_id = batch.tenant_id
--     AND em.id = batch.id
--   RETURNING em.id
-- )
-- SELECT count(batch.id)::integer AS selected_count,
--        count(updated.id)::integer AS updated_count,
--        (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS next_cursor,
--        (count(batch.id) = $4::integer) AS may_have_more
-- FROM batch
-- LEFT JOIN updated ON updated.id = batch.id;
--
-- Read-only eligible attachment count for Master to run through the canonical tenant/owner
-- context ($1 = tenant UUID, $2 = user UUID). This counts attachment rows, not messages.
-- SELECT count(*)::bigint AS eligible_attachment_count
-- FROM public.email_attachment AS ea
-- JOIN public.email_message AS em
--   ON em.tenant_id = ea.tenant_id
--  AND em.user_id = ea.user_id
--  AND em.id = ea.email_message_id
--  AND em.source_provider = ea.source_provider
--  AND em.source_account_id = ea.source_account_id
-- WHERE ea.tenant_id = $1::uuid
--   AND ea.user_id = $2::uuid
--   AND ea.deleted_at IS NULL
--   AND ea.is_inline = FALSE
--   AND (ea.disposition IS NULL OR ea.disposition <> 'inline')
--   AND ea.filename IS NOT NULL
--   AND btrim(ea.filename) <> ''
--   AND NOT EXISTS (
--     SELECT 1
--     FROM public.object_ref AS attachment_ref
--     WHERE attachment_ref.tenant_id = ea.tenant_id
--       AND attachment_ref.object_type = 'email_attachment'
--       AND attachment_ref.object_id = ea.id
--       AND (attachment_ref.no_ai_usage = TRUE OR attachment_ref.deleted_at IS NOT NULL)
--   );
