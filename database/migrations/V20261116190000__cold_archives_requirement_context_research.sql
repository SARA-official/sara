SET LOCAL lock_timeout = '2s';

-- Additive archive storage only; rows move separately after reader changes.
-- Preserve hot column order, types and defaults without hot checks, triggers or queue indexes.
-- Parent deletion cascades into history just as it does into the corresponding hot table.
CREATE TABLE public.prepared_object_requirement_archive (
  LIKE public.prepared_object_requirement INCLUDING DEFAULTS INCLUDING GENERATED,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text,
  CONSTRAINT prepared_object_requirement_archive_pkey PRIMARY KEY (id),
  CONSTRAINT prepared_object_requirement_archive_object_fkey
    FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_prepared_object_requirement_archive_tenant_generation
  ON public.prepared_object_requirement_archive
    (tenant_id, object_ref_id, profile_key, requirement_key, lane_id, lane_variant);

CREATE TABLE public.agent_session_context_block_archive (
  LIKE public.agent_session_context_block INCLUDING DEFAULTS INCLUDING GENERATED,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text,
  CONSTRAINT agent_session_context_block_archive_pkey PRIMARY KEY (id),
  CONSTRAINT agent_session_context_block_archive_session_id_fkey
    FOREIGN KEY (session_id) REFERENCES public.agent_session (id) ON DELETE CASCADE
);
CREATE INDEX idx_agent_session_context_block_archive_tenant_session
  ON public.agent_session_context_block_archive (tenant_id, session_id, created_at);

CREATE TABLE public.evidence_research_candidate_archive (
  LIKE public.evidence_research_candidate INCLUDING DEFAULTS INCLUDING GENERATED,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text,
  CONSTRAINT evidence_research_candidate_archive_pkey PRIMARY KEY (id),
  CONSTRAINT evidence_research_candidate_archive_run_tenant_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES public.evidence_research_run (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_evidence_research_candidate_archive_tenant_run
  ON public.evidence_research_candidate_archive (tenant_id, run_id);

CREATE TABLE public.evidence_research_finding_archive (
  LIKE public.evidence_research_finding INCLUDING DEFAULTS INCLUDING GENERATED,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text,
  CONSTRAINT evidence_research_finding_archive_pkey PRIMARY KEY (id),
  CONSTRAINT evidence_research_finding_archive_run_tenant_fkey
    FOREIGN KEY (tenant_id, run_id)
    REFERENCES public.evidence_research_run (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_evidence_research_finding_archive_tenant_run
  ON public.evidence_research_finding_archive (tenant_id, run_id);

ALTER TABLE public.prepared_object_requirement_archive OWNER TO sara_migration_admin;
ALTER TABLE public.agent_session_context_block_archive OWNER TO sara_migration_admin;
ALTER TABLE public.evidence_research_candidate_archive OWNER TO sara_migration_admin;
ALTER TABLE public.evidence_research_finding_archive OWNER TO sara_migration_admin;
ALTER TABLE public.prepared_object_requirement_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_object_requirement_archive FORCE ROW LEVEL SECURITY;
ALTER TABLE public.agent_session_context_block_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_session_context_block_archive FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_research_candidate_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_research_candidate_archive FORCE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_research_finding_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_research_finding_archive FORCE ROW LEVEL SECURITY;

-- SELECT-only policy copy and privilege reset from V20261113180000.
DO $$
DECLARE
  pair text[];
  p record;
BEGIN
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['prepared_object_requirement', 'prepared_object_requirement_archive'],
    ARRAY['agent_session_context_block', 'agent_session_context_block_archive'],
    ARRAY['evidence_research_candidate', 'evidence_research_candidate_archive'],
    ARRAY['evidence_research_finding', 'evidence_research_finding_archive']
  ] LOOP
    FOR p IN
      SELECT policyname, roles, qual FROM pg_policies
      WHERE schemaname = 'public' AND tablename = pair[1] AND qual IS NOT NULL
        -- prepared_lifecycle_owner_* serve hot-row lifecycle triggers; an archive has none.
        AND policyname NOT LIKE 'prepared_lifecycle_owner_%'
        -- tenant_rls is the Supabase-JWT policy (jwt() lives in schema auth: the migration role cannot create it);
        -- the archive is not exposed to the API roles, runtime readers use sara_app (sara_app_tenant_isolation).
        AND policyname <> 'tenant_rls'
        -- policies that call auth.*() cannot be created by the migration role (permission denied for schema auth; first apply rehearsal 16.11.).
        -- service_role bypasses RLS, so the copy is not needed for the archive.
        AND qual !~ 'auth[.]'
    LOOP
      EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO %s USING (%s)',
        p.policyname, pair[2], array_to_string(p.roles, ', '), p.qual);
    END LOOP;
  END LOOP;
END
$$;

REVOKE ALL ON public.prepared_object_requirement_archive, public.agent_session_context_block_archive, public.evidence_research_candidate_archive, public.evidence_research_finding_archive FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.prepared_object_requirement_archive, public.agent_session_context_block_archive, public.evidence_research_candidate_archive, public.evidence_research_finding_archive TO sara_app;
GRANT SELECT ON public.prepared_object_requirement_archive, public.agent_session_context_block_archive, public.evidence_research_candidate_archive, public.evidence_research_finding_archive TO service_role;
GRANT ALL ON public.prepared_object_requirement_archive, public.agent_session_context_block_archive, public.evidence_research_candidate_archive, public.evidence_research_finding_archive TO sara_migration_admin;
