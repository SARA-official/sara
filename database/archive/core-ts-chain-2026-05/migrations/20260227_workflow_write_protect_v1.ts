/**
 * Migration: workflow write-protect (v1)
 *
 * Adds workflow-level write protection to block authoring mutations while still
 * allowing run and enable/disable operations.
 */

export const up = `
ALTER TABLE automation
  ADD COLUMN IF NOT EXISTS write_protected BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS write_protected_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS write_protected_by UUID NULL;
`

export const down = `
ALTER TABLE automation
  DROP COLUMN IF EXISTS write_protected_by,
  DROP COLUMN IF EXISTS write_protected_at,
  DROP COLUMN IF EXISTS write_protected;
`
