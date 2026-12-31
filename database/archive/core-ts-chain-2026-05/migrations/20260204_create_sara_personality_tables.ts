/**
 * Create Sara Personality Tables Migration
 *
 * Creates tables for managing system prompts and AI modes.
 * - prompt_profiles: Multiple profiles support
 * - system_prompts: Versioned system prompts
 * - ai_modes: AI behavior modes
 * - ai_mode_versions: Mode version history
 */

import { readFileSync } from 'fs';
import { join } from 'path';

export const up = readFileSync(join(__dirname, '../../../../supabase/migrations/20260204120000_create_sara_personality.sql'), 'utf-8');

export const down = `
-- Drop tables in reverse order of creation
DROP TABLE IF EXISTS ai_mode_versions CASCADE;
DROP TABLE IF EXISTS ai_modes CASCADE;
DROP TABLE IF EXISTS system_prompts CASCADE;
DROP TABLE IF EXISTS prompt_profiles CASCADE;

-- Drop trigger function
DROP FUNCTION IF EXISTS update_updated_at_column CASCADE;
`;
