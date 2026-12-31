ALTER TABLE public.prepared_object_requirement
  ADD COLUMN admission_policy_revision TEXT,
  ADD COLUMN admission_policy_hash TEXT,
  ADD CONSTRAINT prepared_object_requirement_admission_policy_identity_check CHECK (
    (
      admission_policy_revision IS NULL
      AND admission_policy_hash IS NULL
    )
    OR (
      admission_policy_revision IS NOT NULL
      AND admission_policy_hash IS NOT NULL
      AND char_length(admission_policy_revision) BETWEEN 1 AND 200
      AND admission_policy_revision ~ '^[a-z0-9][a-z0-9._:-]*$'
      AND admission_policy_hash ~ '^[a-f0-9]{64}$'
    )
  );

ALTER TABLE public.prepared_job
  ADD COLUMN admission_policy_revision TEXT,
  ADD COLUMN admission_policy_hash TEXT,
  ADD CONSTRAINT prepared_job_admission_policy_identity_check CHECK (
    (
      admission_policy_revision IS NULL
      AND admission_policy_hash IS NULL
    )
    OR (
      admission_policy_revision IS NOT NULL
      AND admission_policy_hash IS NOT NULL
      AND char_length(admission_policy_revision) BETWEEN 1 AND 200
      AND admission_policy_revision ~ '^[a-z0-9][a-z0-9._:-]*$'
      AND admission_policy_hash ~ '^[a-f0-9]{64}$'
    )
  );

CREATE INDEX idx_prepared_object_requirement_admission_policy
  ON public.prepared_object_requirement (
    tenant_id,
    object_ref_id,
    admission_policy_hash,
    generation_number DESC
  )
  WHERE admission_policy_hash IS NOT NULL;

CREATE INDEX idx_prepared_job_admission_policy
  ON public.prepared_job (
    tenant_id,
    source_job_table,
    source_job_id,
    admission_policy_hash,
    created_at DESC
  )
  WHERE admission_policy_hash IS NOT NULL;
