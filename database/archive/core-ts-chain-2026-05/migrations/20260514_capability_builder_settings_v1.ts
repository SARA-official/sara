/**
 * Capability Builder Settings v1.
 *
 * Stores tenant-wide builder profiles for capability step, loop, field, and
 * prompt configuration. Profiles are explicit drafts until activated; only one
 * active profile may affect future capability builds.
 */

export const up = `
CREATE TABLE IF NOT EXISTS capability_builder_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  is_builtin_default BOOLEAN NOT NULL DEFAULT FALSE,
  config_json JSONB NOT NULL DEFAULT '{"version":"2026-05-14.v1","steps":[]}'::jsonb,
  config_hash TEXT NOT NULL,
  created_by_user_id UUID NULL,
  activated_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT capability_builder_settings_status_check CHECK (
    status IN ('draft', 'active', 'archived')
  ),
  CONSTRAINT capability_builder_settings_config_object CHECK (
    jsonb_typeof(config_json) = 'object'
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_builder_settings_active
  ON capability_builder_settings (tenant_id)
  WHERE status = 'active';

CREATE UNIQUE INDEX IF NOT EXISTS idx_capability_builder_settings_builtin_default
  ON capability_builder_settings (tenant_id)
  WHERE is_builtin_default = TRUE;

CREATE INDEX IF NOT EXISTS idx_capability_builder_settings_tenant_status
  ON capability_builder_settings (tenant_id, status, updated_at DESC);
`

export const down = `
DROP TABLE IF EXISTS capability_builder_settings;
`
