import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.atomic_unit_au7_governance_decision (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  decision_sequence BIGINT GENERATED ALWAYS AS IDENTITY,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  consumer_id TEXT NOT NULL,
  object_family TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  label_key TEXT NOT NULL,
  source_class TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  capability_version TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'disabled',
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  decision_revision TEXT NOT NULL,
  evidence_hash TEXT NULL,
  allowed_operations TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  decided_by TEXT NOT NULL DEFAULT 'policy',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_au7_decision_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT atomic_unit_au7_decision_scope_revision_unique UNIQUE (
    tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
    capability_id, capability_version, decision_revision
  ),
  CONSTRAINT atomic_unit_au7_decision_stage_check
    CHECK (stage IN ('disabled', 'shadow', 'canary', 'default')),
  CONSTRAINT atomic_unit_au7_decision_actor_check
    CHECK (decided_by IN ('operator', 'policy')),
  CONSTRAINT atomic_unit_au7_decision_evidence_check
    CHECK (enabled = FALSE OR evidence_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT atomic_unit_au7_decision_enabled_shape CHECK (
    enabled = FALSE OR (
      stage <> 'disabled'
      AND
      cardinality(allowed_operations) > 0
    )
  ),
  CONSTRAINT atomic_unit_au7_decision_operations_check CHECK (
    allowed_operations <@ ARRAY[
      'durable_memory', 'relation_candidate', 'governed_update', 'logical_retirement'
    ]::TEXT[]
  )
);

CREATE TABLE IF NOT EXISTS public.atomic_unit_memory_lineage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  operation_id UUID NOT NULL,
  prepared_memory_candidate_id UUID NOT NULL,
  legacy_knowledge_record_id UUID NOT NULL,
  atomic_candidate_id UUID NOT NULL,
  atomic_candidate_created_at TIMESTAMPTZ NOT NULL,
  atomic_unit_id UUID NOT NULL,
  governance_decision_id UUID NOT NULL,
  lineage_hash TEXT NOT NULL,
  lineage_json JSONB NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_memory_lineage_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT atomic_unit_memory_lineage_operation_unique UNIQUE (tenant_id, operation_id),
  CONSTRAINT atomic_unit_memory_lineage_decision_fkey
    FOREIGN KEY (tenant_id, governance_decision_id)
    REFERENCES public.atomic_unit_au7_governance_decision(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_lineage_candidate_fkey
    FOREIGN KEY (tenant_id, workspace_key, atomic_candidate_id, atomic_candidate_created_at)
    REFERENCES public.atomic_unit_candidate(tenant_id, workspace_key, id, created_at)
    ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_lineage_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, atomic_unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_memory_lineage_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_memory_lineage_hash_check CHECK (lineage_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT atomic_unit_memory_lineage_json_check CHECK (
    jsonb_typeof(lineage_json) = 'object'
    AND CASE
      WHEN jsonb_typeof(lineage_json -> 'tenantId') = 'string'
        AND (lineage_json ->> 'tenantId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN (lineage_json ->> 'tenantId')::uuid = tenant_id
      ELSE FALSE
    END
    AND CASE
      WHEN jsonb_typeof(lineage_json #> '{scope,tenantId}') = 'string'
        AND (lineage_json #>> '{scope,tenantId}') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN (lineage_json #>> '{scope,tenantId}')::uuid = tenant_id
      ELSE FALSE
    END
    AND jsonb_typeof(lineage_json #> '{atomicCandidate,sources}') = 'array'
    AND jsonb_array_length(lineage_json #> '{atomicCandidate,sources}') > 0
    AND jsonb_typeof(lineage_json #> '{atomicCandidate,evidence}') = 'array'
    AND jsonb_array_length(lineage_json #> '{atomicCandidate,evidence}') > 0
    AND jsonb_typeof(lineage_json -> 'reviewEvents') = 'array'
    AND jsonb_array_length(lineage_json -> 'reviewEvents') >= 3
  )
);

CREATE TABLE IF NOT EXISTS public.atomic_unit_relation_candidate (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  source_object_ref_id UUID NOT NULL,
  target_object_ref_id UUID NULL,
  target_object_type TEXT NULL,
  relation_type TEXT NOT NULL,
  relation_label TEXT NOT NULL,
  producer TEXT NOT NULL,
  status TEXT NOT NULL,
  disposition TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  evidence_refs JSONB NOT NULL,
  evidence_fences JSONB NOT NULL,
  candidate_json JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  canonical_relationship_created BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_relation_candidate_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT atomic_unit_relation_candidate_operation_unique UNIQUE (tenant_id, operation_id),
  CONSTRAINT atomic_unit_relation_candidate_source_fkey
    FOREIGN KEY (tenant_id, source_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_relation_candidate_target_fkey
    FOREIGN KEY (tenant_id, target_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_relation_candidate_producer_check
    CHECK (producer IN ('model', 'tool', 'deterministic_source', 'user')),
  CONSTRAINT atomic_unit_relation_candidate_status_check
    CHECK (status IN ('candidate_only', 'abstained_candidate')),
  CONSTRAINT atomic_unit_relation_candidate_no_edge_check
    CHECK (canonical_relationship_created = FALSE),
  CONSTRAINT atomic_unit_relation_candidate_hash_check CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT atomic_unit_relation_candidate_evidence_check CHECK (
    jsonb_typeof(evidence_refs) = 'array'
    AND jsonb_array_length(evidence_refs) > 0
    AND jsonb_typeof(evidence_fences) = 'array'
    AND jsonb_array_length(evidence_fences) > 0
    AND jsonb_typeof(candidate_json) = 'object'
    AND CASE
      WHEN jsonb_typeof(candidate_json -> 'tenantId') = 'string'
        AND (candidate_json ->> 'tenantId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN (candidate_json ->> 'tenantId')::uuid = tenant_id
      ELSE FALSE
    END
  )
);

CREATE TABLE IF NOT EXISTS public.atomic_unit_governed_action (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id UUID NOT NULL,
  actor_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  governance_decision_id UUID NOT NULL,
  expected_revision BIGINT NULL,
  expected_policy_revision TEXT NULL,
  expected_head_versions JSONB NOT NULL DEFAULT '{}'::jsonb,
  scope_json JSONB NOT NULL,
  payload_json JSONB NOT NULL,
  payload_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_governed_action_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT atomic_unit_governed_action_operation_unique UNIQUE (tenant_id, operation_id),
  CONSTRAINT atomic_unit_governed_action_request_unique UNIQUE (tenant_id, request_id),
  CONSTRAINT atomic_unit_governed_action_decision_fkey
    FOREIGN KEY (tenant_id, governance_decision_id)
    REFERENCES public.atomic_unit_au7_governance_decision(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_governed_action_actor_fkey
    FOREIGN KEY (actor_user_id, tenant_id)
    REFERENCES public.user_roles(user_id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_governed_action_action_check CHECK (
    action IN (
      'confirm', 'reject', 'correct', 'promote_scope',
      'invalidate', 'retract', 'forget'
    )
  ),
  CONSTRAINT atomic_unit_governed_action_target_check
    CHECK (target_kind IN ('candidate', 'unit', 'legacy_family')),
  CONSTRAINT atomic_unit_governed_action_precondition_check CHECK (
    (action IN ('confirm', 'reject') AND target_kind = 'candidate'
      AND expected_revision IS NOT NULL)
    OR (action IN ('correct', 'invalidate', 'retract', 'forget') AND target_kind = 'unit'
      AND expected_policy_revision IS NOT NULL AND expected_head_versions <> '{}'::jsonb)
    OR (action = 'promote_scope' AND (
      (target_kind = 'candidate' AND expected_revision IS NOT NULL)
      OR (target_kind = 'unit' AND expected_policy_revision IS NOT NULL
        AND expected_head_versions <> '{}'::jsonb)
    ))
  ),
  CONSTRAINT atomic_unit_governed_action_hash_check CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT atomic_unit_governed_action_json_check CHECK (
    jsonb_typeof(expected_head_versions) = 'object'
    AND jsonb_typeof(scope_json) = 'object'
    AND CASE
      WHEN jsonb_typeof(scope_json -> 'tenantId') = 'string'
        AND (scope_json ->> 'tenantId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN (scope_json ->> 'tenantId')::uuid = tenant_id
      ELSE FALSE
    END
    AND jsonb_typeof(payload_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.atomic_unit_governed_action_transition (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  action_id UUID NOT NULL,
  transition_sequence INTEGER NOT NULL,
  state TEXT NOT NULL,
  transition_hash TEXT NOT NULL,
  result_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  compensation_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  core_proposal_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_governed_action_transition_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT atomic_unit_governed_action_transition_sequence_unique
    UNIQUE (tenant_id, action_id, transition_sequence),
  CONSTRAINT atomic_unit_governed_action_transition_action_fkey
    FOREIGN KEY (tenant_id, action_id)
    REFERENCES public.atomic_unit_governed_action(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_governed_action_transition_state_check CHECK (
    state IN (
      'requested', 'semantic_applied', 'proposal_created',
      'proposal_pending_confirmation', 'completed', 'rejected', 'compensated'
    )
  ),
  CONSTRAINT atomic_unit_governed_action_transition_hash_check
    CHECK (transition_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT atomic_unit_governed_action_transition_json_check CHECK (
    jsonb_typeof(result_json) = 'object'
    AND jsonb_typeof(compensation_json) = 'object'
  )
);

CREATE TABLE IF NOT EXISTS public.atomic_unit_legacy_retirement_transition (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  scope_hash TEXT NOT NULL,
  revision BIGINT NOT NULL,
  operation_id UUID NOT NULL,
  action TEXT NOT NULL,
  state TEXT NOT NULL,
  inventory_hash TEXT NOT NULL,
  inventory_json JSONB NOT NULL,
  scope_json JSONB NOT NULL,
  fallback_available BOOLEAN NOT NULL DEFAULT TRUE,
  physical_deletion_performed BOOLEAN NOT NULL DEFAULT FALSE,
  reason_code TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  retired_at TIMESTAMPTZ NULL,
  restored_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_legacy_retirement_tenant_id_unique UNIQUE (tenant_id, id),
  CONSTRAINT atomic_unit_legacy_retirement_operation_unique UNIQUE (tenant_id, operation_id),
  CONSTRAINT atomic_unit_legacy_retirement_revision_unique UNIQUE (tenant_id, scope_hash, revision),
  CONSTRAINT atomic_unit_legacy_retirement_action_check CHECK (action IN ('retire', 'restore')),
  CONSTRAINT atomic_unit_legacy_retirement_state_check
    CHECK (state IN ('logically_retired', 'restored')),
  CONSTRAINT atomic_unit_legacy_retirement_hash_check CHECK (
    scope_hash ~ '^[a-f0-9]{64}$' AND inventory_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT atomic_unit_legacy_retirement_json_check CHECK (
    jsonb_typeof(inventory_json) = 'array'
    AND jsonb_array_length(inventory_json) >= 7
    AND jsonb_typeof(scope_json) = 'object'
    AND CASE
      WHEN jsonb_typeof(scope_json -> 'tenantId') = 'string'
        AND (scope_json ->> 'tenantId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      THEN (scope_json ->> 'tenantId')::uuid = tenant_id
      ELSE FALSE
    END
  ),
  CONSTRAINT atomic_unit_legacy_retirement_fallback_check CHECK (fallback_available = TRUE),
  CONSTRAINT atomic_unit_legacy_retirement_no_physical_check
    CHECK (physical_deletion_performed = FALSE)
);

CREATE INDEX IF NOT EXISTS idx_atomic_unit_memory_lineage_candidate
  ON public.atomic_unit_memory_lineage (tenant_id, atomic_candidate_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_relation_candidate_source
  ON public.atomic_unit_relation_candidate (tenant_id, source_object_ref_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_governed_action_target
  ON public.atomic_unit_governed_action (tenant_id, target_kind, target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_governed_action_transition_latest
  ON public.atomic_unit_governed_action_transition
  (tenant_id, action_id, transition_sequence DESC);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_legacy_retirement_latest
  ON public.atomic_unit_legacy_retirement_transition (tenant_id, scope_hash, revision DESC);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_au7_decision_effective
  ON public.atomic_unit_au7_governance_decision (
    tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
    capability_id, capability_version, decision_sequence DESC
  );

ALTER TABLE public.atomic_unit_au7_governance_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_au7_governance_decision FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_memory_lineage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_memory_lineage FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_relation_candidate ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_relation_candidate FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_governed_action ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_governed_action FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_governed_action_transition ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_governed_action_transition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_legacy_retirement_transition ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_legacy_retirement_transition FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.atomic_unit_au7_governance_decision;
CREATE POLICY sara_app_tenant_isolation ON public.atomic_unit_au7_governance_decision
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.atomic_unit_memory_lineage;
CREATE POLICY sara_app_tenant_isolation ON public.atomic_unit_memory_lineage
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.atomic_unit_relation_candidate;
CREATE POLICY sara_app_tenant_isolation ON public.atomic_unit_relation_candidate
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.atomic_unit_governed_action;
CREATE POLICY sara_app_tenant_isolation ON public.atomic_unit_governed_action
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.atomic_unit_governed_action_transition;
CREATE POLICY sara_app_tenant_isolation ON public.atomic_unit_governed_action_transition
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));
DROP POLICY IF EXISTS sara_app_tenant_isolation ON public.atomic_unit_legacy_retirement_transition;
CREATE POLICY sara_app_tenant_isolation ON public.atomic_unit_legacy_retirement_transition
  FOR ALL TO sara_app USING (public.app_can_access_tenant(tenant_id))
  WITH CHECK (public.app_can_access_tenant(tenant_id));

REVOKE ALL ON TABLE public.atomic_unit_au7_governance_decision FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_memory_lineage FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_relation_candidate FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_governed_action FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_governed_action_transition FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_legacy_retirement_transition FROM PUBLIC, anon, authenticated, sara_app;
GRANT SELECT ON TABLE public.atomic_unit_au7_governance_decision TO sara_app;
GRANT SELECT, INSERT ON TABLE public.atomic_unit_memory_lineage TO sara_app;
GRANT SELECT, INSERT ON TABLE public.atomic_unit_relation_candidate TO sara_app;
GRANT SELECT, INSERT ON TABLE public.atomic_unit_governed_action TO sara_app;
GRANT SELECT, INSERT ON TABLE public.atomic_unit_governed_action_transition TO sara_app;
GRANT SELECT, INSERT ON TABLE public.atomic_unit_legacy_retirement_transition TO sara_app;
`

export const rollbackSql = `
INSERT INTO public.atomic_unit_au7_governance_decision (
  tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
  capability_id, capability_version, stage, enabled, decision_revision,
  evidence_hash, allowed_operations, decided_by
)
SELECT
  current.tenant_id, current.consumer_id, current.object_family, current.profile_id,
  current.label_key, current.source_class, current.capability_id,
  current.capability_version, 'disabled', FALSE,
  'migration-down:' || txid_current()::text || ':' || current.id::text,
  NULL, ARRAY[]::TEXT[], 'policy'
FROM (
  SELECT DISTINCT ON (
    tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
    capability_id, capability_version
  ) *
  FROM public.atomic_unit_au7_governance_decision
  ORDER BY tenant_id, consumer_id, object_family, profile_id, label_key, source_class,
    capability_id, capability_version, decision_sequence DESC
) AS current
WHERE current.enabled = TRUE OR current.stage <> 'disabled';
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(migrationSql).execute(transaction)
  })
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (transaction) => {
    await sql.raw(rollbackSql).execute(transaction)
  })
}
