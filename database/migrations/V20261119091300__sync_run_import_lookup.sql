-- Integration first creates both indexes CONCURRENTLY after adding
-- the columns and before applying this migration through Flyway:
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_import_job_v1 ON public.sync_run (tenant_id, import_job_id);
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sync_run_import_asset_v1 ON public.sync_run (tenant_id, import_asset_id);
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.sync_run ADD COLUMN IF NOT EXISTS import_job_id text;
ALTER TABLE public.sync_run ADD COLUMN IF NOT EXISTS import_asset_id text;

CREATE OR REPLACE FUNCTION public.sync_run_import_profile_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  NEW.import_job_id := NEW.request_profile ->> 'mail_import_job_id';
  NEW.import_asset_id := NEW.request_profile ->> 'asset_id';
  RETURN NEW;
END;
$$;
CREATE TRIGGER sync_run_import_profile_v1
  BEFORE INSERT OR UPDATE OF request_profile ON public.sync_run
  FOR EACH ROW EXECUTE FUNCTION public.sync_run_import_profile_v1();

CREATE INDEX IF NOT EXISTS idx_sync_run_import_job_v1 ON public.sync_run (tenant_id, import_job_id);
CREATE INDEX IF NOT EXISTS idx_sync_run_import_asset_v1 ON public.sync_run (tenant_id, import_asset_id);
