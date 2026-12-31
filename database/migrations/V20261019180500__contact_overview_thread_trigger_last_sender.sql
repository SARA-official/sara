-- The attention reader consumes last_sender directly. Keep the applied projection migration
-- immutable and extend its change-time invalidation trigger through this forward migration.
SET LOCAL lock_timeout = '2s';

DROP TRIGGER IF EXISTS contact_overview_projection_thread_change ON public.email_thread;

CREATE CONSTRAINT TRIGGER contact_overview_projection_thread_change
  AFTER INSERT OR DELETE OR UPDATE OF tenant_id, user_id, source_account_id, last_sender,
    updated_at, deleted_at
  ON public.email_thread DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.contact_overview_projection_thread_change_v1();
