export const up = `
ALTER TABLE note_versions
  ADD COLUMN IF NOT EXISTS is_checkpoint BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE note_versions
  ADD COLUMN IF NOT EXISTS checkpoint_label TEXT;

ALTER TABLE note_versions
  ADD COLUMN IF NOT EXISTS checkpoint_note TEXT;

CREATE INDEX IF NOT EXISTS idx_note_versions_tenant_note_checkpoint
  ON note_versions(tenant_id, note_id, is_checkpoint, version_number DESC);
`

export const down = `
DROP INDEX IF EXISTS idx_note_versions_tenant_note_checkpoint;

ALTER TABLE note_versions DROP COLUMN IF EXISTS checkpoint_note;
ALTER TABLE note_versions DROP COLUMN IF EXISTS checkpoint_label;
ALTER TABLE note_versions DROP COLUMN IF EXISTS is_checkpoint;
`
