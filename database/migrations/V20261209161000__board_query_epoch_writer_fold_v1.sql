-- Move disconnected writers' contributions into the tenant base.
-- The delete and base update share one statement and one commit, preserving the reader's epoch.
CREATE OR REPLACE FUNCTION public.board_query_epoch_advance_v1(p_tenant_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  guard_name text;
  writer_pid integer := pg_catalog.pg_backend_pid();
  inserted boolean;
BEGIN
  IF p_tenant_id IS NULL THEN RETURN; END IF;
  guard_name := 'sara_board_query_epoch.t' || pg_catalog.replace(p_tenant_id::text,'-','');
  IF pg_catalog.current_setting(guard_name,true)='1' THEN RETURN; END IF;
  BEGIN
    INSERT INTO public.board_query_epoch_writer_counter AS current_counter(tenant_id,backend_pid,epoch)
      VALUES(p_tenant_id,writer_pid,1)
      ON CONFLICT (tenant_id,backend_pid) DO UPDATE SET epoch=current_counter.epoch+1
      RETURNING (xmax = 0) INTO inserted;
  EXCEPTION WHEN foreign_key_violation THEN
    -- A tenant deleted in this transaction has no remaining Board snapshot to invalidate.
    RETURN;
  END;
  PERFORM pg_catalog.set_config(guard_name,'1',true);

  IF NOT inserted THEN RETURN; END IF;

  BEGIN
    PERFORM 1 FROM public.board_query_epoch AS base
      WHERE base.tenant_id = p_tenant_id
      FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;

    -- pg_stat_activity is also cached within a transaction.
    PERFORM pg_catalog.pg_stat_clear_snapshot();
    WITH stale AS MATERIALIZED (
      SELECT writer.backend_pid
      FROM public.board_query_epoch_writer_counter AS writer
      WHERE writer.tenant_id = p_tenant_id
        AND writer.backend_pid <> writer_pid
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_stat_activity AS activity WHERE activity.pid = writer.backend_pid
        )
      FOR UPDATE OF writer SKIP LOCKED
    ), gone AS (
      DELETE FROM public.board_query_epoch_writer_counter AS writer
      USING stale
      WHERE writer.tenant_id = p_tenant_id AND writer.backend_pid = stale.backend_pid
      RETURNING writer.epoch
    )
    UPDATE public.board_query_epoch AS base
    SET epoch = base.epoch + folded.epoch
    FROM (SELECT sum(epoch) AS epoch FROM gone) AS folded
    WHERE base.tenant_id = p_tenant_id AND folded.epoch IS NOT NULL;
  EXCEPTION WHEN serialization_failure THEN
    -- A concurrent fold committed after this transaction's snapshot. Keep the
    -- writer's bump and leave the unavailable rows alone, as with SKIP LOCKED.
    NULL;
  END;
END $$;

-- The existing migration executor can assume the definer role. This column grant
-- is visible only in this Flyway transaction, so discovery needs no policy DDL.
-- The backfill itself uses the existing per-tenant migration policies.
GRANT SELECT (tenant_id) ON public.board_query_epoch TO sara_rls_definer;

DO $backfill$
DECLARE
  tenant_ids uuid[];
  target_tenant uuid;
  previous_tenant text := pg_catalog.current_setting('app.tenant_id', true);
BEGIN
  SET LOCAL ROLE sara_rls_definer;
  SELECT array_agg(base.tenant_id ORDER BY base.tenant_id) INTO tenant_ids
    FROM public.board_query_epoch AS base;
  SET LOCAL ROLE sara_migration_admin;

  FOREACH target_tenant IN ARRAY coalesce(tenant_ids, ARRAY[]::uuid[]) LOOP
    PERFORM pg_catalog.set_config('app.tenant_id', target_tenant::text, true);
    PERFORM 1 FROM public.board_query_epoch AS base
      WHERE base.tenant_id = target_tenant
      FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN CONTINUE; END IF;

    PERFORM pg_catalog.pg_stat_clear_snapshot();
    WITH stale AS MATERIALIZED (
      SELECT writer.backend_pid
      FROM public.board_query_epoch_writer_counter AS writer
      WHERE writer.tenant_id = target_tenant
        AND writer.backend_pid <> pg_catalog.pg_backend_pid()
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_stat_activity AS activity WHERE activity.pid = writer.backend_pid
        )
      FOR UPDATE OF writer SKIP LOCKED
    ), gone AS (
      DELETE FROM public.board_query_epoch_writer_counter AS writer
      USING stale
      WHERE writer.tenant_id = target_tenant AND writer.backend_pid = stale.backend_pid
      RETURNING writer.epoch
    )
    UPDATE public.board_query_epoch AS base
    SET epoch = base.epoch + folded.epoch
    FROM (SELECT sum(epoch) AS epoch FROM gone) AS folded
    WHERE base.tenant_id = target_tenant AND folded.epoch IS NOT NULL;
  END LOOP;

  PERFORM pg_catalog.set_config('app.tenant_id', coalesce(previous_tenant, ''), true);
END;
$backfill$;

REVOKE SELECT (tenant_id) ON public.board_query_epoch FROM sara_rls_definer;
