/**
 * Notes v1 schema
 *
 * Adds Evernote-style note metadata + linking while storing markdown content in DAM assets.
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
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'asset_text_source_enum') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_enum e
      JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'asset_text_source_enum'
        AND e.enumlabel = 'md'
    ) THEN
      ALTER TYPE asset_text_source_enum ADD VALUE 'md';
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'note_status_enum') THEN
    CREATE TYPE note_status_enum AS ENUM ('active', 'archived', 'deleted');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'note_link_type_enum') THEN
    CREATE TYPE note_link_type_enum AS ENUM ('mention', 'related', 'source', 'attachment');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'note_link_created_by_enum') THEN
    CREATE TYPE note_link_created_by_enum AS ENUM ('user', 'ai_employee', 'system');
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS note_folder (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  parent_id UUID REFERENCES note_folder(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_note_folder_unique_active_name
  ON note_folder(tenant_id, parent_id, lower(name))
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_note_folder_tenant_parent
  ON note_folder(tenant_id, parent_id);
DROP TRIGGER IF EXISTS note_folder_set_updated_at ON note_folder;
CREATE TRIGGER note_folder_set_updated_at
BEFORE UPDATE ON note_folder
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  owner_id UUID NOT NULL,
  title TEXT NOT NULL,
  status note_status_enum NOT NULL DEFAULT 'active',
  pinned BOOLEAN NOT NULL DEFAULT FALSE,
  note_folder_id UUID REFERENCES note_folder(id) ON DELETE SET NULL,
  current_asset_id UUID REFERENCES assets(id) ON DELETE RESTRICT,
  current_asset_version_id UUID REFERENCES asset_versions(id) ON DELETE RESTRICT,
  preview_text TEXT,
  word_count INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  CONSTRAINT chk_notes_active_has_asset
    CHECK (
      status <> 'active'
      OR (
        current_asset_id IS NOT NULL
        AND current_asset_version_id IS NOT NULL
      )
    )
);
CREATE INDEX IF NOT EXISTS idx_notes_tenant_owner_updated
  ON notes(tenant_id, owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_tenant_status_updated
  ON notes(tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_tenant_pinned_updated
  ON notes(tenant_id, pinned, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_notes_tenant_folder_updated
  ON notes(tenant_id, note_folder_id, updated_at DESC);
CREATE TRIGGER notes_set_updated_at
BEFORE UPDATE ON notes
FOR EACH ROW
EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS note_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  note_id UUID NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  link_type note_link_type_enum NOT NULL DEFAULT 'related',
  created_by note_link_created_by_enum NOT NULL DEFAULT 'user',
  confidence_score REAL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_note_links_confidence
    CHECK (
      confidence_score IS NULL
      OR (confidence_score >= 0 AND confidence_score <= 1)
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_note_links_unique_target
  ON note_links(tenant_id, note_id, entity_type, entity_id, link_type);
CREATE INDEX IF NOT EXISTS idx_note_links_tenant_note
  ON note_links(tenant_id, note_id);
CREATE INDEX IF NOT EXISTS idx_note_links_tenant_entity
  ON note_links(tenant_id, entity_type, entity_id);

CREATE TABLE IF NOT EXISTS note_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  note_id UUID NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  asset_version_id UUID NOT NULL REFERENCES asset_versions(id) ON DELETE RESTRICT,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, note_id, version_number)
);
CREATE INDEX IF NOT EXISTS idx_note_versions_tenant_note
  ON note_versions(tenant_id, note_id, version_number DESC);
`

export const down = `
DROP TABLE IF EXISTS note_versions;
DROP TABLE IF EXISTS note_links;
DROP TABLE IF EXISTS notes;
DROP TABLE IF EXISTS note_folder;

DROP TYPE IF EXISTS note_link_created_by_enum;
DROP TYPE IF EXISTS note_link_type_enum;
DROP TYPE IF EXISTS note_status_enum;
`
