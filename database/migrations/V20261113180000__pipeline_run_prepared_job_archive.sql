SET LOCAL lock_timeout = '2s';

-- B / P2 / P3 / P6: archive tables for the two ledgers that grew without bound.
-- Additive only. Nothing is moved, updated or deleted by this migration; an operator script
-- (evidence/pipeline-archive-20261113/move.sh) moves rows later, one atomic
-- DELETE ... RETURNING -> INSERT statement per batch, so a row is always in exactly one table.
--
-- Shape: same columns/types/defaults/order as the hot table (LIKE) plus archived_at/archive_reason.
-- Deliberately NOT copied: foreign keys, CHECK constraints, unique constraints, triggers and the
-- hot-path indexes. The archive is history, not a work queue; it must never block a later delete
-- of a tenant/object and must not drift with hot-table CHECK changes.

CREATE TABLE public.pipeline_run_archive (
  LIKE public.pipeline_run INCLUDING DEFAULTS INCLUDING GENERATED,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text,
  CONSTRAINT pipeline_run_archive_pkey PRIMARY KEY (id)
);
-- Claim guard (heartbeat_claim_pipeline_run below) and per-object history readers.
CREATE INDEX idx_pipeline_run_archive_tenant_key ON public.pipeline_run_archive (tenant_id, idempotency_key);
CREATE INDEX idx_pipeline_run_archive_tenant_object
  ON public.pipeline_run_archive (tenant_id, object_type, object_id, created_at DESC);

CREATE TABLE public.prepared_job_archive (
  LIKE public.prepared_job INCLUDING DEFAULTS INCLUDING GENERATED,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text,
  CONSTRAINT prepared_job_archive_pkey PRIMARY KEY (id)
);
-- PreparedWorkLedgerService.ensure(): an archived (tenant_id, idempotency_key) must stay "existing".
CREATE INDEX idx_prepared_job_archive_tenant_key ON public.prepared_job_archive (tenant_id, idempotency_key);

ALTER TABLE public.pipeline_run_archive OWNER TO sara_migration_admin;
ALTER TABLE public.prepared_job_archive OWNER TO sara_migration_admin;
ALTER TABLE public.pipeline_run_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pipeline_run_archive FORCE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_job_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_job_archive FORCE ROW LEVEL SECURITY;

-- Tenant isolation identical to the hot table: every hot policy is copied verbatim (same name,
-- roles, USING expression) as a SELECT-only policy. Runtime roles read the archive; only the
-- operator move script (superuser / table owner) writes it.
DO $$
DECLARE
  pair text[];
  p record;
BEGIN
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['pipeline_run', 'pipeline_run_archive'],
    ARRAY['prepared_job', 'prepared_job_archive']
  ] LOOP
    FOR p IN
      SELECT policyname, roles, qual FROM pg_policies
      WHERE schemaname = 'public' AND tablename = pair[1] AND qual IS NOT NULL
        -- prepared_lifecycle_owner_* serve hot-row lifecycle triggers; an archive has none.
        AND policyname NOT LIKE 'prepared_lifecycle_owner_%'
        -- tenant_rls is the Supabase-JWT policy (jwt() lives in schema auth: the migration role cannot create it);
        -- the archive is not exposed to the API roles, runtime readers use sara_app (sara_app_tenant_isolation).
        AND policyname <> 'tenant_rls'
    LOOP
      EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO %s USING (%s)',
        p.policyname, pair[2], array_to_string(p.roles, ', '), p.qual);
    END LOOP;
  END LOOP;
END
$$;

-- Default privileges on new public tables may hand rights to anon/authenticated/service_role; start from
-- nothing. Runtime roles read the archive, they never write it (hot grants are SELECT/INSERT/UPDATE/DELETE).
REVOKE ALL ON public.pipeline_run_archive, public.prepared_job_archive FROM PUBLIC, anon, authenticated, service_role, sara_app;
GRANT SELECT ON public.pipeline_run_archive, public.prepared_job_archive TO sara_app;
GRANT SELECT ON public.pipeline_run_archive, public.prepared_job_archive TO service_role;
GRANT ALL ON public.pipeline_run_archive, public.prepared_job_archive TO sara_migration_admin;

COMMENT ON TABLE public.pipeline_run_archive IS
  'Cold copy of pipeline_run rows moved by the operator archive script. Readers use hot UNION ALL archive (heartbeat/pipelineRunReadSource.ts). Nothing is deleted.';
COMMENT ON TABLE public.prepared_job_archive IS
  'Cold copy of prepared_job rows moved by the operator archive script. Terminal, never-run rows only. Nothing is deleted.';

-- Claim guard: a key whose SUCCESS row was archived must stay claimed. Without this, archiving a
-- finished per-message run (spam_scan, enrich, gate, object.enrich) would let the same key be
-- claimed and executed again. Body is the live function plus the archive probe before INSERT.
CREATE OR REPLACE FUNCTION public.heartbeat_claim_pipeline_run(p_tenant_id uuid, p_idempotency_key text, p_lane text, p_object_type text, p_object_id uuid, p_step_name text, p_step_version text, p_worker_id text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_existing_status TEXT;
  v_run_id UUID;
  v_attempt INTEGER;
BEGIN
  -- Check if a success row already exists (idempotency)
  SELECT status INTO v_existing_status
  FROM pipeline_run
  WHERE tenant_id = p_tenant_id
    AND idempotency_key = p_idempotency_key
  FOR UPDATE;

  -- If success exists, skip
  IF v_existing_status = 'success' THEN
    RETURN jsonb_build_object(
      'claimed', FALSE,
      'reason', 'already_succeeded',
      'run_id', NULL
    );
  END IF;

  -- Check if there's an existing row to update (retry)
  IF v_existing_status IS NOT NULL THEN
    -- Increment attempt, reset status to running
    UPDATE pipeline_run
    SET
      status = 'running',
      attempt = attempt + 1,
      worker_id = p_worker_id,
      last_started_at = NOW(),
      last_finished_at = NULL,
      duration_ms = NULL,
      last_error_code = NULL,
      last_error_message = NULL,
      last_error_json = NULL,
      updated_at = NOW()
    WHERE tenant_id = p_tenant_id
      AND idempotency_key = p_idempotency_key
    RETURNING id, attempt INTO v_run_id, v_attempt;

    RETURN jsonb_build_object(
      'claimed', TRUE,
      'reason', 'retry',
      'run_id', v_run_id,
      'attempt', v_attempt
    );
  END IF;

  -- No hot row: an archived SUCCESS row still counts as "already succeeded".
  -- (The move script never archives running/pending/error rows of live tenants.)
  IF EXISTS (
    SELECT 1 FROM pipeline_run_archive a
    WHERE a.tenant_id = p_tenant_id
      AND a.idempotency_key = p_idempotency_key
      AND a.status = 'success'
  ) THEN
    RETURN jsonb_build_object(
      'claimed', FALSE,
      'reason', 'already_succeeded',
      'run_id', NULL
    );
  END IF;

  -- Insert new row
  INSERT INTO pipeline_run (
    tenant_id,
    idempotency_key,
    lane,
    object_type,
    object_id,
    step_name,
    step_version,
    worker_id,
    metadata
  ) VALUES (
    p_tenant_id,
    p_idempotency_key,
    p_lane,
    p_object_type,
    p_object_id,
    p_step_name,
    p_step_version,
    p_worker_id,
    p_metadata
  ) RETURNING id INTO v_run_id;

  RETURN jsonb_build_object(
    'claimed', TRUE,
    'reason', 'new',
    'run_id', v_run_id,
    'attempt', 1
  );
END;
$function$;
