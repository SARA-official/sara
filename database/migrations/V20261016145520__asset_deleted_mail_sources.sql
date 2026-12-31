-- Retain the provenance of documents whose source mail was deleted.
-- Existing assets ownership, FORCE RLS and sara_app SELECT/INSERT/UPDATE grants apply
-- to this additive column. No privilege or mailbox authority changes are needed.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.assets
  ADD COLUMN deleted_mail_sources jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT assets_deleted_mail_sources_array CHECK (jsonb_typeof(deleted_mail_sources) = 'array');

COMMENT ON COLUMN public.assets.deleted_mail_sources IS
  'Per-message retained provenance: email_message_id, mailbox_account_id, subject, deleted_at. Readers must apply existing mailbox authority to every entry.';
