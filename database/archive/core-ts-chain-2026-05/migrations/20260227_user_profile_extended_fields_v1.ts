/**
 * Migration: extend user_profiles with global personal profile fields
 */

export const up = `
ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS title_before TEXT,
  ADD COLUMN IF NOT EXISTS title_after TEXT,
  ADD COLUMN IF NOT EXISTS birthday DATE,
  ADD COLUMN IF NOT EXISTS secondary_languages JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS base_communication_tone TEXT,
  ADD COLUMN IF NOT EXISTS core_competencies JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS key_achievements TEXT,
  ADD COLUMN IF NOT EXISTS personal_mission_statement TEXT,
  ADD COLUMN IF NOT EXISTS public_bio_short TEXT,
  ADD COLUMN IF NOT EXISTS public_bio_long TEXT,
  ADD COLUMN IF NOT EXISTS public_speaking_media_presence BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS personal_website TEXT,
  ADD COLUMN IF NOT EXISTS linkedin_profile_url TEXT,
  ADD COLUMN IF NOT EXISTS other_personal_links JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS default_signature_template TEXT,
  ADD COLUMN IF NOT EXISTS personal_values JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS long_term_vision TEXT,
  ADD COLUMN IF NOT EXISTS personal_risk_tolerance TEXT,
  ADD COLUMN IF NOT EXISTS global_ai_autonomy_preference TEXT;
`

export const down = `
ALTER TABLE user_profiles
  DROP COLUMN IF EXISTS global_ai_autonomy_preference,
  DROP COLUMN IF EXISTS personal_risk_tolerance,
  DROP COLUMN IF EXISTS long_term_vision,
  DROP COLUMN IF EXISTS personal_values,
  DROP COLUMN IF EXISTS default_signature_template,
  DROP COLUMN IF EXISTS other_personal_links,
  DROP COLUMN IF EXISTS linkedin_profile_url,
  DROP COLUMN IF EXISTS personal_website,
  DROP COLUMN IF EXISTS public_speaking_media_presence,
  DROP COLUMN IF EXISTS public_bio_long,
  DROP COLUMN IF EXISTS public_bio_short,
  DROP COLUMN IF EXISTS personal_mission_statement,
  DROP COLUMN IF EXISTS key_achievements,
  DROP COLUMN IF EXISTS core_competencies,
  DROP COLUMN IF EXISTS base_communication_tone,
  DROP COLUMN IF EXISTS secondary_languages,
  DROP COLUMN IF EXISTS birthday,
  DROP COLUMN IF EXISTS title_after,
  DROP COLUMN IF EXISTS title_before;
`
