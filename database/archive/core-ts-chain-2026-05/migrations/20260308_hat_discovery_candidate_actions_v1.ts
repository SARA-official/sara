/**
 * Candidate actionability fields for Hat Discovery Step 2 mapping.
 */

export const up = `
ALTER TABLE hat_discovery_candidate
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'proposed',
  ADD COLUMN IF NOT EXISTS applied_mode TEXT NULL,
  ADD COLUMN IF NOT EXISTS applied_hat_id UUID NULL REFERENCES hats(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS applied_by UUID NULL,
  ADD COLUMN IF NOT EXISTS applied_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS apply_notes_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS display_name TEXT NULL,
  ADD COLUMN IF NOT EXISTS name_source TEXT NULL,
  ADD COLUMN IF NOT EXISTS rename_reason TEXT NULL;

ALTER TABLE hat_discovery_candidate
  DROP CONSTRAINT IF EXISTS hat_discovery_candidate_status_check;

ALTER TABLE hat_discovery_candidate
  ADD CONSTRAINT hat_discovery_candidate_status_check
  CHECK (status IN ('proposed', 'applied', 'applied_existing', 'applied_new', 'applied_private', 'rejected'));

ALTER TABLE hat_discovery_candidate
  DROP CONSTRAINT IF EXISTS hat_discovery_candidate_applied_mode_check;

ALTER TABLE hat_discovery_candidate
  ADD CONSTRAINT hat_discovery_candidate_applied_mode_check
  CHECK (applied_mode IS NULL OR applied_mode IN ('existing', 'new', 'private'));

CREATE INDEX IF NOT EXISTS idx_hat_discovery_candidate_status
  ON hat_discovery_candidate (tenant_id, user_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_hat_discovery_candidate_applied_hat
  ON hat_discovery_candidate (tenant_id, applied_hat_id, updated_at DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_hat_discovery_candidate_applied_hat;
DROP INDEX IF EXISTS idx_hat_discovery_candidate_status;

ALTER TABLE hat_discovery_candidate
  DROP CONSTRAINT IF EXISTS hat_discovery_candidate_applied_mode_check;

ALTER TABLE hat_discovery_candidate
  DROP CONSTRAINT IF EXISTS hat_discovery_candidate_status_check;

ALTER TABLE hat_discovery_candidate
  DROP COLUMN IF EXISTS rename_reason,
  DROP COLUMN IF EXISTS name_source,
  DROP COLUMN IF EXISTS display_name,
  DROP COLUMN IF EXISTS apply_notes_json,
  DROP COLUMN IF EXISTS applied_at,
  DROP COLUMN IF EXISTS applied_by,
  DROP COLUMN IF EXISTS applied_hat_id,
  DROP COLUMN IF EXISTS applied_mode,
  DROP COLUMN IF EXISTS status;
`
