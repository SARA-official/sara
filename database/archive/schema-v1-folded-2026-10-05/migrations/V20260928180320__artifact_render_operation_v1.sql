-- PPW-102 / Pages-Presentation Wave 1, migration train 13, slot 3 of 3.
-- FINAL VERSION PENDING TRAIN 11-12 REBASE per dev-master condition.
--
-- One durable render operation per requested format set: state machine + attempt/backoff + lease
-- fencing + outbox, all vocabulary copied from public.agent_subprocess_result
-- (schema.sql:8952-8984, Train 5) so no second coordination framework is introduced
-- (ppw-102 mapping §2 "Operation/Attempt"; asset_processing_jobs is unsuitable: asset_id NOT NULL
-- before any asset exists, closed job_type enum).
--
-- Strictly additive: creates only public.artifact_render_operation. RLS/grant shape as in
-- V20260928180000/V20260928180140; requires both to have been applied. Runtime UPDATE is confined
-- to the status columns; the request (id, tenant, artifact, revision, requested_formats_json,
-- idempotency_key, causal refs, created_at) is immutable by column grants.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '5min';
SET LOCAL search_path = pg_catalog, public;

DO $artifact_render_preflight$
DECLARE
  expected_constraint TEXT;
BEGIN
  IF current_user <> 'sara_migration_admin' THEN
    RAISE EXCEPTION
      'Artifact render preflight failed: executing role is %, expected sara_migration_admin',
      current_user
      USING ERRCODE = '42501';
  END IF;

  IF to_regclass('public.artifact_instance') IS NULL OR to_regclass('public.artifact_revision') IS NULL THEN
    RAISE EXCEPTION
      'Artifact render preflight failed: V20260928180000 has not been applied'
      USING ERRCODE = '42P01';
  END IF;

  -- Measure the composite FK targets before referencing them (V20260925000000:87-113 pattern).
  FOREACH expected_constraint IN ARRAY ARRAY[
    'artifact_instance_tenant_id_id_unique',
    'artifact_revision_tenant_id_id_unique'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_constraint AS constraint_record
      WHERE constraint_record.conname = expected_constraint
        AND constraint_record.contype = 'u'
        AND constraint_record.convalidated
    ) THEN
      RAISE EXCEPTION
        'Artifact render preflight failed: target unique % is missing or not validated',
        expected_constraint
        USING ERRCODE = '55000';
    END IF;
  END LOOP;

  IF to_regclass('public.artifact_render_operation') IS NOT NULL THEN
    RAISE EXCEPTION
      'Artifact render preflight failed: public.artifact_render_operation already exists with an unexpected shape'
      USING ERRCODE = '55000';
  END IF;
END
$artifact_render_preflight$;

