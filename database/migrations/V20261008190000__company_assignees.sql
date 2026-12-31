-- Tenant-scoped informational company assignments. Assignments do not grant
-- permissions and do not trigger work; they reuse existing user/agent identities.

SET LOCAL lock_timeout = '2s';

ALTER TABLE public.company
  VALIDATE CONSTRAINT fk_company_master_plan_note_tenant;

CREATE TABLE public.company_assignee (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  assignee_user_profile_id uuid,
  assigned_agent_id uuid,
  role text,
  is_primary boolean NOT NULL DEFAULT false,
  takes_new_tasks boolean NOT NULL DEFAULT false,
  created_by_user_profile_id uuid,
  created_by_agent_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_assignee_target_shape_check CHECK (
    (assignee_user_profile_id IS NOT NULL AND assigned_agent_id IS NULL)
    OR (assignee_user_profile_id IS NULL AND assigned_agent_id IS NOT NULL)
  ),
  CONSTRAINT company_assignee_creator_shape_check CHECK (
    NOT (created_by_user_profile_id IS NOT NULL AND created_by_agent_id IS NOT NULL)
  ),
  CONSTRAINT company_assignee_company_tenant_fkey
    FOREIGN KEY (tenant_id, company_id)
    REFERENCES public.company (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT company_assignee_user_tenant_fkey
    FOREIGN KEY (tenant_id, assignee_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT company_assignee_agent_tenant_fkey
    FOREIGN KEY (tenant_id, assigned_agent_id)
    REFERENCES public.agent (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT company_assignee_created_by_user_tenant_fkey
    FOREIGN KEY (tenant_id, created_by_user_profile_id)
    REFERENCES public.user_profiles (tenant_id, id)
    ON DELETE SET NULL (created_by_user_profile_id),
  CONSTRAINT company_assignee_created_by_agent_tenant_fkey
    FOREIGN KEY (tenant_id, created_by_agent_id)
    REFERENCES public.agent (tenant_id, id)
    ON DELETE SET NULL (created_by_agent_id)
);

ALTER TABLE public.company_assignee OWNER TO sara_migration_admin;
ALTER TABLE public.company_assignee ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_assignee FORCE ROW LEVEL SECURITY;

CREATE UNIQUE INDEX ux_company_assignee_user
  ON public.company_assignee (tenant_id, company_id, assignee_user_profile_id)
  WHERE assignee_user_profile_id IS NOT NULL;

CREATE UNIQUE INDEX ux_company_assignee_agent
  ON public.company_assignee (tenant_id, company_id, assigned_agent_id)
  WHERE assigned_agent_id IS NOT NULL;

CREATE UNIQUE INDEX ux_company_assignee_primary
  ON public.company_assignee (tenant_id, company_id)
  WHERE is_primary;

CREATE INDEX idx_company_assignee_company
  ON public.company_assignee (tenant_id, company_id, created_at, id);

CREATE INDEX idx_company_assignee_user_filter
  ON public.company_assignee (tenant_id, assignee_user_profile_id, company_id)
  WHERE assignee_user_profile_id IS NOT NULL;

CREATE INDEX idx_company_assignee_agent_filter
  ON public.company_assignee (tenant_id, assigned_agent_id, company_id)
  WHERE assigned_agent_id IS NOT NULL;

CREATE POLICY company_assignee_sara_app_tenant
  ON public.company_assignee
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_assignee TO sara_app;
REVOKE ALL ON TABLE public.company_assignee FROM PUBLIC;

COMMENT ON TABLE public.company_assignee IS
  'Informational company-to-user or company-to-agent assignments; no permission or automatic-work effect.';

COMMENT ON COLUMN public.company_assignee.role IS
  'Optional free-text responsibility label.';

COMMENT ON COLUMN public.company_assignee.takes_new_tasks IS
  'Configurable agent-routing setting; false has no automatic-work effect.';
