/**
 * Asset text extraction attempts v1.
 *
 * Stores native/OCR extraction outcomes separately from canonical asset_text so
 * failed or empty attempts cannot masquerade as readable asset text.
 */

export const up = `
CREATE TABLE IF NOT EXISTS public.asset_text_extraction_attempt (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES public.assets(id) ON DELETE CASCADE,
  asset_version_id UUID NOT NULL REFERENCES public.asset_versions(id) ON DELETE CASCADE,
  asset_processing_job_id UUID REFERENCES public.asset_processing_jobs(id) ON DELETE SET NULL,

  source public.asset_text_source_enum NOT NULL,
  status TEXT NOT NULL,
  quality_state TEXT NOT NULL,

  char_count INTEGER NOT NULL DEFAULT 0 CHECK (char_count >= 0),
  normalized_char_count INTEGER NOT NULL DEFAULT 0 CHECK (normalized_char_count >= 0),
  page_count INTEGER CHECK (page_count IS NULL OR page_count >= 0),
  confidence REAL,

  warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  errors_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT asset_text_extraction_attempt_status_check CHECK (
    status IN ('completed', 'completed_empty', 'skipped', 'failed')
  ),
  CONSTRAINT asset_text_extraction_attempt_quality_check CHECK (
    quality_state IN ('usable', 'weak', 'completed_empty', 'skipped', 'failed')
  ),
  CONSTRAINT asset_text_extraction_attempt_confidence_check CHECK (
    confidence IS NULL OR (confidence >= 0 AND confidence <= 1)
  ),
  CONSTRAINT asset_text_extraction_attempt_warnings_array CHECK (
    jsonb_typeof(warnings_json) = 'array'
  ),
  CONSTRAINT asset_text_extraction_attempt_errors_array CHECK (
    jsonb_typeof(errors_json) = 'array'
  ),
  CONSTRAINT asset_text_extraction_attempt_metadata_object CHECK (
    jsonb_typeof(metadata) = 'object'
  )
);

CREATE INDEX IF NOT EXISTS idx_asset_text_extraction_attempt_version_created
  ON public.asset_text_extraction_attempt(asset_version_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_asset_text_extraction_attempt_asset_created
  ON public.asset_text_extraction_attempt(asset_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_asset_text_extraction_attempt_quality
  ON public.asset_text_extraction_attempt(tenant_id, quality_state, created_at DESC);
`

export const down = `
DROP TABLE IF EXISTS public.asset_text_extraction_attempt;
`
