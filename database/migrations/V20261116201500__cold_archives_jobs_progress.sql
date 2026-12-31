SET LOCAL lock_timeout = '2s';

-- Additive storage only. S9/S10 readers precede the S11 moves.
-- Preserve hot column order for INSERT ... SELECT moved.*, now(), reason.
CREATE TABLE public.ai_knowledge_job_archive (
  LIKE public.ai_knowledge_job INCLUDING DEFAULTS INCLUDING GENERATED,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text,
  CONSTRAINT ai_knowledge_job_archive_pkey PRIMARY KEY (id)
);
CREATE INDEX idx_ai_knowledge_job_archive_tenant_type_created
  ON public.ai_knowledge_job_archive (tenant_id, job_type, created_at);

CREATE TABLE public.asset_processing_jobs_archive (
  LIKE public.asset_processing_jobs INCLUDING DEFAULTS INCLUDING GENERATED,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text,
  CONSTRAINT asset_processing_jobs_archive_pkey PRIMARY KEY (id),
  CONSTRAINT asset_processing_jobs_archive_asset_id_fkey
    FOREIGN KEY (asset_id) REFERENCES public.assets (id) ON DELETE CASCADE,
  CONSTRAINT asset_processing_jobs_archive_asset_version_id_fkey
    FOREIGN KEY (asset_version_id) REFERENCES public.asset_versions (id) ON DELETE CASCADE
);
CREATE INDEX idx_asset_processing_jobs_archive_tenant_version_type
  ON public.asset_processing_jobs_archive (tenant_id, asset_version_id, job_type);

CREATE TABLE public.agent_session_progress_event_archive (
  LIKE public.agent_session_progress_event INCLUDING DEFAULTS INCLUDING GENERATED,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text,
  CONSTRAINT agent_session_progress_event_archive_pkey PRIMARY KEY (id),
  CONSTRAINT agent_session_progress_event_archive_session_id_fkey
    FOREIGN KEY (session_id) REFERENCES public.agent_session (id) ON DELETE CASCADE
);
CREATE INDEX idx_agent_session_progress_event_archive_tenant_session_created
  ON public.agent_session_progress_event_archive (tenant_id, session_id, created_at);
CREATE INDEX idx_agent_session_progress_event_archive_tenant_run_created
  ON public.agent_session_progress_event_archive (tenant_id, (event_payload->>'run_id'), created_at);

ALTER TABLE public.ai_knowledge_job_archive OWNER TO sara_migration_admin;
ALTER TABLE public.asset_processing_jobs_archive OWNER TO sara_migration_admin;
ALTER TABLE public.agent_session_progress_event_archive OWNER TO sara_migration_admin;
ALTER TABLE public.ai_knowledge_job_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_knowledge_job_archive FORCE ROW LEVEL SECURITY;
ALTER TABLE public.asset_processing_jobs_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.asset_processing_jobs_archive FORCE ROW LEVEL SECURITY;
ALTER TABLE public.agent_session_progress_event_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_session_progress_event_archive FORCE ROW LEVEL SECURITY;

-- Explicit policies: do not copy the hot auth.role() or private-asset policies.
CREATE POLICY ai_knowledge_job_archive_sara_app_select
  ON public.ai_knowledge_job_archive FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY asset_processing_jobs_archive_sara_app_select
  ON public.asset_processing_jobs_archive FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY asset_processing_jobs_archive_work_capture_private
  ON public.asset_processing_jobs_archive AS RESTRICTIVE FOR SELECT TO sara_app
  USING (work_capture_owner_id IS NULL);
CREATE POLICY agent_session_progress_event_archive_sara_app_select
  ON public.agent_session_progress_event_archive FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));

REVOKE ALL ON public.ai_knowledge_job_archive, public.asset_processing_jobs_archive, public.agent_session_progress_event_archive FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.ai_knowledge_job_archive, public.asset_processing_jobs_archive, public.agent_session_progress_event_archive TO sara_app;
GRANT SELECT ON public.ai_knowledge_job_archive, public.asset_processing_jobs_archive, public.agent_session_progress_event_archive TO service_role;
GRANT ALL ON public.ai_knowledge_job_archive, public.asset_processing_jobs_archive, public.agent_session_progress_event_archive TO sara_migration_admin;
