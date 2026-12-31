/**
 * Migration: durable chat uploads and exact asset text v1
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.chat_upload_draft (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  thread_id UUID NOT NULL REFERENCES public.chat_threads(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES public.assets(id) ON DELETE RESTRICT,
  asset_version_id UUID NOT NULL REFERENCES public.asset_versions(id) ON DELETE RESTRICT,
  original_filename TEXT NOT NULL,
  mime_snapshot TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  checksum TEXT NOT NULL CHECK (checksum ~ '^[a-f0-9]{64}$'),
  status TEXT NOT NULL DEFAULT 'ready',
  error_json JSONB NULL,
  consumed_message_id UUID NULL REFERENCES public.chat_messages(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
  consumed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chat_upload_draft_status_check CHECK (
    status IN (
      'ready',
      'preparing',
      'blocked',
      'unsupported',
      'cancelled',
      'failed',
      'consumed',
      'expired'
    )
  ),
  CONSTRAINT chat_upload_draft_tenant_id_unique UNIQUE (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_chat_upload_draft_owner_active
  ON public.chat_upload_draft (tenant_id, user_id, thread_id, created_at DESC)
  WHERE consumed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_chat_upload_draft_expiry
  ON public.chat_upload_draft (expires_at)
  WHERE consumed_at IS NULL;

ALTER TABLE public.chat_message_attachments
  ADD COLUMN IF NOT EXISTS asset_version_id UUID NULL REFERENCES public.asset_versions(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS filename_snapshot TEXT NULL,
  ADD COLUMN IF NOT EXISTS mime_snapshot TEXT NULL,
  ADD COLUMN IF NOT EXISTS size_bytes_snapshot BIGINT NULL,
  ADD COLUMN IF NOT EXISTS display_order INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS uploaded_by UUID NULL,
  ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.chat_message_attachments
  DROP CONSTRAINT IF EXISTS chat_message_attachments_type_check;
ALTER TABLE public.chat_message_attachments
  ADD CONSTRAINT chat_message_attachments_type_check
  CHECK (type IN ('run', 'evidence_research', 'asset'));

ALTER TABLE public.chat_message_attachments
  DROP CONSTRAINT IF EXISTS chat_message_attachments_asset_shape_check;
ALTER TABLE public.chat_message_attachments
  ADD CONSTRAINT chat_message_attachments_asset_shape_check
  CHECK (
    type <> 'asset' OR (
      asset_version_id IS NOT NULL AND
      filename_snapshot IS NOT NULL AND
      mime_snapshot IS NOT NULL AND
      size_bytes_snapshot IS NOT NULL AND
      size_bytes_snapshot > 0
    )
  );

CREATE INDEX IF NOT EXISTS idx_chat_message_attachments_asset
  ON public.chat_message_attachments (tenant_id, ref_id, asset_version_id)
  WHERE type = 'asset';

INSERT INTO public.chat_message_attachments (
  id,
  tenant_id,
  message_id,
  type,
  ref_id,
  asset_version_id,
  filename_snapshot,
  mime_snapshot,
  size_bytes_snapshot,
  display_order,
  uploaded_by,
  metadata_json,
  created_at
)
SELECT
  gen_random_uuid(),
  thread.tenant_id,
  message.id,
  'asset',
  asset.id,
  version.id,
  COALESCE(NULLIF(upload.item ->> 'filename', ''), version.filename),
  COALESCE(NULLIF(upload.item ->> 'mime', ''), version.mime),
  COALESCE(
    CASE
      WHEN (upload.item ->> 'size_bytes') ~ '^[0-9]+$'
        THEN (upload.item ->> 'size_bytes')::bigint
      ELSE NULL
    END,
    version.size_bytes
  ),
  GREATEST(upload.ordinality::integer - 1, 0),
  thread.owner_user_id,
  jsonb_build_object(
    'legacy_backfill', true,
    'legacy_source', 'chat_messages.used_snippets.chat_uploads'
  ),
  message.created_at
FROM public.chat_messages AS message
JOIN public.chat_threads AS thread
  ON thread.id = message.thread_id
CROSS JOIN LATERAL jsonb_array_elements(
  CASE
    WHEN jsonb_typeof(message.used_snippets) = 'array'
      THEN message.used_snippets
    ELSE '[]'::jsonb
  END
) AS snippet(item)
CROSS JOIN LATERAL jsonb_array_elements(
  CASE
    WHEN jsonb_typeof(snippet.item -> 'uploaded_assets') = 'array'
      THEN snippet.item -> 'uploaded_assets'
    ELSE '[]'::jsonb
  END
) WITH ORDINALITY AS upload(item, ordinality)
JOIN public.assets AS asset
  ON asset.tenant_id = thread.tenant_id
  AND asset.id = CASE
    WHEN (upload.item ->> 'asset_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN (upload.item ->> 'asset_id')::uuid
    ELSE NULL
  END
  AND asset.deleted_at IS NULL
JOIN public.asset_versions AS version
  ON version.asset_id = asset.id
  AND version.id = CASE
    WHEN (upload.item ->> 'asset_version_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN (upload.item ->> 'asset_version_id')::uuid
    ELSE NULL
  END
  AND version.deleted_at IS NULL
WHERE
  (snippet.item ->> 'type' = 'chat_uploads' OR snippet.item ->> 'source' = 'chat_input_uploads')
  AND COALESCE(
    CASE
      WHEN (upload.item ->> 'size_bytes') ~ '^[0-9]+$'
        THEN (upload.item ->> 'size_bytes')::bigint
      ELSE NULL
    END,
    version.size_bytes,
    0
  ) > 0
ON CONFLICT (message_id, type, ref_id) DO NOTHING;

ALTER TABLE public.asset_text
  ADD COLUMN IF NOT EXISTS text_search TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS char_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS content_hash TEXT NULL,
  ADD COLUMN IF NOT EXISTS coverage_status TEXT NOT NULL DEFAULT 'legacy_exact_available',
  ADD COLUMN IF NOT EXISTS extraction_version TEXT NOT NULL DEFAULT 'legacy.asset_text.v0',
  ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_asset_text_search_v2
  ON public.asset_text USING GIN (to_tsvector('simple', text_search));
CREATE INDEX IF NOT EXISTS idx_asset_versions_checksum_size
  ON public.asset_versions (checksum, size_bytes)
  WHERE checksum IS NOT NULL AND deleted_at IS NULL;

WITH ranked_active_jobs AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY tenant_id, asset_version_id, job_type
      ORDER BY
        CASE status WHEN 'running' THEN 0 ELSE 1 END,
        created_at ASC,
        id ASC
    ) AS row_number
  FROM public.asset_processing_jobs
  WHERE status IN ('pending', 'running')
    AND job_type IN ('text_extract', 'ocr')
)
UPDATE public.asset_processing_jobs AS job
SET
  status = 'failed',
  locked_at = NULL,
  locked_by = NULL,
  finished_at = NOW(),
  last_error = jsonb_build_object(
    'code', 'DUPLICATE_ACTIVE_EXTRACTION_JOB_RECONCILED',
    'message', 'A newer migration kept one active extraction job and retired this duplicate.'
  ),
  updated_at = NOW()
FROM ranked_active_jobs AS ranked
WHERE job.id = ranked.id
  AND ranked.row_number > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_processing_jobs_one_active_extract
  ON public.asset_processing_jobs (tenant_id, asset_version_id, job_type)
  WHERE status IN ('pending', 'running') AND job_type IN ('text_extract', 'ocr');

CREATE TABLE IF NOT EXISTS public.asset_text_segment (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES public.assets(id) ON DELETE CASCADE,
  asset_version_id UUID NOT NULL REFERENCES public.asset_versions(id) ON DELETE CASCADE,
  segment_index INTEGER NOT NULL CHECK (segment_index >= 0),
  segment_kind TEXT NOT NULL DEFAULT 'text',
  text_exact TEXT NOT NULL,
  text_search TEXT NOT NULL DEFAULT '',
  char_start BIGINT NOT NULL CHECK (char_start >= 0),
  char_end BIGINT NOT NULL CHECK (char_end >= char_start),
  page_number INTEGER NULL CHECK (page_number IS NULL OR page_number > 0),
  sheet_name TEXT NULL,
  row_start INTEGER NULL,
  row_end INTEGER NULL,
  extraction_version TEXT NOT NULL DEFAULT 'asset_text.v1',
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[a-f0-9]{64}$'),
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT asset_text_segment_version_index_unique UNIQUE (asset_version_id, segment_index)
);

CREATE INDEX IF NOT EXISTS idx_asset_text_segment_tenant_version
  ON public.asset_text_segment (tenant_id, asset_version_id, segment_index);
CREATE INDEX IF NOT EXISTS idx_asset_text_segment_search
  ON public.asset_text_segment USING GIN (to_tsvector('simple', text_search));

ALTER TABLE public.chat_upload_draft ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_upload_draft FORCE ROW LEVEL SECURITY;
ALTER TABLE public.asset_text_segment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_text_segment FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.chat_upload_draft TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.asset_text_segment TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.chat_upload_draft;
CREATE POLICY sara_app_tenant_isolation ON public.chat_upload_draft
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.asset_text_segment;
CREATE POLICY sara_app_tenant_isolation ON public.asset_text_segment
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.asset_text_segment;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.chat_upload_draft;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.asset_text_segment FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.chat_upload_draft FROM sara_app;
DROP TABLE IF EXISTS public.asset_text_segment;
DROP INDEX IF EXISTS public.idx_asset_processing_jobs_one_active_extract;
DROP INDEX IF EXISTS public.idx_asset_versions_checksum_size;
DROP INDEX IF EXISTS public.idx_asset_text_search_v2;
ALTER TABLE public.asset_text
  DROP COLUMN IF EXISTS metadata_json,
  DROP COLUMN IF EXISTS extraction_version,
  DROP COLUMN IF EXISTS coverage_status,
  DROP COLUMN IF EXISTS content_hash,
  DROP COLUMN IF EXISTS char_count,
  DROP COLUMN IF EXISTS text_search;
DROP INDEX IF EXISTS public.idx_chat_message_attachments_asset;
WITH attachment_snapshots AS (
  SELECT
    attachment.message_id,
    jsonb_agg(
      jsonb_build_object(
        'asset_id', attachment.ref_id,
        'asset_version_id', attachment.asset_version_id,
        'filename', attachment.filename_snapshot,
        'mime', attachment.mime_snapshot,
        'size_bytes', attachment.size_bytes_snapshot,
        'display_order', attachment.display_order,
        'uploaded_by', attachment.uploaded_by,
        'metadata', attachment.metadata_json
      )
      ORDER BY attachment.display_order, attachment.created_at, attachment.id
    ) AS uploaded_assets
  FROM public.chat_message_attachments AS attachment
  WHERE attachment.type = 'asset'
  GROUP BY attachment.message_id
)
UPDATE public.chat_messages AS message
SET used_snippets =
  CASE
    WHEN jsonb_typeof(message.used_snippets) = 'array'
      THEN message.used_snippets
    ELSE '[]'::jsonb
  END ||
  jsonb_build_array(
    jsonb_build_object(
      'type', 'chat_uploads',
      'source', 'chat_uploads_v1_rollback',
      'uploaded_assets', snapshot.uploaded_assets
    )
  )
FROM attachment_snapshots AS snapshot
WHERE message.id = snapshot.message_id
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(message.used_snippets) = 'array'
          THEN message.used_snippets
        ELSE '[]'::jsonb
      END
    ) AS snippet(item)
    WHERE snippet.item ->> 'source' = 'chat_uploads_v1_rollback'
  );
DELETE FROM public.chat_message_attachments WHERE type = 'asset';
ALTER TABLE public.chat_message_attachments
  DROP CONSTRAINT IF EXISTS chat_message_attachments_asset_shape_check;
ALTER TABLE public.chat_message_attachments
  DROP CONSTRAINT IF EXISTS chat_message_attachments_type_check;
ALTER TABLE public.chat_message_attachments
  ADD CONSTRAINT chat_message_attachments_type_check
  CHECK (type IN ('run', 'evidence_research'));
ALTER TABLE public.chat_message_attachments
  DROP COLUMN IF EXISTS metadata_json,
  DROP COLUMN IF EXISTS uploaded_by,
  DROP COLUMN IF EXISTS display_order,
  DROP COLUMN IF EXISTS size_bytes_snapshot,
  DROP COLUMN IF EXISTS mime_snapshot,
  DROP COLUMN IF EXISTS filename_snapshot,
  DROP COLUMN IF EXISTS asset_version_id;
DROP TABLE IF EXISTS public.chat_upload_draft;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
