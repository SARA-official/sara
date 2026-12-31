import { sql, type Kysely } from 'kysely'

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.object_projection (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  object_ref_id UUID NOT NULL,
  projection_type TEXT NOT NULL,
  language TEXT NOT NULL,
  content_schema TEXT NOT NULL,
  content_json JSONB NULL,
  content_ciphertext BYTEA NULL,
  content_nonce BYTEA NULL,
  content_tag BYTEA NULL,
  content_key_version INTEGER NULL,
  projection_identity_hash BYTEA NOT NULL,
  unit_set_hash BYTEA NOT NULL,
  coverage_hash BYTEA NOT NULL,
  source_set_hash BYTEA NOT NULL,
  evidence_set_hash BYTEA NOT NULL,
  coverage_json JSONB NOT NULL,
  omissions_json JSONB NOT NULL,
  contradictions_json JSONB NOT NULL,
  staleness_json JSONB NOT NULL,
  source_lineage_json JSONB NOT NULL,
  selection_revision TEXT NOT NULL,
  label_registry_version TEXT NOT NULL,
  renderer_version TEXT NOT NULL,
  model_provider TEXT NULL,
  model_name TEXT NULL,
  model_version TEXT NULL,
  prompt_version TEXT NULL,
  sensitivity TEXT NOT NULL,
  retention_class TEXT NOT NULL DEFAULT 'stale_projection',
  stale_after TIMESTAMPTZ NULL,
  generation_operation_id UUID NOT NULL,
  writer_decision_id UUID NOT NULL,
  writer_decision_revision TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT object_projection_tenant_workspace_id_unique UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT object_projection_object_fkey FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT object_projection_identity_unique UNIQUE
    (tenant_id, workspace_key, projection_identity_hash),
  CONSTRAINT object_projection_operation_unique UNIQUE
    (tenant_id, workspace_key, generation_operation_id),
  CONSTRAINT object_projection_workspace_check CHECK
    (workspace_key = '00000000-0000-0000-0000-000000000000'::uuid),
  CONSTRAINT object_projection_hash_check CHECK (
    octet_length(projection_identity_hash) = 32 AND octet_length(unit_set_hash) = 32
    AND octet_length(coverage_hash) = 32 AND octet_length(source_set_hash) = 32
    AND octet_length(evidence_set_hash) = 32
  ),
  CONSTRAINT object_projection_json_check CHECK (
    jsonb_typeof(coverage_json) = 'object' AND jsonb_typeof(omissions_json) = 'object'
    AND jsonb_typeof(contradictions_json) = 'array' AND jsonb_typeof(staleness_json) = 'object'
    AND jsonb_typeof(source_lineage_json) = 'array'
  ),
  CONSTRAINT object_projection_json_bounds_check CHECK (
    pg_column_size(coverage_json) <= 32768 AND pg_column_size(omissions_json) <= 16384
    AND pg_column_size(contradictions_json) <= 65536
    AND pg_column_size(staleness_json) <= 16384 AND pg_column_size(source_lineage_json) <= 131072
    AND (content_json IS NULL OR pg_column_size(content_json) <= 262144)
  ),
  CONSTRAINT object_projection_content_shape_check CHECK (
    (content_json IS NOT NULL AND content_ciphertext IS NULL AND content_nonce IS NULL
      AND content_tag IS NULL AND content_key_version IS NULL)
    OR (content_json IS NULL AND content_ciphertext IS NOT NULL AND content_nonce IS NOT NULL
      AND content_tag IS NOT NULL AND content_key_version IS NOT NULL)
  ),
  CONSTRAINT object_projection_encryption_check CHECK (
    sensitivity NOT IN ('sensitive', 'restricted') OR content_json IS NULL
  ),
  CONSTRAINT object_projection_bounds_check CHECK (
    char_length(projection_type) BETWEEN 1 AND 160 AND char_length(language) BETWEEN 1 AND 32
    AND char_length(content_schema) BETWEEN 1 AND 200
    AND char_length(selection_revision) BETWEEN 1 AND 200
    AND schema_version > 0 AND (stale_after IS NULL OR stale_after > generated_at)
    AND (content_nonce IS NULL OR octet_length(content_nonce) = 12)
    AND (content_tag IS NULL OR octet_length(content_tag) = 16)
  )
);

CREATE TABLE IF NOT EXISTS public.object_projection_unit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  projection_id UUID NOT NULL,
  unit_id UUID NOT NULL,
  section_key TEXT NOT NULL,
  rank INTEGER NOT NULL,
  inclusion_reason TEXT NOT NULL,
  semantic_fingerprint BYTEA NOT NULL,
  source_set_hash BYTEA NOT NULL,
  evidence_set_hash BYTEA NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT object_projection_unit_projection_fkey FOREIGN KEY (tenant_id, workspace_key, projection_id)
    REFERENCES public.object_projection(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT object_projection_unit_unit_fkey FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT object_projection_unit_identity_unique UNIQUE
    (tenant_id, workspace_key, projection_id, unit_id),
  CONSTRAINT object_projection_unit_rank_unique UNIQUE
    (tenant_id, workspace_key, projection_id, rank),
  CONSTRAINT object_projection_unit_hash_check CHECK (
    octet_length(semantic_fingerprint) = 32 AND octet_length(source_set_hash) = 32
    AND octet_length(evidence_set_hash) = 32 AND rank >= 0
  )
);