CREATE TABLE public.artifact_render_operation (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  -- Requested output formats for this operation: a short, bounded array of the closed format
  -- vocabulary; element-level set membership is validated by Core (CHECK cannot bind an element
  -- list), cardinality and shape are structural here.
  requested_formats_json jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued',
  -- CAS fence: every state-transitioning write must advance it by exactly one (the
  -- board_view_config.config_revision discipline, V20260925000000:15-18,172).
  fence bigint NOT NULL DEFAULT 1,
  attempt integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_generation integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  -- Outbox for the completion notice: the four-state machine and its lease pairing are copied
  -- verbatim from agent_subprocess_result (schema.sql:8964, 8979-8981). lease_owner /
  -- lease_generation / lease_until belong to THIS outbox only (as in the source); a render
  -- worker claims non-terminal work with the fence CAS (UPDATE ... WHERE fence = $expected),
  -- so a running render and a pending outbox never fight over one lease pair.
  outbox_state text NOT NULL DEFAULT 'pending',
  blocked_reason text,
  last_error jsonb,
  idempotency_key text NOT NULL,
  causative_session_id uuid,
  causative_run_id uuid,
  causative_step_id uuid,
  created_by_user_id uuid,
  created_by_agent_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  delivered_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifact_render_operation_pkey PRIMARY KEY (id),
  CONSTRAINT artifact_render_operation_tenant_id_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT artifact_render_operation_tenant_idempotency_unique
    UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT artifact_render_operation_instance_tenant_fkey
    FOREIGN KEY (tenant_id, artifact_id)
    REFERENCES public.artifact_instance (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT artifact_render_operation_revision_tenant_fkey
    FOREIGN KEY (tenant_id, revision_id)
    REFERENCES public.artifact_revision (tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT artifact_render_operation_causative_session_fkey
    FOREIGN KEY (tenant_id, causative_session_id)
    REFERENCES public.agent_session (tenant_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT artifact_render_operation_causative_run_fkey
    FOREIGN KEY (tenant_id, causative_session_id, causative_run_id)
    REFERENCES public.agent_session_run (tenant_id, session_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT artifact_render_operation_causative_step_fkey
    FOREIGN KEY (tenant_id, causative_run_id, causative_step_id)
    REFERENCES public.agent_session_step (tenant_id, run_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT artifact_render_operation_created_by_user_fkey
    FOREIGN KEY (created_by_user_id)
    REFERENCES public.user_profiles(id)
    ON DELETE SET NULL,
  CONSTRAINT artifact_render_operation_created_by_agent_fkey
    FOREIGN KEY (created_by_agent_id)
    REFERENCES public.agent(id)
    ON DELETE SET NULL,
  CONSTRAINT artifact_render_operation_formats_shape_check
    CHECK (jsonb_typeof(requested_formats_json) = 'array'
      AND jsonb_array_length(requested_formats_json) BETWEEN 1 AND 5),
  CONSTRAINT artifact_render_operation_state_check
    CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  CONSTRAINT artifact_render_operation_state_shape_check
    CHECK ((state = 'queued' AND started_at IS NULL AND completed_at IS NULL)
      OR (state = 'running' AND started_at IS NOT NULL AND completed_at IS NULL)
      OR (state = 'succeeded' AND completed_at IS NOT NULL AND last_error IS NULL)
      OR (state = 'failed' AND completed_at IS NOT NULL
            AND jsonb_typeof(last_error) = 'object')
      OR (state = 'cancelled' AND completed_at IS NOT NULL)),
  CONSTRAINT artifact_render_operation_fence_positive_check CHECK (fence >= 1),
  CONSTRAINT artifact_render_operation_attempt_bounds_check
    CHECK (attempt >= 0 AND max_attempts BETWEEN 1 AND 10 AND attempt <= max_attempts),
  CONSTRAINT artifact_render_operation_lease_generation_check CHECK (lease_generation >= 0),
  CONSTRAINT artifact_render_operation_blocked_reason_check
    CHECK (blocked_reason IS NULL OR length(btrim(blocked_reason)) BETWEEN 1 AND 2000),
  CONSTRAINT artifact_render_operation_outbox_state_check
    CHECK (outbox_state IN ('pending', 'delivering', 'delivered', 'delivery_blocked')),
  CONSTRAINT artifact_render_operation_outbox_shape_check
    CHECK ((outbox_state = 'pending' AND lease_owner IS NULL AND lease_until IS NULL
              AND delivered_at IS NULL AND blocked_reason IS NULL)
      OR (outbox_state = 'delivering' AND length(btrim(lease_owner)) > 0
            AND lease_until IS NOT NULL AND delivered_at IS NULL AND blocked_reason IS NULL)
      OR (outbox_state = 'delivered' AND lease_owner IS NULL AND lease_until IS NULL
            AND delivered_at IS NOT NULL AND blocked_reason IS NULL)
      OR (outbox_state = 'delivery_blocked' AND lease_owner IS NULL AND lease_until IS NULL
            AND delivered_at IS NULL AND length(btrim(blocked_reason)) > 0)),
  CONSTRAINT artifact_render_operation_last_error_shape_check
    CHECK (last_error IS NULL
      OR (jsonb_typeof(last_error) = 'object'
            AND last_error ?& ARRAY['code', 'message']
            AND jsonb_typeof(last_error -> 'code') = 'string'
            AND jsonb_typeof(last_error -> 'message') = 'string')),
  CONSTRAINT artifact_render_operation_idempotency_key_check
    CHECK (length(btrim(idempotency_key)) BETWEEN 1 AND 256),
  CONSTRAINT artifact_render_operation_causal_shape_check
    CHECK ((causative_session_id IS NULL AND causative_run_id IS NULL AND causative_step_id IS NULL)
      OR (causative_session_id IS NOT NULL AND causative_run_id IS NOT NULL
            AND causative_step_id IS NULL)
      OR (causative_session_id IS NOT NULL AND causative_run_id IS NOT NULL
            AND causative_step_id IS NOT NULL))
);

CREATE INDEX artifact_render_operation_recent_idx
  ON public.artifact_render_operation (tenant_id, artifact_id, created_at DESC, id);
CREATE INDEX artifact_render_operation_outbox_idx
  ON public.artifact_render_operation (outbox_state, next_attempt_at, id)
  WHERE outbox_state <> 'delivered';
CREATE INDEX artifact_render_operation_queue_idx
  ON public.artifact_render_operation (state, next_attempt_at, id)
  WHERE state IN ('queued', 'running');

ALTER TABLE public.artifact_render_operation OWNER TO sara_migration_admin;

COMMENT ON TABLE public.artifact_render_operation IS
  'PPW-102 durable render request: state machine + attempt/backoff + lease fence + outbox copied from agent_subprocess_result (schema.sql:8952-8984); idempotency_key UNIQUE (tenant, key) makes the request replay-safe; worker coordination stays in Core, the shape checks make broken states unrepresentable.';
COMMENT ON COLUMN public.artifact_render_operation.fence IS
  'Compare-and-set token; every state-transitioning write advances it (V20260925000000 config_revision discipline).';
COMMENT ON COLUMN public.artifact_render_operation.last_error IS
  'Structured {code, message, ...} render error of the last failed attempt; required in state failed, NULL in succeeded.';
COMMENT ON COLUMN public.artifact_render_operation.blocked_reason IS
  'Non-empty only while outbox_state = delivery_blocked; the blocked_reason role of agent_subprocess_result (schema.sql:8970, 8980).';

DO $artifact_render_rls$
BEGIN
  ALTER TABLE public.artifact_render_operation ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.artifact_render_operation FORCE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE public.artifact_render_operation
    FROM PUBLIC, anon, authenticated, service_role, sara_app;
END
$artifact_render_rls$;

-- Child, authorized over the owning parent instance (same shape as artifact_revision).
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.artifact_render_operation;
CREATE POLICY sara_app_tenant_isolation ON public.artifact_render_operation
  FOR ALL TO sara_app
  USING (EXISTS (
    SELECT 1 FROM public.artifact_instance parent_instance
    WHERE parent_instance.tenant_id = artifact_render_operation.tenant_id
      AND parent_instance.id = artifact_render_operation.artifact_id
      AND public.app_can_access_tenant(parent_instance.tenant_id)
      AND parent_instance.owner_user_id = public.app_current_user_id()
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.artifact_instance parent_instance
    WHERE parent_instance.tenant_id = artifact_render_operation.tenant_id
      AND parent_instance.id = artifact_render_operation.artifact_id
      AND public.app_can_access_tenant(parent_instance.tenant_id)
      AND parent_instance.owner_user_id = public.app_current_user_id()
  ));

GRANT SELECT, INSERT ON TABLE public.artifact_render_operation TO sara_app;
-- Status columns only: state machine, fence/attempt/backoff, lease trio, outbox pair, structured
-- error, bookkeeping timestamps. The request itself (formats, idempotency key, causal refs) is
-- immutable to the runtime because it is not grantable.
GRANT UPDATE (state, fence, attempt, next_attempt_at, lease_owner, lease_generation, lease_until,
              outbox_state, blocked_reason, last_error, started_at, completed_at, delivered_at, updated_at)
  ON TABLE public.artifact_render_operation TO sara_app;

DO $artifact_render_postcheck$
DECLARE
  observed INTEGER;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS relation
    WHERE relation.oid = 'public.artifact_render_operation'::regclass
      AND relation.relrowsecurity AND relation.relforcerowsecurity
      AND pg_catalog.pg_get_userbyid(relation.relowner) = 'sara_migration_admin'
  ) THEN
    RAISE EXCEPTION 'Artifact render postcheck failed: owner or forced RLS differs'
      USING ERRCODE = '55000';
  END IF;

  SELECT count(*) INTO observed
  FROM pg_catalog.pg_policy WHERE polrelid = 'public.artifact_render_operation'::regclass;
  IF observed <> 1 THEN
    RAISE EXCEPTION 'Artifact render postcheck failed: % policies, expected 1', observed
      USING ERRCODE = '55000';
  END IF;

  IF pg_catalog.has_column_privilege('sara_app', 'public.artifact_render_operation', 'idempotency_key', 'UPDATE')
    OR pg_catalog.has_column_privilege('sara_app', 'public.artifact_render_operation', 'requested_formats_json', 'UPDATE')
    OR NOT pg_catalog.has_column_privilege('sara_app', 'public.artifact_render_operation', 'fence', 'UPDATE')
    OR pg_catalog.has_table_privilege('sara_app', 'public.artifact_render_operation', 'DELETE')
  THEN
    RAISE EXCEPTION 'Artifact render postcheck failed: column grants differ from the reviewed status-only shape'
      USING ERRCODE = '55000';
  END IF;
END
$artifact_render_postcheck$;
