-- ============================================================================
-- Authentication User Management Schema
-- ============================================================================
-- This migration creates tables for managing users, roles, and preferences
-- that integrate with Supabase Auth (auth.users table)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- user_profiles: Extended profile information for authenticated users
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,

  -- Profile information
  display_name VARCHAR(255),
  avatar_url TEXT,
  bio TEXT,
  timezone VARCHAR(100) DEFAULT 'UTC',
  language VARCHAR(10) DEFAULT 'en',

  -- Status
  is_active BOOLEAN DEFAULT true,
  last_login_at TIMESTAMP WITH TIME ZONE,
  email_verified_at TIMESTAMP WITH TIME ZONE,

  -- Timestamps
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

  -- Ensure one profile per user
  UNIQUE(user_id)
);

-- Create indexes for user_profiles
CREATE INDEX IF NOT EXISTS idx_user_profiles_user_id ON public.user_profiles(user_id);
CREATE INDEX IF NOT EXISTS idx_user_profiles_tenant_id ON public.user_profiles(tenant_id);
CREATE INDEX IF NOT EXISTS idx_user_profiles_is_active ON public.user_profiles(is_active);

-- ----------------------------------------------------------------------------
-- user_roles: Role-based access control
-- ----------------------------------------------------------------------------
CREATE TYPE user_role_enum AS ENUM ('admin', 'user', 'viewer');

CREATE TABLE IF NOT EXISTS public.user_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  role user_role_enum NOT NULL DEFAULT 'user',

  -- Metadata
  assigned_by UUID REFERENCES auth.users(id),
  assigned_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

  -- Ensure one role per user per tenant
  UNIQUE(user_id, tenant_id)
);

-- Create indexes for user_roles
CREATE INDEX IF NOT EXISTS idx_user_roles_user_id ON public.user_roles(user_id);
CREATE INDEX IF NOT EXISTS idx_user_roles_tenant_id ON public.user_roles(tenant_id);
CREATE INDEX IF NOT EXISTS idx_user_roles_role ON public.user_roles(role);

-- ----------------------------------------------------------------------------
-- user_sessions: Track active user sessions
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  session_token TEXT NOT NULL,

  -- Session information
  device_type VARCHAR(100),
  browser VARCHAR(100),
  ip_address INET,
  user_agent TEXT,
  location_country VARCHAR(100),
  location_city VARCHAR(100),

  -- Status
  is_active BOOLEAN DEFAULT true,
  last_activity_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  expires_at TIMESTAMP WITH TIME ZONE NOT NULL,

  -- Timestamps
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

  -- Ensure unique session tokens
  UNIQUE(session_token)
);

-- Create indexes for user_sessions
CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON public.user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_is_active ON public.user_sessions(is_active);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires_at ON public.user_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_user_sessions_last_activity ON public.user_sessions(last_activity_at);

-- ----------------------------------------------------------------------------
-- user_preferences: User-specific preferences and settings
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,

  -- Notification preferences
  email_notifications_enabled BOOLEAN DEFAULT true,
  push_notifications_enabled BOOLEAN DEFAULT false,
  notification_frequency VARCHAR(50) DEFAULT 'immediate', -- 'immediate', 'hourly', 'daily'

  -- UI preferences
  theme VARCHAR(20) DEFAULT 'system', -- 'light', 'dark', 'system'
  density VARCHAR(20) DEFAULT 'comfortable', -- 'compact', 'comfortable', 'spacious'
  default_view VARCHAR(50), -- Default view when logging in

  -- Task preferences
  auto_archive_completed_tasks BOOLEAN DEFAULT true,
  task_reminder_hours INTEGER DEFAULT 24,

  -- Calendar preferences
  week_start_day VARCHAR(10) DEFAULT 'monday',
  show_weekends BOOLEAN DEFAULT true,

  -- Additional preferences stored as JSONB
  additional_preferences JSONB DEFAULT '{}'::jsonb,

  -- Timestamps
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),

  -- Ensure one preference record per user
  UNIQUE(user_id)
);

-- Create indexes for user_preferences
CREATE INDEX IF NOT EXISTS idx_user_preferences_user_id ON public.user_preferences(user_id);

-- ----------------------------------------------------------------------------
-- audit_logs: Track all authentication and authorization events
-- ----------------------------------------------------------------------------
CREATE TYPE audit_event_enum AS ENUM (
  'user_created',
  'user_deleted',
  'user_login',
  'user_logout',
  'user_password_reset',
  'user_email_verified',
  'role_assigned',
  'role_revoked',
  'permission_denied',
  'session_created',
  'session_revoked',
  'failed_login_attempt'
);

