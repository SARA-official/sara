-- ============================================================================
-- SARA User Management Schema
-- ============================================================================
-- This migration adds user management tables to support authentication and
-- authorization in the SARA system.
--
-- Tables:
-- - user_profiles: Extended user information linked to auth.users
-- - user_roles: Role definitions and assignments
-- - user_sessions: Active session tracking
-- - user_preferences: User-specific preferences
-- - audit_logs: Authentication and authorization audit trail
-- ============================================================================

-- ============================================================================
-- user_profiles table
-- Extends auth.users with additional application-specific information
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.user_profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT,
  avatar_url TEXT,
  tenant_id UUID REFERENCES public.tenant(id) ON DELETE SET NULL,
  is_active BOOLEAN DEFAULT true,
  email_verified BOOLEAN DEFAULT false,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Create index for faster lookups by email
CREATE INDEX IF NOT EXISTS idx_user_profiles_email ON public.user_profiles(email);
CREATE INDEX IF NOT EXISTS idx_user_profiles_tenant_id ON public.user_profiles(tenant_id);
CREATE INDEX IF NOT EXISTS idx_user_profiles_is_active ON public.user_profiles(is_active);

-- Add comment
COMMENT ON TABLE public.user_profiles IS 'Extended user profile information linked to Supabase auth';

-- ============================================================================
-- user_roles table
-- Defines roles (admin, user, viewer) and role assignments
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.user_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Insert default roles
INSERT INTO public.user_roles (name, description) VALUES
  ('admin', 'Full system access including user management'),
  ('user', 'Standard user with access to assigned tenants'),
  ('viewer', 'Read-only access to assigned tenants')
ON CONFLICT (name) DO NOTHING;

-- user_role_assignments table
-- Maps users to roles (many-to-many with tenant scope)
CREATE TABLE IF NOT EXISTS public.user_role_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  role_id UUID NOT NULL REFERENCES public.user_roles(id) ON DELETE CASCADE,
  tenant_id UUID REFERENCES public.tenant(id) ON DELETE CASCADE,
  assigned_by UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, tenant_id)
);

-- Create indexes for role queries
CREATE INDEX IF NOT EXISTS idx_user_role_assignments_user_id ON public.user_role_assignments(user_id);
CREATE INDEX IF NOT EXISTS idx_user_role_assignments_role_id ON public.user_role_assignments(role_id);
CREATE INDEX IF NOT EXISTS idx_user_role_assignments_tenant_id ON public.user_role_assignments(tenant_id);

-- Add comments
COMMENT ON TABLE public.user_roles IS 'Role definitions for the system';
COMMENT ON TABLE public.user_role_assignments IS 'Maps users to roles with tenant scope';

-- ============================================================================
-- user_sessions table
-- Tracks active user sessions for security monitoring
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.user_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  session_token TEXT NOT NULL UNIQUE,
  ip_address INET,
  user_agent TEXT,
  device_info JSONB,
  location JSONB,
  is_active BOOLEAN DEFAULT true,
  last_activity_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Create indexes for session queries
CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON public.user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_session_token ON public.user_sessions(session_token);
CREATE INDEX IF NOT EXISTS idx_user_sessions_is_active ON public.user_sessions(is_active);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires_at ON public.user_sessions(expires_at);

-- Add comment
COMMENT ON TABLE public.user_sessions IS 'Active user session tracking for security monitoring';

-- ============================================================================
-- user_preferences table
-- User-specific settings and preferences
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.user_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  theme TEXT DEFAULT 'system',
  language TEXT DEFAULT 'en',
  timezone TEXT DEFAULT 'UTC',
  notifications_enabled BOOLEAN DEFAULT true,
  email_notifications BOOLEAN DEFAULT true,
  preferences_json JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Create index
CREATE INDEX IF NOT EXISTS idx_user_preferences_user_id ON public.user_preferences(user_id);

-- Add comment
COMMENT ON TABLE public.user_preferences IS 'User-specific settings and preferences';

-- ============================================================================
-- audit_logs table
-- Comprehensive audit trail for authentication and authorization events
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id UUID,
  details JSONB DEFAULT '{}',
  ip_address INET,
  user_agent TEXT,
  success BOOLEAN DEFAULT true,
  error_message TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Create indexes for audit queries
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id ON public.audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON public.audit_logs(action);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON public.audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON public.audit_logs(resource_type, resource_id);

-- Add comment
COMMENT ON TABLE public.audit_logs IS 'Comprehensive audit trail for security events';

-- ============================================================================
-- RLS Policies for user_profiles
-- ============================================================================
ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;

