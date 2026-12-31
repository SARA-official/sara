/**
 * Migration: Atomic Units additive shadow foundation v1.
 *
 * Adds only the default-off semantic sidecar storage frozen by AU0. It does not
 * activate extraction, replay historical data, project objects, change a
 * consumer, or mutate canonical business state.
 */

import { sql, type Kysely } from 'kysely'

/**
 * Run outside a transaction before the migration. The migration refuses to
 * build foreign keys until this online preflight has completed successfully.
 */
export const objectRefCompositeIndexPreflightSql = `
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_object_ref_tenant_id_id_unique
  ON public.object_ref (tenant_id, id);
`

export const migrationSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $preflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_record
    JOIN pg_catalog.pg_class AS index_relation
      ON index_relation.oid = index_record.indexrelid
    WHERE index_record.indrelid = 'public.object_ref'::regclass
      AND index_relation.relname = 'idx_object_ref_tenant_id_id_unique'
      AND index_record.indisunique
      AND index_record.indisvalid
      AND index_record.indisready
      AND index_record.indpred IS NULL
      AND (
        SELECT array_agg(attribute_record.attname ORDER BY key_record.ordinality)
        FROM unnest(index_record.indkey::smallint[]) WITH ORDINALITY AS key_record(attnum, ordinality)
        JOIN pg_catalog.pg_attribute AS attribute_record
          ON attribute_record.attrelid = index_record.indrelid
         AND attribute_record.attnum = key_record.attnum
        WHERE key_record.ordinality <= index_record.indnkeyatts
      ) = ARRAY['tenant_id', 'id']::name[]
  ) THEN
    RAISE EXCEPTION 'Atomic Units requires the valid concurrent object_ref tenant/id preflight index'
      USING ERRCODE = '55000';
  END IF;
END
$preflight$;

CREATE OR REPLACE FUNCTION public.atomic_unit_object_ref_visible_v1(
  target_tenant_id UUID,
  target_object_ref_id UUID
)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT
    public.app_current_tenant_id() = target_tenant_id
    AND EXISTS (
      SELECT 1
      FROM public.object_ref AS object_record
      WHERE object_record.tenant_id = target_tenant_id
        AND object_record.id = target_object_ref_id
        AND object_record.deleted_at IS NULL
        AND object_record.no_ai_usage = FALSE
    )
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_object_ref_visible_v1(UUID, UUID)
  FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.atomic_unit_resolve_object_ref_v1(
  target_tenant_id UUID,
  target_object_ref_id UUID
)
RETURNS TABLE (
  object_ref_id UUID,
  object_type TEXT,
  object_id TEXT
)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT
    object_record.id,
    object_record.object_type,
    object_record.object_id
  FROM public.object_ref AS object_record
  WHERE public.app_current_tenant_id() = target_tenant_id
    AND object_record.tenant_id = target_tenant_id
    AND object_record.id = target_object_ref_id
    AND object_record.deleted_at IS NULL
    AND object_record.no_ai_usage = FALSE
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_resolve_object_ref_v1(UUID, UUID)
  FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.atomic_unit_tenant_fingerprint_key (
  tenant_id UUID PRIMARY KEY REFERENCES public.tenant(id) ON DELETE CASCADE,
  encrypted_key BYTEA NOT NULL,
  wrap_nonce BYTEA NOT NULL,
  wrap_tag BYTEA NOT NULL,
  wrap_key_version TEXT NOT NULL,
  fingerprint_key_version INTEGER NOT NULL DEFAULT 1,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rewrapped_at TIMESTAMPTZ NULL,
  CONSTRAINT atomic_unit_fingerprint_key_ciphertext_bounded CHECK (
    octet_length(encrypted_key) BETWEEN 32 AND 4096
    AND octet_length(wrap_nonce) = 12
    AND octet_length(wrap_tag) = 16
  ),
  CONSTRAINT atomic_unit_fingerprint_key_version_check CHECK (
    fingerprint_key_version > 0
    AND char_length(wrap_key_version) BETWEEN 1 AND 128
  )
);

