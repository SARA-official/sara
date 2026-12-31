-- Completeness checks need actor/account/date/ID metadata, never source bodies.
-- Additive covering index; no existing index is removed.
-- Flyway applies this transactionally, so CONCURRENTLY is unavailable in this file: the
-- operator prebuilds the index CONCURRENTLY on Demo (DM, 2026-11-12 23:30Z) and this records IF NOT EXISTS.
SET LOCAL lock_timeout='2s';
CREATE INDEX IF NOT EXISTS idx_email_workspace_search_scope
 ON public.email_message(tenant_id,user_id,source_account_id,received_at,id);
