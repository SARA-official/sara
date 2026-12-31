/**
 * Migration: uConnector setup assistant v1
 *
 * Adds tenant-scoped setup runs and secret-free reusable recipes. Runtime
 * connection state stays in existing uconnector tables; API keys stay in
 * tenant_api_keys.
 */

export const up = `
CREATE TABLE IF NOT EXISTS public.uconnector_setup_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'draft',
  stage TEXT NOT NULL DEFAULT 'created',
  target_use_case TEXT NULL,
  detected_provider_key TEXT NULL,
  detected_provider_label TEXT NULL,
  detected_provider_confidence TEXT NULL,
  trace_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  proposal_json JSONB NULL,
  error_json JSONB NULL,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  applied_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  applied_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_setup_run_status_check CHECK (
    status IN ('draft', 'running', 'completed', 'failed', 'applied')
  ),
  CONSTRAINT uconnector_setup_run_confidence_check CHECK (
    detected_provider_confidence IS NULL
    OR detected_provider_confidence IN ('high', 'medium', 'low')
  ),
  CONSTRAINT uconnector_setup_run_trace_array CHECK (
    jsonb_typeof(trace_json) = 'array'
  ),
  CONSTRAINT uconnector_setup_run_proposal_object CHECK (
    proposal_json IS NULL OR jsonb_typeof(proposal_json) = 'object'
  ),
  CONSTRAINT uconnector_setup_run_error_object CHECK (
    error_json IS NULL OR jsonb_typeof(error_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.uconnector_recipe (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  setup_run_id UUID NULL REFERENCES public.uconnector_setup_run(id) ON DELETE SET NULL,
  connection_id UUID NULL REFERENCES public.uconnector_connection(id) ON DELETE SET NULL,
  recipe_key TEXT NOT NULL,
  provider_key TEXT NULL,
  display_name TEXT NOT NULL,
  recipe_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_recipe_json_object CHECK (
    jsonb_typeof(recipe_json) = 'object'
  ),
  CONSTRAINT uconnector_recipe_unique_key UNIQUE (tenant_id, recipe_key)
);

CREATE INDEX IF NOT EXISTS idx_uconnector_setup_run_connection
  ON public.uconnector_setup_run (tenant_id, connection_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_uconnector_setup_run_status
  ON public.uconnector_setup_run (tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_uconnector_recipe_provider
  ON public.uconnector_recipe (tenant_id, provider_key, updated_at DESC);

CREATE OR REPLACE FUNCTION public.uconnector_setup_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS uconnector_setup_run_set_updated_at ON public.uconnector_setup_run;
CREATE TRIGGER uconnector_setup_run_set_updated_at
BEFORE UPDATE ON public.uconnector_setup_run
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_setup_touch_updated_at();

DROP TRIGGER IF EXISTS uconnector_recipe_set_updated_at ON public.uconnector_recipe;
CREATE TRIGGER uconnector_recipe_set_updated_at
BEFORE UPDATE ON public.uconnector_recipe
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_setup_touch_updated_at();

ALTER TABLE public.uconnector_setup_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_recipe ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_setup_run TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_recipe TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_setup_run;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_setup_run
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_recipe;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_recipe
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const down = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_recipe;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_setup_run;

REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_recipe FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_setup_run FROM sara_app;

DROP TRIGGER IF EXISTS uconnector_recipe_set_updated_at ON public.uconnector_recipe;
DROP TRIGGER IF EXISTS uconnector_setup_run_set_updated_at ON public.uconnector_setup_run;
DROP FUNCTION IF EXISTS public.uconnector_setup_touch_updated_at();

DROP INDEX IF EXISTS public.idx_uconnector_recipe_provider;
DROP INDEX IF EXISTS public.idx_uconnector_setup_run_status;
DROP INDEX IF EXISTS public.idx_uconnector_setup_run_connection;

DROP TABLE IF EXISTS public.uconnector_recipe;
DROP TABLE IF EXISTS public.uconnector_setup_run;
`
