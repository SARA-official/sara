-- Additive current-mail payment facts. No historical backfill or external action.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.email_payment_fact (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  email_message_id uuid NOT NULL,
  user_id uuid NOT NULL,
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('invoice','payment_request','payment_received','payment_failed','none')),
  amount_minor bigint CHECK (amount_minor BETWEEN -9007199254740991 AND 9007199254740991),
  currency text CHECK (currency ~ '^[A-Z]{3}$'),
  due_at date,
  counterparty text CHECK (length(btrim(counterparty))>0),
  reference text CHECK (length(btrim(reference))>0),
  payment_key text CHECK (payment_key ~ '^[0-9a-f]{64}$'),
  provider text,
  model text,
  assessed_at timestamptz NOT NULL DEFAULT now(),
  result_id uuid,
  info_notification_id uuid,
  PRIMARY KEY (tenant_id,email_message_id,source_hash),
  FOREIGN KEY (tenant_id,email_message_id) REFERENCES public.email_message(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (user_id,tenant_id) REFERENCES public.user_roles(user_id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,user_id,result_id) REFERENCES public.b_result(tenant_id,user_id,id),
  CHECK ((kind='none' AND payment_key IS NULL AND amount_minor IS NULL AND currency IS NULL
    AND due_at IS NULL AND counterparty IS NULL AND reference IS NULL AND result_id IS NULL)
    OR (kind<>'none' AND payment_key IS NOT NULL))
);
ALTER TABLE public.email_payment_fact OWNER TO sara_migration_admin;
ALTER TABLE public.email_payment_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_payment_fact FORCE ROW LEVEL SECURITY;
CREATE POLICY sara_app_tenant_isolation ON public.email_payment_fact FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
REVOKE ALL ON public.email_payment_fact FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public.email_payment_fact TO sara_app,service_role;
CREATE INDEX email_payment_fact_operation ON public.email_payment_fact(tenant_id,user_id,payment_key)
  WHERE payment_key IS NOT NULL;
COMMENT ON TABLE public.email_payment_fact IS
  'Typed output of the existing current-mail extraction; one source generation per mail. Core owns operation identity. Unknowns are null; none never creates a payment result.';

-- A payment operation has one result row, while source facts and statement/evidence rows
-- retain every observed revision. Ordinary B and other producer revisions stay immutable.
CREATE UNIQUE INDEX b_result_payment_operation ON public.b_result(tenant_id,user_id,source_ref)
  WHERE producer_kind='mail_processing' AND source_ref ~ '^sara[.]info:payment:[0-9a-f]{64}$';

-- sara_app keeps its existing state-only UPDATE grant. Only this narrow definer may
-- revise payment content; no generic result UPDATE/DELETE privilege is introduced.
CREATE POLICY b_result_payment_revision_read ON public.b_result FOR SELECT TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND user_id=public.app_current_user_id()
    AND producer_kind='mail_processing' AND source_ref ~ '^sara[.]info:payment:[0-9a-f]{64}$');
CREATE POLICY b_result_payment_revision_update ON public.b_result FOR UPDATE TO sara_migration_admin
  USING (tenant_id=public.app_current_tenant_id() AND user_id=public.app_current_user_id()
    AND producer_kind='mail_processing' AND source_ref ~ '^sara[.]info:payment:[0-9a-f]{64}$')
  WITH CHECK (tenant_id=public.app_current_tenant_id() AND user_id=public.app_current_user_id()
    AND producer_kind='mail_processing' AND source_ref ~ '^sara[.]info:payment:[0-9a-f]{64}$');
CREATE FUNCTION public.revise_email_payment_result(p_tenant uuid,p_user uuid,p_id uuid,p_patch jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE changed boolean;
BEGIN
  IF p_tenant IS DISTINCT FROM public.app_current_tenant_id()
    OR p_user IS DISTINCT FROM public.app_current_user_id()
    OR p_patch->'provenance'->>'requested_by_user_id' IS DISTINCT FROM p_user::text
    OR p_patch->'provenance'->>'actor' IS DISTINCT FROM 'mail_processing'
    OR jsonb_typeof(p_patch) IS DISTINCT FROM 'object'
    OR NOT EXISTS (SELECT 1 FROM public.user_roles role WHERE role.tenant_id=p_tenant
      AND role.user_id=p_user AND role.role IN ('admin','user')) THEN
    RAISE EXCEPTION 'EMAIL_PAYMENT_RESULT_SCOPE_REQUIRED' USING ERRCODE='42501';
  END IF;
  UPDATE public.b_result SET revision=p_patch->>'revision',title=p_patch->>'title',
    original_sentence=p_patch->>'original_sentence',urgency=p_patch->>'urgency',
    needs_decision=(p_patch->>'needs_decision')::boolean,decision_question=p_patch->>'decision_question',
    options=NULLIF(p_patch->'options','null'::jsonb),provenance=p_patch->'provenance',lineage=p_patch->'lineage'
  WHERE tenant_id=p_tenant AND user_id=p_user AND id=p_id AND producer_kind='mail_processing'
    AND source_ref='sara.info:payment:'||(p_patch->'lineage'->>'payment_key')
    AND source_ref ~ '^sara[.]info:payment:[0-9a-f]{64}$'
  RETURNING true INTO changed;
  RETURN coalesce(changed,false);
END;
$$;
ALTER FUNCTION public.revise_email_payment_result(uuid,uuid,uuid,jsonb) OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.revise_email_payment_result(uuid,uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.revise_email_payment_result(uuid,uuid,uuid,jsonb) TO sara_app;
