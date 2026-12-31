-- Update person table schema to match People specification
-- This migration addresses:
-- 1. Change formality from (formal/neutral/casual) to (du/Sie/unknown)
-- 2. Add linkedin_url column
-- 3. Add tags column (JSONB)

-- Add linkedin_url column
ALTER TABLE person ADD COLUMN IF NOT EXISTS linkedin_url TEXT;

-- Add tags column (JSONB)
ALTER TABLE person ADD COLUMN IF NOT EXISTS tags JSONB DEFAULT '{}'::jsonb;

-- Drop old formality check constraint
ALTER TABLE person DROP CONSTRAINT IF EXISTS person_formality_check;

-- Add new formality check constraint with correct values (du, Sie, unknown)
-- First, update existing values to match new enum
UPDATE person SET formality = 'Sie' WHERE formality = 'formal';
UPDATE person SET formality = 'du' WHERE formality = 'casual';
UPDATE person SET formality = 'unknown' WHERE formality = 'neutral' OR formality NOT IN ('du', 'Sie');

-- Add the new check constraint
ALTER TABLE person ADD CONSTRAINT person_formality_check
    CHECK (formality IN ('du', 'Sie', 'unknown'));

-- Update default value
ALTER TABLE person ALTER COLUMN formality SET DEFAULT 'unknown';

-- Add indexes for new columns
CREATE INDEX IF NOT EXISTS idx_person_linkedin_url ON person(linkedin_url);
CREATE INDEX IF NOT EXISTS idx_person_tags ON person USING GIN (tags);

-- Add comments for documentation
COMMENT ON COLUMN person.linkedin_url IS 'LinkedIn profile URL';
COMMENT ON COLUMN person.tags IS 'Tags for categorization (e.g., "investor", "tech", "referral")';
COMMENT ON COLUMN person.formality IS 'German formality level: du (informal), Sie (formal), unknown (not yet determined)';
