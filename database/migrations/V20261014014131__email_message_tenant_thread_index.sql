-- Plan item 1.5 (older knowledge store): the historical knowledge search joins email_message by
-- (tenant_id, thread_id) for every referenced thread, inbound and deleted rows included. The only
-- existing thread index is partial (outbound, not deleted) and cannot serve that predicate, so each
-- referenced thread was a sequential scan of a 6.7 GB table (measured on Demo: > 10 minutes, no result).
-- Additive only. Flyway uses transactions here, so CREATE INDEX CONCURRENTLY is unavailable; the
-- ordinary build holds SHARE on email_message, lock_timeout bounds acquisition to 2 seconds only.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX IF NOT EXISTS idx_email_message_tenant_thread_all
ON public.email_message USING btree (tenant_id, thread_id);
