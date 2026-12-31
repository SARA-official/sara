-- A processed proactive wake is provenance for BackgroundWorkReadAdapter.
-- Permit only this historical source link to the current activated principal.
-- Keep unprocessed work and every mutation fenced by their owning generation.
SET LOCAL lock_timeout='2s';
ALTER POLICY demo_chat_read ON public.agent_session_pending_event USING (
  demo_hot_generation = (SELECT public.demo_hot_chat_generation()) OR (
    demo_hot_generation=0 AND event_type='proactive.wakeup' AND processed_at IS NOT NULL
    AND (SELECT public.demo_hot_chat_generation()) > 0
    AND tenant_id=(SELECT public.app_current_tenant_id())
    AND (SELECT public.demo_hot_chat_allowed(public.app_current_tenant_id(),public.app_current_user_id(),false))
  )
);

-- A constant ADD COLUMN default is metadata-only. Until PostgreSQL samples the
-- column, a generation predicate incorrectly discounts almost the whole table.
-- Only sample missing statistics, e.g. a fresh deployment of both migrations.
DO $collect$
DECLARE rel text;
BEGIN
  FOR rel IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='demo_hot_generation'
    WHERE n.nspname='public' AND c.relkind='r' AND NOT EXISTS (
      SELECT FROM pg_stats s WHERE s.schemaname='public' AND s.tablename=c.relname AND s.attname=a.attname)
  LOOP
    EXECUTE format('ANALYZE public.%I (demo_hot_generation)',rel);
  END LOOP;
END $collect$;
