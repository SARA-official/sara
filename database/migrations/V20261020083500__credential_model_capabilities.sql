-- One append-only observation history; API, documentation and probe writers share it.
SET LOCAL lock_timeout = '2s';
CREATE TABLE public.model_capability_observation (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (length(provider) > 0),
  model text NOT NULL CHECK (length(model) > 0),
  capability text NOT NULL CHECK (capability IN ('sees_images', 'tools', 'context_window', 'thinking')),
  value_json jsonb NOT NULL,
  source text CHECK (source IN ('api', 'docs', 'probe')),
  observed_at timestamptz,
  evidence_ref text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT model_capability_observation_value CHECK (
    value_json = '"unknown"'::jsonb OR CASE
      WHEN capability = 'context_window' AND jsonb_typeof(value_json) = 'number'
        THEN (value_json #>> '{}')::numeric > 0
          AND trunc((value_json #>> '{}')::numeric) = (value_json #>> '{}')::numeric
      WHEN capability <> 'context_window' THEN jsonb_typeof(value_json) = 'boolean'
      ELSE false END),
  CONSTRAINT model_capability_observation_provenance CHECK (
    value_json = '"unknown"'::jsonb OR (source IS NOT NULL AND observed_at IS NOT NULL))
);
ALTER TABLE public.model_capability_observation OWNER TO sara_migration_admin;
ALTER TABLE public.model_capability_observation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.model_capability_observation FORCE ROW LEVEL SECURITY;
CREATE POLICY model_capability_observation_tenant ON public.model_capability_observation
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT ON public.model_capability_observation TO sara_app;
GRANT USAGE ON SEQUENCE public.model_capability_observation_id_seq TO sara_app;
CREATE INDEX model_capability_observation_latest ON public.model_capability_observation
  (tenant_id, provider, model, capability, (COALESCE(observed_at, created_at)) DESC, id DESC);
COMMENT ON TABLE public.model_capability_observation IS
  'Append-only model capability facts; latest observation wins, earlier evidence remains readable. Unknown is explicit.';
