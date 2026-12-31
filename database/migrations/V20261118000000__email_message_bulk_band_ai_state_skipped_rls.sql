-- The original bulk-mail backfill saw zero rows under FORCE RLS.
-- Flyway runs this transactionally; only discovery temporarily crosses tenants.
-- Writes use the existing tenant-scoped email_message_raw_backfill_update policy.
-- No runtime grants, owners or RLS settings change, and no policy remains behind.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE POLICY email_message_bulk_band_skipped_discover ON public.email_message
  FOR SELECT TO sara_migration_admin USING (true);

DO $backfill$
DECLARE
  target_tenant uuid;
  previous_tenant text := current_setting('app.tenant_id', true);
  changed_rows bigint;
  total_changed_rows bigint := 0;
BEGIN
  FOR target_tenant IN
    SELECT DISTINCT tenant_id
    FROM public.email_message
    WHERE ai_processing_state = 'completed'
      AND feed_state = 'skipped'
      AND flags->'triage_step_status'->>'skipped_reason' = 'bulk_band'
    ORDER BY tenant_id
  LOOP
    PERFORM set_config('app.tenant_id', target_tenant::text, true);

    UPDATE public.email_message
    SET ai_processing_state = 'skipped'
    WHERE tenant_id = target_tenant
      AND ai_processing_state = 'completed'
      AND feed_state = 'skipped'
      AND flags->'triage_step_status'->>'skipped_reason' = 'bulk_band';
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    total_changed_rows := total_changed_rows + changed_rows;

    -- Ignore the short completed interval during a concurrent enrich lease release.
    IF EXISTS (
      SELECT 1 FROM public.email_message
      WHERE tenant_id = target_tenant
        AND ai_processing_state = 'completed'
        AND feed_state = 'skipped'
        AND flags->'triage_step_status'->>'skipped_reason' = 'bulk_band'
        AND updated_at < now() - interval '5 minutes'
    ) THEN
      RAISE EXCEPTION 'Bulk-mail skipped backfill left eligible rows for tenant %', target_tenant;
    END IF;
  END LOOP;

  PERFORM set_config('app.tenant_id', coalesce(previous_tenant, ''), true);
  RAISE NOTICE '10.88 S4: restored ai_processing_state=skipped for % bulk-mail rows', total_changed_rows;
END;
$backfill$;

DROP POLICY email_message_bulk_band_skipped_discover ON public.email_message;
