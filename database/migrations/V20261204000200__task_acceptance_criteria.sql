-- Ordered acceptance criteria and their evidence belong to one Task.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

CREATE TABLE public.task_acceptance_criterion (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  text text NOT NULL CHECK (text ~ '[^[:space:]]'),
  met boolean NOT NULL DEFAULT false,
  evidence_text text CHECK (evidence_text IS NULL OR evidence_text <> ''),
  evidence_url text,
  sort_order bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_acceptance_criterion_task_fk
    FOREIGN KEY (task_id, tenant_id) REFERENCES public.task (id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX task_acceptance_criterion_task_order_idx
  ON public.task_acceptance_criterion (tenant_id, task_id, sort_order, created_at, id);

ALTER TABLE public.task_acceptance_criterion OWNER TO sara_migration_admin;
ALTER TABLE public.task_acceptance_criterion ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_acceptance_criterion FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.task_acceptance_criterion FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.task_acceptance_criterion TO sara_app, service_role;

CREATE POLICY sara_app_tenant_isolation ON public.task_acceptance_criterion TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
