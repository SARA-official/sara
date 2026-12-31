-- Immutable acceptance decisions and evidence for canonical tasks and
-- initiative deliverables. Workflow status remains owned by the subject;
-- acceptance and rejection never rewrite it.

SET LOCAL lock_timeout = '2s';

CREATE UNIQUE INDEX IF NOT EXISTS ux_initiative_deliverable_id_tenant
  ON public.initiative_deliverable (id, tenant_id);

CREATE UNIQUE INDEX IF NOT EXISTS ux_email_message_tenant_id_id
  ON public.email_message (tenant_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS ux_assets_tenant_id_id
  ON public.assets (tenant_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS ux_delivery_acceptance_notes_tenant_id_id
  ON public.notes (tenant_id, id);

CREATE TABLE public.delivery_acceptance_decision (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid,
  task_id uuid,
  initiative_deliverable_id uuid,
  decision text NOT NULL,
  reason text,
  decided_by_user_profile_id uuid,
  decided_by_agent_id uuid,
  accepted_contact_id uuid,
  supersedes_decision_id uuid,
  decided_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT delivery_acceptance_subject_shape_check CHECK (
    (task_id IS NOT NULL AND initiative_deliverable_id IS NULL)
    OR (task_id IS NULL AND initiative_deliverable_id IS NOT NULL)
  ),
  CONSTRAINT delivery_acceptance_decision_check CHECK (
    decision IN ('accepted', 'rejected', 'revoked')
  ),
  CONSTRAINT delivery_acceptance_actor_shape_check CHECK (
    (decided_by_user_profile_id IS NOT NULL AND decided_by_agent_id IS NULL)
    OR (decided_by_user_profile_id IS NULL AND decided_by_agent_id IS NOT NULL)
  ),
  CONSTRAINT delivery_acceptance_contact_shape_check CHECK (
    accepted_contact_id IS NULL OR decision = 'accepted'
  ),
  CONSTRAINT delivery_acceptance_supersession_shape_check CHECK (
    (decision = 'revoked' AND supersedes_decision_id IS NOT NULL)
    OR (decision <> 'revoked' AND supersedes_decision_id IS NULL)
  ),
  CONSTRAINT delivery_acceptance_task_tenant_fkey
    FOREIGN KEY (task_id, tenant_id)
    REFERENCES public.task (id, tenant_id),
  CONSTRAINT delivery_acceptance_deliverable_tenant_fkey
    FOREIGN KEY (initiative_deliverable_id, tenant_id)
    REFERENCES public.initiative_deliverable (id, tenant_id),
  CONSTRAINT delivery_acceptance_company_tenant_fkey
    FOREIGN KEY (tenant_id, company_id)
    REFERENCES public.company (tenant_id, id)
    ON DELETE SET NULL (company_id),
  CONSTRAINT delivery_acceptance_user_tenant_fkey
    FOREIGN KEY (tenant_id, decided_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id),
  CONSTRAINT delivery_acceptance_agent_tenant_fkey
    FOREIGN KEY (tenant_id, decided_by_agent_id)
    REFERENCES public.agent (tenant_id, id),
  CONSTRAINT delivery_acceptance_contact_tenant_fkey
    FOREIGN KEY (accepted_contact_id, tenant_id)
    REFERENCES public.contact (id, tenant_id)
);

CREATE UNIQUE INDEX ux_delivery_acceptance_decision_tenant_id
  ON public.delivery_acceptance_decision (tenant_id, id);

ALTER TABLE public.delivery_acceptance_decision
  ADD CONSTRAINT delivery_acceptance_supersedes_tenant_fkey
  FOREIGN KEY (tenant_id, supersedes_decision_id)
  REFERENCES public.delivery_acceptance_decision (tenant_id, id);

ALTER TABLE public.delivery_acceptance_decision OWNER TO sara_migration_admin;
ALTER TABLE public.delivery_acceptance_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_acceptance_decision FORCE ROW LEVEL SECURITY;

CREATE INDEX idx_delivery_acceptance_task_history
  ON public.delivery_acceptance_decision (tenant_id, task_id, decided_at DESC, id DESC)
  WHERE task_id IS NOT NULL;

CREATE INDEX idx_delivery_acceptance_company_history
  ON public.delivery_acceptance_decision (tenant_id, company_id, decided_at DESC, id DESC)
  WHERE company_id IS NOT NULL;

CREATE INDEX idx_delivery_acceptance_deliverable_history
  ON public.delivery_acceptance_decision (
    tenant_id,
    initiative_deliverable_id,
    decided_at DESC,
    id DESC
  )
  WHERE initiative_deliverable_id IS NOT NULL;

CREATE INDEX idx_delivery_acceptance_actor_user
  ON public.delivery_acceptance_decision (tenant_id, decided_by_user_profile_id, decided_at DESC)
  WHERE decided_by_user_profile_id IS NOT NULL;

CREATE INDEX idx_delivery_acceptance_actor_agent
  ON public.delivery_acceptance_decision (tenant_id, decided_by_agent_id, decided_at DESC)
  WHERE decided_by_agent_id IS NOT NULL;

CREATE POLICY delivery_acceptance_decision_sara_app_tenant
  ON public.delivery_acceptance_decision
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

GRANT SELECT, INSERT ON TABLE public.delivery_acceptance_decision TO sara_app;
REVOKE ALL ON TABLE public.delivery_acceptance_decision FROM PUBLIC;

CREATE TABLE public.delivery_acceptance_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  decision_id uuid NOT NULL,
  evidence_type text NOT NULL,
  text_value text,
  email_message_id uuid,
  asset_id uuid,
  note_id uuid,
  created_by_user_profile_id uuid,
  created_by_agent_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by_user_profile_id uuid,
  revoked_by_agent_id uuid,
  revoke_reason text,
  CONSTRAINT delivery_acceptance_evidence_type_check CHECK (
    evidence_type IN ('text', 'email', 'asset', 'note')
  ),
  CONSTRAINT delivery_acceptance_evidence_source_shape_check CHECK (
    (
      evidence_type = 'text'
      AND text_value IS NOT NULL
      AND btrim(text_value) <> ''
      AND email_message_id IS NULL
      AND asset_id IS NULL
      AND note_id IS NULL
    )
    OR (
      evidence_type = 'email'
      AND text_value IS NULL
      AND email_message_id IS NOT NULL
      AND asset_id IS NULL
      AND note_id IS NULL
    )
    OR (
      evidence_type = 'asset'
      AND text_value IS NULL
      AND email_message_id IS NULL
      AND asset_id IS NOT NULL
      AND note_id IS NULL
    )
    OR (
      evidence_type = 'note'
      AND text_value IS NULL
      AND email_message_id IS NULL
      AND asset_id IS NULL
      AND note_id IS NOT NULL
    )
  ),
  CONSTRAINT delivery_acceptance_evidence_creator_shape_check CHECK (
    (created_by_user_profile_id IS NOT NULL AND created_by_agent_id IS NULL)
    OR (created_by_user_profile_id IS NULL AND created_by_agent_id IS NOT NULL)
  ),
  CONSTRAINT delivery_acceptance_evidence_revocation_shape_check CHECK (
    (
      revoked_at IS NULL
      AND revoked_by_user_profile_id IS NULL
      AND revoked_by_agent_id IS NULL
      AND revoke_reason IS NULL
    )
    OR (
      revoked_at IS NOT NULL
      AND (
        (revoked_by_user_profile_id IS NOT NULL AND revoked_by_agent_id IS NULL)
        OR (revoked_by_user_profile_id IS NULL AND revoked_by_agent_id IS NOT NULL)
      )
    )
  ),
  CONSTRAINT delivery_acceptance_evidence_decision_tenant_fkey
    FOREIGN KEY (tenant_id, decision_id)
    REFERENCES public.delivery_acceptance_decision (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT delivery_acceptance_evidence_email_tenant_fkey
    FOREIGN KEY (tenant_id, email_message_id)
    REFERENCES public.email_message (tenant_id, id),
  CONSTRAINT delivery_acceptance_evidence_asset_tenant_fkey
    FOREIGN KEY (tenant_id, asset_id)
    REFERENCES public.assets (tenant_id, id),
  CONSTRAINT delivery_acceptance_evidence_note_tenant_fkey
    FOREIGN KEY (tenant_id, note_id)
    REFERENCES public.notes (tenant_id, id),
  CONSTRAINT delivery_acceptance_evidence_creator_user_tenant_fkey
    FOREIGN KEY (tenant_id, created_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id),
  CONSTRAINT delivery_acceptance_evidence_creator_agent_tenant_fkey
    FOREIGN KEY (tenant_id, created_by_agent_id)
    REFERENCES public.agent (tenant_id, id),
  CONSTRAINT delivery_acceptance_evidence_revoker_user_tenant_fkey
    FOREIGN KEY (tenant_id, revoked_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id),
  CONSTRAINT delivery_acceptance_evidence_revoker_agent_tenant_fkey
    FOREIGN KEY (tenant_id, revoked_by_agent_id)
    REFERENCES public.agent (tenant_id, id)
);

ALTER TABLE public.delivery_acceptance_evidence OWNER TO sara_migration_admin;
ALTER TABLE public.delivery_acceptance_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_acceptance_evidence FORCE ROW LEVEL SECURITY;

CREATE INDEX idx_delivery_acceptance_evidence_decision
  ON public.delivery_acceptance_evidence (tenant_id, decision_id, created_at, id);

CREATE INDEX idx_delivery_acceptance_evidence_active
  ON public.delivery_acceptance_evidence (tenant_id, decision_id, evidence_type, created_at, id)
  WHERE revoked_at IS NULL;

CREATE POLICY delivery_acceptance_evidence_sara_app_tenant
  ON public.delivery_acceptance_evidence
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

GRANT SELECT, INSERT ON TABLE public.delivery_acceptance_evidence TO sara_app;
GRANT UPDATE (revoked_at, revoked_by_user_profile_id, revoked_by_agent_id, revoke_reason)
  ON TABLE public.delivery_acceptance_evidence TO sara_app;
REVOKE ALL ON TABLE public.delivery_acceptance_evidence FROM PUBLIC;

COMMENT ON TABLE public.delivery_acceptance_decision IS
  'Immutable acceptance, rejection, and revocation history for tasks and initiative deliverables.';

COMMENT ON COLUMN public.delivery_acceptance_decision.decision IS
  'Acceptance state only; it never changes the task or deliverable workflow status.';

COMMENT ON COLUMN public.delivery_acceptance_decision.company_id IS
  'Company scope captured when the decision is created. It is cleared only when that company is permanently purged so subject history survives without blocking lifecycle cleanup.';

COMMENT ON TABLE public.delivery_acceptance_evidence IS
  'Optional acceptance evidence. Services must apply the canonical mailbox, DAM, or Notes access check before exposing source details.';
