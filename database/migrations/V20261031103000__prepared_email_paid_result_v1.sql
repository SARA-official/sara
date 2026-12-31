SET LOCAL lock_timeout = '2s';
CREATE TABLE public.prepared_email_paid_result (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  prepared_job_id uuid NOT NULL REFERENCES public.prepared_job(id),
  provider_attempt_id uuid NOT NULL REFERENCES public.ai_provider_attempt(id),
  source_ref_id uuid NOT NULL REFERENCES public.object_ref(id),
  source_hash text NOT NULL,
  source_version bigint NOT NULL,
  processing_revision text NOT NULL,
  input_hash text NOT NULL CHECK (input_hash ~ '^[a-f0-9]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version=1),
  raw_output text NOT NULL,
  finish_reason text,
  finish_reason_present boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  consumed_at timestamptz,
  UNIQUE (tenant_id,provider_attempt_id)
);
ALTER TABLE public.prepared_email_paid_result OWNER TO sara_migration_admin;
ALTER TABLE public.prepared_email_paid_result ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_email_paid_result FORCE ROW LEVEL SECURITY;
CREATE POLICY prepared_email_paid_result_read ON public.prepared_email_paid_result FOR SELECT
  TO sara_app,service_role,sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id));
CREATE POLICY prepared_email_paid_result_append ON public.prepared_email_paid_result FOR INSERT
  TO sara_app,service_role,sara_migration_admin
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id)
    AND EXISTS (SELECT 1 FROM public.prepared_job j WHERE j.tenant_id=prepared_email_paid_result.tenant_id
      AND j.id=prepared_email_paid_result.prepared_job_id AND j.object_ref_id=prepared_email_paid_result.source_ref_id
      AND j.source_hash=prepared_email_paid_result.source_hash AND j.source_version=prepared_email_paid_result.source_version
      AND j.processing_revision=prepared_email_paid_result.processing_revision)
    AND EXISTS (SELECT 1 FROM public.ai_provider_attempt a WHERE a.tenant_id=prepared_email_paid_result.tenant_id
      AND a.id=prepared_email_paid_result.provider_attempt_id AND a.job_id=prepared_email_paid_result.prepared_job_id::text));
CREATE POLICY prepared_email_paid_result_consume ON public.prepared_email_paid_result FOR UPDATE
  TO sara_app,service_role,sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id))
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND public.app_can_access_tenant(tenant_id));
GRANT SELECT,INSERT ON public.prepared_email_paid_result TO sara_app,service_role;
GRANT UPDATE(consumed_at) ON public.prepared_email_paid_result TO sara_app,service_role;
CREATE INDEX prepared_email_paid_result_pending_v1 ON public.prepared_email_paid_result
  (tenant_id,prepared_job_id,source_hash,source_version,processing_revision) WHERE consumed_at IS NULL;
COMMENT ON TABLE public.prepared_email_paid_result IS 'Private technical provider receipt/result V1. No product/model read surface, no active knowledge; replay always rechecks source/rights/claim. No destructive cleanup.';
