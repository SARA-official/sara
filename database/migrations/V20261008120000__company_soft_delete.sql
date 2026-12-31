-- Schema V1 migration; Flyway applies this transactionally.
-- Scope: retain deleted companies for the tenant-scoped 30-day Trash and Restore workflow.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER TABLE public.company
  ADD COLUMN IF NOT EXISTS deleted_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS deleted_by uuid,
  ADD COLUMN IF NOT EXISTS purge_at timestamp with time zone;

CREATE INDEX IF NOT EXISTS idx_company_tenant_active_name
  ON public.company (tenant_id, name, id)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_company_tenant_trash_deleted
  ON public.company (tenant_id, deleted_at DESC, id DESC)
  WHERE deleted_at IS NOT NULL;
