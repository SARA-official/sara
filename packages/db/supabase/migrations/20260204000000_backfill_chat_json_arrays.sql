-- Backfill chat JSON array fields to prevent null values
-- This migration is idempotent and can be run multiple times

-- Update chat_threads.detected_entities
UPDATE chat_threads
SET detected_entities = '[]'::jsonb
WHERE detected_entities IS NULL;

-- Update chat_messages.used_snippets
UPDATE chat_messages
SET used_snippets = '[]'::jsonb
WHERE used_snippets IS NULL;

-- Update chat_messages.sources
UPDATE chat_messages
SET sources = '[]'::jsonb
WHERE sources IS NULL;

-- Add comments documenting the fix
COMMENT ON COLUMN chat_threads.detected_entities IS 'JSON array of detected entities (defaults to empty array, never null)';
COMMENT ON COLUMN chat_messages.used_snippets IS 'JSON array of code snippets used in response (defaults to empty array, never null)';
COMMENT ON COLUMN chat_messages.sources IS 'JSON array of source references (defaults to empty array, never null)';