CREATE TABLE IF NOT EXISTS public.object_projection_transition (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  object_ref_id UUID NOT NULL, projection_type TEXT NOT NULL, language TEXT NOT NULL,
  head_key_hash BYTEA NOT NULL, prior_projection_id UUID NULL, new_projection_id UUID NULL,
  prior_exposure_state TEXT NULL, new_exposure_state TEXT NOT NULL,
  expected_head_version BIGINT NOT NULL, resulting_head_version BIGINT NOT NULL,
  reason_code TEXT NOT NULL, source_operation_id UUID NOT NULL,
  writer_decision_id UUID NOT NULL, writer_decision_revision TEXT NOT NULL,
  selection_revision TEXT NOT NULL, schema_version INTEGER NOT NULL DEFAULT 1,
  transaction_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT object_projection_transition_object_fkey FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT object_projection_transition_prior_fkey FOREIGN KEY (tenant_id, workspace_key, prior_projection_id)
    REFERENCES public.object_projection(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT object_projection_transition_new_fkey FOREIGN KEY (tenant_id, workspace_key, new_projection_id)
    REFERENCES public.object_projection(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT object_projection_transition_head_version_unique UNIQUE
    (tenant_id, workspace_key, head_key_hash, resulting_head_version),
  CONSTRAINT object_projection_transition_operation_unique UNIQUE
    (tenant_id, workspace_key, head_key_hash, source_operation_id),
  CONSTRAINT object_projection_transition_version_check CHECK
    (expected_head_version >= 0 AND resulting_head_version = expected_head_version + 1),
  CONSTRAINT object_projection_transition_hash_check CHECK (octet_length(head_key_hash) = 32),
  CONSTRAINT object_projection_transition_state_check CHECK (
    new_exposure_state IN ('current', 'stale', 'inactive', 'hidden')
    AND (prior_exposure_state IS NULL OR prior_exposure_state IN ('current', 'stale', 'inactive', 'hidden'))
    AND ((new_exposure_state = 'current' AND new_projection_id IS NOT NULL)
      OR (new_exposure_state <> 'current' AND new_projection_id IS NULL))
  )
);

CREATE TABLE IF NOT EXISTS public.object_projection_head (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  object_ref_id UUID NOT NULL, projection_type TEXT NOT NULL, language TEXT NOT NULL,
  head_key_hash BYTEA NOT NULL, current_projection_id UUID NULL, exposure_state TEXT NOT NULL,
  head_version BIGINT NOT NULL, winning_operation_id UUID NOT NULL,
  writer_decision_id UUID NOT NULL, writer_decision_revision TEXT NOT NULL,
  selection_revision TEXT NOT NULL, schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT object_projection_head_full_key_unique UNIQUE
    (tenant_id, workspace_key, object_ref_id, projection_type, language),
  CONSTRAINT object_projection_head_hash_unique UNIQUE (tenant_id, workspace_key, head_key_hash),
  CONSTRAINT object_projection_head_object_fkey FOREIGN KEY (tenant_id, object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT object_projection_head_current_fkey FOREIGN KEY (tenant_id, workspace_key, current_projection_id)
    REFERENCES public.object_projection(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT object_projection_head_shape_check CHECK (
    head_version > 0 AND octet_length(head_key_hash) = 32
    AND ((exposure_state = 'current' AND current_projection_id IS NOT NULL)
      OR (exposure_state IN ('stale', 'inactive', 'hidden') AND current_projection_id IS NULL))
  )
);

CREATE TABLE IF NOT EXISTS public.atomic_unit_projection_writer_control (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  object_family TEXT NOT NULL, capability_id TEXT NOT NULL, capability_version TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'legacy_primary', decision_id UUID NOT NULL, decision_revision TEXT NOT NULL,
  control_version BIGINT NOT NULL DEFAULT 1, reason TEXT NOT NULL, schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_projection_writer_control_family_unique UNIQUE (tenant_id, object_family),
  CONSTRAINT atomic_unit_projection_writer_control_capability_unique
    UNIQUE (tenant_id, capability_id, capability_version),
  CONSTRAINT atomic_unit_projection_writer_control_stage_check CHECK
    (stage IN ('legacy_primary', 'shadow', 'compatibility_primary', 'writer_freeze')),
  CONSTRAINT atomic_unit_projection_writer_control_bounds_check CHECK
    (control_version > 0 AND char_length(object_family) BETWEEN 1 AND 120
      AND char_length(decision_revision) BETWEEN 1 AND 200)
);

CREATE INDEX IF NOT EXISTS idx_object_projection_object_time ON public.object_projection
  (tenant_id, workspace_key, object_ref_id, projection_type, language, generated_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_object_projection_unit_unit ON public.object_projection_unit
  (tenant_id, workspace_key, unit_id, projection_id);
CREATE INDEX IF NOT EXISTS idx_object_projection_transition_time ON public.object_projection_transition
  (tenant_id, workspace_key, object_ref_id, projection_type, language, transaction_at, id);
CREATE INDEX IF NOT EXISTS idx_object_projection_head_current ON public.object_projection_head
  (tenant_id, workspace_key, current_projection_id) WHERE current_projection_id IS NOT NULL;
`

/**
 * AU6 rollback is a feature disable. Projection history remains available to
 * audited maintenance paths until the separately approved AU8/C16 cleanup.
 */
export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

UPDATE public.atomic_unit_projection_writer_control
SET stage = 'legacy_primary',
    control_version = control_version + 1,
    reason = 'AU6_ADDITIVE_ROLLBACK'
WHERE stage <> 'legacy_primary';

REVOKE ALL ON TABLE public.atomic_unit_projection_writer_control FROM sara_app;
REVOKE ALL ON TABLE public.object_projection_head FROM sara_app;
REVOKE ALL ON TABLE public.object_projection_transition FROM sara_app;
REVOKE ALL ON TABLE public.object_projection_unit FROM sara_app;
REVOKE ALL ON TABLE public.object_projection FROM sara_app;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(migrationSql).execute(db)
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(rollbackSql).execute(db)
}
