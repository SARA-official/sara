-- H8/5.27: isolate chat.progress history from legacy pending-event recovery scans.
-- Rows are tenant-scoped and append-only for the application; old pending_event rows are untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.agent_session_progress_event (
  id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  event_type text NOT NULL,
  dedupe_key text,
  merge_key text,
  event_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT agent_session_progress_event_pkey PRIMARY KEY (id),
  CONSTRAINT agent_session_progress_event_type_check CHECK (event_type = 'chat.progress'),
  CONSTRAINT agent_session_progress_event_session_fkey
    FOREIGN KEY (session_id) REFERENCES public.agent_session(id) ON DELETE CASCADE,
  CONSTRAINT agent_session_progress_event_dedupe_key
    UNIQUE (tenant_id, session_id, dedupe_key)
);

ALTER TABLE public.agent_session_progress_event OWNER TO sara_migration_admin;
ALTER TABLE public.agent_session_progress_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_session_progress_event FORCE ROW LEVEL SECURITY;

CREATE POLICY agent_session_progress_event_sara_app_select
  ON public.agent_session_progress_event
  FOR SELECT TO sara_app
  USING (public.app_can_access_tenant(tenant_id));
CREATE POLICY agent_session_progress_event_sara_app_insert
  ON public.agent_session_progress_event
  FOR INSERT TO sara_app
  WITH CHECK (public.app_can_access_tenant(tenant_id));

CREATE INDEX agent_session_progress_event_tenant_session_created_idx
  ON public.agent_session_progress_event (tenant_id, session_id, created_at);
CREATE INDEX agent_session_progress_event_tenant_run_created_idx
  ON public.agent_session_progress_event (tenant_id, (event_payload ->> 'run_id'), created_at);

REVOKE ALL ON TABLE public.agent_session_progress_event
  FROM PUBLIC, anon, authenticated, postgres, supabase_admin, service_role, sara_app;
GRANT SELECT, INSERT ON TABLE public.agent_session_progress_event TO sara_app;
