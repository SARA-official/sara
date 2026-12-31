/**
 * DAM v1 schema
 *
 * Implements the Digital Asset Management foundation:
 * - metadata tables (assets, versions, tags/folders, links, audit)
 * - provenance + dedup (asset_sources)
 * - processing queue tables for derivatives/text/OCR
 * - attachment->DAM FK wiring
 */

export const up = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'asset_status_enum') THEN
    CREATE TYPE asset_status_enum AS ENUM ('uploading', 'uploaded', 'processing', 'ready', 'failed', 'deleted', 'ingesting');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'asset_version_status_enum') THEN
    CREATE TYPE asset_version_status_enum AS ENUM ('uploading', 'uploaded', 'processing', 'ready', 'failed', 'deleted');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'asset_text_source_enum') THEN
    CREATE TYPE asset_text_source_enum AS ENUM ('pdf_native', 'ocr', 'docx', 'xlsx', 'pptx', 'txt', 'html', 'unknown');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'asset_audit_action_enum') THEN
    CREATE TYPE asset_audit_action_enum AS ENUM (
      'upload',
      'upload_finalize',
      'view',
      'download',
      'update',
      'delete',
      'version_create',
      'version_delete',
      'ingest_init',
      'ingest_finalize',
      'process'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'asset_processing_job_type_enum') THEN
    CREATE TYPE asset_processing_job_type_enum AS ENUM ('image_transform', 'pdf_preview', 'text_extract', 'ocr', 'attachment_ingest');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'asset_processing_job_status_enum') THEN
    CREATE TYPE asset_processing_job_status_enum AS ENUM ('pending', 'running', 'completed', 'failed', 'dead_letter');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'asset_derivative_status_enum') THEN
    CREATE TYPE asset_derivative_status_enum AS ENUM ('pending', 'ready', 'failed', 'skipped');
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  owner_id UUID NOT NULL,
  title TEXT,
  description TEXT,
  original_filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes BIGINT,
  read_only BOOLEAN NOT NULL DEFAULT FALSE,
  no_ai_usage BOOLEAN NOT NULL DEFAULT FALSE,
  current_version INTEGER NOT NULL DEFAULT 0 CHECK (current_version >= 0),
  status asset_status_enum NOT NULL DEFAULT 'uploading',
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_assets_tenant_created ON assets(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assets_tenant_owner ON assets(tenant_id, owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assets_tenant_mime ON assets(tenant_id, mime);
DROP TRIGGER IF EXISTS assets_set_updated_at ON assets;
CREATE TRIGGER assets_set_updated_at BEFORE UPDATE ON assets FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS asset_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  storage_bucket TEXT NOT NULL DEFAULT 'assets',
  storage_path TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size_bytes BIGINT,
  checksum TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  status asset_version_status_enum NOT NULL DEFAULT 'uploading',
  created_by UUID NOT NULL,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (asset_id, version_number),
  UNIQUE (storage_bucket, storage_path)
);
CREATE INDEX IF NOT EXISTS idx_asset_versions_asset_created ON asset_versions(asset_id, version_number DESC);
DROP TRIGGER IF EXISTS asset_versions_set_updated_at ON asset_versions;
CREATE TRIGGER asset_versions_set_updated_at BEFORE UPDATE ON asset_versions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS asset_text (
  asset_version_id UUID PRIMARY KEY REFERENCES asset_versions(id) ON DELETE CASCADE,
  text_plain TEXT NOT NULL,
  text_source asset_text_source_enum NOT NULL,
  confidence REAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_asset_text_confidence CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1))
);
CREATE INDEX IF NOT EXISTS idx_asset_text_search ON asset_text USING GIN (to_tsvector('simple', text_plain));
DROP TRIGGER IF EXISTS asset_text_set_updated_at ON asset_text;
CREATE TRIGGER asset_text_set_updated_at BEFORE UPDATE ON asset_text FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS asset_folders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  parent_id UUID REFERENCES asset_folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_by UUID NOT NULL,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_folders_unique_active_name
  ON asset_folders(tenant_id, parent_id, lower(name))
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_asset_folders_tenant_parent ON asset_folders(tenant_id, parent_id);
DROP TRIGGER IF EXISTS asset_folders_set_updated_at ON asset_folders;
CREATE TRIGGER asset_folders_set_updated_at BEFORE UPDATE ON asset_folders FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS asset_folder_map (
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  folder_id UUID NOT NULL REFERENCES asset_folders(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (asset_id, folder_id)
);
CREATE INDEX IF NOT EXISTS idx_asset_folder_map_folder ON asset_folder_map(folder_id, asset_id);

CREATE TABLE IF NOT EXISTS asset_tags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_tags_unique_active_name
  ON asset_tags(tenant_id, lower(name))
  WHERE deleted_at IS NULL;
DROP TRIGGER IF EXISTS asset_tags_set_updated_at ON asset_tags;
CREATE TRIGGER asset_tags_set_updated_at BEFORE UPDATE ON asset_tags FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS asset_tag_map (
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  tag_id UUID NOT NULL REFERENCES asset_tags(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (asset_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_asset_tag_map_tag ON asset_tag_map(tag_id, asset_id);

CREATE TABLE IF NOT EXISTS asset_entity_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (asset_id, entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_asset_entity_links_lookup ON asset_entity_links(entity_type, entity_id);

CREATE TABLE IF NOT EXISTS asset_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  asset_version_id UUID REFERENCES asset_versions(id) ON DELETE SET NULL,
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  action asset_audit_action_enum NOT NULL,
  actor_id UUID,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'system')),
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_asset_audit_log_asset ON asset_audit_log(asset_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_asset_audit_log_tenant ON asset_audit_log(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS asset_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  source_provider provider_enum NOT NULL,
  source_account_id UUID REFERENCES integration_account(id) ON DELETE SET NULL,
  source_object_id TEXT NOT NULL,
  source_parent_type TEXT,
  source_parent_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_provider, source_account_id, source_object_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_asset_sources_unique_with_nullable_account
  ON asset_sources(
    source_provider,
    COALESCE(source_account_id, '00000000-0000-0000-0000-000000000000'::uuid),
    source_object_id
  );
CREATE INDEX IF NOT EXISTS idx_asset_sources_asset_id ON asset_sources(asset_id);

CREATE TABLE IF NOT EXISTS asset_processing_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  asset_version_id UUID NOT NULL REFERENCES asset_versions(id) ON DELETE CASCADE,
  job_type asset_processing_job_type_enum NOT NULL,
  status asset_processing_job_status_enum NOT NULL DEFAULT 'pending',
  priority INTEGER NOT NULL DEFAULT 100,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  not_before TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  locked_by TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  last_error JSONB,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_asset_processing_jobs_pending
  ON asset_processing_jobs(status, not_before, priority, created_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_asset_processing_jobs_asset_version ON asset_processing_jobs(asset_version_id, created_at DESC);
DROP TRIGGER IF EXISTS asset_processing_jobs_set_updated_at ON asset_processing_jobs;
CREATE TRIGGER asset_processing_jobs_set_updated_at BEFORE UPDATE ON asset_processing_jobs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS asset_derivatives (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_version_id UUID NOT NULL REFERENCES asset_versions(id) ON DELETE CASCADE,
  variant TEXT NOT NULL,
  storage_bucket TEXT NOT NULL DEFAULT 'assets',
  storage_path TEXT NOT NULL,
  mime TEXT,
  width INTEGER,
  height INTEGER,
  size_bytes BIGINT,
  status asset_derivative_status_enum NOT NULL DEFAULT 'pending',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (asset_version_id, variant)
);
CREATE INDEX IF NOT EXISTS idx_asset_derivatives_asset_version ON asset_derivatives(asset_version_id);
DROP TRIGGER IF EXISTS asset_derivatives_set_updated_at ON asset_derivatives;
CREATE TRIGGER asset_derivatives_set_updated_at BEFORE UPDATE ON asset_derivatives FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'email_attachment_asset_id_fkey'
  ) THEN
    ALTER TABLE email_attachment
      ADD CONSTRAINT email_attachment_asset_id_fkey
      FOREIGN KEY (asset_id)
      REFERENCES assets(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'email_attachment_asset_version_id_fkey'
  ) THEN
    ALTER TABLE email_attachment
      ADD CONSTRAINT email_attachment_asset_version_id_fkey
      FOREIGN KEY (asset_version_id)
      REFERENCES asset_versions(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'email_attachment_asset_ref_coherence'
  ) THEN
    ALTER TABLE email_attachment
      ADD CONSTRAINT email_attachment_asset_ref_coherence
      CHECK (asset_version_id IS NULL OR asset_id IS NOT NULL);
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_email_attachment_inline
  ON email_attachment(email_message_id, is_inline);
`

export const down = `
DROP INDEX IF EXISTS idx_email_attachment_inline;

ALTER TABLE email_attachment
  DROP CONSTRAINT IF EXISTS email_attachment_asset_ref_coherence;

ALTER TABLE email_attachment
  DROP CONSTRAINT IF EXISTS email_attachment_asset_version_id_fkey;

ALTER TABLE email_attachment
  DROP CONSTRAINT IF EXISTS email_attachment_asset_id_fkey;

DROP TRIGGER IF EXISTS asset_derivatives_set_updated_at ON asset_derivatives;
DROP TABLE IF EXISTS asset_derivatives;

DROP TRIGGER IF EXISTS asset_processing_jobs_set_updated_at ON asset_processing_jobs;
DROP TABLE IF EXISTS asset_processing_jobs;

DROP TABLE IF EXISTS asset_sources;
DROP TABLE IF EXISTS asset_audit_log;
DROP TABLE IF EXISTS asset_entity_links;
DROP TABLE IF EXISTS asset_tag_map;

DROP TRIGGER IF EXISTS asset_tags_set_updated_at ON asset_tags;
DROP TABLE IF EXISTS asset_tags;

DROP TABLE IF EXISTS asset_folder_map;

DROP TRIGGER IF EXISTS asset_folders_set_updated_at ON asset_folders;
DROP TABLE IF EXISTS asset_folders;

DROP TRIGGER IF EXISTS asset_text_set_updated_at ON asset_text;
DROP TABLE IF EXISTS asset_text;

DROP TRIGGER IF EXISTS asset_versions_set_updated_at ON asset_versions;
DROP TABLE IF EXISTS asset_versions;

DROP TRIGGER IF EXISTS assets_set_updated_at ON assets;
DROP TABLE IF EXISTS assets;

DROP TYPE IF EXISTS asset_derivative_status_enum;
DROP TYPE IF EXISTS asset_processing_job_status_enum;
DROP TYPE IF EXISTS asset_processing_job_type_enum;
DROP TYPE IF EXISTS asset_audit_action_enum;
DROP TYPE IF EXISTS asset_text_source_enum;
DROP TYPE IF EXISTS asset_version_status_enum;
DROP TYPE IF EXISTS asset_status_enum;
`
