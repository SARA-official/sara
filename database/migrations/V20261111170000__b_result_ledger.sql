-- W1 / 10.85 step 1: widen the existing intake; no producer is activated here.
-- Existing columns, revision identities, original text and legacy UNIQUE stay intact.
SET LOCAL lock_timeout='2s';

ALTER TABLE public.b_result
  ADD COLUMN producer_kind text NOT NULL DEFAULT 'b'
    CHECK (producer_kind IN ('b','routine','employee','mail_processing','integration','event')),
  ADD COLUMN result_kind text NOT NULL DEFAULT 'finding'
    CHECK (result_kind IN ('finding','question','work_product','report','routine_result')),
  ADD COLUMN lineage jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(lineage)='object'),
  -- A non-UUID artifact reference, multiple subjects or no subject live in child rows.
  -- 'none' represents the absent legacy singular subject, never an invented object id.
  ALTER COLUMN subject_object_id DROP NOT NULL,
  DROP CONSTRAINT b_result_subject_object_type_check,
  ADD CONSTRAINT b_result_subject_object_type_check CHECK (subject_object_type IN
    ('email_message','task','calendar_event','person','company','artifact','document','chat_thread','none')),
  ADD CONSTRAINT b_result_owner_identity UNIQUE (tenant_id,user_id,id);

CREATE TABLE public.b_result_subject (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  result_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal>=0),
  subject_type text NOT NULL CHECK (subject_type IN
    ('email_message','task','calendar_event','person','company','artifact','document','chat_thread')),
  subject_ref text NOT NULL CHECK (length(btrim(subject_ref))>0),
  PRIMARY KEY (tenant_id,user_id,result_id,ordinal),
  UNIQUE (tenant_id,user_id,result_id,subject_type,subject_ref),
  FOREIGN KEY (tenant_id,user_id,result_id) REFERENCES public.b_result(tenant_id,user_id,id)
);

CREATE TABLE public.b_result_statement (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  result_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal>=0),
  original_sentence text NOT NULL CHECK (length(btrim(original_sentence))>0),
  UNIQUE (tenant_id,user_id,result_id,ordinal),
  UNIQUE (tenant_id,user_id,result_id,id),
  FOREIGN KEY (tenant_id,user_id,result_id) REFERENCES public.b_result(tenant_id,user_id,id)
);

CREATE TABLE public.b_result_evidence (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  result_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal>=0),
  -- Runtime-resolved source identity; never a model-issued database id or read grant.
  source_ref text NOT NULL CHECK (length(btrim(source_ref))>0),
  quote text NOT NULL CHECK (length(btrim(quote))>0),
  PRIMARY KEY (tenant_id,user_id,result_id,statement_id,ordinal),
  FOREIGN KEY (tenant_id,user_id,result_id,statement_id)
    REFERENCES public.b_result_statement(tenant_id,user_id,result_id,id)
);

ALTER TABLE public.b_result_subject OWNER TO sara_migration_admin;
ALTER TABLE public.b_result_statement OWNER TO sara_migration_admin;
ALTER TABLE public.b_result_evidence OWNER TO sara_migration_admin;
ALTER TABLE public.b_result_subject ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.b_result_subject FORCE ROW LEVEL SECURITY;
ALTER TABLE public.b_result_statement ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.b_result_statement FORCE ROW LEVEL SECURITY;
ALTER TABLE public.b_result_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.b_result_evidence FORCE ROW LEVEL SECURITY;

CREATE POLICY b_result_subject_owner_read ON public.b_result_subject FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY b_result_subject_owner_insert ON public.b_result_subject FOR INSERT TO sara_app
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id()
    AND EXISTS(SELECT 1 FROM public.b_result result WHERE result.id=b_result_subject.result_id
      AND result.tenant_id=b_result_subject.tenant_id AND result.user_id=b_result_subject.user_id));
CREATE POLICY b_result_statement_owner_read ON public.b_result_statement FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY b_result_statement_owner_insert ON public.b_result_statement FOR INSERT TO sara_app
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id()
    AND EXISTS(SELECT 1 FROM public.b_result result WHERE result.id=b_result_statement.result_id
      AND result.tenant_id=b_result_statement.tenant_id AND result.user_id=b_result_statement.user_id));
CREATE POLICY b_result_evidence_owner_read ON public.b_result_evidence FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY b_result_evidence_owner_insert ON public.b_result_evidence FOR INSERT TO sara_app
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id()
    AND EXISTS(SELECT 1 FROM public.b_result_statement statement WHERE statement.id=b_result_evidence.statement_id
      AND statement.result_id=b_result_evidence.result_id
      AND statement.tenant_id=b_result_evidence.tenant_id AND statement.user_id=b_result_evidence.user_id));

REVOKE ALL ON public.b_result_subject,public.b_result_statement,public.b_result_evidence
  FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT ON public.b_result_subject,public.b_result_statement,public.b_result_evidence TO sara_app;
-- b_result keeps its original owner policies and column-scoped state-update grant.
-- No new content UPDATE/DELETE privileges, and no data backfill or rewrite.
