/**
 * Migration: Evidence Research Runs v1
 *
 * Adds durable, chat-attached workspace evidence research runs. These are
 * intentionally separate from generic chores because chores are not guaranteed
 * to exist in the live runtime.
 */

export const up = `
CREATE TABLE IF NOT EXISTS public.evidence_research_run (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  user_id UUID NULL,
  thread_id UUID NULL REFERENCES public.chat_threads(id) ON DELETE SET NULL,
  source_message_id UUID NULL REFERENCES public.chat_messages(id) ON DELETE SET NULL,
  handoff_message_id UUID NULL REFERENCES public.chat_messages(id) ON DELETE SET NULL,
  final_message_id UUID NULL REFERENCES public.chat_messages(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'standard',
  question TEXT NOT NULL,
  input_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'queued',
  status_message TEXT NULL,
  progress_key TEXT NULL,
  progress_label TEXT NULL,
  result_json JSONB NULL,
  error_json JSONB NULL,
  sources_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  report_markdown TEXT NULL,
  report_note_id UUID NULL,
  report_pdf_asset_id UUID NULL,
  search_diagnostics_json JSONB NULL,
  caps_json JSONB NULL,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  cancelled_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_research_run_mode_check CHECK (
    mode IN ('quick', 'standard', 'deep', 'exhaustive')
  ),
  CONSTRAINT evidence_research_run_status_check CHECK (
    status IN (
      'queued',
      'running',
      'waiting_for_user',
      'completed',
      'completed_with_warnings',
      'failed',
      'cancelled'
    )
  ),
  CONSTRAINT evidence_research_run_idempotency_unique UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.evidence_research_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES public.evidence_research_run(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  progress_key TEXT NULL,
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  detail TEXT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_evidence_research_run_thread_status
  ON public.evidence_research_run (tenant_id, thread_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_evidence_research_run_source_message
  ON public.evidence_research_run (tenant_id, source_message_id);

CREATE INDEX IF NOT EXISTS idx_evidence_research_event_run_created
  ON public.evidence_research_event (tenant_id, run_id, created_at ASC);

CREATE OR REPLACE FUNCTION public.evidence_research_run_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS evidence_research_run_set_updated_at ON public.evidence_research_run;
CREATE TRIGGER evidence_research_run_set_updated_at
BEFORE UPDATE ON public.evidence_research_run
FOR EACH ROW
EXECUTE FUNCTION public.evidence_research_run_touch_updated_at();

ALTER TABLE public.evidence_research_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evidence_research_event ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_research_run TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.evidence_research_event TO sara_app;
GRANT SELECT ON public.evidence_research_run TO authenticated;
GRANT SELECT ON public.evidence_research_event TO authenticated;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_research_run;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_research_run
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_research_event;
CREATE POLICY sara_app_tenant_isolation ON public.evidence_research_event
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

DROP POLICY IF EXISTS evidence_research_run_thread_read ON public.evidence_research_run;
CREATE POLICY evidence_research_run_thread_read ON public.evidence_research_run
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.chat_threads ct
      WHERE ct.id = evidence_research_run.thread_id
        AND ct.tenant_id::text = COALESCE(
          auth.jwt() -> 'app_metadata' ->> 'tenant_id',
          auth.jwt() -> 'user_metadata' ->> 'tenant_id'
        )
        AND (ct.owner_user_id = auth.uid() OR ct.visibility = 'tenant')
    )
  );

DROP POLICY IF EXISTS evidence_research_event_run_read ON public.evidence_research_event;
CREATE POLICY evidence_research_event_run_read ON public.evidence_research_event
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.evidence_research_run r
      JOIN public.chat_threads ct ON ct.id = r.thread_id
      WHERE r.id = evidence_research_event.run_id
        AND ct.tenant_id::text = COALESCE(
          auth.jwt() -> 'app_metadata' ->> 'tenant_id',
          auth.jwt() -> 'user_metadata' ->> 'tenant_id'
        )
        AND (ct.owner_user_id = auth.uid() OR ct.visibility = 'tenant')
    )
  );

ALTER TABLE public.chat_message_attachments
  DROP CONSTRAINT IF EXISTS chat_message_attachments_type_check;

ALTER TABLE public.chat_message_attachments
  ADD CONSTRAINT chat_message_attachments_type_check
  CHECK (type IN ('run', 'evidence_research'));
`

export const down = `
ALTER TABLE public.chat_message_attachments
  DROP CONSTRAINT IF EXISTS chat_message_attachments_type_check;

ALTER TABLE public.chat_message_attachments
  ADD CONSTRAINT chat_message_attachments_type_check
  CHECK (type IN ('run'));

DROP POLICY IF EXISTS evidence_research_event_run_read ON public.evidence_research_event;
DROP POLICY IF EXISTS evidence_research_run_thread_read ON public.evidence_research_run;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_research_event;
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.evidence_research_run;

REVOKE SELECT ON public.evidence_research_event FROM authenticated;
REVOKE SELECT ON public.evidence_research_run FROM authenticated;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_research_event FROM sara_app;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.evidence_research_run FROM sara_app;

DROP TRIGGER IF EXISTS evidence_research_run_set_updated_at ON public.evidence_research_run;
DROP FUNCTION IF EXISTS public.evidence_research_run_touch_updated_at();

DROP INDEX IF EXISTS public.idx_evidence_research_event_run_created;
DROP INDEX IF EXISTS public.idx_evidence_research_run_source_message;
DROP INDEX IF EXISTS public.idx_evidence_research_run_thread_status;

DROP TABLE IF EXISTS public.evidence_research_event;
DROP TABLE IF EXISTS public.evidence_research_run;
`
