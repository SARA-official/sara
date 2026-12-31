SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.email_attachment
  ADD COLUMN superseded_by_attachment_id uuid,
  ADD COLUMN superseded_at timestamptz;

-- The scope key lets the FK enforce same tenant, owner and source message.
-- This adds an index over existing rows; it is not a data backfill.
ALTER TABLE public.email_attachment
  ADD CONSTRAINT email_attachment_scope_id_key
  UNIQUE (tenant_id, user_id, email_message_id, id);

ALTER TABLE public.email_attachment
  ADD CONSTRAINT email_attachment_superseded_scope_fk
  FOREIGN KEY (tenant_id, user_id, email_message_id, superseded_by_attachment_id)
  REFERENCES public.email_attachment (tenant_id, user_id, email_message_id, id)
  ON DELETE RESTRICT NOT VALID,
  ADD CONSTRAINT email_attachment_superseded_not_self
  CHECK (superseded_by_attachment_id IS NULL OR superseded_by_attachment_id <> id) NOT VALID,
  ADD CONSTRAINT email_attachment_superseded_pair
  CHECK ((superseded_by_attachment_id IS NULL) = (superseded_at IS NULL)) NOT VALID;

-- Both new columns stay NULL on every existing row. No UPDATE/backfill/VALIDATE.
-- Canonical-root choice, stable-part matching, locking, ref resolution and reader filtering
-- are source follow-up work after this exact schema is E3-approved and applied.
-- Existing table owner, RLS and privileges remain unchanged. No grants or functions added.
