/**
 * Migration: uConnector production data layer v1
 *
 * Adds manual resource activation, generic record mirroring, sync audit, and
 * manually approved writeback requests. Provider-specific objects are modeled
 * through configuration, not hardcoded tables.
 */

export const up = `
CREATE TABLE IF NOT EXISTS public.uconnector_resource_activation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id) ON DELETE CASCADE,
  resource_id UUID NOT NULL REFERENCES public.uconnector_resource(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  object_type TEXT NOT NULL,
  external_id_path TEXT NOT NULL,
  display_path TEXT NULL,
  date_filter_path TEXT NULL,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  activated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_resource_activation_status_check CHECK (
    status IN ('active', 'paused')
  ),
  CONSTRAINT uconnector_resource_activation_config_object CHECK (
    jsonb_typeof(config_json) = 'object'
  ),
  CONSTRAINT uconnector_resource_activation_unique_resource UNIQUE (
    tenant_id,
    connection_id,
    resource_key
  )
);

CREATE TABLE IF NOT EXISTS public.uconnector_operation_binding (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  activation_id UUID NOT NULL REFERENCES public.uconnector_resource_activation(id) ON DELETE CASCADE,
  operation_role TEXT NOT NULL,
  method TEXT NOT NULL,
  path_template TEXT NOT NULL,
  response_root_path TEXT NULL,
  query_template_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  body_template_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_operation_binding_role_check CHECK (
    operation_role IN ('list', 'get', 'create', 'update', 'comment')
  ),
  CONSTRAINT uconnector_operation_binding_method_check CHECK (
    method IN ('GET', 'POST', 'PUT', 'PATCH')
  ),
  CONSTRAINT uconnector_operation_binding_query_object CHECK (
    jsonb_typeof(query_template_json) = 'object'
  ),
  CONSTRAINT uconnector_operation_binding_body_object CHECK (
    jsonb_typeof(body_template_json) = 'object'
  ),
  CONSTRAINT uconnector_operation_binding_unique_role UNIQUE (
    activation_id,
    operation_role
  )
);

CREATE TABLE IF NOT EXISTS public.uconnector_field_map (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  activation_id UUID NOT NULL REFERENCES public.uconnector_resource_activation(id) ON DELETE CASCADE,
  field_key TEXT NOT NULL,
  display_name TEXT NULL,
  external_path TEXT NOT NULL,
  value_type TEXT NOT NULL DEFAULT 'string',
  direction TEXT NOT NULL DEFAULT 'read',
  required_for_write BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_field_map_value_type_check CHECK (
    value_type IN ('string', 'number', 'boolean', 'date', 'datetime', 'currency', 'array', 'object', 'json')
  ),
  CONSTRAINT uconnector_field_map_direction_check CHECK (
    direction IN ('read', 'write', 'both')
  ),
  CONSTRAINT uconnector_field_map_unique_key UNIQUE (activation_id, field_key)
);

CREATE TABLE IF NOT EXISTS public.uconnector_sync_profile (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  activation_id UUID NOT NULL REFERENCES public.uconnector_resource_activation(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'enabled',
  date_start_param TEXT NULL,
  date_end_param TEXT NULL,
  page_param TEXT NULL,
  page_size_param TEXT NULL,
  page_size INTEGER NOT NULL DEFAULT 50,
  response_root_path TEXT NULL,
  max_pages INTEGER NOT NULL DEFAULT 1,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_sync_profile_status_check CHECK (
    status IN ('enabled', 'paused')
  ),
  CONSTRAINT uconnector_sync_profile_page_size_check CHECK (
    page_size BETWEEN 1 AND 500
  ),
  CONSTRAINT uconnector_sync_profile_max_pages_check CHECK (
    max_pages BETWEEN 1 AND 25
  ),
  CONSTRAINT uconnector_sync_profile_config_object CHECK (
    jsonb_typeof(config_json) = 'object'
  ),
  CONSTRAINT uconnector_sync_profile_unique_activation UNIQUE (activation_id)
);

CREATE TABLE IF NOT EXISTS public.uconnector_sync_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  activation_id UUID NOT NULL REFERENCES public.uconnector_resource_activation(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  requested_window_start TIMESTAMPTZ NULL,
  requested_window_end TIMESTAMPTZ NULL,
  record_count INTEGER NOT NULL DEFAULT 0,
  page_count INTEGER NOT NULL DEFAULT 0,
  result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_json JSONB NULL,
  started_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_sync_run_status_check CHECK (
    status IN ('running', 'completed', 'failed')
  ),
  CONSTRAINT uconnector_sync_run_result_object CHECK (
    jsonb_typeof(result_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.uconnector_record (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id) ON DELETE CASCADE,
  activation_id UUID NOT NULL REFERENCES public.uconnector_resource_activation(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL,
  external_id TEXT NOT NULL,
  object_ref_id UUID NULL REFERENCES public.object_ref(id) ON DELETE SET NULL,
  display_name TEXT NULL,
  payload_hash TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_sync_run_id UUID NULL REFERENCES public.uconnector_sync_run(id) ON DELETE SET NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_remote_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_record_payload_object CHECK (
    jsonb_typeof(payload_json) = 'object'
  ),
  CONSTRAINT uconnector_record_unique_external UNIQUE (
    activation_id,
    external_id
  )
);

CREATE TABLE IF NOT EXISTS public.uconnector_record_version (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  record_id UUID NOT NULL REFERENCES public.uconnector_record(id) ON DELETE CASCADE,
  sync_run_id UUID NULL REFERENCES public.uconnector_sync_run(id) ON DELETE SET NULL,
  change_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_record_version_change_type_check CHECK (
    change_type IN ('inserted', 'updated', 'snapshot')
  ),
  CONSTRAINT uconnector_record_version_payload_object CHECK (
    jsonb_typeof(payload_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.uconnector_record_field_index (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id) ON DELETE CASCADE,
  activation_id UUID NOT NULL REFERENCES public.uconnector_resource_activation(id) ON DELETE CASCADE,
  record_id UUID NOT NULL REFERENCES public.uconnector_record(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL,
  field_key TEXT NOT NULL,
  field_path TEXT NOT NULL,
  value_type TEXT NOT NULL,
  value_text TEXT NULL,
  value_number NUMERIC NULL,
  value_date TIMESTAMPTZ NULL,
  value_bool BOOLEAN NULL,
  value_json JSONB NULL,
  normalized_value TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_record_field_index_value_type_check CHECK (
    value_type IN ('string', 'number', 'boolean', 'date', 'datetime', 'currency', 'array', 'object', 'json')
  ),
  CONSTRAINT uconnector_record_field_index_unique_field UNIQUE (
    record_id,
    field_key
  )
);

CREATE TABLE IF NOT EXISTS public.uconnector_write_request (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES public.uconnector_connection(id) ON DELETE CASCADE,
  activation_id UUID NOT NULL REFERENCES public.uconnector_resource_activation(id) ON DELETE CASCADE,
  record_id UUID NULL REFERENCES public.uconnector_record(id) ON DELETE SET NULL,
  operation_role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'previewed',
  target_external_id TEXT NULL,
  idempotency_key TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  diff_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  response_json JSONB NULL,
  error_json JSONB NULL,
  created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ NULL,
  executed_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uconnector_write_request_role_check CHECK (
    operation_role IN ('create', 'update', 'comment')
  ),
  CONSTRAINT uconnector_write_request_status_check CHECK (
    status IN ('draft', 'previewed', 'approved', 'executing', 'completed', 'failed', 'cancelled')
  ),
  CONSTRAINT uconnector_write_request_payload_object CHECK (
    jsonb_typeof(payload_json) = 'object'
  ),
  CONSTRAINT uconnector_write_request_diff_object CHECK (
    jsonb_typeof(diff_json) = 'object'
  ),
  CONSTRAINT uconnector_write_request_idempotency_unique UNIQUE (
    tenant_id,
    idempotency_key
  )
);

CREATE INDEX IF NOT EXISTS idx_uconnector_resource_activation_connection
  ON public.uconnector_resource_activation (tenant_id, connection_id, resource_key);

CREATE INDEX IF NOT EXISTS idx_uconnector_operation_binding_activation
  ON public.uconnector_operation_binding (tenant_id, activation_id, operation_role);

CREATE INDEX IF NOT EXISTS idx_uconnector_field_map_activation
  ON public.uconnector_field_map (tenant_id, activation_id);

CREATE INDEX IF NOT EXISTS idx_uconnector_sync_run_activation
  ON public.uconnector_sync_run (tenant_id, activation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_uconnector_record_activation_updated
  ON public.uconnector_record (tenant_id, activation_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_uconnector_record_external
  ON public.uconnector_record (tenant_id, connection_id, resource_key, external_id);

CREATE INDEX IF NOT EXISTS idx_uconnector_record_payload_gin
  ON public.uconnector_record USING GIN (payload_json);

CREATE INDEX IF NOT EXISTS idx_uconnector_record_field_index_activation
  ON public.uconnector_record_field_index (tenant_id, activation_id, field_key);

CREATE INDEX IF NOT EXISTS idx_uconnector_record_field_index_text
  ON public.uconnector_record_field_index (tenant_id, activation_id, field_key, normalized_value);

CREATE INDEX IF NOT EXISTS idx_uconnector_record_field_index_number
  ON public.uconnector_record_field_index (tenant_id, activation_id, field_key, value_number);

CREATE INDEX IF NOT EXISTS idx_uconnector_record_field_index_date
  ON public.uconnector_record_field_index (tenant_id, activation_id, field_key, value_date);

CREATE INDEX IF NOT EXISTS idx_uconnector_record_field_index_bool
  ON public.uconnector_record_field_index (tenant_id, activation_id, field_key, value_bool);

CREATE INDEX IF NOT EXISTS idx_uconnector_write_request_activation
  ON public.uconnector_write_request (tenant_id, activation_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.uconnector_production_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS uconnector_resource_activation_set_updated_at ON public.uconnector_resource_activation;
CREATE TRIGGER uconnector_resource_activation_set_updated_at
BEFORE UPDATE ON public.uconnector_resource_activation
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_production_touch_updated_at();

DROP TRIGGER IF EXISTS uconnector_operation_binding_set_updated_at ON public.uconnector_operation_binding;
CREATE TRIGGER uconnector_operation_binding_set_updated_at
BEFORE UPDATE ON public.uconnector_operation_binding
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_production_touch_updated_at();

DROP TRIGGER IF EXISTS uconnector_field_map_set_updated_at ON public.uconnector_field_map;
CREATE TRIGGER uconnector_field_map_set_updated_at
BEFORE UPDATE ON public.uconnector_field_map
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_production_touch_updated_at();

DROP TRIGGER IF EXISTS uconnector_sync_profile_set_updated_at ON public.uconnector_sync_profile;
CREATE TRIGGER uconnector_sync_profile_set_updated_at
BEFORE UPDATE ON public.uconnector_sync_profile
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_production_touch_updated_at();

DROP TRIGGER IF EXISTS uconnector_record_set_updated_at ON public.uconnector_record;
CREATE TRIGGER uconnector_record_set_updated_at
BEFORE UPDATE ON public.uconnector_record
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_production_touch_updated_at();

DROP TRIGGER IF EXISTS uconnector_record_field_index_set_updated_at ON public.uconnector_record_field_index;
CREATE TRIGGER uconnector_record_field_index_set_updated_at
BEFORE UPDATE ON public.uconnector_record_field_index
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_production_touch_updated_at();

DROP TRIGGER IF EXISTS uconnector_write_request_set_updated_at ON public.uconnector_write_request;
CREATE TRIGGER uconnector_write_request_set_updated_at
BEFORE UPDATE ON public.uconnector_write_request
FOR EACH ROW
EXECUTE FUNCTION public.uconnector_production_touch_updated_at();

ALTER TABLE public.uconnector_resource_activation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_operation_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_field_map ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_sync_profile ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_sync_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_record_field_index ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_record_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uconnector_write_request ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_resource_activation TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_operation_binding TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_field_map TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_sync_profile TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_sync_run TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_record TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_record_field_index TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_record_version TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.uconnector_write_request TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_resource_activation;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_resource_activation
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_operation_binding;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_operation_binding
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_field_map;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_field_map
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_sync_profile;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_sync_profile
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_sync_run;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_sync_run
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_record;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_record
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_record_field_index;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_record_field_index
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_record_version;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_record_version
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_write_request;
CREATE POLICY sara_app_tenant_isolation ON public.uconnector_write_request
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const down = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_write_request;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_record_version;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_record_field_index;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_record;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_sync_run;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_sync_profile;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_field_map;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_operation_binding;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.uconnector_resource_activation;

REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_write_request FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_record_version FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_record_field_index FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_record FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_sync_run FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_sync_profile FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_field_map FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_operation_binding FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.uconnector_resource_activation FROM sara_app;

DROP TRIGGER IF EXISTS uconnector_write_request_set_updated_at ON public.uconnector_write_request;
DROP TRIGGER IF EXISTS uconnector_record_field_index_set_updated_at ON public.uconnector_record_field_index;
DROP TRIGGER IF EXISTS uconnector_record_set_updated_at ON public.uconnector_record;
DROP TRIGGER IF EXISTS uconnector_sync_profile_set_updated_at ON public.uconnector_sync_profile;
DROP TRIGGER IF EXISTS uconnector_field_map_set_updated_at ON public.uconnector_field_map;
DROP TRIGGER IF EXISTS uconnector_operation_binding_set_updated_at ON public.uconnector_operation_binding;
DROP TRIGGER IF EXISTS uconnector_resource_activation_set_updated_at ON public.uconnector_resource_activation;
DROP FUNCTION IF EXISTS public.uconnector_production_touch_updated_at();

DROP INDEX IF EXISTS public.idx_uconnector_write_request_activation;
DROP INDEX IF EXISTS public.idx_uconnector_record_field_index_bool;
DROP INDEX IF EXISTS public.idx_uconnector_record_field_index_date;
DROP INDEX IF EXISTS public.idx_uconnector_record_field_index_number;
DROP INDEX IF EXISTS public.idx_uconnector_record_field_index_text;
DROP INDEX IF EXISTS public.idx_uconnector_record_field_index_activation;
DROP INDEX IF EXISTS public.idx_uconnector_record_payload_gin;
DROP INDEX IF EXISTS public.idx_uconnector_record_external;
DROP INDEX IF EXISTS public.idx_uconnector_record_activation_updated;
DROP INDEX IF EXISTS public.idx_uconnector_sync_run_activation;
DROP INDEX IF EXISTS public.idx_uconnector_field_map_activation;
DROP INDEX IF EXISTS public.idx_uconnector_operation_binding_activation;
DROP INDEX IF EXISTS public.idx_uconnector_resource_activation_connection;

DROP TABLE IF EXISTS public.uconnector_write_request;
DROP TABLE IF EXISTS public.uconnector_record_version;
DROP TABLE IF EXISTS public.uconnector_record_field_index;
DROP TABLE IF EXISTS public.uconnector_record;
DROP TABLE IF EXISTS public.uconnector_sync_run;
DROP TABLE IF EXISTS public.uconnector_sync_profile;
DROP TABLE IF EXISTS public.uconnector_field_map;
DROP TABLE IF EXISTS public.uconnector_operation_binding;
DROP TABLE IF EXISTS public.uconnector_resource_activation;
`
