SET LOCAL lock_timeout = '2s';

-- Derivative, content-free source observations. No canonical row or old job is rewritten.
CREATE TABLE public.semantic_source_outcome (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_order bigint GENERATED ALWAYS AS IDENTITY,
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  workspace_key uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'
    CHECK (workspace_key = '00000000-0000-0000-0000-000000000000'),
  source_family text NOT NULL CHECK (source_family IN ('email_message', 'email_attachment')),
  source_id uuid NOT NULL,
  cursor_at timestamptz NOT NULL,
  policy_hash text NOT NULL CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
  source_hash text,
  source_version text,
  outcome_kind text NOT NULL CHECK (outcome_kind IN ('queued', 'unavailable', 'abstained', 'processed', 'superseded')),
  reason_code text NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{0,127}$'),
  prepared_job_id uuid,
  actor_user_id uuid,
  origin text NOT NULL DEFAULT 'product',
  test_actor text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.semantic_source_outcome OWNER TO sara_migration_admin;
ALTER TABLE public.semantic_source_outcome ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.semantic_source_outcome FORCE ROW LEVEL SECURITY;
CREATE POLICY semantic_source_outcome_read ON public.semantic_source_outcome
  FOR SELECT TO sara_app, service_role, sara_migration_admin
  USING (public.app_current_tenant_id() = tenant_id AND public.app_can_access_tenant(tenant_id));
CREATE POLICY semantic_source_outcome_append ON public.semantic_source_outcome
  FOR INSERT TO sara_app, service_role, sara_migration_admin
  WITH CHECK (public.app_current_tenant_id() = tenant_id AND public.app_can_access_tenant(tenant_id));
GRANT SELECT, INSERT ON public.semantic_source_outcome TO sara_app, service_role;
GRANT USAGE, SELECT ON SEQUENCE public.semantic_source_outcome_event_order_seq TO sara_app, service_role;
CREATE INDEX semantic_source_outcome_current_v1 ON public.semantic_source_outcome
  (tenant_id, workspace_key, source_family, source_id, event_order DESC);
COMMENT ON TABLE public.semantic_source_outcome IS
  'Schema V1 append-only derivative source outcomes; no source text, no Atomic Unit, no admission grant.';
