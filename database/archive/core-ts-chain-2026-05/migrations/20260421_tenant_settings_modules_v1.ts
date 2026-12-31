/**
 * Migration: Tenant settings modules v1
 *
 * Ensures tenant.settings exists for tenant-wide UI/runtime module configuration.
 */

export const up = `
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'tenant'
      AND column_name = 'settings'
  ) THEN
    ALTER TABLE tenant
      ADD COLUMN settings JSONB NOT NULL DEFAULT '{}'::jsonb;
  END IF;
END
$$;
`

export const down = `
-- no-op: tenant.settings is shared by multiple runtime features and should not be dropped
`
