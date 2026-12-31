/**
 * Migration: add telegram provider to integration provider enum
 */

export const up = `
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_enum e
    JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'provider_enum'
      AND e.enumlabel = 'telegram'
  ) THEN
    ALTER TYPE provider_enum ADD VALUE 'telegram';
  END IF;
END $$;
`

export const down = `
-- No-op: removing enum values is destructive and not supported safely.
SELECT 1;
`
