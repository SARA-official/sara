-- Exclude ineligible attachments from the history repair lookup.
-- Match the existing repair predicate and its non-null asset lookup.
-- On Demo, prebuild this exact index CONCURRENTLY and verify its definition
-- and validity before registering the transactional migration.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS idx_email_attachment_pending_history_lookup_v1
ON public.email_attachment USING btree (tenant_id, asset_id)
WHERE asset_id IS NOT NULL
  AND is_inline IS NOT TRUE
  AND deleted_at IS NULL
  AND dam_ingest_status = 'pending'
  AND (dam_error IS NULL OR jsonb_typeof(dam_error) IN ('object', 'null'))
  AND NULLIF(btrim(dam_error->>'message'), '') IS NULL
  AND NULLIF(btrim(dam_error->>'code'), '') IS NULL;
