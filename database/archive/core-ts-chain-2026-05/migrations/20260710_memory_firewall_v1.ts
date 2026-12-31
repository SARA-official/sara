/**
 * Migration: M11 identity candidate and Memory Firewall lifecycle v1.
 *
 * Extends the existing prepared candidate owners and adds review, rejection,
 * and worker-led promotion state. Canonical relationships and knowledge
 * records remain owned by their existing tables and services.
 */

import { sql, type Kysely } from 'kysely'

export const migrationSql = `
ALTER TABLE public.prepared_object_relation_candidate
  ADD COLUMN IF NOT EXISTS schema_version TEXT NOT NULL DEFAULT 'sara.identity-candidate.v1',
  ADD COLUMN IF NOT EXISTS resolution_tier TEXT NOT NULL DEFAULT 'contextual_link',
  ADD COLUMN IF NOT EXISTS source_hash TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS policy_state TEXT NOT NULL DEFAULT 'review_required',
  ADD COLUMN IF NOT EXISTS reviewed_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT NULL,
  ADD COLUMN IF NOT EXISTS supersedes_candidate_id UUID NULL
    REFERENCES public.prepared_object_relation_candidate(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS invalidated_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL;

ALTER TABLE public.prepared_object_relation_candidate
  DROP CONSTRAINT IF EXISTS prepared_relation_candidate_resolution_tier_check,
  ADD CONSTRAINT prepared_relation_candidate_resolution_tier_check CHECK (
    resolution_tier IN ('deterministic', 'structured_match', 'contextual_link')
  ),
  DROP CONSTRAINT IF EXISTS prepared_relation_candidate_policy_state_check,
  ADD CONSTRAINT prepared_relation_candidate_policy_state_check CHECK (
    policy_state IN (
      'auto_accept_eligible', 'review_required', 'blocked', 'rejected', 'promoted', 'stale'
    )
  );

ALTER TABLE public.prepared_memory_candidate
  ADD COLUMN IF NOT EXISTS schema_version TEXT NOT NULL DEFAULT 'sara.memory-candidate.v1',
  ADD COLUMN IF NOT EXISTS source_hash TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT,
  ADD COLUMN IF NOT EXISTS policy_state TEXT NOT NULL DEFAULT 'review_required',
  ADD COLUMN IF NOT EXISTS sensitive_category TEXT NULL,
  ADD COLUMN IF NOT EXISTS review_required BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS reviewed_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT NULL,
  ADD COLUMN IF NOT EXISTS contradiction_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS source_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS valid_from TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS valid_until TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS decay_after TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS supersedes_candidate_id UUID NULL
    REFERENCES public.prepared_memory_candidate(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS invalidated_at TIMESTAMPTZ NULL;

ALTER TABLE public.prepared_memory_candidate
  DROP CONSTRAINT IF EXISTS prepared_memory_candidate_status_check,
  ADD CONSTRAINT prepared_memory_candidate_status_check CHECK (
    candidate_status IN ('pending', 'accepted', 'rejected', 'promoted', 'superseded', 'stale')
  ),
  DROP CONSTRAINT IF EXISTS prepared_memory_candidate_source_check,
  ADD CONSTRAINT prepared_memory_candidate_source_check CHECK (
    candidate_source IN (
      'system_rule', 'sara_inferred', 'manual_admin', 'user_explicit', 'deterministic',
      'prompt_1', 'prompt_2', 'semantic_search', 'tool_lookup', 'human'
    )
  ),
  DROP CONSTRAINT IF EXISTS prepared_memory_candidate_policy_state_check,
  ADD CONSTRAINT prepared_memory_candidate_policy_state_check CHECK (
    policy_state IN ('review_required', 'accepted', 'blocked', 'rejected', 'promoted', 'stale')
  ),
  DROP CONSTRAINT IF EXISTS prepared_memory_candidate_sensitive_category_check,
  ADD CONSTRAINT prepared_memory_candidate_sensitive_category_check CHECK (
    sensitive_category IS NULL OR sensitive_category IN (
      'health', 'financial', 'legal', 'credential', 'special_category'
    )
  ),
  DROP CONSTRAINT IF EXISTS prepared_memory_candidate_contradiction_refs_array,
  ADD CONSTRAINT prepared_memory_candidate_contradiction_refs_array CHECK (
    jsonb_typeof(contradiction_refs) = 'array'
  ),
  DROP CONSTRAINT IF EXISTS prepared_memory_candidate_source_refs_array,
  ADD CONSTRAINT prepared_memory_candidate_source_refs_array CHECK (
    jsonb_typeof(source_refs) = 'array'
  );

CREATE TABLE IF NOT EXISTS public.prepared_candidate_review_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  candidate_kind TEXT NOT NULL,
  candidate_id UUID NOT NULL,
  action TEXT NOT NULL,
  actor_user_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  reason TEXT NULL,
  decision_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT prepared_candidate_review_kind_check CHECK (
    candidate_kind IN ('relation', 'memory')
  ),
  CONSTRAINT prepared_candidate_review_action_check CHECK (
    action IN ('proposed', 'accepted', 'rejected', 'promoted', 'invalidated', 'superseded')
  ),
  CONSTRAINT prepared_candidate_review_decision_object CHECK (
    jsonb_typeof(decision_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.object_identity_rejection (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  source_object_ref_id UUID NOT NULL REFERENCES public.object_ref(id) ON DELETE CASCADE,
  target_object_ref_id UUID NOT NULL REFERENCES public.object_ref(id) ON DELETE CASCADE,
  relation_type TEXT NOT NULL,
  rejection_key TEXT NOT NULL,
  reason TEXT NULL,
  rejected_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  source_hash TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT object_identity_rejection_unique UNIQUE (tenant_id, rejection_key)
);

CREATE TABLE IF NOT EXISTS public.memory_firewall_job (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  candidate_kind TEXT NOT NULL,
  candidate_id UUID NOT NULL,
  action TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  idempotency_key TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  run_after TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT NULL,
  lease_until TIMESTAMPTZ NULL,
  lease_generation BIGINT NOT NULL DEFAULT 0,
  error_json JSONB NULL,
  result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL,
  CONSTRAINT memory_firewall_job_kind_check CHECK (candidate_kind IN ('relation', 'memory')),
  CONSTRAINT memory_firewall_job_action_check CHECK (
    action IN ('promote_relation', 'promote_memory', 'invalidate')
  ),
  CONSTRAINT memory_firewall_job_status_check CHECK (
    status IN ('pending', 'running', 'retry_scheduled', 'completed', 'failed', 'cancelled', 'skipped')
  ),
  CONSTRAINT memory_firewall_job_attempt_check CHECK (attempt >= 0 AND max_attempts BETWEEN 1 AND 20),
  CONSTRAINT memory_firewall_job_result_object CHECK (jsonb_typeof(result_json) = 'object'),
  CONSTRAINT memory_firewall_job_unique UNIQUE (tenant_id, idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_relation_candidate_active_idempotency
  ON public.prepared_object_relation_candidate (tenant_id, idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_candidate_active_idempotency
  ON public.prepared_memory_candidate (tenant_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_relation_candidate_lifecycle
  ON public.prepared_object_relation_candidate
    (tenant_id, policy_state, candidate_status, expires_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_candidate_lifecycle
  ON public.prepared_memory_candidate
    (tenant_id, policy_state, candidate_status, decay_after, valid_until, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_candidate_review_event_candidate
  ON public.prepared_candidate_review_event (tenant_id, candidate_kind, candidate_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_identity_rejection_active
  ON public.object_identity_rejection
    (tenant_id, source_object_ref_id, target_object_ref_id, relation_type)
  WHERE active = TRUE;
CREATE INDEX IF NOT EXISTS idx_memory_firewall_job_claim
  ON public.memory_firewall_job (status, run_after, created_at)
  WHERE status IN ('pending', 'retry_scheduled');

ALTER TABLE public.prepared_object_relation_candidate ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_object_relation_candidate FORCE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_memory_candidate ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_memory_candidate FORCE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_candidate_review_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prepared_candidate_review_event FORCE ROW LEVEL SECURITY;
ALTER TABLE public.object_identity_rejection ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.object_identity_rejection FORCE ROW LEVEL SECURITY;
ALTER TABLE public.memory_firewall_job ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_firewall_job FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_object_relation_candidate TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_memory_candidate TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.prepared_candidate_review_event TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.object_identity_rejection TO sara_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.memory_firewall_job TO sara_app;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_object_relation_candidate;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_object_relation_candidate
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_memory_candidate;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_memory_candidate
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.prepared_candidate_review_event;
CREATE POLICY sara_app_tenant_isolation ON public.prepared_candidate_review_event
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.object_identity_rejection;
CREATE POLICY sara_app_tenant_isolation ON public.object_identity_rejection
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.memory_firewall_job;
CREATE POLICY sara_app_tenant_isolation ON public.memory_firewall_job
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
`

