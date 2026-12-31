-- Link each company to at most one tenant-owned canonical Notes document.
-- Notes remains the sole owner of document content, versions, checkpoints, and trash state.

SET LOCAL lock_timeout = '2s';

-- SQL170000 installed these tenant-composite proposal FKs as NOT VALID so the
-- additive train could activate immediately. Validate them in the next train.
ALTER TABLE public.ai_proposal
  VALIDATE CONSTRAINT fk_ai_proposal_company_tenant;

ALTER TABLE public.ai_proposal
  VALIDATE CONSTRAINT fk_ai_proposal_decided_by_user_tenant;

ALTER TABLE public.company
  ADD COLUMN IF NOT EXISTS master_plan_note_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS ux_notes_tenant_id_id
  ON public.notes (tenant_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS ux_company_tenant_master_plan_note
  ON public.company (tenant_id, master_plan_note_id)
  WHERE master_plan_note_id IS NOT NULL;

ALTER TABLE public.company
  ADD CONSTRAINT fk_company_master_plan_note_tenant
  FOREIGN KEY (tenant_id, master_plan_note_id)
  REFERENCES public.notes (tenant_id, id)
  ON DELETE SET NULL (master_plan_note_id)
  NOT VALID;

COMMENT ON COLUMN public.company.master_plan_note_id IS
  'Tenant-owned canonical Notes document used as this company''s native master plan.';
