-- Project milestone assignments and Board owner and summary data.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

ALTER TABLE public.task
  ADD COLUMN milestone_id uuid,
  ADD CONSTRAINT task_milestone_tenant_fk FOREIGN KEY (milestone_id, tenant_id)
    REFERENCES public.initiative_deliverable (id, tenant_id) ON DELETE SET NULL (milestone_id);

ALTER TABLE public.task_board
  ADD COLUMN owner_company_id uuid,
  ADD COLUMN owner_person_id uuid,
  ADD CONSTRAINT task_board_owner_company_tenant_fk FOREIGN KEY (tenant_id, owner_company_id)
    REFERENCES public.company (tenant_id, id) ON DELETE SET NULL (owner_company_id),
  ADD CONSTRAINT task_board_owner_person_tenant_fk FOREIGN KEY (owner_person_id, tenant_id)
    REFERENCES public.contact (id, tenant_id) ON DELETE SET NULL (owner_person_id);

CREATE TABLE public.task_board_summary (
  board_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  text text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  version integer NOT NULL DEFAULT 1,
  written_by_type text NOT NULL CHECK (written_by_type IN ('user', 'agent')),
  written_by_id uuid NOT NULL,
  written_by_label text,
  FOREIGN KEY (board_id, tenant_id) REFERENCES public.task_board (id, tenant_id) ON DELETE CASCADE
);

ALTER TABLE public.task_board_summary OWNER TO sara_migration_admin;
ALTER TABLE public.task_board_summary ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_board_summary FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.task_board_summary FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE ON public.task_board_summary TO sara_app, service_role;

CREATE POLICY sara_app_tenant_isolation ON public.task_board_summary TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
