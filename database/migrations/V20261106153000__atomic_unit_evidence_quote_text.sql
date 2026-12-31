-- 1.24 L2: verbatim source text belongs to the evidence pair, outside its identity hash.
-- Nullable columns with no default: catalog-only ADD COLUMN, including candidate partitions.
-- Backfill is a separately reviewed operator action, never part of this migration.
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

ALTER TABLE public.atomic_unit_evidence ADD COLUMN quote_text text;
ALTER TABLE public.atomic_unit_candidate_evidence ADD COLUMN quote_text text;

-- Existing application writers retain only SELECT/INSERT privileges on evidence. Only
-- trigger-owned erasure gets an UPDATE policy; it cannot install a replacement quote.
CREATE POLICY atomic_unit_evidence_quote_erase_v1 ON public.atomic_unit_evidence
  FOR UPDATE TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id() AND pg_trigger_depth() > 0)
  WITH CHECK (tenant_id = public.app_current_tenant_id() AND quote_text IS NULL
    AND pg_trigger_depth() > 0);
CREATE POLICY atomic_unit_candidate_evidence_quote_erase_v1 ON public.atomic_unit_candidate_evidence
  FOR UPDATE TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id() AND pg_trigger_depth() > 0)
  WITH CHECK (tenant_id = public.app_current_tenant_id() AND quote_text IS NULL
    AND pg_trigger_depth() > 0);

-- Candidate copies are found through the existing promotion record even after the unit is hidden.
CREATE POLICY atomic_unit_materialization_quote_erase_select_v1 ON public.atomic_unit_materialization_operation
  FOR SELECT TO sara_migration_admin
  USING (tenant_id = public.app_current_tenant_id() AND pg_trigger_depth() > 0);

-- A locator replacement (notably the guarded credential purge) invalidates its old quote.
CREATE FUNCTION public.atomic_unit_quote_locator_clear_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  NEW.quote_text := NULL;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.atomic_unit_quote_locator_clear_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_quote_locator_clear_v1() FROM PUBLIC;
CREATE TRIGGER atomic_unit_evidence_quote_locator_clear_v1
  BEFORE UPDATE OF locator_json, locator_ciphertext ON public.atomic_unit_evidence
  FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_quote_locator_clear_v1();
CREATE TRIGGER atomic_unit_candidate_evidence_quote_locator_clear_v1
  BEFORE UPDATE OF locator_json, locator_ciphertext ON public.atomic_unit_candidate_evidence
  FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_quote_locator_clear_v1();

-- Erase physical quote copies at the existing forget/trash/source-policy boundary.
-- Semantic units, pointers, address hashes and lifecycle history remain intact.
CREATE FUNCTION public.atomic_unit_quote_lifecycle_clear_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  target_unit uuid;
  previous_tenant text;
BEGIN
  -- The already-authorized trigger row owns tenant scope, including privileged source sync.
  -- Restore its caller's setting; this definer is never exposed as a callable mutation API.
  previous_tenant := current_setting('app.tenant_id', true);
  PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
  IF TG_TABLE_NAME = 'object_ref' THEN
    UPDATE public.atomic_unit_evidence SET quote_text = NULL
      WHERE tenant_id = NEW.tenant_id AND evidence_object_ref_id = NEW.id
        AND quote_text IS NOT NULL;
    UPDATE public.atomic_unit_candidate_evidence SET quote_text = NULL
      WHERE tenant_id = NEW.tenant_id AND evidence_object_ref_id = NEW.id
        AND quote_text IS NOT NULL;
  ELSE
    target_unit := NEW.unit_id;
    UPDATE public.atomic_unit_evidence SET quote_text = NULL
      WHERE tenant_id = NEW.tenant_id AND workspace_key = NEW.workspace_key
        AND unit_id = target_unit AND quote_text IS NOT NULL;
    UPDATE public.atomic_unit_candidate_evidence AS evidence SET quote_text = NULL
      WHERE evidence.tenant_id = NEW.tenant_id AND evidence.workspace_key = NEW.workspace_key
        AND evidence.quote_text IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.atomic_unit_materialization_operation AS operation
          WHERE operation.tenant_id = evidence.tenant_id
            AND operation.workspace_key = evidence.workspace_key
            AND operation.candidate_id = evidence.candidate_id
            AND operation.candidate_created_at = evidence.candidate_created_at
            AND operation.unit_id = target_unit);
  END IF;
  PERFORM set_config('app.tenant_id', COALESCE(previous_tenant, ''), true);
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.atomic_unit_quote_lifecycle_clear_v1() OWNER TO sara_migration_admin;
REVOKE ALL ON FUNCTION public.atomic_unit_quote_lifecycle_clear_v1() FROM PUBLIC;
CREATE TRIGGER atomic_unit_quote_forget_clear_v1
  AFTER INSERT ON public.atomic_unit_transition FOR EACH ROW
  WHEN (NEW.transition_type = 'user_forget')
  EXECUTE FUNCTION public.atomic_unit_quote_lifecycle_clear_v1();
CREATE TRIGGER atomic_unit_quote_trash_clear_v1
  AFTER INSERT OR UPDATE OF deleted_at ON public.atomic_unit_trash FOR EACH ROW
  WHEN (NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION public.atomic_unit_quote_lifecycle_clear_v1();
CREATE TRIGGER atomic_unit_quote_source_clear_v1
  AFTER UPDATE OF deleted_at, no_ai_usage ON public.object_ref FOR EACH ROW
  WHEN (NEW.deleted_at IS NOT NULL OR NEW.no_ai_usage)
  EXECUTE FUNCTION public.atomic_unit_quote_lifecycle_clear_v1();
