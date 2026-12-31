/**
 * Migration: Email Message Rspamd Columns
 *
 * Adds explicit persisted fields for Rspamd scan output.
 * These fields are written by spam lane executor and consumed by preview/UI/feed logic.
 */

export const up = `
ALTER TABLE email_message
  ADD COLUMN IF NOT EXISTS rspamd_score DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS rspamd_required_score DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS rspamd_action TEXT,
  ADD COLUMN IF NOT EXISTS rspamd_symbols JSONB,
  ADD COLUMN IF NOT EXISTS rspamd_scanned_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_email_message_rspamd_scanned_at
  ON email_message (tenant_id, rspamd_scanned_at DESC NULLS LAST)
  WHERE deleted_at IS NULL
    AND sync_state = 'active';
`

export const down = `
DROP INDEX IF EXISTS idx_email_message_rspamd_scanned_at;

ALTER TABLE email_message
  DROP COLUMN IF EXISTS rspamd_scanned_at,
  DROP COLUMN IF EXISTS rspamd_symbols,
  DROP COLUMN IF EXISTS rspamd_action,
  DROP COLUMN IF EXISTS rspamd_required_score,
  DROP COLUMN IF EXISTS rspamd_score;
`

