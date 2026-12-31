-- The exact term-count predicate reads both inbound and outbound To/Cc arrays.
-- Existing recipient GIN indexes are outbound-only, so its address OR branch
-- otherwise filters every visible account row instead of combining GIN scans.
SET LOCAL lock_timeout = '2s';

CREATE INDEX idx_email_message_recipients_visible
  ON public.email_message USING gin (
    to_emails_norm jsonb_path_ops,
    cc_emails_norm jsonb_path_ops
  )
  WHERE deleted_at IS NULL;
