-- Append-only judgments; original statements and evidence remain unchanged.
SET LOCAL lock_timeout='2s';

CREATE TABLE public.b_result_statement_check (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  result_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  quote_ordinal integer CHECK (quote_ordinal >= 0),
  l1 text NOT NULL CHECK (l1 IN ('gefunden','nicht_gefunden','kein_zitat')),
  l2 text NOT NULL CHECK (l2 IN ('stuetzt','stuetzt_schwaecher','anderes_objekt','stuetzt_nicht','unsicher','nicht_geprueft')),
  source_certainty text,
  claim_certainty text,
  status text NOT NULL CHECK (status IN ('belegt','schwaecher_belegt','unbelegt','nicht_geprueft')),
  statement_hash text NOT NULL,
  source_hash text,
  question_version text NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id,user_id,result_id,statement_id)
    REFERENCES public.b_result_statement(tenant_id,user_id,result_id,id)
);
CREATE INDEX b_result_statement_check_latest_idx
  ON public.b_result_statement_check (tenant_id,user_id,result_id,statement_id,checked_at DESC,id DESC);
ALTER TABLE public.b_result_statement_check OWNER TO sara_migration_admin;
ALTER TABLE public.b_result_statement_check ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.b_result_statement_check FORCE ROW LEVEL SECURITY;
CREATE POLICY b_result_statement_check_owner_read ON public.b_result_statement_check FOR SELECT TO sara_app
  USING(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id());
CREATE POLICY b_result_statement_check_owner_insert ON public.b_result_statement_check FOR INSERT TO sara_app
  WITH CHECK(public.app_can_access_tenant(tenant_id) AND user_id=public.app_current_user_id()
    AND EXISTS(SELECT 1 FROM public.b_result_statement statement WHERE statement.id=b_result_statement_check.statement_id
      AND statement.result_id=b_result_statement_check.result_id
      AND statement.tenant_id=b_result_statement_check.tenant_id AND statement.user_id=b_result_statement_check.user_id));
REVOKE ALL ON public.b_result_statement_check FROM PUBLIC,anon,authenticated,service_role,sara_app;
GRANT SELECT,INSERT ON public.b_result_statement_check TO sara_app;
