-- The candidate index already exists as idx_prepared_job_missing_skip_reason_v1.
-- A generation invalidates a completed scan when a row becomes eligible.
SET LOCAL lock_timeout = '2s';

CREATE TABLE public.prepared_skip_reason_repair_state (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenant(id),
  generation bigint NOT NULL DEFAULT 0,
  done boolean NOT NULL DEFAULT false
);
ALTER TABLE public.prepared_skip_reason_repair_state OWNER TO sara_migration_admin;
ALTER TABLE public.prepared_skip_reason_repair_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_skip_reason_repair_state FORCE ROW LEVEL SECURITY;
CREATE POLICY prepared_skip_reason_state_app ON public.prepared_skip_reason_repair_state
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
CREATE POLICY prepared_skip_reason_state_trigger ON public.prepared_skip_reason_repair_state
  FOR ALL TO sara_migration_admin USING (pg_trigger_depth() > 0)
  WITH CHECK (pg_trigger_depth() > 0);
GRANT SELECT, INSERT, UPDATE ON public.prepared_skip_reason_repair_state TO sara_app;

CREATE FUNCTION public.invalidate_prepared_skip_reason_repair_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.status = 'skipped'
     AND NULLIF(btrim(NEW.error_json->>'reason'), '') IS NULL
     AND (NEW.error_json IS NULL OR jsonb_typeof(NEW.error_json) IN ('object', 'null')) THEN
    INSERT INTO public.prepared_skip_reason_repair_state (tenant_id, generation, done)
    VALUES (NEW.tenant_id, 1, false)
    ON CONFLICT (tenant_id) DO UPDATE
      SET generation = public.prepared_skip_reason_repair_state.generation + 1, done = false;
  END IF;
  RETURN NEW;
END $$;
ALTER FUNCTION public.invalidate_prepared_skip_reason_repair_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.invalidate_prepared_skip_reason_repair_v1() FROM PUBLIC;
CREATE TRIGGER prepared_skip_reason_repair_invalidate_v1
AFTER INSERT OR UPDATE OF tenant_id, status, error_json ON public.prepared_job
FOR EACH ROW EXECUTE FUNCTION public.invalidate_prepared_skip_reason_repair_v1();
