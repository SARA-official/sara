-- The last import of a mailbox stands behind all its periodic syncs. On Demo one mailbox had 39,519 of them before it,
-- so the status of the connections read 45,000 pages for two rows. Periodic syncs stay out of this index.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_latest_import_v1
  ON public.sync_run (tenant_id, user_id, integration_account_id, started_at DESC)
  WHERE product = 'mail' AND run_trigger <> 'heartbeat';
