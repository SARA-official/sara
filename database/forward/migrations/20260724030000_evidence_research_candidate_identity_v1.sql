-- Forward-only hardening: a finding may reference only a candidate from the
-- same tenant and the same Evidence Research run.
ALTER TABLE public.evidence_research_candidate
  ADD CONSTRAINT evidence_research_candidate_tenant_run_id_unique
    UNIQUE (tenant_id, run_id, id);

ALTER TABLE public.evidence_research_finding
  DROP CONSTRAINT evidence_research_finding_candidate_tenant_fkey,
  ADD CONSTRAINT evidence_research_finding_candidate_tenant_run_fkey
    FOREIGN KEY (tenant_id, run_id, candidate_id)
    REFERENCES public.evidence_research_candidate (tenant_id, run_id, id)
    ON DELETE SET NULL (candidate_id);
