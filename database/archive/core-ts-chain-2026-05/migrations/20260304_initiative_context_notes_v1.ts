/**
 * Migration: initiative context snippets (private/public, ordered)
 */

export const up = `
CREATE TABLE IF NOT EXISTS initiative_context_note (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  initiative_id UUID NOT NULL REFERENCES initiative(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES hats(id) ON DELETE CASCADE,
  title TEXT NULL,
  content TEXT NOT NULL,
  is_private BOOLEAN NOT NULL DEFAULT false,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_initiative_context_note_initiative_sort
  ON initiative_context_note (initiative_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_initiative_context_note_tenant_hat
  ON initiative_context_note (tenant_id, hat_id);
`

export const down = `
DROP INDEX IF EXISTS idx_initiative_context_note_tenant_hat;
DROP INDEX IF EXISTS idx_initiative_context_note_initiative_sort;
DROP TABLE IF EXISTS initiative_context_note;
`
