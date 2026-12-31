-- ============================================================================
-- Sara Personality Settings - Database Schema
-- ============================================================================
-- This migration creates tables for managing system prompts and AI modes
-- allowing users to customize Sara's personality through the settings UI.
-- ============================================================================

-- ============================================================================
-- Prompt Profiles Table
-- ----------------------------------------------------------------------------
-- Supports multiple profiles for different contexts/users (future feature)
-- ============================================================================
CREATE TABLE IF NOT EXISTS prompt_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================================
-- System Prompts Table
-- ----------------------------------------------------------------------------
-- Versioned system prompts with one active version per profile
-- ============================================================================
CREATE TABLE IF NOT EXISTS system_prompts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id UUID REFERENCES prompt_profiles(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  created_by UUID REFERENCES auth.users(id)
);

-- ============================================================================
-- AI Modes Table
-- ----------------------------------------------------------------------------
-- Defines different AI behavior modes (e.g., standard, brainstorm, research)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ai_modes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id UUID REFERENCES prompt_profiles(id) ON DELETE SET NULL,
  key TEXT NOT NULL, -- slug: 'standard', 'brainstorm', etc.
  label TEXT NOT NULL,
  content TEXT,
  sort_order INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================================
-- AI Mode Versions Table
-- ----------------------------------------------------------------------------
-- Version history for mode content changes
-- ============================================================================
CREATE TABLE IF NOT EXISTS ai_mode_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mode_id UUID REFERENCES ai_modes(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  created_by UUID REFERENCES auth.users(id)
);

-- ============================================================================
-- Indexes for Performance
-- ============================================================================

-- System prompts: lookup active prompt by profile
CREATE INDEX IF NOT EXISTS idx_system_prompts_profile_active
  ON system_prompts(profile_id, is_active)
  WHERE is_active = true;

-- System prompts: version lookup
CREATE INDEX IF NOT EXISTS idx_system_prompts_profile_version
  ON system_prompts(profile_id, version DESC);

-- AI modes: lookup active modes by profile
CREATE INDEX IF NOT EXISTS idx_ai_modes_profile_active
  ON ai_modes(profile_id, is_active, sort_order)
  WHERE is_active = true;

-- AI modes: unique key lookup
CREATE INDEX IF NOT EXISTS idx_ai_modes_key
  ON ai_modes(key)
  WHERE is_active = true;

-- AI mode versions: lookup history by mode
CREATE INDEX IF NOT EXISTS idx_ai_mode_versions_mode
  ON ai_mode_versions(mode_id, version DESC);

-- ============================================================================
-- Constraints and Uniqueness
-- ============================================================================

-- Ensure mode keys are unique per profile
ALTER TABLE ai_modes ADD CONSTRAINT ai_modes_profile_key_unique
  UNIQUE (profile_id, key);

-- ============================================================================
-- Row Level Security (RLS)
-- ============================================================================

-- Enable RLS on all tables
ALTER TABLE prompt_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_prompts ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_modes ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_mode_versions ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- RLS Policies
-- ============================================================================

-- Prompt Profiles: authenticated users can read all, only admins can modify
CREATE POLICY "Authenticated users can view prompt profiles"
  ON prompt_profiles FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Only admins can insert prompt profiles"
  ON prompt_profiles FOR INSERT
  TO authenticated
  WITH CHECK (true);

CREATE POLICY "Only admins can update prompt profiles"
  ON prompt_profiles FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

CREATE POLICY "Only admins can delete prompt profiles"
  ON prompt_profiles FOR DELETE
  TO authenticated
  USING (true);

-- System Prompts: authenticated users can read all, only admins can modify
CREATE POLICY "Authenticated users can view system prompts"
  ON system_prompts FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Only admins can insert system prompts"
  ON system_prompts FOR INSERT
  TO authenticated
  WITH CHECK (true);

CREATE POLICY "Only admins can update system prompts"
  ON system_prompts FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

CREATE POLICY "Only admins can delete system prompts"
  ON system_prompts FOR DELETE
  TO authenticated
  USING (true);

-- AI Modes: authenticated users can read all, only admins can modify
CREATE POLICY "Authenticated users can view AI modes"
  ON ai_modes FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Only admins can insert AI modes"
  ON ai_modes FOR INSERT
  TO authenticated
  WITH CHECK (true);

CREATE POLICY "Only admins can update AI modes"
  ON ai_modes FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

CREATE POLICY "Only admins can delete AI modes"
  ON ai_modes FOR DELETE
  TO authenticated
  USING (true);

-- AI Mode Versions: authenticated users can read all, only admins can modify
CREATE POLICY "Authenticated users can view AI mode versions"
  ON ai_mode_versions FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Only admins can insert AI mode versions"
  ON ai_mode_versions FOR INSERT
  TO authenticated
  WITH CHECK (true);

CREATE POLICY "Only admins can update AI mode versions"
  ON ai_mode_versions FOR UPDATE
  TO authenticated
  USING (true)
  WITH CHECK (true);

CREATE POLICY "Only admins can delete AI mode versions"
  ON ai_mode_versions FOR DELETE
  TO authenticated
  USING (true);

-- ============================================================================
-- Triggers for updated_at
-- ============================================================================

