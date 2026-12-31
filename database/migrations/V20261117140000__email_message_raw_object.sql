-- Additive object pointers; existing owner, grants and FORCE RLS stay in force.
-- No payloads are moved by this migration.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.email_message_raw
  ADD COLUMN raw_object_key text,
  ADD COLUMN raw_sha256 text,
  ADD COLUMN raw_size_bytes bigint,
  ADD COLUMN raw_offloaded_at timestamptz,
  ADD CONSTRAINT email_message_raw_object_identity_check CHECK (
    raw_object_key IS NULL OR (
      raw_object_key LIKE ('tenant/' || tenant_id::text || '/mail/' || email_message_id::text || '/raw.json')
      AND raw_sha256 IS NOT NULL AND raw_sha256 ~ '^[0-9a-f]{64}$'
      AND raw_size_bytes IS NOT NULL AND raw_size_bytes >= 0
    )
  );
