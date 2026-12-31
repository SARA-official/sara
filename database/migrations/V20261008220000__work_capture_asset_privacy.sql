-- PROVISIONAL version: the maintainer assigns final number before applying the Demo train.
-- Ordinary assets retain their existing tenant policy. Capture privacy never becomes sharing.
SET LOCAL lock_timeout = '2s';

ALTER TABLE public.assets
  ADD COLUMN work_capture_id uuid REFERENCES public.work_capture(id) ON DELETE RESTRICT,
  ADD COLUMN processing_authorized_at timestamptz;
CREATE INDEX assets_work_capture_owner_idx
  ON public.assets (tenant_id, owner_id, work_capture_id, id)
  WHERE work_capture_id IS NOT NULL;
ALTER TABLE public.assets ADD CONSTRAINT assets_capture_consent_check
  CHECK (processing_authorized_at IS NULL OR work_capture_id IS NOT NULL);

CREATE FUNCTION public.guard_work_capture_asset_privacy_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.work_capture_id IS DISTINCT FROM OLD.work_capture_id
       OR (OLD.work_capture_id IS NOT NULL AND
           (NEW.owner_id IS DISTINCT FROM OLD.owner_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id)) THEN
      RAISE EXCEPTION 'Capture asset ownership and association are immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.processing_authorized_at IS DISTINCT FROM OLD.processing_authorized_at THEN
      IF OLD.processing_authorized_at IS NOT NULL
         OR NEW.processing_authorized_at IS NULL
         OR NEW.owner_id IS DISTINCT FROM public.app_current_user_id()
         OR NEW.tenant_id IS DISTINCT FROM public.app_current_tenant_id()
         OR NEW.status = 'uploading' THEN
        RAISE EXCEPTION 'Capture processing requires explicit owner consent after upload' USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSIF NEW.processing_authorized_at IS NOT NULL THEN
    RAISE EXCEPTION 'New capture assets must be unread' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.work_capture_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.work_capture c
    WHERE c.id = NEW.work_capture_id AND c.tenant_id = NEW.tenant_id
      AND c.owner_user_id = NEW.owner_id AND c.deleted_at IS NULL AND c.state = 'in_box'
      AND c.owner_user_id = public.app_current_user_id()
      AND c.tenant_id = public.app_current_tenant_id()
  ) THEN
    RAISE EXCEPTION 'Owner capture not found' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_work_capture_asset_privacy_v1
  BEFORE INSERT OR UPDATE ON public.assets
  FOR EACH ROW EXECUTE FUNCTION public.guard_work_capture_asset_privacy_v1();

-- Restrictive policy ANDs with the existing tenant policies; no tenant rule is replaced.
-- A no-user internal context can process only an explicitly authorized capture; authenticated
-- readers (including tenant admins) must still be its owner. Core token reads bind the signed user.
CREATE POLICY assets_work_capture_private_v1 ON public.assets AS RESTRICTIVE
  FOR ALL TO PUBLIC
  USING (work_capture_id IS NULL OR owner_id = public.app_current_user_id()
    OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND processing_authorized_at IS NOT NULL))
  WITH CHECK (work_capture_id IS NULL OR owner_id = public.app_current_user_id()
    OR (current_user = 'sara_app' AND public.app_current_user_id() IS NULL AND processing_authorized_at IS NOT NULL));

COMMENT ON COLUMN public.assets.work_capture_id IS
  'Immutable owner-private capture association; multiple assets may belong to a capture. Never inferred by NOT EXISTS across owner RLS.';
COMMENT ON COLUMN public.assets.processing_authorized_at IS
  'Explicit owner processing grant, independent of no_ai_usage and never a tenant-sharing grant. NULL keeps every background byte reader blocked.';

-- Child rows must not expose source text or storage locations through direct table reads.
CREATE POLICY asset_versions_work_capture_private_v1 ON public.asset_versions AS RESTRICTIVE
  FOR ALL TO PUBLIC
  USING (EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_id))
  WITH CHECK (EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_id));
CREATE POLICY asset_processing_jobs_work_capture_private_v1 ON public.asset_processing_jobs AS RESTRICTIVE
  FOR ALL TO PUBLIC
  USING (EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_id))
  WITH CHECK (EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_id));
CREATE POLICY asset_text_work_capture_private_v1 ON public.asset_text AS RESTRICTIVE
  FOR ALL TO PUBLIC
  USING (EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_version_id))
  WITH CHECK (EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_version_id));
CREATE POLICY asset_derivatives_work_capture_private_v1 ON public.asset_derivatives AS RESTRICTIVE
  FOR ALL TO PUBLIC
  USING (EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_version_id))
  WITH CHECK (EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_version_id));
CREATE POLICY asset_text_segment_work_capture_private_v1 ON public.asset_text_segment AS RESTRICTIVE
  FOR ALL TO PUBLIC
  USING (EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_version_id))
  WITH CHECK (EXISTS (SELECT 1 FROM public.asset_versions v WHERE v.id = asset_version_id));

CREATE POLICY asset_text_attempt_work_capture_private_v1 ON public.asset_text_extraction_attempt AS RESTRICTIVE
  FOR ALL TO PUBLIC
  USING (EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_id))
  WITH CHECK (EXISTS (SELECT 1 FROM public.assets a WHERE a.id = asset_id));
