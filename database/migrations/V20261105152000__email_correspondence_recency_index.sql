-- 10.20: the measured recency_page_source sorted 22,328 authorized rows for a 26-row
-- page and performed 22,328 object_ref probes (EXPLAIN 2026-11-05, 274,596 shared hits).
-- The existing tenant/user/time index cannot supply global time/id order across the
-- complete readable mailbox-owner population, which includes explicit read grants.
-- Match the canonical correspondence predicate exactly, including legacy-kind fallback
-- and current deletion-marker overlays; tenant, owner/grant and AI-policy checks remain
-- in the SELECT. This adds an access path only: no rows, functions, grants or policies change.
-- Flyway applies this transactionally, so CONCURRENTLY is unavailable in this file.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

CREATE INDEX IF NOT EXISTS idx_email_message_correspondence_recency_v1
ON public.email_message USING btree
  (tenant_id, COALESCE(received_at, sent_at, ingested_at) DESC, id DESC)
WHERE ("deleted_at" IS NULL
    AND CASE
    WHEN "deleted_at" IS NOT NULL OR "folder_role"='trash'
      OR "flags"->>'deleted'='true'
      OR COALESCE("flags"->'labels','[]'::jsonb) @> '["TRASH"]'::jsonb
      OR COALESCE("flags"->'raw','[]'::jsonb) @> '["\\Deleted"]'::jsonb THEN 'deleted'
    WHEN "message_kind" IN ('received','sent','draft','sara_draft')
      AND "provider_state" IN ('active','draft','deleted') THEN "provider_state"
    ELSE public.email_message_effective_provider_state_v1(
      "provider_state","deleted_at","flags","raw","folder_role",CASE
    WHEN "message_kind" IN ('received','sent','draft','sara_draft') THEN "message_kind"
    ELSE public.email_message_effective_kind_v1(
    "message_kind","direction","flags","raw","folder_role",
    CASE "source_provider"
      WHEN 'sara'::public.provider_enum THEN 'sara'::text
      WHEN 'google'::public.provider_enum THEN 'google'::text
      WHEN 'microsoft'::public.provider_enum THEN 'microsoft'::text
      WHEN 'imap'::public.provider_enum THEN 'imap'::text
      ELSE NULL::text END) END) END <> 'deleted' AND "superseded_by_message_id" IS NULL
    AND CASE
    WHEN "message_kind" IN ('received','sent','draft','sara_draft') THEN "message_kind"
    ELSE public.email_message_effective_kind_v1(
    "message_kind","direction","flags","raw","folder_role",
    CASE "source_provider"
      WHEN 'sara'::public.provider_enum THEN 'sara'::text
      WHEN 'google'::public.provider_enum THEN 'google'::text
      WHEN 'microsoft'::public.provider_enum THEN 'microsoft'::text
      WHEN 'imap'::public.provider_enum THEN 'imap'::text
      ELSE NULL::text END) END IN ('received', 'sent'));
