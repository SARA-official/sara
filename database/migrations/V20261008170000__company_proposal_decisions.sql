-- Add the direct company and decision provenance needed by company-scoped proposals.
-- Existing project/contact-derived proposals remain valid and can be backfilled separately.

ALTER TABLE public.ai_proposal
  ADD COLUMN company_id uuid,
  ADD COLUMN decided_by_user_profile_id uuid,
  ADD COLUMN decided_at timestamp with time zone,
  ALTER COLUMN interaction_id DROP NOT NULL;

-- Composite keys let foreign keys preserve tenant identity without changing row-level policies.
CREATE UNIQUE INDEX IF NOT EXISTS uq_company_tenant_id_id
  ON public.company (tenant_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_profiles_tenant_id_id
  ON public.user_profiles (tenant_id, id);

ALTER TABLE public.ai_proposal
  ADD CONSTRAINT fk_ai_proposal_company_tenant
    FOREIGN KEY (tenant_id, company_id)
    REFERENCES public.company (tenant_id, id)
    ON DELETE SET NULL (company_id)
    NOT VALID,
  ADD CONSTRAINT fk_ai_proposal_decided_by_user_tenant
    FOREIGN KEY (tenant_id, decided_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id)
    ON DELETE SET NULL (decided_by_user_profile_id)
    NOT VALID;

CREATE INDEX idx_ai_proposal_company_status_created_at
  ON public.ai_proposal (tenant_id, company_id, status, created_at DESC, id DESC)
  WHERE company_id IS NOT NULL;

COMMENT ON COLUMN public.ai_proposal.company_id IS
  'Optional direct company scope. Project and contact links remain valid derived scope sources.';
COMMENT ON COLUMN public.ai_proposal.decided_by_user_profile_id IS
  'Tenant-scoped user profile that accepted or rejected the proposal.';
COMMENT ON COLUMN public.ai_proposal.decided_at IS
  'Time of the latest explicit accept or reject decision.';
