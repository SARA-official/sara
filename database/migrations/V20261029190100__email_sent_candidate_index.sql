-- Konrad / 3.53 / 4.21: select canonical Sent reply candidates by tenant, account and time.
-- The old visible_coverage index only keys tenant and contains both received and sent rows.
-- Historical NULL kinds require expensive canonical provider decoding before reply matching.
-- Preserve the exact live correspondence predicate; only narrow its kind to sent.
-- No row rewrite, UPDATE, historical backfill, policy, grant or function changes.
-- Demo: the maintainer prebuilds this exact index CONCURRENTLY, then records this migration.
-- A normal transactional fresh install builds it here; lock_timeout bounds lock acquisition only.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX IF NOT EXISTS idx_email_message_sent_reply_candidates_v1 ON public.email_message USING btree (tenant_id, source_account_id, sent_at, id) WHERE ((deleted_at IS NULL) AND (superseded_by_message_id IS NULL) AND (email_message_effective_provider_state_v1(provider_state, deleted_at, flags, raw, folder_role, email_message_effective_kind_v1(message_kind, direction, flags, raw, folder_role,
CASE source_provider
    WHEN 'sara'::provider_enum THEN 'sara'::text
    WHEN 'google'::provider_enum THEN 'google'::text
    WHEN 'microsoft'::provider_enum THEN 'microsoft'::text
    WHEN 'imap'::provider_enum THEN 'imap'::text
    ELSE NULL::text
END)) <> 'deleted'::text) AND (email_message_effective_kind_v1(message_kind, direction, flags, raw, folder_role,
CASE source_provider
    WHEN 'sara'::provider_enum THEN 'sara'::text
    WHEN 'google'::provider_enum THEN 'google'::text
    WHEN 'microsoft'::provider_enum THEN 'microsoft'::text
    WHEN 'imap'::provider_enum THEN 'imap'::text
    ELSE NULL::text
END) = 'sent'::text));
