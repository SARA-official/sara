-- Add preferred_language column to person table
-- This addresses the gap where formality (du/Sie) is German-specific
-- but we had no way to track which language the person actually speaks

-- Add preferred_language column with default 'de' (German)
ALTER TABLE person ADD COLUMN IF NOT EXISTS preferred_language TEXT DEFAULT 'de';

-- Update any existing NULL values to 'unknown' before adding constraint
UPDATE person SET preferred_language = 'unknown' WHERE preferred_language IS NULL;

-- Add check constraint for valid language codes (ISO 639-1)
ALTER TABLE person ADD CONSTRAINT person_preferred_language_check
  CHECK (preferred_language IN ('de', 'en', 'fr', 'es', 'it', 'unknown'));

-- Add comment for documentation
COMMENT ON COLUMN person.preferred_language IS 'Preferred communication language (ISO 639-1): de (German), en (English), fr (French), es (Spanish), it (Italian), unknown (not yet determined)';

-- Create index for filtering by language (useful for targeted campaigns)
CREATE INDEX IF NOT EXISTS idx_person_preferred_language ON person(preferred_language);
