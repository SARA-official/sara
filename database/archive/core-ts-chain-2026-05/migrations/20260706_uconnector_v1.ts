/**
 * Migration: uConnector v1
 *
 * Adds tenant-scoped generic REST/API connections, hat assignments, discovery
 * audit runs, and normalized resources. Secrets remain in tenant_api_keys.
 */

export const up = `
CREATE TABLE IF NOT EXISTS public.uconnector_connection (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  auth_mode TEXT NOT NULL,
  auth_header_name TEXT NULL,
  auth_query_param_name TEXT NULL,
  credential_api_key_id UUID NULL REFERENCES public.tenant_api_keys(id) ON DELETE SET NULL,
  openapi_url TEXT NULL,
  postman_url TEXT NULL,
  docs_url TEXT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  status_message TEXT NULL,
  last_tested_at TIMESTAMPTZ NULL,
  last_discovered_at TIMESTAMPTZ NULL,
  last_error_json JSONB NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_connection_auth_mode_check CHECK (
    auth_mode IN ('api_key_header', 'api_key_query', 'bearer')
  ),
  CONSTRAINT uconnector_connection_status_check CHECK (
    status IN ('draft', 'connected', 'error', 'paused')
  ),
  CONSTRAINT uconnector_connection_auth_header_check CHECK (
    auth_mode <> 'api_key_header'
    OR (auth_header_name IS NOT NULL AND length(trim(auth_header_name)) > 0)
  ),
  CONSTRAINT uconnector_connection_auth_query_check CHECK (
    auth_mode <> 'api_key_query'
    OR (auth_query_param_name IS NOT NULL AND length(trim(auth_query_param_name)) > 0)
  )
);

CREATE TABLE IF NOT EXISTS public.uconnector_hat_assignment (
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id) ON DELETE CASCADE,
  hat_id UUID NOT NULL REFERENCES public.hats(id) ON DELETE CASCADE,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (connection_id, hat_id)
);

CREATE TABLE IF NOT EXISTS public.uconnector_discovery_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_url TEXT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  resource_count INTEGER NOT NULL DEFAULT 0,
  result_json JSONB NULL,
  error_json JSONB NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_discovery_run_source_type_check CHECK (
    source_type IN ('openapi', 'postman', 'html_docs', 'auto_search', 'manual')
  ),
  CONSTRAINT uconnector_discovery_run_status_check CHECK (
    status IN ('running', 'completed', 'failed', 'needs_approval')
  )
);

CREATE TABLE IF NOT EXISTS public.uconnector_resource (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id) ON DELETE CASCADE,
  discovery_run_id UUID NULL REFERENCES public.uconnector_discovery_run(id) ON DELETE SET NULL,
  resource_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT NULL,
  source_type TEXT NOT NULL,
  sample_path TEXT NULL,
  operations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  schema_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_resource_source_type_check CHECK (
    source_type IN ('openapi', 'postman', 'html_docs', 'manual')
  ),
  CONSTRAINT uconnector_resource_unique_key UNIQUE (tenant_id, connection_id, resource_key)
);

CREATE INDEX IF NOT EXISTS idx_uconnector_connection_tenant_status
  ON public.uconnector_connection (tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_uconnector_hat_assignment_hat
  ON public.uconnector_hat_assignment (tenant_id, hat_id);

CREATE INDEX IF NOT EXISTS idx_uconnector_discovery_connection_created
  ON public.uconnector_discovery_run (tenant_id, connection_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_uconnector_resource_connection
  ON public.uconnector_resource (tenant_id, connection_id, resource_key);

CREATE OR REPLACE FUNCTION public.uconnector_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS uconnector_connection_set_updated_at ON public.uconnector_connection;
CREATE TRIGGER uconnector_connection_set_updated_at
BEFORE UPDATE ON public.uconnector_connection
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_touch_updated_at();

DROP TRIGGER IF EXISTS uconnector_resource_set_updated_at ON public.uconnector_resource;
CREATE TRIGGER uconnector_resource_set_updated_at
BEFORE UPDATE ON public.uconnector_resource
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_touch_updated_at();

ALTER TABLE public.uconnector_connection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_hat_assignment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_discovery_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_resource ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_connection TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_hat_assignment TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_discovery_run TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_resource TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_connection;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_connection
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_hat_assignment;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_hat_assignment
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_discovery_run;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_discovery_run
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_resource;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_resource
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const down = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_resource;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_discovery_run;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_hat_assignment;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_connection;

REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_resource FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_discovery_run FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_hat_assignment FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_connection FROM sara_app;

DROP TRIGGER IF EXISTS uconnector_resource_set_updated_at ON public.uconnector_resource;
DROP TRIGGER IF EXISTS uconnector_connection_set_updated_at ON public.uconnector_connection;
DROP FUNCTION IF EXISTS public.uconnector_touch_updated_at();

DROP INDEX IF EXISTS public.idx_uconnector_resource_connection;
DROP INDEX IF EXISTS public.idx_uconnector_discovery_connection_created;
DROP INDEX IF EXISTS public.idx_uconnector_hat_assignment_hat;
DROP INDEX IF EXISTS public.idx_uconnector_connection_tenant_status;

DROP TABLE IF EXISTS public.uconnector_resource;
DROP TABLE IF EXISTS public.uconnector_discovery_run;
DROP TABLE IF EXISTS public.uconnector_hat_assignment;
DROP TABLE IF EXISTS public.uconnector_connection;
`
