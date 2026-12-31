-- Decision D3 (dev orchestrator, 2026-09-19): a rule-based waiting assessor, no AI cost.
--
-- Two things the existing W02 relation cannot express:
--
-- 1. `contact_waiting_assessment.source` only allowed 'manual' and 'canonical'. The rule writer
--    must be distinguishable from both, so a reader can say "derived by rule" and so a manual
--    assessment keeps winning over it by source alone.
-- 2. A conversation the rules could not decide gets NO assessment row (the `value` vocabulary has
--    no 'unknown'). Without a record of the run, a contact with three decided and seven
--    undecided conversations would read as completely assessed — an exact "nobody is waiting"
--    from an incomplete source. `contact_waiting_assessment_run` stores what one run looked at,
--    what it decided and what it left unknown, so every waiting number can stay honest.
--
-- Until this migration is applied the assessor stays inert: it detects both parts at runtime and
-- reports `schema_pending` instead of writing or failing.

ALTER TABLE public.contact_waiting_assessment
  DROP CONSTRAINT contact_waiting_assessment_source_check;
ALTER TABLE public.contact_waiting_assessment
  ADD CONSTRAINT contact_waiting_assessment_source_check
  CHECK (source IN ('manual', 'canonical', 'rule_v1'));

CREATE TABLE public.contact_waiting_assessment_run (
  tenant_id uuid NOT NULL REFERENCES public.tenant (id),
  principal_id uuid NOT NULL,
  contact_id uuid NOT NULL REFERENCES public.person (id),
  policy_version text NOT NULL CHECK (length(btrim(policy_version)) > 0),
  assessed_at timestamptz NOT NULL,
  coverage text NOT NULL CHECK (coverage IN ('complete', 'partial', 'unknown')),
  -- Conversations in the authorized scope, those the rules decided, those a manual assessment
  -- owns, and those left unknown. decided + manual + unknown = total.
  threads_total integer NOT NULL CHECK (threads_total >= 0),
  threads_decided integer NOT NULL CHECK (threads_decided >= 0),
  threads_manual integer NOT NULL CHECK (threads_manual >= 0),
  threads_unknown integer NOT NULL CHECK (threads_unknown >= 0),
  -- Hash of everything the run read; an unchanged hash means an unchanged answer.
  input_version text NOT NULL CHECK (length(btrim(input_version)) > 0),
  reason_code text,
  time_zone text NOT NULL DEFAULT 'UTC',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT contact_waiting_assessment_run_totals
    CHECK (threads_decided + threads_manual + threads_unknown = threads_total),
  PRIMARY KEY (tenant_id, principal_id, contact_id, policy_version)
);
CREATE INDEX contact_waiting_assessment_run_due_idx
  ON public.contact_waiting_assessment_run (tenant_id, principal_id, assessed_at ASC);

-- The baseline tables have single-column primary keys; verify the tenant association of the
-- contact at this write boundary, exactly as the assessment relation does.
CREATE FUNCTION public.contact_waiting_assessment_run_scope_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.person p
    WHERE p.id = NEW.contact_id AND p.tenant_id = NEW.tenant_id
  ) THEN
    RAISE EXCEPTION 'waiting assessment run scope mismatch' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.contact_waiting_assessment_run_scope_guard() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.contact_waiting_assessment_run_scope_guard() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER contact_waiting_assessment_run_scope_guard
  BEFORE INSERT OR UPDATE ON public.contact_waiting_assessment_run
  FOR EACH ROW EXECUTE FUNCTION public.contact_waiting_assessment_run_scope_guard();

ALTER TABLE public.contact_waiting_assessment_run OWNER TO sara_migration_admin;
ALTER TABLE public.contact_waiting_assessment_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_waiting_assessment_run FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.contact_waiting_assessment_run FROM PUBLIC, anon, authenticated;
CREATE POLICY sara_app_tenant_isolation ON public.contact_waiting_assessment_run
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id) AND principal_id = public.app_current_user_id())
  WITH CHECK (public.app_can_access_tenant(tenant_id) AND principal_id = public.app_current_user_id());
GRANT SELECT, INSERT, UPDATE ON TABLE public.contact_waiting_assessment_run TO sara_app, service_role;
