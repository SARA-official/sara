-- Schema V1 migration; Flyway applies this transactionally. NO backfill runs on installation.
-- Backfill is a separately authorized operator step, never migration-executor/runtime work.
-- Existing FORCE RLS policies, owners and grants remain unchanged. No privileged owner transfer.
-- Lock/statement bounds during installation: 2s / 60s. Execute each backfill batch in its own
-- transaction with these bounds. Existing deferred board epoch triggers deduplicate per tenant/TX,
-- so a non-empty batch advances its tenant epoch once, not once per message.
-- Rollback (separately authorized): drop the preservation trigger, then its function.
-- Completed vectors need no data rollback; no maintenance function is installed.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

-- Trigger order is alphabetical: search_vector first, updated_at second, this preservation last.
-- A caller-set GUC alone has NO effect: the original authenticated SESSION role must BYPASSRLS.
-- SET ROLE and SECURITY DEFINER cannot promote a runtime session into this operator-only path.
CREATE FUNCTION public.email_message_preserve_updated_at_for_filename_backfill()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_candidate_updated_at timestamptz;
  v_candidate_search_vector tsvector;
BEGIN
  IF current_setting('sara.email_filename_backfill', TRUE) = 'preserve_updated_at_v1'
     AND COALESCE((SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = session_user), FALSE)
     THEN
    v_candidate_updated_at := NEW.updated_at;
    v_candidate_search_vector := NEW.search_vector;
    NEW.updated_at := OLD.updated_at;
    NEW.search_vector := OLD.search_vector;
    IF NEW IS NOT DISTINCT FROM OLD THEN
      NEW.search_vector := v_candidate_search_vector;
    ELSE
      NEW.updated_at := v_candidate_updated_at;
      NEW.search_vector := v_candidate_search_vector;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.email_message_preserve_updated_at_for_filename_backfill()
  OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.email_message_preserve_updated_at_for_filename_backfill() FROM PUBLIC;

CREATE TRIGGER email_message_set_updated_at_filename_backfill_preserve
BEFORE UPDATE OF subject ON public.email_message
FOR EACH ROW
EXECUTE FUNCTION public.email_message_preserve_updated_at_for_filename_backfill();

-- EXACT OPERATOR STATEMENT (psql variables; separately authorized, existing BYPASSRLS session).
-- Bind tenant_id and mailbox_owner_id to ONE approved owner; after_id='' for the first batch,
-- then the prior next_cursor; batch_size is a positive integer, e.g. 500. Never run as an app role.
-- BEGIN;
-- SET LOCAL lock_timeout = '2s';
-- SET LOCAL statement_timeout = '60s';
-- SELECT set_config('app.tenant_id', :'tenant_id', TRUE);
-- SELECT set_config('sara.email_filename_backfill', 'preserve_updated_at_v1', TRUE);
-- WITH batch AS MATERIALIZED (
--   SELECT em.tenant_id, em.id
--   FROM public.email_message AS em
--   WHERE em.tenant_id = :'tenant_id'::uuid
--     AND em.user_id = :'mailbox_owner_id'::uuid
--     AND em.deleted_at IS NULL
--     AND (NULLIF(:'after_id', '')::uuid IS NULL OR em.id > NULLIF(:'after_id', '')::uuid)
--     AND NOT EXISTS (
--       SELECT 1 FROM public.object_ref AS message_ref
--       WHERE message_ref.tenant_id = em.tenant_id
--         AND message_ref.object_type = 'email_message'
--         AND message_ref.object_id = em.id
--         AND (message_ref.no_ai_usage = TRUE OR message_ref.deleted_at IS NOT NULL)
--     )
--     AND EXISTS (
--       SELECT 1 FROM public.email_attachment AS ea
--       WHERE ea.tenant_id = em.tenant_id AND ea.user_id = em.user_id
--         AND ea.email_message_id = em.id
--         AND ea.source_provider = em.source_provider AND ea.source_account_id = em.source_account_id
--         AND ea.deleted_at IS NULL AND ea.is_inline = FALSE
--         AND (ea.disposition IS NULL OR ea.disposition <> 'inline')
--         AND ea.filename IS NOT NULL AND btrim(ea.filename) <> ''
--         AND NOT EXISTS (
--           SELECT 1 FROM public.object_ref AS attachment_ref
--           WHERE attachment_ref.tenant_id = ea.tenant_id
--             AND attachment_ref.object_type = 'email_attachment'
--             AND attachment_ref.object_id = ea.id
--             AND (attachment_ref.no_ai_usage = TRUE OR attachment_ref.deleted_at IS NOT NULL)
--         )
--     )
--   ORDER BY em.id LIMIT :batch_size FOR UPDATE OF em
-- ), updated AS (
--   UPDATE public.email_message AS em SET subject = em.subject
--   FROM batch WHERE em.tenant_id = batch.tenant_id AND em.id = batch.id RETURNING em.id
-- )
-- SELECT count(batch.id)::integer AS selected_count, count(updated.id)::integer AS updated_count,
--        (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS next_cursor,
--        (count(batch.id) = :batch_size) AS may_have_more
-- FROM batch LEFT JOIN updated ON updated.id = batch.id;
-- COMMIT;
-- selected_count != updated_count is a stop/investigation condition. Continue while may_have_more.
-- Replaying a batch preserves its source timestamp/vector but still advances the board epoch once;
-- do not replay completed batches merely for verification.