-- Users can see their own profile
CREATE POLICY "Users can view own profile"
  ON public.user_profiles FOR SELECT
  USING (auth.uid() = id);

-- Users can update their own profile
CREATE POLICY "Users can update own profile"
  ON public.user_profiles FOR UPDATE
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id);

-- Service role can do everything
CREATE POLICY "Service role can manage profiles"
  ON public.user_profiles FOR ALL
  USING (auth.jwt()->>'role' = 'service_role');

-- ============================================================================
-- RLS Policies for user_roles
-- ============================================================================
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

-- Authenticated users can read roles
CREATE POLICY "Authenticated users can read roles"
  ON public.user_roles FOR SELECT
  TO authenticated
  USING (true);

-- Service role can manage roles
CREATE POLICY "Service role can manage roles"
  ON public.user_roles FOR ALL
  USING (auth.jwt()->>'role' = 'service_role');

-- ============================================================================
-- RLS Policies for user_role_assignments
-- ============================================================================
ALTER TABLE public.user_role_assignments ENABLE ROW LEVEL SECURITY;

-- Users can see their own role assignments
CREATE POLICY "Users can view own role assignments"
  ON public.user_role_assignments FOR SELECT
  TO authenticated
  USING (
    user_id IN (
      SELECT id FROM public.user_profiles WHERE id = auth.uid()
    )
  );

-- Service role can manage role assignments
CREATE POLICY "Service role can manage role assignments"
  ON public.user_role_assignments FOR ALL
  USING (auth.jwt()->>'role' = 'service_role');

-- ============================================================================
-- RLS Policies for user_sessions
-- ============================================================================
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;

-- Users can see their own sessions
CREATE POLICY "Users can view own sessions"
  ON public.user_sessions FOR SELECT
  TO authenticated
  USING (
    user_id IN (
      SELECT id FROM public.user_profiles WHERE id = auth.uid()
    )
  );

-- Users can delete their own sessions
CREATE POLICY "Users can delete own sessions"
  ON public.user_sessions FOR DELETE
  TO authenticated
  USING (
    user_id IN (
      SELECT id FROM public.user_profiles WHERE id = auth.uid()
    )
  );

-- Service role can manage sessions
CREATE POLICY "Service role can manage sessions"
  ON public.user_sessions FOR ALL
  USING (auth.jwt()->>'role' = 'service_role');

-- ============================================================================
-- RLS Policies for user_preferences
-- ============================================================================
ALTER TABLE public.user_preferences ENABLE ROW LEVEL SECURITY;

-- Users can see and update their own preferences
CREATE POLICY "Users can manage own preferences"
  ON public.user_preferences FOR ALL
  TO authenticated
  USING (
    user_id IN (
      SELECT id FROM public.user_profiles WHERE id = auth.uid()
    )
  )
  WITH CHECK (
    user_id IN (
      SELECT id FROM public.user_profiles WHERE id = auth.uid()
    )
  );

-- Service role can manage preferences
CREATE POLICY "Service role can manage preferences"
  ON public.user_preferences FOR ALL
  USING (auth.jwt()->>'role' = 'service_role');

-- ============================================================================
-- RLS Policies for audit_logs
-- ============================================================================
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

-- Users can see their own audit logs
CREATE POLICY "Users can view own audit logs"
  ON public.audit_logs FOR SELECT
  TO authenticated
  USING (
    user_id IN (
      SELECT id FROM public.user_profiles WHERE id = auth.uid()
    )
  );

-- Service role can manage audit logs
CREATE POLICY "Service role can manage audit logs"
  ON public.audit_logs FOR ALL
  USING (auth.jwt()->>'role' = 'service_role');

-- ============================================================================
-- Trigger: Update updated_at timestamp
-- ============================================================================
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER update_user_profiles_updated_at
  BEFORE UPDATE ON public.user_profiles
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_user_preferences_updated_at
  BEFORE UPDATE ON public.user_preferences
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- ============================================================================
-- Trigger: Auto-create user_profile on auth user creation
-- ============================================================================
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.user_profiles (id, email, full_name, avatar_url)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name'),
    NEW.raw_user_meta_data->>'avatar_url'
  );

  -- Assign default 'user' role
  INSERT INTO public.user_role_assignments (user_id, role_id)
  SELECT NEW.id, id FROM public.user_roles WHERE name = 'user'
  ON CONFLICT (user_id, tenant_id) DO NOTHING;

  -- Create default preferences
  INSERT INTO public.user_preferences (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- ============================================================================
-- Grant permissions to authenticated users
-- ============================================================================
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO authenticated;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;
