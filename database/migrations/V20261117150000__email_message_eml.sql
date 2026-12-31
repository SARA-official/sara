-- Preserve RFC822 sources for newly imported mail; existing mail stays NULL.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.email_message_raw
  ADD COLUMN eml_object_key text,
  ADD COLUMN eml_sha256 text,
  ADD COLUMN eml_size_bytes bigint,
  ADD COLUMN eml_status text,
  ADD COLUMN eml_status_reason text,
  ADD COLUMN eml_stored_at timestamptz,
  ADD CONSTRAINT email_message_raw_eml_status_check CHECK (
    eml_status IS NULL OR eml_status IN ('stored','fetch_failed','upload_failed','verify_failed')
  ),
  ADD CONSTRAINT email_message_raw_eml_object_check CHECK (
    eml_status <> 'stored' OR (
      eml_object_key = 'tenant/' || tenant_id || '/mail/' || email_message_id || '/raw.eml'
      AND eml_sha256 ~ '^[0-9a-f]{64}$'
      AND eml_size_bytes >= 0
    ) IS TRUE
  );
