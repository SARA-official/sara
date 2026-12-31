/**
 * Migration: add missing name/gender fields to user_profiles
 *
 * Some profile write paths persist first_name/last_name/gender directly
 * to user_profiles. This migration ensures those columns exist everywhere.
 */

export const up = `
ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS first_name TEXT,
  ADD COLUMN IF NOT EXISTS last_name TEXT,
  ADD COLUMN IF NOT EXISTS gender TEXT;
`

export const down = `
ALTER TABLE user_profiles
  DROP COLUMN IF EXISTS gender,
  DROP COLUMN IF EXISTS last_name,
  DROP COLUMN IF EXISTS first_name;
`
