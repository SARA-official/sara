/**
 * Migration: Platform Runtime Settings
 *
 * Stores platform-wide, non-secret runtime setting overrides that are managed
 * through Core admin routes and applied ahead of .env defaults at process start.
 */

export const up = `
CREATE TABLE IF NOT EXISTS public.platform_runtime_settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION public.update_platform_runtime_settings_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS platform_runtime_settings_updated_at ON public.platform_runtime_settings;
CREATE TRIGGER platform_runtime_settings_updated_at
  BEFORE UPDATE ON public.platform_runtime_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.update_platform_runtime_settings_updated_at();

ALTER TABLE public.platform_runtime_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_runtime_settings FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.platform_runtime_settings FROM anon;
REVOKE ALL ON TABLE public.platform_runtime_settings FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.platform_runtime_settings TO sara_app;

DROP POLICY IF EXISTS platform_runtime_settings_sara_app_platform_admin ON public.platform_runtime_settings;
CREATE POLICY platform_runtime_settings_sara_app_platform_admin
  ON public.platform_runtime_settings
  FOR ALL TO sara_app
  USING (public.app_is_platform_admin())
  WITH CHECK (public.app_is_platform_admin());

DROP POLICY IF EXISTS platform_runtime_settings_privileged_only ON public.platform_runtime_settings;
CREATE POLICY platform_runtime_settings_privileged_only
  ON public.platform_runtime_settings
  FOR ALL
  USING (CURRENT_USER = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]))
  WITH CHECK (CURRENT_USER = ANY (ARRAY['postgres'::name, 'service_role'::name, 'supabase_admin'::name, 'supabase_auth_admin'::name]));
`

export const down = `
DROP POLICY IF EXISTS platform_runtime_settings_privileged_only ON public.platform_runtime_settings;
DROP POLICY IF EXISTS platform_runtime_settings_sara_app_platform_admin ON public.platform_runtime_settings;
DROP TRIGGER IF EXISTS platform_runtime_settings_updated_at ON public.platform_runtime_settings;
DROP FUNCTION IF EXISTS public.update_platform_runtime_settings_updated_at();
DROP TABLE IF EXISTS public.platform_runtime_settings;
`
