-- ============================================================================
-- User API Keys Schema
-- ============================================================================
-- This migration creates the user_api_keys table for storing encrypted API keys
-- for AI providers (OpenAI, Anthropic, Cohere, etc.)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- user_api_keys: Encrypted API key storage for AI providers
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

  -- Provider information
  provider VARCHAR(50) NOT NULL, -- 'openai', 'anthropic', 'cohere', etc.

  -- Encrypted key data (AES-256-GCM)
  key_encrypted TEXT NOT NULL,
  key_iv TEXT NOT NULL, -- Initialization vector
  key_salt TEXT NOT NULL, -- Salt for key derivation
  key_tag TEXT NOT NULL, -- Authentication tag

  -- Display information (last 4 characters for identification)
  key_last_four VARCHAR(4),

  -- Status
  is_active BOOLEAN DEFAULT true,
  last_used_at TIMESTAMP WITH TIME ZONE,

  -- Timestamps
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

  -- Ensure one key per provider per user
  UNIQUE(user_id, provider)
);

-- Create indexes for user_api_keys
CREATE INDEX IF NOT EXISTS idx_user_api_keys_user_id ON public.user_api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_provider ON public.user_api_keys(provider);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_is_active ON public.user_api_keys(is_active);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_last_used ON public.user_api_keys(last_used_at DESC);

-- ----------------------------------------------------------------------------
-- Helper functions
-- ----------------------------------------------------------------------------

-- Update updated_at timestamp automatically
CREATE TRIGGER update_user_api_keys_updated_at
  BEFORE UPDATE ON public.user_api_keys
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- ----------------------------------------------------------------------------
-- Row Level Security (RLS) Policies
-- ----------------------------------------------------------------------------

-- Enable RLS on user_api_keys
ALTER TABLE public.user_api_keys ENABLE ROW LEVEL SECURITY;

-- Users can view their own API keys
CREATE POLICY "Users can view own API keys"
  ON public.user_api_keys
  FOR SELECT
  USING (auth.uid() = user_id);

-- Users can insert their own API keys
CREATE POLICY "Users can insert own API keys"
  ON public.user_api_keys
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

-- Users can update their own API keys
CREATE POLICY "Users can update own API keys"
  ON public.user_api_keys
  FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- Users can delete their own API keys
CREATE POLICY "Users can delete own API keys"
  ON public.user_api_keys
  FOR DELETE
  USING (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- Comments
-- ----------------------------------------------------------------------------

COMMENT ON TABLE public.user_api_keys IS 'Encrypted API keys for AI providers';
COMMENT ON COLUMN public.user_api_keys.provider IS 'AI provider name (openai, anthropic, cohere)';
COMMENT ON COLUMN public.user_api_keys.key_encrypted IS 'AES-256-GCM encrypted API key';
COMMENT ON COLUMN public.user_api_keys.key_iv IS 'Initialization vector for decryption';
COMMENT ON COLUMN public.user_api_keys.key_salt IS 'Salt for key derivation';
COMMENT ON COLUMN public.user_api_keys.key_tag IS 'Authentication tag for GCM mode';
COMMENT ON COLUMN public.user_api_keys.key_last_four IS 'Last 4 characters of key (for display)';
COMMENT ON COLUMN public.user_api_keys.is_active IS 'Whether the key is currently active';
COMMENT ON COLUMN public.user_api_keys.last_used_at IS 'Last time the key was used';
