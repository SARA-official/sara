-- ============================================================================
-- API Keys and Data Export Schema
-- ============================================================================
-- This migration creates tables for managing user API keys and data export
-- requests, as well as account deletion functionality.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- user_api_keys: Encrypted storage for AI provider API keys
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,

  -- Provider information
  provider VARCHAR(50) NOT NULL, -- 'openai', 'anthropic', 'cohere'

  -- Encrypted key data (AES-256-GCM)
  key_encrypted TEXT NOT NULL,
  key_iv TEXT NOT NULL, -- Initialization vector
  key_salt TEXT NOT NULL, -- Salt for key derivation
  key_tag TEXT NOT NULL, -- Authentication tag

  -- Display information (never shows actual key)
  key_last_four VARCHAR(4), -- Last 4 characters for identification

  -- Status
  is_active BOOLEAN DEFAULT true,
  last_used_at TIMESTAMP WITH TIME ZONE,

  -- Timestamps
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

  -- Ensure one key per provider per user (optional - remove if multiple keys allowed)
  UNIQUE(user_id, provider)
);

-- Create indexes for user_api_keys
CREATE INDEX IF NOT EXISTS idx_user_api_keys_user_id ON public.user_api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_tenant_id ON public.user_api_keys(tenant_id);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_provider ON public.user_api_keys(provider);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_is_active ON public.user_api_keys(is_active);

-- ----------------------------------------------------------------------------
-- data_export_requests: Track user data export requests
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.data_export_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

  -- Export status
  status VARCHAR(50) NOT NULL DEFAULT 'pending', -- 'pending', 'processing', 'completed', 'failed'

  -- Result
  export_url TEXT, -- URL to download the export file
  expires_at TIMESTAMP WITH TIME ZONE, -- When the export link expires (7 days)

  -- Timestamps
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  completed_at TIMESTAMP WITH TIME ZONE
);

-- Create indexes for data_export_requests
CREATE INDEX IF NOT EXISTS idx_data_export_requests_user_id ON public.data_export_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_data_export_requests_status ON public.data_export_requests(status);
CREATE INDEX IF NOT EXISTS idx_data_export_requests_created_at ON public.data_export_requests(created_at DESC);

-- ----------------------------------------------------------------------------
-- account_deletion_requests: Track account deletion requests
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,

  -- Status tracking
  status VARCHAR(50) NOT NULL DEFAULT 'pending', -- 'pending', 'scheduled', 'processing', 'completed', 'cancelled'

  -- Timeline
  requested_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  scheduled_for TIMESTAMP WITH TIME ZONE NOT NULL, -- 30 days from request
  cancelled_at TIMESTAMP WITH TIME ZONE,
  processed_at TIMESTAMP WITH TIME ZONE,

  -- Reason (optional)
  reason TEXT,

  -- Timestamps
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Create indexes for account_deletion_requests
CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_user_id ON public.account_deletion_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_status ON public.account_deletion_requests(status);
CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_scheduled_for ON public.account_deletion_requests(scheduled_for);

-- ----------------------------------------------------------------------------
-- Triggers for updated_at
-- ----------------------------------------------------------------------------

-- Add update trigger for user_api_keys
CREATE TRIGGER update_user_api_keys_updated_at
  BEFORE UPDATE ON public.user_api_keys
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- Add update trigger for account_deletion_requests
CREATE TRIGGER update_account_deletion_requests_updated_at
  BEFORE UPDATE ON public.account_deletion_requests
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- ----------------------------------------------------------------------------
-- Row Level Security (RLS) Policies
-- ----------------------------------------------------------------------------

-- Enable RLS on new tables
ALTER TABLE public.user_api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_export_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_deletion_requests ENABLE ROW LEVEL SECURITY;

-- user_api_keys policies
-- Users can view their own API keys
CREATE POLICY "Users can view own API keys"
  ON public.user_api_keys
  FOR SELECT
  USING (auth.uid() = user_id);

-- Users can manage their own API keys
CREATE POLICY "Users can manage own API keys"
  ON public.user_api_keys
  FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- data_export_requests policies
-- Users can view their own export requests
CREATE POLICY "Users can view own export requests"
  ON public.data_export_requests
  FOR SELECT
  USING (auth.uid() = user_id);

-- Users can create export requests
CREATE POLICY "Users can create export requests"
  ON public.data_export_requests
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

-- account_deletion_requests policies
-- Users can view their own deletion requests
CREATE POLICY "Users can view own deletion requests"
  ON public.account_deletion_requests
  FOR SELECT
  USING (auth.uid() = user_id);

-- Users can create deletion requests
CREATE POLICY "Users can create deletion requests"
  ON public.account_deletion_requests
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

-- Users can update their own deletion requests (cancel)
CREATE POLICY "Users can update own deletion requests"
  ON public.account_deletion_requests
  FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- Grant permissions
-- ----------------------------------------------------------------------------

GRANT ALL ON public.user_api_keys TO authenticated, anon;
GRANT ALL ON public.data_export_requests TO authenticated, anon;
GRANT ALL ON public.account_deletion_requests TO authenticated, anon;

-- ----------------------------------------------------------------------------
-- Comments
-- ----------------------------------------------------------------------------

COMMENT ON TABLE public.user_api_keys IS 'Encrypted storage for AI provider API keys (OpenAI, Anthropic, Cohere)';
COMMENT ON TABLE public.data_export_requests IS 'Track user data export requests and results';
COMMENT ON TABLE public.account_deletion_requests IS 'Track account deletion requests with 30-day grace period';