CREATE OR REPLACE FUNCTION public.atomic_unit_get_encrypted_fingerprint_key_v1(
  target_tenant_id UUID
)
RETURNS TABLE (
  encrypted_key BYTEA,
  wrap_nonce BYTEA,
  wrap_tag BYTEA,
  wrap_key_version TEXT,
  fingerprint_key_version INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF public.app_current_tenant_id() IS DISTINCT FROM target_tenant_id THEN
    RAISE EXCEPTION 'Atomic Unit fingerprint key tenant access denied'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    key_record.encrypted_key,
    key_record.wrap_nonce,
    key_record.wrap_tag,
    key_record.wrap_key_version,
    key_record.fingerprint_key_version
  FROM public.atomic_unit_tenant_fingerprint_key AS key_record
  WHERE key_record.tenant_id = target_tenant_id;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_get_encrypted_fingerprint_key_v1(UUID)
  FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.atomic_unit_put_fingerprint_key_if_absent_v1(
  target_tenant_id UUID,
  target_encrypted_key BYTEA,
  target_wrap_nonce BYTEA,
  target_wrap_tag BYTEA,
  target_wrap_key_version TEXT,
  target_fingerprint_key_version INTEGER
)
RETURNS TABLE (
  encrypted_key BYTEA,
  wrap_nonce BYTEA,
  wrap_tag BYTEA,
  wrap_key_version TEXT,
  fingerprint_key_version INTEGER
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF public.app_current_tenant_id() IS DISTINCT FROM target_tenant_id THEN
    RAISE EXCEPTION 'Atomic Unit fingerprint key tenant access denied'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.atomic_unit_tenant_fingerprint_key (
    tenant_id,
    encrypted_key,
    wrap_nonce,
    wrap_tag,
    wrap_key_version,
    fingerprint_key_version
  ) VALUES (
    target_tenant_id,
    target_encrypted_key,
    target_wrap_nonce,
    target_wrap_tag,
    target_wrap_key_version,
    target_fingerprint_key_version
  )
  ON CONFLICT (tenant_id) DO NOTHING;

  RETURN QUERY
  SELECT
    key_record.encrypted_key,
    key_record.wrap_nonce,
    key_record.wrap_tag,
    key_record.wrap_key_version,
    key_record.fingerprint_key_version
  FROM public.atomic_unit_tenant_fingerprint_key AS key_record
  WHERE key_record.tenant_id = target_tenant_id;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_put_fingerprint_key_if_absent_v1(
  UUID, BYTEA, BYTEA, BYTEA, TEXT, INTEGER
) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.atomic_unit_compare_and_swap_fingerprint_key_v1(
  target_tenant_id UUID,
  expected_encrypted_key BYTEA,
  expected_wrap_nonce BYTEA,
  expected_wrap_tag BYTEA,
  expected_wrap_key_version TEXT,
  expected_fingerprint_key_version INTEGER,
  replacement_encrypted_key BYTEA,
  replacement_wrap_nonce BYTEA,
  replacement_wrap_tag BYTEA,
  replacement_wrap_key_version TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  affected_rows INTEGER;
BEGIN
  IF public.app_current_tenant_id() IS DISTINCT FROM target_tenant_id THEN
    RAISE EXCEPTION 'Atomic Unit fingerprint key tenant access denied'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.atomic_unit_tenant_fingerprint_key AS key_record
  SET encrypted_key = replacement_encrypted_key,
      wrap_nonce = replacement_wrap_nonce,
      wrap_tag = replacement_wrap_tag,
      wrap_key_version = replacement_wrap_key_version,
      rewrapped_at = NOW()
  WHERE key_record.tenant_id = target_tenant_id
    AND key_record.encrypted_key = expected_encrypted_key
    AND key_record.wrap_nonce = expected_wrap_nonce
    AND key_record.wrap_tag = expected_wrap_tag
    AND key_record.wrap_key_version = expected_wrap_key_version
    AND key_record.fingerprint_key_version = expected_fingerprint_key_version;

  GET DIAGNOSTICS affected_rows = ROW_COUNT;
  RETURN affected_rows = 1;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_compare_and_swap_fingerprint_key_v1(
  UUID, BYTEA, BYTEA, BYTEA, TEXT, INTEGER, BYTEA, BYTEA, BYTEA, TEXT
) FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_key_registry (
  relation_kind TEXT NOT NULL,
  row_id UUID NOT NULL,
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL,
  producer_idempotency_key BYTEA NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (relation_kind, row_id),
  CONSTRAINT atomic_unit_candidate_key_registry_kind_check CHECK (
    relation_kind IN ('candidate', 'candidate_source', 'candidate_evidence')
  ),
  CONSTRAINT atomic_unit_candidate_key_registry_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_candidate_key_registry_idempotency_shape CHECK (
    (relation_kind = 'candidate' AND octet_length(producer_idempotency_key) = 32)
    OR (relation_kind <> 'candidate' AND producer_idempotency_key IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_atomic_unit_candidate_registry_idempotency
  ON public.atomic_unit_candidate_key_registry (
    tenant_id, workspace_key, producer_idempotency_key
  )
  WHERE relation_kind = 'candidate';

CREATE OR REPLACE FUNCTION public.atomic_unit_reserve_candidate_key_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  candidate_idempotency BYTEA;
  reserved_row_id UUID;
BEGIN
  IF TG_ARGV[0] = 'candidate' THEN
    candidate_idempotency := (to_jsonb(NEW) ->> 'producer_idempotency_key')::bytea;
  ELSE
    candidate_idempotency := NULL;
  END IF;

  INSERT INTO public.atomic_unit_candidate_key_registry (
    relation_kind,
    row_id,
    tenant_id,
    workspace_key,
    producer_idempotency_key,
    created_at
  ) VALUES (
    TG_ARGV[0],
    NEW.id,
    NEW.tenant_id,
    NEW.workspace_key,
    candidate_idempotency,
    NEW.created_at
  )
  ON CONFLICT DO NOTHING
  RETURNING row_id INTO reserved_row_id;

  IF reserved_row_id IS NULL THEN
    RETURN NULL;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_reserve_candidate_key_v1() FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  schema_version INTEGER NOT NULL DEFAULT 1,
  subject_object_ref_id UUID NOT NULL,
  primary_scope_object_ref_id UUID NOT NULL,
  unit_type TEXT NOT NULL,
  label_key TEXT NOT NULL,
  label_schema_version INTEGER NOT NULL,
  value_type TEXT NOT NULL,
  value_json JSONB NULL,
  value_ciphertext BYTEA NULL,
  value_nonce BYTEA NULL,
  value_tag BYTEA NULL,
  value_key_version INTEGER NULL,
  value_object_ref_id UUID NULL,
  qualifier_schema_version INTEGER NOT NULL,
  qualifiers_json JSONB NULL,
  qualifiers_ciphertext BYTEA NULL,
  qualifiers_nonce BYTEA NULL,
  qualifiers_tag BYTEA NULL,
  qualifiers_key_version INTEGER NULL,
  assertion_group_id UUID NULL,
  condition_group_id UUID NULL,
  observed_at TIMESTAMPTZ NULL,
  valid_from TIMESTAMPTZ NULL,
  valid_until TIMESTAMPTZ NULL,
  extractor_kind TEXT NOT NULL,
  extractor_version TEXT NOT NULL,
  model_provider TEXT NULL,
  model_name TEXT NULL,
  prompt_version TEXT NULL,
  origin_run_id UUID NULL,
  origin_turn_id UUID NULL,
  terminal_artifact_object_ref_id UUID NULL,
  support_proposal TEXT NOT NULL,
  persistence_intent TEXT NOT NULL,
  proposal_reason_code TEXT NOT NULL,
  limitations_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  sensitivity TEXT NOT NULL,
  inherited_policy_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  trust_tier TEXT NOT NULL,
  semantic_fingerprint BYTEA NOT NULL,
  canonical_meaning_hash BYTEA NOT NULL,
  fingerprint_contract_version INTEGER NOT NULL,
  producer_idempotency_key BYTEA NOT NULL,
  source_set_hash BYTEA NOT NULL,
  evidence_set_hash BYTEA NOT NULL,
  expected_source_count INTEGER NOT NULL,
  expected_evidence_count INTEGER NOT NULL,
  intake_transaction_id BIGINT NOT NULL DEFAULT txid_current(),
  sealed_at TIMESTAMPTZ NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  status_version BIGINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ NULL,
  decision_reason TEXT NULL,
  decision_operation_id UUID NULL,
  PRIMARY KEY (tenant_id, workspace_key, id, created_at),
  CONSTRAINT atomic_unit_candidate_tenant_id_id_created_unique
    UNIQUE (tenant_id, workspace_key, id, created_at),
  CONSTRAINT atomic_unit_candidate_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_candidate_subject_fkey
    FOREIGN KEY (tenant_id, subject_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_candidate_scope_fkey
    FOREIGN KEY (tenant_id, primary_scope_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_candidate_value_object_fkey
    FOREIGN KEY (tenant_id, value_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_candidate_terminal_artifact_fkey
    FOREIGN KEY (tenant_id, terminal_artifact_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_candidate_schema_versions_check CHECK (
    schema_version > 0
    AND label_schema_version > 0
    AND qualifier_schema_version > 0
    AND fingerprint_contract_version > 0
  ),
  CONSTRAINT atomic_unit_candidate_unit_type_check CHECK (
    unit_type IN (
      'fact', 'observation', 'state', 'decision', 'commitment', 'preference',
      'requirement', 'constraint', 'metric', 'risk', 'blocker', 'opportunity',
      'relationship', 'hypothesis', 'open_question', 'recommendation',
      'next_action', 'correction', 'rejected_option'
    )
  ),
  CONSTRAINT atomic_unit_candidate_value_type_check CHECK (
    value_type IN (
      'string', 'number', 'boolean', 'date', 'datetime', 'enum',
      'object_ref', 'quantity', 'interval', 'structured'
    )
  ),
  CONSTRAINT atomic_unit_candidate_support_check CHECK (
    support_proposal IN (
      'supported', 'partially_supported', 'unknown', 'contradicted', 'not_supported'
    )
  ),
  CONSTRAINT atomic_unit_candidate_persistence_check CHECK (
    persistence_intent IN (
      'ephemeral', 'run_scoped', 'thread_scoped',
      'object_scoped', 'cross_scope_candidate'
    )
  ),
  CONSTRAINT atomic_unit_candidate_sensitivity_check CHECK (
    sensitivity IN ('public', 'internal', 'confidential', 'sensitive', 'restricted')
  ),
  CONSTRAINT atomic_unit_candidate_status_check CHECK (
    status IN (
      'pending', 'needs_review', 'accepted', 'rejected', 'abstained',
      'expired', 'superseded'
    )
  ),
  CONSTRAINT atomic_unit_candidate_hashes_check CHECK (
    octet_length(semantic_fingerprint) = 32
    AND octet_length(canonical_meaning_hash) = 32
    AND octet_length(producer_idempotency_key) = 32
    AND octet_length(source_set_hash) = 32
    AND octet_length(evidence_set_hash) = 32
  ),
  CONSTRAINT atomic_unit_candidate_label_bounds_check CHECK (
    char_length(label_key) BETWEEN 1 AND 200
    AND char_length(value_type) BETWEEN 1 AND 80
    AND char_length(extractor_kind) BETWEEN 1 AND 80
    AND char_length(extractor_version) BETWEEN 1 AND 128
    AND char_length(proposal_reason_code) BETWEEN 1 AND 160
    AND char_length(trust_tier) BETWEEN 1 AND 80
  ),
  CONSTRAINT atomic_unit_candidate_value_shape_check CHECK (
    (
      value_type = 'object_ref'
      AND value_object_ref_id IS NOT NULL
      AND value_json IS NULL
      AND value_ciphertext IS NULL
      AND value_nonce IS NULL
      AND value_tag IS NULL
      AND value_key_version IS NULL
    ) OR (
      value_type <> 'object_ref'
      AND value_object_ref_id IS NULL
      AND (
        (value_json IS NOT NULL AND value_ciphertext IS NULL AND value_nonce IS NULL
          AND value_tag IS NULL AND value_key_version IS NULL)
        OR
        (value_json IS NULL AND value_ciphertext IS NOT NULL AND value_nonce IS NOT NULL
          AND value_tag IS NOT NULL AND value_key_version IS NOT NULL)
      )
    )
  ),
  CONSTRAINT atomic_unit_candidate_value_bounds_check CHECK (
    (value_json IS NULL OR pg_column_size(value_json) <= 65536)
    AND (value_ciphertext IS NULL OR octet_length(value_ciphertext) <= 65536)
    AND (value_nonce IS NULL OR octet_length(value_nonce) = 12)
    AND (value_tag IS NULL OR octet_length(value_tag) = 16)
    AND (value_key_version IS NULL OR value_key_version > 0)
  ),
  CONSTRAINT atomic_unit_candidate_sensitive_value_check CHECK (
    sensitivity NOT IN ('sensitive', 'restricted')
    OR value_type = 'object_ref'
    OR (value_json IS NULL AND value_ciphertext IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_candidate_qualifier_shape_check CHECK (
    (qualifiers_json IS NOT NULL AND jsonb_typeof(qualifiers_json) = 'object'
      AND qualifiers_ciphertext IS NULL AND qualifiers_nonce IS NULL
      AND qualifiers_tag IS NULL AND qualifiers_key_version IS NULL)
    OR
    (qualifiers_json IS NULL AND qualifiers_ciphertext IS NOT NULL
      AND qualifiers_nonce IS NOT NULL AND qualifiers_tag IS NOT NULL
      AND qualifiers_key_version IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_candidate_qualifier_bounds_check CHECK (
    (qualifiers_json IS NULL OR pg_column_size(qualifiers_json) <= 32768)
    AND (qualifiers_ciphertext IS NULL OR octet_length(qualifiers_ciphertext) <= 32768)
    AND (qualifiers_nonce IS NULL OR octet_length(qualifiers_nonce) = 12)
    AND (qualifiers_tag IS NULL OR octet_length(qualifiers_tag) = 16)
    AND (qualifiers_key_version IS NULL OR qualifiers_key_version > 0)
  ),
  CONSTRAINT atomic_unit_candidate_sensitive_qualifier_check CHECK (
    sensitivity NOT IN ('sensitive', 'restricted')
    OR (qualifiers_json IS NULL AND qualifiers_ciphertext IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_candidate_json_bounds_check CHECK (
    jsonb_typeof(limitations_json) = 'object'
    AND pg_column_size(limitations_json) <= 32768
    AND jsonb_typeof(inherited_policy_json) = 'object'
    AND pg_column_size(inherited_policy_json) <= 32768
  ),
  CONSTRAINT atomic_unit_candidate_time_check CHECK (
    (sealed_at IS NULL OR (sealed_at >= created_at AND sealed_at <= transaction_timestamp()))
    AND expires_at > created_at
    AND (observed_at IS NULL OR observed_at <= created_at)
    AND (valid_from IS NULL OR valid_until IS NULL OR valid_from <= valid_until)
  ),
  CONSTRAINT atomic_unit_candidate_expected_children_check CHECK (
    expected_source_count > 0
    AND expected_source_count <= 1024
    AND expected_evidence_count >= 0
    AND expected_evidence_count <= 4096
  ),
  CONSTRAINT atomic_unit_candidate_decision_shape_check CHECK (
    (status IN ('pending', 'needs_review') AND decided_at IS NULL
      AND decision_operation_id IS NULL)
    OR
    (status IN ('accepted', 'rejected', 'abstained', 'expired', 'superseded')
      AND decided_at IS NOT NULL AND decision_operation_id IS NOT NULL
      AND decision_reason IS NOT NULL)
  )
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_2026_07
  PARTITION OF public.atomic_unit_candidate
  FOR VALUES FROM ('2026-07-01 00:00:00+00') TO ('2026-08-01 00:00:00+00');
CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_2026_08
  PARTITION OF public.atomic_unit_candidate
  FOR VALUES FROM ('2026-08-01 00:00:00+00') TO ('2026-09-01 00:00:00+00');
CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_default
  PARTITION OF public.atomic_unit_candidate DEFAULT;

CREATE OR REPLACE FUNCTION public.atomic_unit_fence_candidate_status_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.status_version <> 0
       OR NEW.decided_at IS NOT NULL OR NEW.decision_operation_id IS NOT NULL
       OR NEW.sealed_at IS NOT NULL
       OR NEW.intake_transaction_id <> txid_current() THEN
      RAISE EXCEPTION 'Atomic Unit candidates must be inserted pending and unfenced'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.sealed_at IS NULL AND NEW.sealed_at IS NOT NULL THEN
    IF OLD.intake_transaction_id <> txid_current()
       OR NEW.sealed_at <> transaction_timestamp() THEN
      RAISE EXCEPTION 'Atomic Unit candidates must be sealed in their intake transaction'
        USING ERRCODE = '23514';
    END IF;

    IF (to_jsonb(NEW) - 'sealed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'sealed_at') THEN
      RAISE EXCEPTION 'Atomic Unit candidate sealing cannot mutate payload or lifecycle'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - ARRAY[
        'status', 'status_version', 'decided_at', 'decision_reason', 'decision_operation_id'
      ]) IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY[
        'status', 'status_version', 'decided_at', 'decision_reason', 'decision_operation_id'
      ]) THEN
    RAISE EXCEPTION 'Atomic Unit candidate payload and provenance are immutable'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.status_version <> OLD.status_version + 1 THEN
    RAISE EXCEPTION 'Atomic Unit candidate status fence mismatch'
      USING ERRCODE = '40001';
  END IF;

  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN (
      'needs_review', 'accepted', 'rejected', 'abstained', 'expired', 'superseded'
    ))
    OR
    (OLD.status = 'needs_review' AND NEW.status IN (
      'accepted', 'rejected', 'abstained', 'expired', 'superseded'
    ))
  ) THEN
    RAISE EXCEPTION 'Illegal Atomic Unit candidate state transition'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_fence_candidate_status_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS atomic_unit_candidate_reserve_key_v1 ON public.atomic_unit_candidate;
CREATE TRIGGER atomic_unit_candidate_reserve_key_v1
BEFORE INSERT ON public.atomic_unit_candidate
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_reserve_candidate_key_v1('candidate');

DROP TRIGGER IF EXISTS atomic_unit_candidate_fence_status_v1 ON public.atomic_unit_candidate;
CREATE TRIGGER atomic_unit_candidate_fence_status_v1
BEFORE INSERT OR UPDATE ON public.atomic_unit_candidate
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_fence_candidate_status_v1();

CREATE UNIQUE INDEX IF NOT EXISTS idx_atomic_unit_candidate_tenant_id_id_created
  ON public.atomic_unit_candidate (tenant_id, workspace_key, id, created_at);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_status_expiry
  ON public.atomic_unit_candidate (tenant_id, workspace_key, status, expires_at, id);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_origin
  ON public.atomic_unit_candidate (tenant_id, workspace_key, origin_run_id, origin_turn_id, created_at DESC)
  WHERE origin_run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_fingerprint
  ON public.atomic_unit_candidate (tenant_id, workspace_key, semantic_fingerprint, created_at DESC);

CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_source (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  candidate_id UUID NOT NULL,
  candidate_created_at TIMESTAMPTZ NOT NULL,
  source_object_ref_id UUID NOT NULL,
  source_version TEXT NOT NULL,
  source_hash BYTEA NOT NULL,
  source_role TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  policy_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  sensitivity TEXT NOT NULL,
  canonical_address_hash BYTEA NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, workspace_key, id, candidate_created_at),
  CONSTRAINT atomic_unit_candidate_source_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_candidate_source_candidate_fkey
    FOREIGN KEY (tenant_id, workspace_key, candidate_id, candidate_created_at)
    REFERENCES public.atomic_unit_candidate(tenant_id, workspace_key, id, created_at)
    ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_candidate_source_object_fkey
    FOREIGN KEY (tenant_id, source_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_candidate_source_role_check CHECK (
    source_role IN (
      'origin', 'derivation', 'context', 'canonical_snapshot',
      'prepared_observation', 'terminal_artifact'
    )
  ),
  CONSTRAINT atomic_unit_candidate_source_sensitivity_check CHECK (
    sensitivity IN ('public', 'internal', 'confidential', 'sensitive', 'restricted')
  ),
  CONSTRAINT atomic_unit_candidate_source_hashes_check CHECK (
    octet_length(source_hash) = 32 AND octet_length(canonical_address_hash) = 32
  ),
  CONSTRAINT atomic_unit_candidate_source_time_check CHECK (observed_at <= candidate_created_at),
  CONSTRAINT atomic_unit_candidate_source_policy_bounds_check CHECK (
    jsonb_typeof(policy_snapshot_json) = 'object'
    AND pg_column_size(policy_snapshot_json) <= 32768
  ),
  CONSTRAINT atomic_unit_candidate_source_identity_unique UNIQUE (
    tenant_id, workspace_key, candidate_id, candidate_created_at,
    canonical_address_hash, source_role
  )
) PARTITION BY RANGE (candidate_created_at);

CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_source_2026_07
  PARTITION OF public.atomic_unit_candidate_source
  FOR VALUES FROM ('2026-07-01 00:00:00+00') TO ('2026-08-01 00:00:00+00');
CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_source_2026_08
  PARTITION OF public.atomic_unit_candidate_source
  FOR VALUES FROM ('2026-08-01 00:00:00+00') TO ('2026-09-01 00:00:00+00');
CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_source_default
  PARTITION OF public.atomic_unit_candidate_source DEFAULT;

CREATE OR REPLACE FUNCTION public.atomic_unit_fence_candidate_child_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.atomic_unit_candidate AS candidate_record
    WHERE candidate_record.tenant_id = NEW.tenant_id
      AND candidate_record.workspace_key = NEW.workspace_key
      AND candidate_record.id = NEW.candidate_id
      AND candidate_record.created_at = NEW.candidate_created_at
      AND candidate_record.status = 'pending'
      AND candidate_record.sealed_at IS NULL
      AND candidate_record.intake_transaction_id = txid_current()
  ) THEN
    RAISE EXCEPTION 'Atomic Unit candidate children require the unsealed intake transaction'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_fence_candidate_child_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS atomic_unit_candidate_source_reserve_key_v1
  ON public.atomic_unit_candidate_source;
CREATE TRIGGER atomic_unit_candidate_source_reserve_key_v1
BEFORE INSERT ON public.atomic_unit_candidate_source
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_reserve_candidate_key_v1('candidate_source');

DROP TRIGGER IF EXISTS atomic_unit_candidate_source_seal_fence_v1
  ON public.atomic_unit_candidate_source;
CREATE TRIGGER atomic_unit_candidate_source_seal_fence_v1
BEFORE INSERT ON public.atomic_unit_candidate_source
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_fence_candidate_child_v1();

CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_source_candidate
  ON public.atomic_unit_candidate_source (
    tenant_id, workspace_key, candidate_id, candidate_created_at, created_at, id
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_source_object_version
  ON public.atomic_unit_candidate_source (
    tenant_id, workspace_key, source_object_ref_id, source_version, candidate_id
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_source_address
  ON public.atomic_unit_candidate_source (
    tenant_id, workspace_key, canonical_address_hash, candidate_id
  );

CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_evidence (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  candidate_id UUID NOT NULL,
  candidate_created_at TIMESTAMPTZ NOT NULL,
  evidence_object_ref_id UUID NOT NULL,
  source_version TEXT NOT NULL,
  source_hash BYTEA NOT NULL,
  locator_type TEXT NOT NULL,
  locator_json JSONB NULL,
  locator_ciphertext BYTEA NULL,
  locator_nonce BYTEA NULL,
  locator_tag BYTEA NULL,
  locator_key_version INTEGER NULL,
  evidence_role TEXT NOT NULL,
  visibility_scope TEXT NOT NULL,
  sensitivity TEXT NOT NULL,
  trust_tier TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  policy_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  canonical_address_hash BYTEA NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, workspace_key, id, candidate_created_at),
  CONSTRAINT atomic_unit_candidate_evidence_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_candidate_evidence_candidate_fkey
    FOREIGN KEY (tenant_id, workspace_key, candidate_id, candidate_created_at)
    REFERENCES public.atomic_unit_candidate(tenant_id, workspace_key, id, created_at)
    ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_candidate_evidence_object_fkey
    FOREIGN KEY (tenant_id, evidence_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_candidate_evidence_locator_type_check CHECK (
    locator_type IN (
      'whole_object', 'structured_field', 'text_span', 'document_page',
      'table_cell', 'event_record', 'tool_artifact'
    )
  ),
  CONSTRAINT atomic_unit_candidate_evidence_role_check CHECK (
    evidence_role IN (
      'supporting', 'contradicting', 'contextual',
      'independent_confirmation', 'visual_confirmation'
    )
  ),
  CONSTRAINT atomic_unit_candidate_evidence_sensitivity_check CHECK (
    sensitivity IN ('public', 'internal', 'confidential', 'sensitive', 'restricted')
  ),
  CONSTRAINT atomic_unit_candidate_evidence_hashes_check CHECK (
    octet_length(source_hash) = 32 AND octet_length(canonical_address_hash) = 32
  ),
  CONSTRAINT atomic_unit_candidate_evidence_time_check CHECK (observed_at <= candidate_created_at),
  CONSTRAINT atomic_unit_candidate_evidence_locator_shape_check CHECK (
    (locator_json IS NOT NULL AND jsonb_typeof(locator_json) = 'object'
      AND locator_ciphertext IS NULL AND locator_nonce IS NULL
      AND locator_tag IS NULL AND locator_key_version IS NULL)
    OR
    (locator_json IS NULL AND locator_ciphertext IS NOT NULL
      AND locator_nonce IS NOT NULL AND locator_tag IS NOT NULL
      AND locator_key_version IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_candidate_evidence_bounds_check CHECK (
    (locator_json IS NULL OR pg_column_size(locator_json) <= 32768)
    AND (locator_ciphertext IS NULL OR octet_length(locator_ciphertext) <= 32768)
    AND (locator_nonce IS NULL OR octet_length(locator_nonce) = 12)
    AND (locator_tag IS NULL OR octet_length(locator_tag) = 16)
    AND (locator_key_version IS NULL OR locator_key_version > 0)
    AND jsonb_typeof(policy_snapshot_json) = 'object'
    AND pg_column_size(policy_snapshot_json) <= 32768
  ),
  CONSTRAINT atomic_unit_candidate_evidence_sensitive_locator_check CHECK (
    sensitivity NOT IN ('sensitive', 'restricted')
    OR (locator_json IS NULL AND locator_ciphertext IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_candidate_evidence_identity_unique UNIQUE (
    tenant_id, workspace_key, candidate_id, candidate_created_at,
    canonical_address_hash, evidence_role
  )
) PARTITION BY RANGE (candidate_created_at);

CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_evidence_2026_07
  PARTITION OF public.atomic_unit_candidate_evidence
  FOR VALUES FROM ('2026-07-01 00:00:00+00') TO ('2026-08-01 00:00:00+00');
CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_evidence_2026_08
  PARTITION OF public.atomic_unit_candidate_evidence
  FOR VALUES FROM ('2026-08-01 00:00:00+00') TO ('2026-09-01 00:00:00+00');
CREATE TABLE IF NOT EXISTS public.atomic_unit_candidate_evidence_default
  PARTITION OF public.atomic_unit_candidate_evidence DEFAULT;

DROP TRIGGER IF EXISTS atomic_unit_candidate_evidence_reserve_key_v1
  ON public.atomic_unit_candidate_evidence;
CREATE TRIGGER atomic_unit_candidate_evidence_reserve_key_v1
BEFORE INSERT ON public.atomic_unit_candidate_evidence
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_reserve_candidate_key_v1('candidate_evidence');

DROP TRIGGER IF EXISTS atomic_unit_candidate_evidence_seal_fence_v1
  ON public.atomic_unit_candidate_evidence;
CREATE TRIGGER atomic_unit_candidate_evidence_seal_fence_v1
BEFORE INSERT ON public.atomic_unit_candidate_evidence
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_fence_candidate_child_v1();

CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_evidence_candidate
  ON public.atomic_unit_candidate_evidence (
    tenant_id, workspace_key, candidate_id, candidate_created_at, created_at, id
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_evidence_object_version
  ON public.atomic_unit_candidate_evidence (
    tenant_id, workspace_key, evidence_object_ref_id, source_version, candidate_id
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_candidate_evidence_address
  ON public.atomic_unit_candidate_evidence (
    tenant_id, workspace_key, canonical_address_hash, candidate_id
  );

CREATE OR REPLACE FUNCTION public.atomic_unit_seal_candidate_v1(
  target_tenant_id UUID,
  target_workspace_key UUID,
  target_candidate_id UUID,
  target_candidate_created_at TIMESTAMPTZ
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  candidate_record public.atomic_unit_candidate%ROWTYPE;
  actual_source_count INTEGER;
  actual_evidence_count INTEGER;
BEGIN
  IF public.app_current_tenant_id() IS DISTINCT FROM target_tenant_id THEN
    RAISE EXCEPTION 'Atomic Unit candidate seal tenant access denied'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO candidate_record
  FROM public.atomic_unit_candidate
  WHERE tenant_id = target_tenant_id
    AND workspace_key = target_workspace_key
    AND id = target_candidate_id
    AND created_at = target_candidate_created_at
  FOR UPDATE;

  IF NOT FOUND OR candidate_record.sealed_at IS NOT NULL
     OR candidate_record.status <> 'pending'
     OR candidate_record.intake_transaction_id <> txid_current() THEN
    RAISE EXCEPTION 'Atomic Unit candidate seal is outside its intake transaction'
      USING ERRCODE = '23514';
  END IF;

  SELECT count(*)::integer INTO actual_source_count
  FROM public.atomic_unit_candidate_source
  WHERE tenant_id = target_tenant_id
    AND workspace_key = target_workspace_key
    AND candidate_id = target_candidate_id
    AND candidate_created_at = target_candidate_created_at;

  SELECT count(*)::integer INTO actual_evidence_count
  FROM public.atomic_unit_candidate_evidence
  WHERE tenant_id = target_tenant_id
    AND workspace_key = target_workspace_key
    AND candidate_id = target_candidate_id
    AND candidate_created_at = target_candidate_created_at;

  IF actual_source_count <> candidate_record.expected_source_count
     OR actual_evidence_count <> candidate_record.expected_evidence_count THEN
    RAISE EXCEPTION 'Atomic Unit candidate children are incomplete'
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.atomic_unit_candidate
  SET sealed_at = transaction_timestamp()
  WHERE tenant_id = target_tenant_id
    AND workspace_key = target_workspace_key
    AND id = target_candidate_id
    AND created_at = target_candidate_created_at;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_seal_candidate_v1(UUID, UUID, UUID, TIMESTAMPTZ)
  FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.atomic_unit_require_complete_candidate_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.atomic_unit_candidate AS candidate_record
    WHERE candidate_record.tenant_id = NEW.tenant_id
      AND candidate_record.workspace_key = NEW.workspace_key
      AND candidate_record.id = NEW.id
      AND candidate_record.created_at = NEW.created_at
      AND candidate_record.sealed_at IS NOT NULL
      AND candidate_record.intake_transaction_id = txid_current()
      AND candidate_record.expected_source_count = (
        SELECT count(*) FROM public.atomic_unit_candidate_source AS source_record
        WHERE source_record.tenant_id = NEW.tenant_id
          AND source_record.workspace_key = NEW.workspace_key
          AND source_record.candidate_id = NEW.id
          AND source_record.candidate_created_at = NEW.created_at
      )
      AND candidate_record.expected_evidence_count = (
        SELECT count(*) FROM public.atomic_unit_candidate_evidence AS evidence_record
        WHERE evidence_record.tenant_id = NEW.tenant_id
          AND evidence_record.workspace_key = NEW.workspace_key
          AND evidence_record.candidate_id = NEW.id
          AND evidence_record.candidate_created_at = NEW.created_at
      )
  ) THEN
    RAISE EXCEPTION 'Atomic Unit candidate intake must commit sealed and complete'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_require_complete_candidate_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS atomic_unit_candidate_complete_at_commit_v1
  ON public.atomic_unit_candidate;
CREATE CONSTRAINT TRIGGER atomic_unit_candidate_complete_at_commit_v1
AFTER INSERT ON public.atomic_unit_candidate
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_require_complete_candidate_v1();

CREATE OR REPLACE FUNCTION public.atomic_unit_create_candidate_partition_v1(
  partition_month DATE
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  month_start TIMESTAMPTZ := date_trunc('month', partition_month)::timestamptz;
  month_end TIMESTAMPTZ := month_start + interval '1 month';
  suffix TEXT := to_char(month_start, 'YYYY_MM');
  relation_name TEXT;
  parent_name TEXT;
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);
  PERFORM set_config('statement_timeout', '30s', true);

  IF partition_month <> date_trunc('month', partition_month)::date THEN
    RAISE EXCEPTION 'Atomic Unit partition month must be the first day of a month'
      USING ERRCODE = '22023';
  END IF;

  FOREACH parent_name IN ARRAY ARRAY[
    'atomic_unit_candidate',
    'atomic_unit_candidate_source',
    'atomic_unit_candidate_evidence'
  ] LOOP
    relation_name := parent_name || '_' || suffix;
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
      relation_name, parent_name, month_start, month_end
    );
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, sara_app',
      relation_name
    );
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_create_candidate_partition_v1(DATE)
  FROM PUBLIC, sara_app;

CREATE TABLE IF NOT EXISTS public.atomic_unit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  schema_version INTEGER NOT NULL DEFAULT 1,
  subject_object_ref_id UUID NOT NULL,
  primary_scope_object_ref_id UUID NOT NULL,
  unit_type TEXT NOT NULL,
  label_key TEXT NOT NULL,
  label_schema_version INTEGER NOT NULL,
  value_type TEXT NOT NULL,
  value_json JSONB NULL,
  value_ciphertext BYTEA NULL,
  value_nonce BYTEA NULL,
  value_tag BYTEA NULL,
  value_key_version INTEGER NULL,
  value_object_ref_id UUID NULL,
  qualifier_schema_version INTEGER NOT NULL,
  qualifiers_json JSONB NULL,
  qualifiers_ciphertext BYTEA NULL,
  qualifiers_nonce BYTEA NULL,
  qualifiers_tag BYTEA NULL,
  qualifiers_key_version INTEGER NULL,
  assertion_group_id UUID NULL,
  condition_group_id UUID NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  valid_from TIMESTAMPTZ NULL,
  valid_until TIMESTAMPTZ NULL,
  semantic_fingerprint BYTEA NOT NULL,
  canonical_meaning_hash BYTEA NOT NULL,
  fingerprint_contract_version INTEGER NOT NULL,
  creation_origin_kind TEXT NOT NULL,
  creation_origin_ref UUID NOT NULL,
  creation_operation_id UUID NOT NULL,
  sensitivity TEXT NOT NULL,
  retention_class TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_tenant_workspace_id_unique UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT atomic_unit_tenant_workspace_fingerprint_created_unique
    UNIQUE (tenant_id, workspace_key, semantic_fingerprint, creation_operation_id),
  CONSTRAINT atomic_unit_creation_operation_unique
    UNIQUE (tenant_id, workspace_key, creation_operation_id),
  CONSTRAINT atomic_unit_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_subject_fkey
    FOREIGN KEY (tenant_id, subject_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_scope_fkey
    FOREIGN KEY (tenant_id, primary_scope_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_value_object_fkey
    FOREIGN KEY (tenant_id, value_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_schema_versions_check CHECK (
    schema_version > 0 AND label_schema_version > 0
    AND qualifier_schema_version > 0 AND fingerprint_contract_version > 0
  ),
  CONSTRAINT atomic_unit_unit_type_check CHECK (
    unit_type IN (
      'fact', 'observation', 'state', 'decision', 'commitment', 'preference',
      'requirement', 'constraint', 'metric', 'risk', 'blocker', 'opportunity',
      'relationship', 'hypothesis', 'open_question', 'recommendation',
      'next_action', 'correction', 'rejected_option'
    )
  ),
  CONSTRAINT atomic_unit_value_type_check CHECK (
    value_type IN (
      'string', 'number', 'boolean', 'date', 'datetime', 'enum',
      'object_ref', 'quantity', 'interval', 'structured'
    )
  ),
  CONSTRAINT atomic_unit_sensitivity_check CHECK (
    sensitivity IN ('public', 'internal', 'confidential', 'sensitive', 'restricted')
  ),
  CONSTRAINT atomic_unit_retention_check CHECK (
    retention_class IN (
      'thread_session', 'object_project', 'tenant_memory', 'audit_required'
    )
  ),
  CONSTRAINT atomic_unit_hash_check CHECK (
    octet_length(semantic_fingerprint) = 32
    AND octet_length(canonical_meaning_hash) = 32
  ),
  CONSTRAINT atomic_unit_label_bounds_check CHECK (
    char_length(label_key) BETWEEN 1 AND 200
    AND char_length(value_type) BETWEEN 1 AND 80
    AND char_length(creation_origin_kind) BETWEEN 1 AND 80
  ),
  CONSTRAINT atomic_unit_value_shape_check CHECK (
    (
      value_type = 'object_ref' AND value_object_ref_id IS NOT NULL
      AND value_json IS NULL AND value_ciphertext IS NULL AND value_nonce IS NULL
      AND value_tag IS NULL AND value_key_version IS NULL
    ) OR (
      value_type <> 'object_ref' AND value_object_ref_id IS NULL AND (
        (value_json IS NOT NULL AND value_ciphertext IS NULL AND value_nonce IS NULL
          AND value_tag IS NULL AND value_key_version IS NULL)
        OR
        (value_json IS NULL AND value_ciphertext IS NOT NULL AND value_nonce IS NOT NULL
          AND value_tag IS NOT NULL AND value_key_version IS NOT NULL)
      )
    )
  ),
  CONSTRAINT atomic_unit_value_bounds_check CHECK (
    (value_json IS NULL OR pg_column_size(value_json) <= 65536)
    AND (value_ciphertext IS NULL OR octet_length(value_ciphertext) <= 65536)
    AND (value_nonce IS NULL OR octet_length(value_nonce) = 12)
    AND (value_tag IS NULL OR octet_length(value_tag) = 16)
    AND (value_key_version IS NULL OR value_key_version > 0)
  ),
  CONSTRAINT atomic_unit_sensitive_value_check CHECK (
    sensitivity NOT IN ('sensitive', 'restricted')
    OR value_type = 'object_ref'
    OR (value_json IS NULL AND value_ciphertext IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_qualifier_shape_check CHECK (
    (qualifiers_json IS NOT NULL AND jsonb_typeof(qualifiers_json) = 'object'
      AND qualifiers_ciphertext IS NULL AND qualifiers_nonce IS NULL
      AND qualifiers_tag IS NULL AND qualifiers_key_version IS NULL)
    OR
    (qualifiers_json IS NULL AND qualifiers_ciphertext IS NOT NULL
      AND qualifiers_nonce IS NOT NULL AND qualifiers_tag IS NOT NULL
      AND qualifiers_key_version IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_qualifier_bounds_check CHECK (
    (qualifiers_json IS NULL OR pg_column_size(qualifiers_json) <= 32768)
    AND (qualifiers_ciphertext IS NULL OR octet_length(qualifiers_ciphertext) <= 32768)
    AND (qualifiers_nonce IS NULL OR octet_length(qualifiers_nonce) = 12)
    AND (qualifiers_tag IS NULL OR octet_length(qualifiers_tag) = 16)
    AND (qualifiers_key_version IS NULL OR qualifiers_key_version > 0)
  ),
  CONSTRAINT atomic_unit_sensitive_qualifier_check CHECK (
    sensitivity NOT IN ('sensitive', 'restricted')
    OR (qualifiers_json IS NULL AND qualifiers_ciphertext IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_valid_time_check CHECK (
    valid_until IS NULL OR valid_from IS NULL OR valid_until > valid_from
  )
);

CREATE INDEX IF NOT EXISTS idx_atomic_unit_fingerprint
  ON public.atomic_unit (tenant_id, workspace_key, semantic_fingerprint, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_subject_scope_label_created
  ON public.atomic_unit (
    tenant_id, workspace_key, subject_object_ref_id,
    primary_scope_object_ref_id, label_key, created_at DESC, id
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_value_object
  ON public.atomic_unit (tenant_id, workspace_key, value_object_ref_id, created_at DESC)
  WHERE value_object_ref_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_atomic_unit_validity
  ON public.atomic_unit (tenant_id, workspace_key, valid_from, valid_until, id);

CREATE TABLE IF NOT EXISTS public.atomic_unit_derivation_source (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  unit_id UUID NOT NULL,
  source_object_ref_id UUID NOT NULL,
  source_version TEXT NOT NULL,
  source_hash BYTEA NOT NULL,
  canonical_address_hash BYTEA NOT NULL,
  consumption_role TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  policy_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  sensitivity TEXT NOT NULL,
  origin_operation_id UUID NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_derivation_tenant_workspace_id_unique
    UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT atomic_unit_derivation_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_derivation_source_fkey
    FOREIGN KEY (tenant_id, source_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_derivation_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_derivation_hash_check CHECK (
    octet_length(source_hash) = 32 AND octet_length(canonical_address_hash) = 32
  ),
  CONSTRAINT atomic_unit_derivation_time_check CHECK (observed_at <= created_at),
  CONSTRAINT atomic_unit_derivation_role_check CHECK (
    consumption_role IN (
      'origin', 'derivation', 'context', 'canonical_snapshot',
      'prepared_observation', 'terminal_artifact'
    )
  ),
  CONSTRAINT atomic_unit_derivation_sensitivity_check CHECK (
    sensitivity IN ('public', 'internal', 'confidential', 'sensitive', 'restricted')
  ),
  CONSTRAINT atomic_unit_derivation_policy_bounds_check CHECK (
    jsonb_typeof(policy_snapshot_json) = 'object'
    AND pg_column_size(policy_snapshot_json) <= 32768
  ),
  CONSTRAINT atomic_unit_derivation_identity_unique UNIQUE (
    tenant_id, workspace_key, unit_id, canonical_address_hash,
    source_version, source_hash, consumption_role
  ),
  CONSTRAINT atomic_unit_derivation_operation_unique UNIQUE (
    tenant_id, workspace_key, unit_id, origin_operation_id,
    canonical_address_hash, consumption_role
  )
);

CREATE INDEX IF NOT EXISTS idx_atomic_unit_derivation_source_to_unit
  ON public.atomic_unit_derivation_source (
    tenant_id, workspace_key, source_object_ref_id, source_version, unit_id, id
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_derivation_unit_to_source
  ON public.atomic_unit_derivation_source (
    tenant_id, workspace_key, unit_id, created_at, id
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_derivation_address
  ON public.atomic_unit_derivation_source (
    tenant_id, workspace_key, canonical_address_hash, unit_id, id
  );

CREATE TABLE IF NOT EXISTS public.atomic_unit_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  unit_id UUID NOT NULL,
  evidence_object_ref_id UUID NOT NULL,
  source_version TEXT NOT NULL,
  source_hash BYTEA NOT NULL,
  locator_type TEXT NOT NULL,
  locator_json JSONB NULL,
  locator_ciphertext BYTEA NULL,
  locator_nonce BYTEA NULL,
  locator_tag BYTEA NULL,
  locator_key_version INTEGER NULL,
  evidence_role TEXT NOT NULL,
  visibility_scope TEXT NOT NULL,
  sensitivity TEXT NOT NULL,
  trust_tier TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL,
  policy_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  canonical_address_hash BYTEA NOT NULL,
  origin_operation_id UUID NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_evidence_tenant_workspace_id_unique
    UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT atomic_unit_evidence_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_evidence_object_fkey
    FOREIGN KEY (tenant_id, evidence_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_evidence_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_evidence_locator_type_check CHECK (
    locator_type IN (
      'whole_object', 'structured_field', 'text_span', 'document_page',
      'table_cell', 'event_record', 'tool_artifact'
    )
  ),
  CONSTRAINT atomic_unit_evidence_role_check CHECK (
    evidence_role IN (
      'supporting', 'contradicting', 'contextual',
      'independent_confirmation', 'visual_confirmation'
    )
  ),
  CONSTRAINT atomic_unit_evidence_sensitivity_check CHECK (
    sensitivity IN ('public', 'internal', 'confidential', 'sensitive', 'restricted')
  ),
  CONSTRAINT atomic_unit_evidence_hashes_check CHECK (
    octet_length(source_hash) = 32 AND octet_length(canonical_address_hash) = 32
  ),
  CONSTRAINT atomic_unit_evidence_locator_shape_check CHECK (
    (locator_json IS NOT NULL AND jsonb_typeof(locator_json) = 'object'
      AND locator_ciphertext IS NULL AND locator_nonce IS NULL
      AND locator_tag IS NULL AND locator_key_version IS NULL)
    OR
    (locator_json IS NULL AND locator_ciphertext IS NOT NULL
      AND locator_nonce IS NOT NULL AND locator_tag IS NOT NULL
      AND locator_key_version IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_evidence_locator_bounds_check CHECK (
    (locator_json IS NULL OR pg_column_size(locator_json) <= 32768)
    AND (locator_ciphertext IS NULL OR octet_length(locator_ciphertext) <= 32768)
    AND (locator_nonce IS NULL OR octet_length(locator_nonce) = 12)
    AND (locator_tag IS NULL OR octet_length(locator_tag) = 16)
    AND (locator_key_version IS NULL OR locator_key_version > 0)
  ),
  CONSTRAINT atomic_unit_evidence_policy_bounds_check CHECK (
    jsonb_typeof(policy_snapshot_json) = 'object'
    AND pg_column_size(policy_snapshot_json) <= 32768
  ),
  CONSTRAINT atomic_unit_evidence_sensitive_locator_check CHECK (
    sensitivity NOT IN ('sensitive', 'restricted')
    OR (locator_json IS NULL AND locator_ciphertext IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_evidence_identity_unique UNIQUE (
    tenant_id, workspace_key, unit_id, canonical_address_hash,
    evidence_role, source_version, source_hash
  ),
  CONSTRAINT atomic_unit_evidence_operation_unique UNIQUE (
    tenant_id, workspace_key, unit_id, origin_operation_id,
    canonical_address_hash, evidence_role
  )
);

CREATE INDEX IF NOT EXISTS idx_atomic_unit_evidence_unit_created
  ON public.atomic_unit_evidence (tenant_id, workspace_key, unit_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_atomic_unit_evidence_source_to_unit
  ON public.atomic_unit_evidence (
    tenant_id, workspace_key, evidence_object_ref_id, source_version, unit_id, id
  );

CREATE TABLE IF NOT EXISTS public.atomic_unit_assessment (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  unit_id UUID NOT NULL,
  support_state TEXT NOT NULL,
  confirmation_state TEXT NOT NULL,
  resolved_authority_class TEXT NOT NULL,
  confidence_kind TEXT NOT NULL,
  calibrated_score NUMERIC(8, 7) NULL,
  limitations_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_set_hash BYTEA NOT NULL,
  evidence_set_hash BYTEA NOT NULL,
  authority_policy_version TEXT NOT NULL,
  label_policy_version TEXT NOT NULL,
  assessor_kind TEXT NOT NULL,
  assessor_version TEXT NOT NULL,
  assessment_operation_id UUID NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_assessment_tenant_workspace_id_unique
    UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT atomic_unit_assessment_unit_id_unique
    UNIQUE (tenant_id, workspace_key, unit_id, id),
  CONSTRAINT atomic_unit_assessment_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_assessment_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_assessment_support_check CHECK (
    support_state IN (
      'supported', 'partially_supported', 'unknown', 'contradicted', 'not_supported'
    )
  ),
  CONSTRAINT atomic_unit_assessment_confirmation_check CHECK (
    confirmation_state IN (
      'unreviewed', 'system_confirmed', 'user_confirmed', 'user_rejected',
      'review_required'
    )
  ),
  CONSTRAINT atomic_unit_assessment_authority_class_check CHECK (
    resolved_authority_class IN (
      'canonical_source', 'coreengine_result', 'user_explicit', 'user_confirmed',
      'provider_structured', 'tenant_internal_structured', 'source_explicit',
      'corroborated_observation', 'model_inferred', 'heuristic_signal',
      'legacy_compatibility'
    )
  ),
  CONSTRAINT atomic_unit_assessment_confidence_check CHECK (
    confidence_kind IN (
      'deterministic', 'calibrated_probability', 'model_self_assessment',
      'ranking_only', 'heuristic'
    )
  ),
  CONSTRAINT atomic_unit_assessment_score_check CHECK (
    (confidence_kind = 'calibrated_probability'
      AND calibrated_score IS NOT NULL
      AND calibrated_score BETWEEN 0 AND 1)
    OR
    (confidence_kind <> 'calibrated_probability' AND calibrated_score IS NULL)
  ),
  CONSTRAINT atomic_unit_assessment_hashes_check CHECK (
    octet_length(source_set_hash) = 32 AND octet_length(evidence_set_hash) = 32
  ),
  CONSTRAINT atomic_unit_assessment_limitations_check CHECK (
    jsonb_typeof(limitations_json) = 'object'
    AND pg_column_size(limitations_json) <= 32768
  ),
  CONSTRAINT atomic_unit_assessment_operation_unique UNIQUE (
    tenant_id, workspace_key, assessment_operation_id
  ),
  CONSTRAINT atomic_unit_assessment_identity_unique UNIQUE (
    tenant_id, workspace_key, unit_id, evidence_set_hash, source_set_hash,
    authority_policy_version, label_policy_version, assessor_kind,
    assessor_version, assessment_operation_id
  )
);

CREATE INDEX IF NOT EXISTS idx_atomic_unit_assessment_unit_created
  ON public.atomic_unit_assessment (
    tenant_id, workspace_key, unit_id, created_at DESC, id
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_assessment_sets
  ON public.atomic_unit_assessment (
    tenant_id, workspace_key, evidence_set_hash, source_set_hash, unit_id
  );

CREATE TABLE IF NOT EXISTS public.atomic_unit_transition (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  unit_id UUID NOT NULL,
  unit_sequence BIGINT NOT NULL,
  previous_state TEXT NULL,
  next_state TEXT NOT NULL,
  transition_type TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_object_ref_id UUID NULL,
  superseding_unit_id UUID NULL,
  contradiction_group_id UUID NULL,
  affected_head_key BYTEA NULL,
  prior_head_unit_id UUID NULL,
  new_head_unit_id UUID NULL,
  prior_head_assessment_id UUID NULL,
  new_head_assessment_id UUID NULL,
  prior_head_contradiction_group_id UUID NULL,
  new_head_contradiction_group_id UUID NULL,
  prior_head_exposure_state TEXT NULL,
  new_head_exposure_state TEXT NULL,
  expected_head_version BIGINT NULL,
  resulting_head_version BIGINT NULL,
  origin_run_id UUID NULL,
  origin_turn_id UUID NULL,
  transition_operation_id UUID NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  transaction_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  effective_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_transition_tenant_workspace_id_unique
    UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT atomic_unit_transition_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_transition_actor_fkey
    FOREIGN KEY (tenant_id, actor_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_transition_superseding_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, superseding_unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_transition_prior_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, prior_head_unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_transition_new_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, new_head_unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_transition_prior_assessment_fkey
    FOREIGN KEY (tenant_id, workspace_key, prior_head_unit_id, prior_head_assessment_id)
    REFERENCES public.atomic_unit_assessment(tenant_id, workspace_key, unit_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_transition_new_assessment_fkey
    FOREIGN KEY (tenant_id, workspace_key, new_head_unit_id, new_head_assessment_id)
    REFERENCES public.atomic_unit_assessment(tenant_id, workspace_key, unit_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_transition_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_transition_states_check CHECK (
    (previous_state IS NULL OR previous_state IN (
      'inactive', 'active', 'contradicted', 'superseded',
      'invalidated', 'expired', 'archived'
    ))
    AND next_state IN (
      'inactive', 'active', 'contradicted', 'superseded',
      'invalidated', 'expired', 'archived'
    )
  ),
  CONSTRAINT atomic_unit_transition_legal_state_check CHECK (
    (previous_state IS NULL AND next_state = 'inactive')
    OR (previous_state = 'inactive' AND next_state IN ('active', 'contradicted', 'invalidated'))
    OR (previous_state = 'active' AND next_state IN (
      'contradicted', 'superseded', 'invalidated', 'expired', 'archived'
    ))
    OR (previous_state = 'contradicted' AND next_state IN (
      'active', 'superseded', 'invalidated', 'expired', 'archived'
    ))
    OR (previous_state IN ('superseded', 'invalidated', 'expired') AND next_state = 'archived')
    OR (previous_state = next_state AND transition_type IN (
      'reassessed', 'evidence_changed', 'head_reaffirmed'
    ))
  ),
  CONSTRAINT atomic_unit_transition_sequence_check CHECK (unit_sequence > 0),
  CONSTRAINT atomic_unit_transition_head_hash_check CHECK (
    affected_head_key IS NULL OR octet_length(affected_head_key) = 32
  ),
  CONSTRAINT atomic_unit_transition_head_snapshot_check CHECK (
    (
      affected_head_key IS NULL
      AND expected_head_version IS NULL AND resulting_head_version IS NULL
      AND prior_head_unit_id IS NULL AND new_head_unit_id IS NULL
      AND prior_head_assessment_id IS NULL AND new_head_assessment_id IS NULL
      AND prior_head_contradiction_group_id IS NULL
      AND new_head_contradiction_group_id IS NULL
      AND prior_head_exposure_state IS NULL AND new_head_exposure_state IS NULL
    ) OR (
      affected_head_key IS NOT NULL
      AND expected_head_version IS NOT NULL AND expected_head_version >= 0
      AND resulting_head_version = expected_head_version + 1
      AND (prior_head_unit_id IS NULL) = (prior_head_assessment_id IS NULL)
      AND (new_head_unit_id IS NULL) = (new_head_assessment_id IS NULL)
      AND (
        (expected_head_version = 0
          AND prior_head_unit_id IS NULL
          AND prior_head_assessment_id IS NULL
          AND prior_head_contradiction_group_id IS NULL
          AND prior_head_exposure_state IS NULL)
        OR
        (expected_head_version > 0 AND prior_head_exposure_state IS NOT NULL)
      )
      AND new_head_exposure_state IN ('active', 'contested', 'inactive', 'hidden')
      AND (
        (new_head_exposure_state = 'active'
          AND new_head_unit_id IS NOT NULL
          AND new_head_assessment_id IS NOT NULL
          AND new_head_contradiction_group_id IS NULL)
        OR
        (new_head_exposure_state = 'contested'
          AND new_head_unit_id IS NULL
          AND new_head_assessment_id IS NULL
          AND new_head_contradiction_group_id IS NOT NULL)
        OR
        (new_head_exposure_state IN ('inactive', 'hidden')
          AND new_head_unit_id IS NULL
          AND new_head_assessment_id IS NULL)
      )
    )
  ),
  CONSTRAINT atomic_unit_transition_unit_sequence_unique UNIQUE (
    tenant_id, workspace_key, unit_id, unit_sequence
  ),
  CONSTRAINT atomic_unit_transition_operation_unique UNIQUE (
    tenant_id, workspace_key, unit_id, transition_type, transition_operation_id
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_atomic_unit_transition_head_version_unique
  ON public.atomic_unit_transition (
    tenant_id, workspace_key, affected_head_key, resulting_head_version
  )
  WHERE affected_head_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_atomic_unit_transition_unit_time
  ON public.atomic_unit_transition (
    tenant_id, workspace_key, unit_id, transaction_at, id
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_transition_contradiction
  ON public.atomic_unit_transition (
    tenant_id, workspace_key, contradiction_group_id, transaction_at, id
  ) WHERE contradiction_group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_atomic_unit_transition_superseding
  ON public.atomic_unit_transition (
    tenant_id, workspace_key, superseding_unit_id, transaction_at, id
  ) WHERE superseding_unit_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.atomic_unit_materialization_operation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  candidate_id UUID NOT NULL,
  candidate_created_at TIMESTAMPTZ NOT NULL,
  reconciliation_policy_version TEXT NOT NULL,
  target_head_key BYTEA NOT NULL,
  outcome TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  unit_id UUID NULL,
  assessment_id UUID NULL,
  operation_id UUID NOT NULL,
  outcome_hash BYTEA NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_materialization_tenant_workspace_id_unique
    UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT atomic_unit_materialization_candidate_fkey
    FOREIGN KEY (tenant_id, workspace_key, candidate_id, candidate_created_at)
    REFERENCES public.atomic_unit_candidate(tenant_id, workspace_key, id, created_at)
    ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_materialization_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_materialization_assessment_fkey
    FOREIGN KEY (tenant_id, workspace_key, unit_id, assessment_id)
    REFERENCES public.atomic_unit_assessment(tenant_id, workspace_key, unit_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_materialization_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_materialization_outcome_check CHECK (
    outcome IN (
      'activated', 'duplicate_merged', 'rejected', 'abstained',
      'needs_review', 'contested', 'historical_only', 'no_head'
    )
  ),
  CONSTRAINT atomic_unit_materialization_reason_code_check CHECK (
    char_length(reason_code) BETWEEN 1 AND 160
  ),
  CONSTRAINT atomic_unit_materialization_pointer_check CHECK (
    (unit_id IS NULL AND assessment_id IS NULL)
    OR (unit_id IS NOT NULL AND assessment_id IS NOT NULL)
  ),
  CONSTRAINT atomic_unit_materialization_hash_check CHECK (
    octet_length(target_head_key) = 32 AND octet_length(outcome_hash) = 32
  ),
  CONSTRAINT atomic_unit_materialization_identity_unique UNIQUE (
    tenant_id, workspace_key, candidate_id, candidate_created_at,
    reconciliation_policy_version, target_head_key
  ),
  CONSTRAINT atomic_unit_materialization_operation_unique UNIQUE (
    tenant_id, workspace_key, operation_id
  )
);

CREATE INDEX IF NOT EXISTS idx_atomic_unit_materialization_candidate
  ON public.atomic_unit_materialization_operation (
    tenant_id, workspace_key, candidate_id, candidate_created_at, created_at
  );

CREATE TABLE IF NOT EXISTS public.atomic_unit_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  operation_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  changed_head_keys BYTEA[] NOT NULL DEFAULT ARRAY[]::bytea[],
  source_object_ref_ids UUID[] NOT NULL DEFAULT ARRAY[]::uuid[],
  projection_dependency_keys BYTEA[] NOT NULL DEFAULT ARRAY[]::bytea[],
  event_hash BYTEA NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_outbox_tenant_workspace_id_unique
    UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT atomic_unit_outbox_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_outbox_event_type_check CHECK (
    event_type IN ('heads_changed', 'source_invalidated', 'candidate_decided')
  ),
  CONSTRAINT atomic_unit_outbox_bounds_check CHECK (
    cardinality(changed_head_keys) BETWEEN 0 AND 32
    AND cardinality(source_object_ref_ids) BETWEEN 0 AND 4096
    AND cardinality(projection_dependency_keys) BETWEEN 0 AND 4096
    AND octet_length(event_hash) = 32
  ),
  CONSTRAINT atomic_unit_outbox_operation_unique UNIQUE (
    tenant_id, workspace_key, operation_id, event_type
  )
);

CREATE INDEX IF NOT EXISTS idx_atomic_unit_outbox_created
  ON public.atomic_unit_outbox (tenant_id, workspace_key, created_at, id);

CREATE TABLE IF NOT EXISTS public.atomic_unit_head (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  workspace_key UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  subject_object_ref_id UUID NOT NULL,
  primary_scope_object_ref_id UUID NOT NULL,
  label_key TEXT NOT NULL,
  label_semantic_major_version INTEGER NOT NULL,
  cardinality_key TEXT NOT NULL,
  head_key_hash BYTEA NOT NULL,
  current_unit_id UUID NULL,
  current_assessment_id UUID NULL,
  contradiction_group_id UUID NULL,
  exposure_state TEXT NOT NULL,
  head_version BIGINT NOT NULL,
  winning_operation_id UUID NOT NULL,
  owning_run_id UUID NULL,
  owning_terminal_sequence BIGINT NULL,
  owning_epoch BIGINT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT atomic_unit_head_tenant_workspace_id_unique
    UNIQUE (tenant_id, workspace_key, id),
  CONSTRAINT atomic_unit_head_full_key_unique UNIQUE (
    tenant_id, workspace_key, subject_object_ref_id,
    primary_scope_object_ref_id, label_key,
    label_semantic_major_version, cardinality_key
  ),
  CONSTRAINT atomic_unit_head_key_hash_unique
    UNIQUE (tenant_id, workspace_key, head_key_hash),
  CONSTRAINT atomic_unit_head_subject_fkey
    FOREIGN KEY (tenant_id, subject_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_head_scope_fkey
    FOREIGN KEY (tenant_id, primary_scope_object_ref_id)
    REFERENCES public.object_ref(tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_head_current_unit_fkey
    FOREIGN KEY (tenant_id, workspace_key, current_unit_id)
    REFERENCES public.atomic_unit(tenant_id, workspace_key, id) ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_head_current_assessment_fkey
    FOREIGN KEY (tenant_id, workspace_key, current_unit_id, current_assessment_id)
    REFERENCES public.atomic_unit_assessment(tenant_id, workspace_key, unit_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT atomic_unit_head_workspace_check CHECK (
    workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  ),
  CONSTRAINT atomic_unit_head_versions_check CHECK (
    label_semantic_major_version > 0 AND head_version > 0
    AND (owning_terminal_sequence IS NULL OR owning_terminal_sequence >= 0)
    AND (owning_epoch IS NULL OR owning_epoch >= 0)
  ),
  CONSTRAINT atomic_unit_head_key_bounds_check CHECK (
    char_length(label_key) BETWEEN 1 AND 200
    AND char_length(cardinality_key) BETWEEN 1 AND 512
    AND octet_length(head_key_hash) = 32
  ),
  CONSTRAINT atomic_unit_head_state_check CHECK (
    exposure_state IN ('active', 'contested', 'inactive', 'hidden')
  ),
  CONSTRAINT atomic_unit_head_pointer_shape_check CHECK (
    (exposure_state = 'active' AND current_unit_id IS NOT NULL
      AND current_assessment_id IS NOT NULL AND contradiction_group_id IS NULL)
    OR
    (exposure_state = 'contested' AND current_unit_id IS NULL
      AND current_assessment_id IS NULL AND contradiction_group_id IS NOT NULL)
    OR
    (exposure_state IN ('inactive', 'hidden') AND current_unit_id IS NULL
      AND current_assessment_id IS NULL)
  )
);

CREATE OR REPLACE FUNCTION public.atomic_unit_fence_head_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  expected_version BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    expected_version := 0;
    IF NEW.head_version <> 1 THEN
      RAISE EXCEPTION 'Atomic Unit head insert must start at version one'
        USING ERRCODE = '40001';
    END IF;
  ELSE
    expected_version := OLD.head_version;
    IF (to_jsonb(NEW) - ARRAY[
          'current_unit_id', 'current_assessment_id', 'contradiction_group_id',
          'exposure_state', 'head_version', 'winning_operation_id', 'owning_run_id',
          'owning_terminal_sequence', 'owning_epoch', 'updated_at'
        ]) IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY[
          'current_unit_id', 'current_assessment_id', 'contradiction_group_id',
          'exposure_state', 'head_version', 'winning_operation_id', 'owning_run_id',
          'owning_terminal_sequence', 'owning_epoch', 'updated_at'
        ]) THEN
      RAISE EXCEPTION 'Atomic Unit head key is immutable'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.head_version <> OLD.head_version + 1 THEN
      RAISE EXCEPTION 'Atomic Unit head version fence mismatch'
        USING ERRCODE = '40001';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.atomic_unit_transition AS transition_record
    WHERE transition_record.tenant_id = NEW.tenant_id
      AND transition_record.workspace_key = NEW.workspace_key
      AND transition_record.transition_operation_id = NEW.winning_operation_id
      AND transition_record.affected_head_key = NEW.head_key_hash
      AND transition_record.expected_head_version = expected_version
      AND transition_record.resulting_head_version = NEW.head_version
      AND transition_record.new_head_unit_id IS NOT DISTINCT FROM NEW.current_unit_id
      AND transition_record.new_head_assessment_id IS NOT DISTINCT FROM NEW.current_assessment_id
      AND transition_record.new_head_contradiction_group_id
        IS NOT DISTINCT FROM NEW.contradiction_group_id
      AND transition_record.new_head_exposure_state = NEW.exposure_state
      AND transition_record.prior_head_unit_id IS NOT DISTINCT FROM
        CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.current_unit_id END
      AND transition_record.prior_head_assessment_id IS NOT DISTINCT FROM
        CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.current_assessment_id END
      AND transition_record.prior_head_contradiction_group_id IS NOT DISTINCT FROM
        CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.contradiction_group_id END
      AND transition_record.prior_head_exposure_state IS NOT DISTINCT FROM
        CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.exposure_state END
      AND (
        (NEW.exposure_state = 'active' AND transition_record.next_state = 'active')
        OR (NEW.exposure_state = 'contested' AND transition_record.next_state = 'contradicted')
        OR (NEW.exposure_state = 'inactive' AND transition_record.next_state = 'inactive')
        OR (NEW.exposure_state = 'hidden'
          AND transition_record.next_state IN ('invalidated', 'expired', 'archived'))
      )
  ) THEN
    RAISE EXCEPTION 'Atomic Unit head mutation lacks its immutable transition fence'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_fence_head_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS atomic_unit_head_fence_v1 ON public.atomic_unit_head;
CREATE TRIGGER atomic_unit_head_fence_v1
BEFORE INSERT OR UPDATE ON public.atomic_unit_head
FOR EACH ROW EXECUTE FUNCTION public.atomic_unit_fence_head_v1();

CREATE INDEX IF NOT EXISTS idx_atomic_unit_head_subject_scope_current
  ON public.atomic_unit_head (
    tenant_id, workspace_key, subject_object_ref_id,
    primary_scope_object_ref_id, exposure_state, label_key, cardinality_key
  );
CREATE INDEX IF NOT EXISTS idx_atomic_unit_head_current_unit
  ON public.atomic_unit_head (tenant_id, workspace_key, current_unit_id)
  WHERE current_unit_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_atomic_unit_head_updated
  ON public.atomic_unit_head (tenant_id, workspace_key, updated_at DESC, id);

CREATE OR REPLACE FUNCTION public.atomic_unit_candidate_visible_v1(
  target_tenant_id UUID,
  target_workspace_key UUID,
  target_candidate_id UUID,
  target_candidate_created_at TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.atomic_unit_candidate AS candidate_record
    WHERE candidate_record.tenant_id = target_tenant_id
      AND candidate_record.workspace_key = target_workspace_key
      AND candidate_record.id = target_candidate_id
      AND candidate_record.created_at = target_candidate_created_at
      AND candidate_record.sealed_at IS NOT NULL
      AND public.app_current_tenant_id() = candidate_record.tenant_id
      AND public.atomic_unit_object_ref_visible_v1(
        candidate_record.tenant_id, candidate_record.subject_object_ref_id
      )
      AND public.atomic_unit_object_ref_visible_v1(
        candidate_record.tenant_id, candidate_record.primary_scope_object_ref_id
      )
      AND (
        candidate_record.value_object_ref_id IS NULL
        OR public.atomic_unit_object_ref_visible_v1(
          candidate_record.tenant_id, candidate_record.value_object_ref_id
        )
      )
      AND (
        candidate_record.terminal_artifact_object_ref_id IS NULL
        OR public.atomic_unit_object_ref_visible_v1(
          candidate_record.tenant_id, candidate_record.terminal_artifact_object_ref_id
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.atomic_unit_candidate_source AS source_record
        WHERE source_record.tenant_id = candidate_record.tenant_id
          AND source_record.workspace_key = candidate_record.workspace_key
          AND source_record.candidate_id = candidate_record.id
          AND source_record.candidate_created_at = candidate_record.created_at
          AND NOT public.atomic_unit_object_ref_visible_v1(
            source_record.tenant_id, source_record.source_object_ref_id
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.atomic_unit_candidate_evidence AS evidence_record
        WHERE evidence_record.tenant_id = candidate_record.tenant_id
          AND evidence_record.workspace_key = candidate_record.workspace_key
          AND evidence_record.candidate_id = candidate_record.id
          AND evidence_record.candidate_created_at = candidate_record.created_at
          AND NOT public.atomic_unit_object_ref_visible_v1(
            evidence_record.tenant_id, evidence_record.evidence_object_ref_id
          )
      )
  )
$$;

CREATE OR REPLACE FUNCTION public.atomic_unit_visible_v1(
  target_tenant_id UUID,
  target_workspace_key UUID,
  target_unit_id UUID
)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.atomic_unit AS unit_record
    WHERE unit_record.tenant_id = target_tenant_id
      AND unit_record.workspace_key = target_workspace_key
      AND unit_record.id = target_unit_id
      AND public.app_current_tenant_id() = unit_record.tenant_id
      AND public.atomic_unit_object_ref_visible_v1(
        unit_record.tenant_id, unit_record.subject_object_ref_id
      )
      AND public.atomic_unit_object_ref_visible_v1(
        unit_record.tenant_id, unit_record.primary_scope_object_ref_id
      )
      AND (
        unit_record.value_object_ref_id IS NULL
        OR public.atomic_unit_object_ref_visible_v1(
          unit_record.tenant_id, unit_record.value_object_ref_id
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.atomic_unit_derivation_source AS source_record
        WHERE source_record.tenant_id = unit_record.tenant_id
          AND source_record.workspace_key = unit_record.workspace_key
          AND source_record.unit_id = unit_record.id
          AND NOT public.atomic_unit_object_ref_visible_v1(
            source_record.tenant_id, source_record.source_object_ref_id
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.atomic_unit_evidence AS evidence_record
        WHERE evidence_record.tenant_id = unit_record.tenant_id
          AND evidence_record.workspace_key = unit_record.workspace_key
          AND evidence_record.unit_id = unit_record.id
          AND NOT public.atomic_unit_object_ref_visible_v1(
            evidence_record.tenant_id, evidence_record.evidence_object_ref_id
          )
      )
  )
$$;

REVOKE ALL ON FUNCTION public.atomic_unit_candidate_visible_v1(UUID, UUID, UUID, TIMESTAMPTZ)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION public.atomic_unit_visible_v1(UUID, UUID, UUID)
  FROM PUBLIC;

ALTER TABLE public.atomic_unit_tenant_fingerprint_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_tenant_fingerprint_key FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_key_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_key_registry FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_2026_07 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_2026_07 FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_2026_08 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_2026_08 FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_default ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_default FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_source ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_source FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_source_2026_07 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_source_2026_07 FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_source_2026_08 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_source_2026_08 FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_source_default ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_source_default FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_evidence_2026_07 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_evidence_2026_07 FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_evidence_2026_08 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_evidence_2026_08 FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_evidence_default ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_candidate_evidence_default FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_derivation_source ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_derivation_source FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_assessment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_assessment FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_transition ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_transition FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_materialization_operation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_materialization_operation FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_outbox FORCE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_head ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.atomic_unit_head FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.atomic_unit_tenant_fingerprint_key
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_key_registry
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_2026_07
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_2026_08
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_default
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_source
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_source_2026_07
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_source_2026_08
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_source_default
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_evidence
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_evidence_2026_07
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_evidence_2026_08
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_evidence_default
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_derivation_source
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_evidence
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_assessment
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_transition
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_materialization_operation
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_outbox
  FROM PUBLIC, anon, authenticated, sara_app;
REVOKE ALL ON TABLE public.atomic_unit_head
  FROM PUBLIC, anon, authenticated, sara_app;

GRANT EXECUTE ON FUNCTION public.atomic_unit_get_encrypted_fingerprint_key_v1(UUID)
  TO sara_app;
GRANT EXECUTE ON FUNCTION public.atomic_unit_put_fingerprint_key_if_absent_v1(
  UUID, BYTEA, BYTEA, BYTEA, TEXT, INTEGER
) TO sara_app;
GRANT EXECUTE ON FUNCTION public.atomic_unit_compare_and_swap_fingerprint_key_v1(
  UUID, BYTEA, BYTEA, BYTEA, TEXT, INTEGER, BYTEA, BYTEA, BYTEA, TEXT
) TO sara_app;
GRANT EXECUTE ON FUNCTION public.atomic_unit_object_ref_visible_v1(UUID, UUID)
  TO sara_app;
GRANT EXECUTE ON FUNCTION public.atomic_unit_resolve_object_ref_v1(UUID, UUID)
  TO sara_app;
GRANT EXECUTE ON FUNCTION public.atomic_unit_candidate_visible_v1(UUID, UUID, UUID, TIMESTAMPTZ)
  TO sara_app;
GRANT EXECUTE ON FUNCTION public.atomic_unit_visible_v1(UUID, UUID, UUID)
  TO sara_app;
GRANT EXECUTE ON FUNCTION public.atomic_unit_seal_candidate_v1(UUID, UUID, UUID, TIMESTAMPTZ)
  TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_candidate TO sara_app;
GRANT UPDATE (
  status, status_version, decided_at, decision_reason, decision_operation_id
) ON public.atomic_unit_candidate TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_candidate_source TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_candidate_evidence TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_derivation_source TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_evidence TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_assessment TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_transition TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_materialization_operation TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_outbox TO sara_app;
GRANT SELECT, INSERT ON public.atomic_unit_head TO sara_app;
GRANT UPDATE (
  current_unit_id, current_assessment_id, contradiction_group_id,
  exposure_state, head_version, winning_operation_id, owning_run_id,
  owning_terminal_sequence, owning_epoch, updated_at
) ON public.atomic_unit_head TO sara_app;

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_candidate;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_candidate
  FOR SELECT TO sara_app USING (
    public.atomic_unit_candidate_visible_v1(tenant_id, workspace_key, id, created_at)
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_candidate;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_candidate
  FOR INSERT TO sara_app WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
    AND sealed_at IS NULL AND intake_transaction_id = txid_current()
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, subject_object_ref_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, primary_scope_object_ref_id)
    AND (value_object_ref_id IS NULL
      OR public.atomic_unit_object_ref_visible_v1(tenant_id, value_object_ref_id))
    AND (terminal_artifact_object_ref_id IS NULL
      OR public.atomic_unit_object_ref_visible_v1(tenant_id, terminal_artifact_object_ref_id))
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_update ON public.atomic_unit_candidate;
CREATE POLICY sara_app_atomic_unit_update ON public.atomic_unit_candidate
  FOR UPDATE TO sara_app
  USING (
    public.atomic_unit_candidate_visible_v1(tenant_id, workspace_key, id, created_at)
    OR (public.app_current_tenant_id() = tenant_id
      AND sealed_at IS NULL AND intake_transaction_id = txid_current())
  )
  WITH CHECK (
    public.atomic_unit_candidate_visible_v1(tenant_id, workspace_key, id, created_at)
    OR (public.app_current_tenant_id() = tenant_id
      AND sealed_at IS NULL AND intake_transaction_id = txid_current())
    OR (public.app_current_tenant_id() = tenant_id
      AND sealed_at = transaction_timestamp()
      AND intake_transaction_id = txid_current()
      AND public.atomic_unit_object_ref_visible_v1(tenant_id, subject_object_ref_id)
      AND public.atomic_unit_object_ref_visible_v1(tenant_id, primary_scope_object_ref_id))
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_candidate_source;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_candidate_source
  FOR SELECT TO sara_app USING (
    public.atomic_unit_candidate_visible_v1(
      tenant_id, workspace_key, candidate_id, candidate_created_at
    )
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, source_object_ref_id)
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_candidate_source;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_candidate_source
  FOR INSERT TO sara_app WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, source_object_ref_id)
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_candidate_evidence;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_candidate_evidence
  FOR SELECT TO sara_app USING (
    public.atomic_unit_candidate_visible_v1(
      tenant_id, workspace_key, candidate_id, candidate_created_at
    )
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, evidence_object_ref_id)
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_candidate_evidence;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_candidate_evidence
  FOR INSERT TO sara_app WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, evidence_object_ref_id)
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit
  FOR SELECT TO sara_app USING (
    public.atomic_unit_visible_v1(tenant_id, workspace_key, id)
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit
  FOR INSERT TO sara_app WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, subject_object_ref_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, primary_scope_object_ref_id)
    AND (value_object_ref_id IS NULL
      OR public.atomic_unit_object_ref_visible_v1(tenant_id, value_object_ref_id))
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_derivation_source;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_derivation_source
  FOR SELECT TO sara_app USING (
    public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, source_object_ref_id)
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_derivation_source;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_derivation_source
  FOR INSERT TO sara_app WITH CHECK (
    public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, source_object_ref_id)
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_evidence;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_evidence
  FOR SELECT TO sara_app USING (
    public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, evidence_object_ref_id)
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_evidence;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_evidence
  FOR INSERT TO sara_app WITH CHECK (
    public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, evidence_object_ref_id)
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_assessment;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_assessment
  FOR SELECT TO sara_app USING (
    public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_assessment;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_assessment
  FOR INSERT TO sara_app WITH CHECK (
    public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_transition;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_transition
  FOR SELECT TO sara_app USING (
    public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_transition;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_transition
  FOR INSERT TO sara_app WITH CHECK (
    public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id)
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select
  ON public.atomic_unit_materialization_operation;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_materialization_operation
  FOR SELECT TO sara_app USING (
    public.atomic_unit_candidate_visible_v1(
      tenant_id, workspace_key, candidate_id, candidate_created_at
    )
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert
  ON public.atomic_unit_materialization_operation;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_materialization_operation
  FOR INSERT TO sara_app WITH CHECK (
    public.atomic_unit_candidate_visible_v1(
      tenant_id, workspace_key, candidate_id, candidate_created_at
    )
    AND (unit_id IS NULL OR public.atomic_unit_visible_v1(tenant_id, workspace_key, unit_id))
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_outbox;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_outbox
  FOR SELECT TO sara_app USING (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_outbox;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_outbox
  FOR INSERT TO sara_app WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
  );

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_head;
CREATE POLICY sara_app_atomic_unit_select ON public.atomic_unit_head
  FOR SELECT TO sara_app USING (
    public.app_current_tenant_id() = tenant_id
    AND workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, subject_object_ref_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, primary_scope_object_ref_id)
    AND (current_unit_id IS NULL
      OR public.atomic_unit_visible_v1(tenant_id, workspace_key, current_unit_id))
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_head;
CREATE POLICY sara_app_atomic_unit_insert ON public.atomic_unit_head
  FOR INSERT TO sara_app WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, subject_object_ref_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, primary_scope_object_ref_id)
    AND (current_unit_id IS NULL
      OR public.atomic_unit_visible_v1(tenant_id, workspace_key, current_unit_id))
  );
DROP POLICY IF EXISTS sara_app_atomic_unit_update ON public.atomic_unit_head;
CREATE POLICY sara_app_atomic_unit_update ON public.atomic_unit_head
  FOR UPDATE TO sara_app
  USING (public.app_current_tenant_id() = tenant_id)
  WITH CHECK (
    public.app_current_tenant_id() = tenant_id
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, subject_object_ref_id)
    AND public.atomic_unit_object_ref_visible_v1(tenant_id, primary_scope_object_ref_id)
    AND (current_unit_id IS NULL
      OR public.atomic_unit_visible_v1(tenant_id, workspace_key, current_unit_id))
  );
`

/**
 * Rollback is intentionally additive: it disables runtime access and leaves
 * immutable shadow/audit rows in place for diagnosis, retention, and replay.
 */
export const rollbackSql = `
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

REVOKE EXECUTE ON FUNCTION public.atomic_unit_get_encrypted_fingerprint_key_v1(UUID)
  FROM sara_app;
REVOKE EXECUTE ON FUNCTION public.atomic_unit_put_fingerprint_key_if_absent_v1(
  UUID, BYTEA, BYTEA, BYTEA, TEXT, INTEGER
) FROM sara_app;
REVOKE EXECUTE ON FUNCTION public.atomic_unit_compare_and_swap_fingerprint_key_v1(
  UUID, BYTEA, BYTEA, BYTEA, TEXT, INTEGER, BYTEA, BYTEA, BYTEA, TEXT
) FROM sara_app;
REVOKE EXECUTE ON FUNCTION public.atomic_unit_object_ref_visible_v1(UUID, UUID)
  FROM sara_app;
REVOKE EXECUTE ON FUNCTION public.atomic_unit_resolve_object_ref_v1(UUID, UUID)
  FROM sara_app;
REVOKE EXECUTE ON FUNCTION public.atomic_unit_candidate_visible_v1(UUID, UUID, UUID, TIMESTAMPTZ)
  FROM sara_app;
REVOKE EXECUTE ON FUNCTION public.atomic_unit_visible_v1(UUID, UUID, UUID)
  FROM sara_app;
REVOKE EXECUTE ON FUNCTION public.atomic_unit_seal_candidate_v1(UUID, UUID, UUID, TIMESTAMPTZ)
  FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_head FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_outbox FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_materialization_operation FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_transition FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_assessment FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_evidence FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_derivation_source FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_evidence FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate_source FROM sara_app;
REVOKE ALL ON TABLE public.atomic_unit_candidate FROM sara_app;

DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_head;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_head;
DROP POLICY IF EXISTS sara_app_atomic_unit_update ON public.atomic_unit_head;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_outbox;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_outbox;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_materialization_operation;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_materialization_operation;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_transition;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_transition;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_assessment;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_assessment;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_evidence;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_evidence;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_derivation_source;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_derivation_source;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_candidate_evidence;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_candidate_evidence;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_candidate_source;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_candidate_source;
DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit_candidate;
DROP POLICY IF EXISTS sara_app_atomic_unit_insert ON public.atomic_unit_candidate;
DROP POLICY IF EXISTS sara_app_atomic_unit_update ON public.atomic_unit_candidate;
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
