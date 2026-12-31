ALTER TABLE public.prepared_object_requirement
  ADD COLUMN source_version INTEGER,
  ADD COLUMN processing_revision TEXT;

ALTER TABLE public.prepared_object_requirement
  ADD CONSTRAINT prepared_object_requirement_source_processing_identity_check
  CHECK (
    (
      source_version IS NULL
      AND processing_revision IS NULL
    )
    OR (
      source_version > 0
      AND char_length(processing_revision) > 0
    )
  );

ALTER TABLE public.prepared_job
  ADD COLUMN source_version INTEGER,
  ADD COLUMN processing_revision TEXT;

ALTER TABLE public.prepared_job
  ADD CONSTRAINT prepared_job_source_processing_identity_check
  CHECK (
    (
      source_version IS NULL
      AND processing_revision IS NULL
    )
    OR (
      source_version > 0
      AND char_length(processing_revision) > 0
    )
  );

CREATE INDEX idx_prepared_job_source_processing
  ON public.prepared_job (
    tenant_id,
    object_ref_id,
    source_version,
    processing_revision,
    created_at DESC
  )
  WHERE source_version IS NOT NULL;

CREATE INDEX idx_prepared_object_requirement_source_processing
  ON public.prepared_object_requirement (
    tenant_id,
    object_ref_id,
    source_version,
    processing_revision,
    generation_number DESC
  )
  WHERE source_version IS NOT NULL;

CREATE TABLE public.semantic_source_admission_checkpoint (
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  source_family TEXT NOT NULL,
  scan_floor_at TIMESTAMPTZ NOT NULL,
  cursor_completed_at TIMESTAMPTZ,
  cursor_source_id UUID,
  last_scanned_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, source_family),
  CONSTRAINT semantic_source_admission_checkpoint_family_check
    CHECK (source_family IN ('chat')),
  CONSTRAINT semantic_source_admission_checkpoint_cursor_check
    CHECK (
      (cursor_completed_at IS NULL AND cursor_source_id IS NULL)
      OR (cursor_completed_at IS NOT NULL AND cursor_source_id IS NOT NULL)
    )
);

ALTER TABLE public.semantic_source_admission_checkpoint
  OWNER TO sara_migration_admin;

CREATE FUNCTION public.semantic_source_admission_checkpoint_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  NEW.updated_at = transaction_timestamp();
  RETURN NEW;
END;
$$;

ALTER FUNCTION public.semantic_source_admission_checkpoint_touch_updated_at()
  OWNER TO sara_migration_admin;

CREATE TRIGGER semantic_source_admission_checkpoint_set_updated_at
BEFORE UPDATE ON public.semantic_source_admission_checkpoint
FOR EACH ROW
EXECUTE FUNCTION public.semantic_source_admission_checkpoint_touch_updated_at();

ALTER TABLE public.semantic_source_admission_checkpoint
  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.semantic_source_admission_checkpoint
  FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.semantic_source_admission_checkpoint
FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
ON TABLE public.semantic_source_admission_checkpoint
TO sara_app;

CREATE POLICY sara_app_tenant_isolation
ON public.semantic_source_admission_checkpoint
FOR ALL
TO sara_app
USING (public.app_can_access_tenant(tenant_id))
WITH CHECK (public.app_can_access_tenant(tenant_id));
