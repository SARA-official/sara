-- 5.41 / B14: preserve the exact canonical visible-mail counts without per-read RAW scans.
-- Demo index was built CONCURRENTLY by the governed operator with DM20:23Z GO;
-- completed 2026-10-28T20:29:08Z, valid/ready/live, 5373952 bytes.
-- This normal transactional migration records the same already-existing index.
-- On another hot environment, prebuild the identical index through its governed window.
-- No row UPDATE, historical backfill, helper replacement, RLS change or table rewrite.
SET LOCAL lock_timeout = '2s';
CREATE INDEX IF NOT EXISTS idx_email_message_visible_coverage_v1 ON public.email_message (tenant_id) INCLUDE (rspamd_scanned_at)
WHERE deleted_at IS NULL
  AND superseded_by_message_id IS NULL
  AND public.email_message_effective_provider_state_v1(provider_state,deleted_at,flags,raw,folder_role,public.email_message_effective_kind_v1(message_kind,direction,flags,raw,folder_role,CASE source_provider
      WHEN 'sara'::public.provider_enum THEN 'sara'::text
      WHEN 'google'::public.provider_enum THEN 'google'::text
      WHEN 'microsoft'::public.provider_enum THEN 'microsoft'::text
      WHEN 'imap'::public.provider_enum THEN 'imap'::text
      ELSE NULL::text END)) <> 'deleted'
  AND public.email_message_effective_kind_v1(message_kind,direction,flags,raw,folder_role,CASE source_provider
      WHEN 'sara'::public.provider_enum THEN 'sara'::text
      WHEN 'google'::public.provider_enum THEN 'google'::text
      WHEN 'microsoft'::public.provider_enum THEN 'microsoft'::text
      WHEN 'imap'::public.provider_enum THEN 'imap'::text
      ELSE NULL::text END) IN ('received','sent');