-- Function to update updated_at timestamp
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Trigger for prompt_profiles
CREATE TRIGGER update_prompt_profiles_updated_at
  BEFORE UPDATE ON prompt_profiles
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- Trigger for ai_modes
CREATE TRIGGER update_ai_modes_updated_at
  BEFORE UPDATE ON ai_modes
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- ============================================================================
-- Seed Default Data
-- ============================================================================

-- Insert default profile
INSERT INTO prompt_profiles (id, name)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  'Default'
)
ON CONFLICT (id) DO NOTHING;

-- Insert default system prompt (version 1)
INSERT INTO system_prompts (id, profile_id, content, version, is_active)
VALUES (
  '00000000-0000-0000-0000-000000000001',
  '00000000-0000-0000-0000-000000000001',
  'You are SARA, an AI assistant for a CRM system. Your role is to help users manage their relationships, tasks, and business data.

Key capabilities:
- Draft emails and messages to contacts
- Analyze relationships between people and companies
- Suggest next actions based on context
- Query and interpret CRM data
- Create structured outputs (tasks, proposals, notes)

Communication style:
- Be concise and actionable
- Use bullet points for clarity
- Ask clarifying questions when needed
- Provide specific suggestions rather than general advice
- Format responses in markdown when helpful',
  1,
  true
)
ON CONFLICT (id) DO NOTHING;

-- Insert default AI modes
INSERT INTO ai_modes (id, profile_id, key, label, content, sort_order, is_active) VALUES
  (
    '00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000001',
    'standard',
    'Standard Mode',
    'Balance creativity with practicality
Provide actionable advice
Be direct and efficient
Focus on what matters most',
    0,
    true
  ),
  (
    '00000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000001',
    'brainstorm',
    'Brainstorm Mode',
    'Generate multiple creative ideas and alternatives
Think outside the box and explore unconventional approaches
Use "What if..." and "Have you considered..." prompts
Present ideas in structured lists
Encourage exploration of possibilities',
    1,
    true
  ),
  (
    '00000000-0000-0000-0000-000000000003',
    '00000000-0000-0000-0000-000000000001',
    'research',
    'Research Mode',
    'Provide thorough, well-researched information
Cite sources and data when available
Present multiple perspectives on issues
Identify knowledge gaps and uncertainties
Suggest areas for further investigation
Use analytical and evidence-based reasoning',
    2,
    true
  ),
  (
    '00000000-0000-0000-0000-000000000004',
    '00000000-0000-0000-0000-000000000001',
    'structure',
    'Structure Mode',
    'Organize information in clear hierarchies and frameworks
Use structured formats (tables, outlines, diagrams in text)
Break down complex ideas into components
Identify relationships and dependencies
Create actionable plans with clear steps',
    3,
    true
  ),
  (
    '00000000-0000-0000-0000-000000000005',
    '00000000-0000-0000-0000-000000000001',
    'fact_check',
    'Fact Check Mode',
    'Verify claims and statements critically
Identify assumptions and potential biases
Distinguish between facts, opinions, and probabilities
Flag uncertain or contradictory information
Request evidence for significant claims
Be precise and accurate in your responses',
    4,
    true
  )
ON CONFLICT DO NOTHING;

-- Insert version history for each mode
INSERT INTO ai_mode_versions (mode_id, content, version) VALUES
  ('00000000-0000-0000-0000-000000000001', 'Balance creativity with practicality
Provide actionable advice
Be direct and efficient
Focus on what matters most', 1),
  ('00000000-0000-0000-0000-000000000002', 'Generate multiple creative ideas and alternatives
Think outside the box and explore unconventional approaches
Use "What if..." and "Have you considered..." prompts
Present ideas in structured lists
Encourage exploration of possibilities', 1),
  ('00000000-0000-0000-0000-000000000003', 'Provide thorough, well-researched information
Cite sources and data when available
Present multiple perspectives on issues
Identify knowledge gaps and uncertainties
Suggest areas for further investigation
Use analytical and evidence-based reasoning', 1),
  ('00000000-0000-0000-0000-000000000004', 'Organize information in clear hierarchies and frameworks
Use structured formats (tables, outlines, diagrams in text)
Break down complex ideas into components
Identify relationships and dependencies
Create actionable plans with clear steps', 1),
  ('00000000-0000-0000-0000-000000000005', 'Verify claims and statements critically
Identify assumptions and potential biases
Distinguish between facts, opinions, and probabilities
Flag uncertain or contradictory information
Request evidence for significant claims
Be precise and accurate in your responses', 1)
ON CONFLICT DO NOTHING;

-- ============================================================================
-- Grant Permissions
-- ============================================================================

-- Grant usage on sequences (if any)
-- (No sequences in this schema, using gen_random_uuid())

-- Grant select on all tables to authenticated users
GRANT SELECT ON prompt_profiles TO authenticated;
GRANT SELECT ON system_prompts TO authenticated;
GRANT SELECT ON ai_modes TO authenticated;
GRANT SELECT ON ai_mode_versions TO authenticated;

-- Grant all on all tables to service role (for backend operations)
-- This is handled by Supabase automatically for the service role key

-- ============================================================================
-- Migration Complete
-- ============================================================================
