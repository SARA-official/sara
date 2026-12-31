-- 10.84 B1: B's original results, separate from notification delivery.
SET LOCAL lock_timeout='2s';
CREATE TABLE public.b_result (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenant(id),
  user_id uuid NOT NULL,
  source_ref text NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 160),
  source_label text NOT NULL CHECK (length(btrim(source_label))>0),
  subject_object_type text NOT NULL CHECK (subject_object_type IN ('email_message','task','calendar_event','person','company')),
  subject_object_id uuid NOT NULL,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 80),
  original_sentence text NOT NULL CHECK (length(btrim(original_sentence)) BETWEEN 1 AND 600),
  urgency text NOT NULL CHECK (urgency IN ('normal','time_critical')),
  needs_decision boolean NOT NULL,
  decision_question text,
  options jsonb,
  provenance jsonb NOT NULL CHECK (jsonb_typeof(provenance)='object'),
  state text NOT NULL DEFAULT 'neu' CHECK (state='neu'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id,user_id,source_ref,subject_object_type,subject_object_id,revision),
  CHECK (NOT needs_decision OR (decision_question IS NOT NULL AND length(btrim(decision_question)) BETWEEN 1 AND 200)),
  CHECK (options IS NULL OR jsonb_typeof(options)='array')
);
CREATE INDEX b_result_owner_time ON public.b_result(tenant_id,user_id,created_at DESC,id);
ALTER TABLE public.b_result OWNER TO sara_migration_admin;
ALTER TABLE public.b_result ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.b_result FORCE ROW LEVEL SECURITY;
CREATE POLICY b_result_owner_read ON public.b_result FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY b_result_owner_insert ON public.b_result FOR INSERT TO sara_app
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
REVOKE ALL ON public.b_result FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.b_result TO sara_app;