export const rollbackSql = `
DROP TABLE IF EXISTS public.memory_firewall_job;
DROP TABLE IF EXISTS public.object_identity_rejection;
DROP TABLE IF EXISTS public.prepared_candidate_review_event;
ALTER TABLE public.prepared_memory_candidate
  DROP COLUMN IF EXISTS invalidated_at,
  DROP COLUMN IF EXISTS supersedes_candidate_id,
  DROP COLUMN IF EXISTS decay_after,
  DROP COLUMN IF EXISTS valid_until,
  DROP COLUMN IF EXISTS valid_from,
  DROP COLUMN IF EXISTS source_refs,
  DROP COLUMN IF EXISTS contradiction_refs,
  DROP COLUMN IF EXISTS rejection_reason,
  DROP COLUMN IF EXISTS reviewed_at,
  DROP COLUMN IF EXISTS reviewed_by,
  DROP COLUMN IF EXISTS review_required,
  DROP COLUMN IF EXISTS sensitive_category,
  DROP COLUMN IF EXISTS policy_state,
  DROP COLUMN IF EXISTS idempotency_key,
  DROP COLUMN IF EXISTS source_hash,
  DROP COLUMN IF EXISTS schema_version;
ALTER TABLE public.prepared_object_relation_candidate
  DROP COLUMN IF EXISTS expires_at,
  DROP COLUMN IF EXISTS invalidated_at,
  DROP COLUMN IF EXISTS supersedes_candidate_id,
  DROP COLUMN IF EXISTS rejection_reason,
  DROP COLUMN IF EXISTS reviewed_at,
  DROP COLUMN IF EXISTS reviewed_by,
  DROP COLUMN IF EXISTS policy_state,
  DROP COLUMN IF EXISTS idempotency_key,
  DROP COLUMN IF EXISTS source_hash,
  DROP COLUMN IF EXISTS resolution_tier,
  DROP COLUMN IF EXISTS schema_version;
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
