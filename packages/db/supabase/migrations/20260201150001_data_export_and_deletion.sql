-- ============================================================================
-- Data Export and Account Deletion Schema
-- ============================================================================
-- This migration creates tables for managing data export requests and
-- account deletion requests with 30-day grace period
-- ============================================================================

-- ----------------------------------------------------------------------------
-- data_export_requests: Track user data export requests
-- ----------------------------------------------------------------------------
CREATE TYPE export_status_enum AS ENUM (
  'pending',
  'processing',
  'completed',
  'failed'
);

CREATE TABLE IF NOT EXISTS public.data_export_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

  -- Status tracking
  status export_status_enum DEFAULT 'pending',

  -- Export file information
  export_url TEXT,
  file_size BIGINT, -- File size in bytes
  expires_at TIMESTAMP WITH TIME ZONE,

  -- Error tracking (if failed)
  error_message TEXT,

  -- Timestamps
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  completed_at TIMESTAMP WITH TIME ZONE
);

-- Create indexes for data_export_requests
CREATE INDEX IF NOT EXISTS idx_data_export_requests_user_id ON public.data_export_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_data_export_requests_status ON public.data_export_requests(status);
CREATE INDEX IF NOT EXISTS idx_data_export_requests_created_at ON public.data_export_requests(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_data_export_requests_expires_at ON public.data_export_requests(expires_at);

-- ----------------------------------------------------------------------------
-- account_deletion_requests: Track account deletion requests with grace period
-- ----------------------------------------------------------------------------
CREATE TYPE deletion_status_enum AS ENUM (
  'pending',
  'cancelled',
  'processed'
);

CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

  -- Request information
  requested_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  scheduled_for TIMESTAMP WITH TIME ZONE NOT NULL, -- 30 days from request
  reason TEXT,

  -- Status tracking
  status deletion_status_enum DEFAULT 'pending',

  -- Cancellation
  cancelled_at TIMESTAMP WITH TIME ZONE,

  -- Processing
  processed_at TIMESTAMP WITH TIME ZONE,

  -- Ensure one active deletion request per user
  UNIQUE(user_id)
);

-- Create indexes for account_deletion_requests
CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_user_id ON public.account_deletion_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_status ON public.account_deletion_requests(status);
CREATE INDEX IF NOT EXISTS idx_account_deletion_requests_scheduled_for ON public.account_deletion_requests(scheduled_for);

-- ----------------------------------------------------------------------------
-- Helper function to check if deletion can be requested
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION can_request_deletion(p_user_id UUID)
RETURNS BOOLEAN AS $$
DECLARE
  v_exists INT;
BEGIN
  -- Check if there's already a pending deletion request
  SELECT COUNT(*) INTO v_exists
  FROM public.account_deletion_requests
  WHERE user_id = p_user_id
  AND status = 'pending';

  RETURN v_exists = 0;
END;
$$ LANGUAGE plpgsql;

-- ----------------------------------------------------------------------------
-- Row Level Security (RLS) Policies
-- ----------------------------------------------------------------------------

-- Enable RLS on both tables
ALTER TABLE public.data_export_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_deletion_requests ENABLE ROW LEVEL SECURITY;

-- data_export_requests policies
CREATE POLICY "Users can view own export requests"
  ON public.data_export_requests
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own export requests"
  ON public.data_export_requests
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own export requests"
  ON public.data_export_requests
  FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- account_deletion_requests policies
CREATE POLICY "Users can view own deletion requests"
  ON public.account_deletion_requests
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert own deletion requests"
  ON public.account_deletion_requests
  FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can update own deletion requests"
  ON public.account_deletion_requests
  FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users can delete own deletion requests"
  ON public.account_deletion_requests
  FOR DELETE
  USING (auth.uid() = user_id);

-- Service role can update deletion requests (for background processing)
CREATE POLICY "Service role can process deletion requests"
  ON public.account_deletion_requests
  FOR UPDATE
  USING (auth.uid() IS NULL);

-- ----------------------------------------------------------------------------
-- Comments
-- ----------------------------------------------------------------------------

COMMENT ON TABLE public.data_export_requests IS 'User data export requests with status tracking';
COMMENT ON TABLE public.account_deletion_requests IS 'Account deletion requests with 30-day grace period';
COMMENT ON COLUMN public.data_export_requests.status IS 'Export status: pending, processing, completed, failed';
COMMENT ON COLUMN public.data_export_requests.export_url IS 'Temporary download URL (expires after 7 days)';
COMMENT ON COLUMN public.account_deletion_requests.scheduled_for IS 'Date when account will be deleted (30 days from request)';
COMMENT ON COLUMN public.account_deletion_requests.status IS 'Deletion status: pending, cancelled, processed';
COMMENT ON FUNCTION can_request_deletion IS 'Check if user can request account deletion (no pending requests)';
