-- Pointers only; no message content is moved by this migration.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.email_message_raw
  ADD COLUMN body_html_object_key text,
  ADD COLUMN body_html_sha256 text,
  ADD COLUMN body_html_size_bytes bigint,
  ADD CONSTRAINT email_message_raw_html_object_identity_check CHECK (
    body_html_object_key IS NULL OR (
      body_html_object_key = 'tenant/' || tenant_id::text || '/mail/' || email_message_id::text || '/body.html'
      AND body_html_sha256 IS NOT NULL AND body_html_sha256 ~ '^[0-9a-f]{64}$'
      AND body_html_size_bytes IS NOT NULL AND body_html_size_bytes >= 0
    )
  );