CREATE TABLE IF NOT EXISTS public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  tenant_id UUID REFERENCES public.tenant(id) ON DELETE SET NULL,

  -- Event information
  event_type audit_event_enum NOT NULL,
  event_description TEXT,

  -- Request context
  ip_address INET,
  user_agent TEXT,
  request_path VARCHAR(500),
  request_method VARCHAR(10),

  -- Result
  success BOOLEAN DEFAULT true,
  error_message TEXT,

  -- Additional context
  metadata JSONB DEFAULT '{}'::jsonb,

  -- Timestamps
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Create indexes for audit_logs
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON public.audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_id ON public.audit_logs(tenant_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_event_type ON public.audit_logs(event_type);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON public.audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_success ON public.audit_logs(success);

-- ----------------------------------------------------------------------------
-- Helper functions
-- ----------------------------------------------------------------------------

-- Update updated_at timestamp automatically
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Add triggers for updated_at
CREATE TRIGGER update_user_profiles_updated_at
  BEFORE UPDATE ON public.user_profiles
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_user_preferences_updated_at
  BEFORE UPDATE ON public.user_preferences
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- ----------------------------------------------------------------------------
-- Row Level Security (RLS) Policies
-- ----------------------------------------------------------------------------

-- Enable RLS on all user management tables
ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

-- user_profiles policies
-- Users can view their own profile
CREATE POLICY "Users can view own profile"
  ON public.user_profiles
  FOR SELECT
  USING (auth.uid() = user_id);

-- Users can update their own profile
CREATE POLICY "Users can update own profile"
  ON public.user_profiles
  FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- Users within the same tenant can view profiles (optional - for collaboration)
CREATE POLICY "Users in same tenant can view profiles"
  ON public.user_profiles
  FOR SELECT
  USING (
    tenant_id IN (SELECT tenant_id FROM public.user_profiles WHERE user_id = auth.uid())
  );

-- user_roles policies
-- Users can view roles in their tenant
CREATE POLICY "Users can view roles in tenant"
  ON public.user_roles
  FOR SELECT
  USING (
    tenant_id IN (SELECT tenant_id FROM public.user_profiles WHERE user_id = auth.uid())
  );

-- Only admins can manage roles
CREATE POLICY "Admins can manage roles"
  ON public.user_roles
  FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.user_roles
      WHERE user_id = auth.uid()
      AND tenant_id = user_roles.tenant_id
      AND role = 'admin'
    )
  );

-- user_sessions policies
-- Users can view their own sessions
CREATE POLICY "Users can view own sessions"
  ON public.user_sessions
  FOR SELECT
  USING (auth.uid() = user_id);

-- Users can manage their own sessions
CREATE POLICY "Users can manage own sessions"
  ON public.user_sessions
  FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- user_preferences policies
-- Users can view their own preferences
CREATE POLICY "Users can view own preferences"
  ON public.user_preferences
  FOR SELECT
  USING (auth.uid() = user_id);

-- Users can manage their own preferences
CREATE POLICY "Users can manage own preferences"
  ON public.user_preferences
  FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- audit_logs policies
-- Users can view their own audit logs
CREATE POLICY "Users can view own audit logs"
  ON public.audit_logs
  FOR SELECT
  USING (auth.uid() = user_id);

-- Tenant admins can view audit logs for their tenant
CREATE POLICY "Admins can view tenant audit logs"
  ON public.audit_logs
  FOR SELECT
  USING (
    tenant_id IN (
      SELECT tenant_id FROM public.user_roles
      WHERE user_id = auth.uid() AND role = 'admin'
    )
  );

-- Service role can insert audit logs
CREATE POLICY "Service role can insert audit logs"
  ON public.audit_logs
  FOR INSERT
  WITH CHECK (true);

-- ----------------------------------------------------------------------------
-- Grant permissions
-- ----------------------------------------------------------------------------

-- Grant access to authenticated users
GRANT USAGE ON SCHEMA public TO authenticated, anon;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated, anon;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated, anon;

-- ----------------------------------------------------------------------------
-- Create default admin user function (will be called manually)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION create_admin_user(
  p_email VARCHAR(255),
  p_password TEXT,
  p_tenant_id UUID,
  p_display_name VARCHAR(255)
)
RETURNS UUID AS $$
DECLARE
  v_user_id UUID;
  v_profile_id UUID;
  v_role_id UUID;
BEGIN
  -- Create user in auth.users (using Supabase auth)
  -- Note: This should be done via supabase auth CLI or API
  -- This function assumes the user is already created in auth.users

  -- Get the user ID from email (assuming user was just created)
  SELECT id INTO v_user_id FROM auth.users WHERE email = p_email;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'User % not found in auth.users. Create user first via supabase auth.', p_email;
  END IF;

  -- Create user profile
  INSERT INTO public.user_profiles (user_id, tenant_id, display_name, email_verified_at)
  VALUES (v_user_id, p_tenant_id, p_display_name, NOW())
  RETURNING id INTO v_profile_id;

  -- Assign admin role
  INSERT INTO public.user_roles (user_id, tenant_id, role, assigned_by)
  VALUES (v_user_id, p_tenant_id, 'admin', v_user_id)
  RETURNING id INTO v_role_id;

  -- Log the event
  INSERT INTO public.audit_logs (user_id, tenant_id, event_type, event_description, success)
  VALUES (v_user_id, p_tenant_id, 'user_created', 'Admin user created via create_admin_user function', true);

  RETURN v_user_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Grant execute on function
GRANT EXECUTE ON FUNCTION create_admin_user TO authenticated;

-- ----------------------------------------------------------------------------
-- Comments
-- ----------------------------------------------------------------------------

COMMENT ON TABLE public.user_profiles IS 'Extended profile information for authenticated users';
COMMENT ON TABLE public.user_roles IS 'Role-based access control for users within tenants';
COMMENT ON TABLE public.user_sessions IS 'Active user sessions for security tracking';
COMMENT ON TABLE public.user_preferences IS 'User-specific preferences and settings';
COMMENT ON TABLE public.audit_logs IS 'Audit trail for authentication and authorization events';
COMMENT ON FUNCTION create_admin_user IS 'Creates an admin user with profile and role assignments';
