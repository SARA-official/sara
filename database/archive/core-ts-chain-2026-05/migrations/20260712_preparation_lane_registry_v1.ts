/**
 * Migration: Preparation lane registry and immutable requirement generations v1
 *
 * `prepared_job` remains the canonical cross-lane work ledger. This migration
 * adds immutable registry provenance to that ledger and one versioned,
 * tenant-scoped requirement-generation owner per prepared object. It does not
 * queue work, backfill requirements, or replace source-specific executors.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE UNIQUE INDEX IF NOT EXISTS idx_object_ref_tenant_id_id_unique
  ON public.object_ref (tenant_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_prepared_job_tenant_id_id_unique
  ON public.prepared_job (tenant_id, id);

CREATE TABLE IF NOT EXISTS public.prepared_object_requirement (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_ref_id UUID NOT NULL,
  profile_key TEXT NOT NULL DEFAULT 'base',
  requirement_key TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  lane_variant TEXT NOT NULL,
  lane_version TEXT NOT NULL,
  registry_version TEXT NOT NULL,
  registry_hash TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  dependency_fingerprint TEXT NOT NULL,
  policy_fingerprint TEXT NOT NULL,
  config_fingerprint TEXT NOT NULL,
  model_fingerprint TEXT NOT NULL,
  input_fingerprint TEXT NOT NULL,
  generation_number INTEGER NOT NULL,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  state TEXT NOT NULL DEFAULT 'pending',
  freshness_status TEXT NOT NULL DEFAULT 'unknown',
  dependency_status TEXT NOT NULL DEFAULT 'waiting',
  policy_status TEXT NOT NULL DEFAULT 'allowed',
  retry_status TEXT NOT NULL DEFAULT 'eligible',
  readiness_status TEXT NOT NULL DEFAULT 'unprepared',
  priority_class TEXT NOT NULL DEFAULT 'p3',
  cost_class TEXT NOT NULL DEFAULT 'metadata',
  estimated_cost_units NUMERIC(18, 6) NOT NULL DEFAULT 0,
  actual_cost_units NUMERIC(18, 6) NOT NULL DEFAULT 0,
  provider_key TEXT NULL,
  model_key TEXT NULL,
  token_usage_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  dependency_keys TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  reason TEXT NULL,
  blocker_code TEXT NULL,
  failure_code TEXT NULL,
  failure_class TEXT NULL,
  failure_retryable BOOLEAN NULL,
  state_details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_fingerprint TEXT NULL,
  output_verified_at TIMESTAMPTZ NULL,
  fresh_until TIMESTAMPTZ NULL,
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  satisfied_at TIMESTAMPTZ NULL,
  invalidated_at TIMESTAMPTZ NULL,
  superseded_at TIMESTAMPTZ NULL,
  tombstoned_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_object_requirement_object_fkey
    FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id)
    ON DELETE CASCADE,
  CONSTRAINT prepared_object_requirement_key_check CHECK (char_length(requirement_key) > 0),
  CONSTRAINT prepared_object_requirement_identity_check CHECK (
    char_length(profile_key) > 0
    AND char_length(lane_id) > 0
    AND char_length(lane_variant) > 0
    AND char_length(lane_version) > 0
    AND char_length(registry_version) > 0
  ),
  CONSTRAINT prepared_object_requirement_generation_check CHECK (generation_number > 0),
  CONSTRAINT prepared_object_requirement_hashes_check CHECK (
    registry_hash ~ '^[a-f0-9]{64}$'
    AND input_fingerprint ~ '^[a-f0-9]{64}$'
    AND dependency_fingerprint ~ '^[a-f0-9]{64}$'
    AND policy_fingerprint ~ '^[a-f0-9]{64}$'
    AND config_fingerprint ~ '^[a-f0-9]{64}$'
    AND model_fingerprint ~ '^[a-f0-9]{64}$'
    AND (output_fingerprint IS NULL OR output_fingerprint ~ '^[a-f0-9]{64}$')
  ),
  CONSTRAINT prepared_object_requirement_state_check CHECK (
    state IN (
      'waiting_dependency',
      'pending',
      'running',
      'retry_scheduled',
      'satisfied',
      'stale',
      'blocked_policy',
      'blocked_unavailable',
      'permanent_error',
      'cancelled',
      'tombstoned'
    )
  ),
  CONSTRAINT prepared_object_requirement_freshness_check CHECK (
    freshness_status IN ('unknown', 'current', 'stale', 'expired')
  ),
  CONSTRAINT prepared_object_requirement_dependency_check CHECK (
    dependency_status IN ('ready', 'waiting', 'blocked')
  ),
  CONSTRAINT prepared_object_requirement_policy_check CHECK (
    policy_status IN (
      'allowed',
      'blocked_no_ai_usage',
      'blocked_deleted',
      'blocked_policy'
    )
  ),
  CONSTRAINT prepared_object_requirement_retry_check CHECK (
    retry_status IN ('not_applicable', 'eligible', 'scheduled', 'exhausted')
  ),
  CONSTRAINT prepared_object_requirement_readiness_check CHECK (
    readiness_status IN (
      'unprepared',
      'preparing',
      'ready',
      'stale',
      'blocked',
      'error',
      'tombstoned'
    )
  ),
  CONSTRAINT prepared_object_requirement_priority_check CHECK (
    priority_class IN ('p0', 'p1', 'p2', 'p3', 'p4', 'p5')
  ),
  CONSTRAINT prepared_object_requirement_cost_check CHECK (
    cost_class IN ('metadata', 'cpu', 'storage', 'provider', 'model', 'mixed')
  ),
  CONSTRAINT prepared_object_requirement_cost_nonnegative CHECK (
    estimated_cost_units >= 0 AND actual_cost_units >= 0
  ),
  CONSTRAINT prepared_object_requirement_json_objects CHECK (
    jsonb_typeof(token_usage_json) = 'object'
    AND jsonb_typeof(state_details_json) = 'object'
  ),
  CONSTRAINT prepared_object_requirement_generation_unique UNIQUE (
    tenant_id,
    object_ref_id,
    profile_key,
    requirement_key,
    lane_id,
    lane_variant,
    input_fingerprint
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_prepared_object_requirement_tenant_id_id_unique
  ON public.prepared_object_requirement (tenant_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_prepared_object_requirement_current_unique
  ON public.prepared_object_requirement (
    tenant_id,
    object_ref_id,
    profile_key,
    requirement_key,
    lane_id,
    lane_variant
  )
  WHERE is_current = TRUE;

ALTER TABLE public.prepared_job
  ADD COLUMN IF NOT EXISTS lane_registry_version TEXT NOT NULL
  DEFAULT 'legacy.unregistered';

ALTER TABLE public.prepared_job
  ADD COLUMN IF NOT EXISTS lane_registry_hash TEXT NOT NULL
  DEFAULT '0000000000000000000000000000000000000000000000000000000000000000';

ALTER TABLE public.prepared_job
  ADD COLUMN IF NOT EXISTS lane_definition_version TEXT NOT NULL
  DEFAULT 'legacy.unregistered@1';

ALTER TABLE public.prepared_job
  ADD COLUMN IF NOT EXISTS requirement_id UUID NULL;

ALTER TABLE public.prepared_job
  DROP CONSTRAINT IF EXISTS prepared_job_requirement_fkey;

ALTER TABLE public.prepared_job
  ADD CONSTRAINT prepared_job_requirement_fkey
  FOREIGN KEY (tenant_id, requirement_id)
  REFERENCES public.prepared_object_requirement(tenant_id, id)
  ON DELETE SET NULL (requirement_id);

CREATE INDEX IF NOT EXISTS idx_prepared_object_requirement_object
  ON public.prepared_object_requirement (
    tenant_id,
    object_ref_id,
    profile_key,
    requirement_key,
    generation_number DESC
  );

CREATE INDEX IF NOT EXISTS idx_prepared_object_requirement_readiness
  ON public.prepared_object_requirement (
    tenant_id,
    readiness_status,
    priority_class,
    evaluated_at ASC
  )
  WHERE is_current = TRUE AND readiness_status <> 'ready';

CREATE INDEX IF NOT EXISTS idx_prepared_job_requirement
  ON public.prepared_job (tenant_id, requirement_id, created_at DESC)
  WHERE requirement_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.prepared_object_requirement_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prepared_object_requirement_set_updated_at
  ON public.prepared_object_requirement;
CREATE TRIGGER prepared_object_requirement_set_updated_at
BEFORE UPDATE ON public.prepared_object_requirement
FOR EACH ROW
EXECUTE FUNCTION public.prepared_object_requirement_touch_updated_at();

ALTER TABLE public.prepared_object_requirement ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_object_requirement FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_object_requirement TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_object_requirement;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_object_requirement
  FOR ALL TO sara_app
  USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_object_requirement;
REVOKE SELECT, INSERT, UPDATE, DELETE ON public.prepared_object_requirement FROM sara_app;
DROP TRIGGER IF EXISTS prepared_object_requirement_set_updated_at
  ON public.prepared_object_requirement;
DROP FUNCTION IF EXISTS public.prepared_object_requirement_touch_updated_at();
DROP INDEX IF EXISTS public.idx_prepared_job_requirement;
DROP INDEX IF EXISTS public.idx_prepared_object_requirement_readiness;
DROP INDEX IF EXISTS public.idx_prepared_object_requirement_object;
ALTER TABLE public.prepared_job
  DROP CONSTRAINT IF EXISTS prepared_job_requirement_fkey;
ALTER TABLE public.prepared_job DROP COLUMN IF EXISTS requirement_id;
ALTER TABLE public.prepared_job DROP COLUMN IF EXISTS lane_definition_version;
ALTER TABLE public.prepared_job DROP COLUMN IF EXISTS lane_registry_hash;
ALTER TABLE public.prepared_job DROP COLUMN IF EXISTS lane_registry_version;
DROP INDEX IF EXISTS public.idx_prepared_object_requirement_current_unique;
DROP INDEX IF EXISTS public.idx_prepared_object_requirement_tenant_id_id_unique;
DROP TABLE IF EXISTS public.prepared_object_requirement;
DROP INDEX IF EXISTS public.idx_prepared_job_tenant_id_id_unique;
DROP INDEX IF EXISTS public.idx_object_ref_tenant_id_id_unique;
`

export async function up(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(migrationSql).execute(trx)
  })
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql.raw(rollbackSql).execute(trx)
  })
}
