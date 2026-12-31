-- AR14-RESP: one current, versioned responsibility mandate per task. This is the durable
-- responsibility authority, distinct from task assignment and from transient liveness evidence.
-- Additive only: one table, its own policies/index, and an update guard. No existing rows change.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $task_responsibility_preflight$
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION 'task responsibility migration requires sara_migration_admin, observed %', current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.task') IS NULL
    OR to_regclass('public.agent') IS NULL
    OR to_regprocedure('public.app_current_tenant_id()') IS NULL
  THEN
    RAISE EXCEPTION 'task responsibility migration requires task, agent and tenant authority'
      USING ERRCODE = '42P01';
  END IF;

  IF to_regclass('public.task_responsibility_mandate') IS NOT NULL THEN
    RAISE EXCEPTION 'task responsibility mandate relation already exists'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS i
    JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'public.task'::regclass
      AND c.relname = 'uq_task_id_tenant'
      AND i.indisunique AND i.indisvalid
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS i
    JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'public.agent'::regclass
      AND c.relname = 'agent_tenant_id_id_uq'
      AND i.indisunique AND i.indisvalid
  ) THEN
    RAISE EXCEPTION 'task responsibility migration requires verified tenant-scoped task and agent identities'
      USING ERRCODE = '55000';
  END IF;
END
$task_responsibility_preflight$;

CREATE TABLE public.task_responsibility_mandate (
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  responsibility_ref text NOT NULL,
  responsible_employee_id uuid NOT NULL,
  mandate_version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_responsibility_mandate_pkey PRIMARY KEY (tenant_id, task_id),
  CONSTRAINT task_responsibility_mandate_task_fkey
    FOREIGN KEY (task_id, tenant_id) REFERENCES public.task(id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT task_responsibility_mandate_employee_fkey
    FOREIGN KEY (tenant_id, responsible_employee_id)
    REFERENCES public.agent(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT task_responsibility_mandate_ref_check
    CHECK (responsibility_ref ~ '^responsibility:[A-Za-z0-9][A-Za-z0-9._-]{0,255}$'),
  CONSTRAINT task_responsibility_mandate_version_check
    CHECK (mandate_version BETWEEN 1 AND 9007199254740991)
);

ALTER TABLE public.task_responsibility_mandate OWNER TO sara_migration_admin;

CREATE INDEX task_responsibility_mandate_employee_idx
  ON public.task_responsibility_mandate (tenant_id, responsible_employee_id);

ALTER TABLE public.task_responsibility_mandate ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_responsibility_mandate FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.task_responsibility_mandate
  FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;
GRANT SELECT, INSERT, UPDATE ON TABLE public.task_responsibility_mandate TO sara_app;

CREATE POLICY task_responsibility_mandate_tenant_select
  ON public.task_responsibility_mandate FOR SELECT TO sara_app
  USING (tenant_id = public.app_current_tenant_id());
CREATE POLICY task_responsibility_mandate_tenant_insert
  ON public.task_responsibility_mandate FOR INSERT TO sara_app
  WITH CHECK (tenant_id = public.app_current_tenant_id());
CREATE POLICY task_responsibility_mandate_tenant_update
  ON public.task_responsibility_mandate FOR UPDATE TO sara_app
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

-- The immutable identity and increasing version make an old binding fail closed. The future
-- Core writer still must use a version predicate for OCC; this guard prevents accidental reset.
CREATE FUNCTION public.task_responsibility_mandate_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $task_responsibility_mandate_guard$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.task_id IS DISTINCT FROM OLD.task_id
    OR NEW.responsibility_ref IS DISTINCT FROM OLD.responsibility_ref
  THEN
    RAISE EXCEPTION 'task responsibility mandate identity is immutable'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.mandate_version IS DISTINCT FROM OLD.mandate_version + 1 THEN
    RAISE EXCEPTION 'task responsibility mandate version must advance exactly once'
      USING ERRCODE = '23514';
  END IF;

  NEW.created_at := OLD.created_at;
  NEW.updated_at := now();
  RETURN NEW;
END
$task_responsibility_mandate_guard$;

ALTER FUNCTION public.task_responsibility_mandate_guard() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.task_responsibility_mandate_guard()
  FROM PUBLIC, anon, authenticated, service_role, sara_app, sara_migration_executor;

CREATE TRIGGER task_responsibility_mandate_guard
  BEFORE UPDATE ON public.task_responsibility_mandate
  FOR EACH ROW EXECUTE FUNCTION public.task_responsibility_mandate_guard();
