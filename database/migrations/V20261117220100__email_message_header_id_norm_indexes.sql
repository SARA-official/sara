-- RFC header candidates for speaker originals, scoped by tenant.
-- The maintainer creates these indexes CONCURRENTLY on Demo before applying this migration.
SET LOCAL lock_timeout='5s';

CREATE INDEX IF NOT EXISTS idx_email_message_header_id_norm_v1
  ON public.email_message (tenant_id, lower(btrim(message_id_header, ' <>')));

CREATE INDEX IF NOT EXISTS idx_email_message_internet_id_norm_v1
  ON public.email_message (tenant_id, lower(btrim(internet_message_id, ' <>')));
