import { describe, expect, it } from 'vitest'
import {
  migrationSql,
  objectRefCompositeIndexPreflightSql,
  rollbackSql,
} from '../migrations/20260712_atomic_units_shadow_foundation_v1'

describe('Atomic Units shadow foundation migration', () => {
  it('creates the AU1 physical owners and defers projections', () => {
    const expectedTables = [
      'atomic_unit_candidate',
      'atomic_unit_candidate_source',
      'atomic_unit_candidate_evidence',
      'atomic_unit',
      'atomic_unit_derivation_source',
      'atomic_unit_evidence',
      'atomic_unit_assessment',
      'atomic_unit_transition',
      'atomic_unit_head',
      'atomic_unit_tenant_fingerprint_key',
      'atomic_unit_materialization_operation',
      'atomic_unit_outbox',
    ]

    for (const table of expectedTables) {
      expect(migrationSql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`)
    }

    expect(migrationSql).not.toMatch(/CREATE TABLE IF NOT EXISTS public\.object_projection/)
    expect(migrationSql).not.toMatch(/ai_knowledge_record/i)
    expect(migrationSql).not.toMatch(/INSERT\s+INTO\s+public\.atomic_unit\s+SELECT/i)
  })

  it('uses bounded statements, reserved tenant scope, and monthly candidate partitions', () => {
    expect(migrationSql).toContain("SET LOCAL lock_timeout = '2s'")
    expect(migrationSql).toContain("SET LOCAL statement_timeout = '30s'")
    expect(migrationSql).toContain("workspace_key = '00000000-0000-0000-0000-000000000000'::uuid")
    expect(migrationSql).toContain('PARTITION BY RANGE (created_at)')
    expect(migrationSql).toContain('PARTITION BY RANGE (candidate_created_at)')
    expect(migrationSql).toContain('atomic_unit_candidate_key_registry')
    expect(migrationSql).toContain('idx_atomic_unit_candidate_registry_idempotency')
    expect(migrationSql).toContain(
      'ON CONFLICT DO NOTHING\n  RETURNING row_id INTO reserved_row_id'
    )
    expect(objectRefCompositeIndexPreflightSql).toContain('CREATE UNIQUE INDEX CONCURRENTLY')
    expect(migrationSql).not.toContain('CREATE UNIQUE INDEX IF NOT EXISTS idx_object_ref')
    expect(migrationSql).toContain('index_record.indisvalid')
    expect(migrationSql).toContain('index_record.indisready')
    expect(migrationSql).toContain('atomic_unit_create_candidate_partition_v1')
    expect(migrationSql).toContain(
      'REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, sara_app'
    )
  })

  it('enforces typed, bounded payloads and legal lifecycle states in SQL', () => {
    expect(migrationSql).toContain('pg_column_size(value_json) <= 65536')
    expect(migrationSql).toContain('pg_column_size(qualifiers_json) <= 32768')
    expect(migrationSql).toContain('pg_column_size(locator_json) <= 32768')
    expect(migrationSql).toContain("value_type = 'object_ref'")
    expect(migrationSql).toContain("status IN (\n      'pending', 'needs_review'")
    expect(migrationSql).toContain('atomic_unit_transition_legal_state_check')
    expect(migrationSql).toContain("transition_type IN (\n      'reassessed'")
    expect(migrationSql).toContain("confidence_kind = 'calibrated_probability'")
    expect(migrationSql).toContain('calibrated_score BETWEEN 0 AND 1')
    expect(migrationSql).toContain("'review_required'")
    expect(migrationSql).toContain('canonical_meaning_hash BYTEA NOT NULL')
    expect(migrationSql).toContain('octet_length(canonical_meaning_hash) = 32')
    expect(migrationSql).toContain('reason_code TEXT NOT NULL')
    expect(migrationSql).toContain('atomic_unit_materialization_reason_code_check')
    expect(migrationSql).toContain('char_length(reason_code) BETWEEN 1 AND 160')
    expect(migrationSql).toContain('observed_at TIMESTAMPTZ NULL')
    expect(migrationSql).toContain('valid_from TIMESTAMPTZ NULL')
    expect(migrationSql).toContain('valid_until TIMESTAMPTZ NULL')
    expect(migrationSql).toContain('atomic_unit_derivation_time_check')
    const indexStatements = migrationSql.match(/CREATE (?:UNIQUE )?INDEX[\s\S]*?;/gi) || []
    expect(
      indexStatements.every((statement) => !statement.includes('canonical_meaning_hash'))
    ).toBe(true)
    expect(migrationSql).not.toMatch(/digest\s*\([^)]*canonical_meaning_hash/i)
  })

  it('requires transaction-atomic candidate children and rejects future or partial seals', () => {
    expect(migrationSql).toContain('expected_source_count INTEGER NOT NULL')
    expect(migrationSql).toContain('expected_evidence_count INTEGER NOT NULL')
    expect(migrationSql).toContain('intake_transaction_id BIGINT NOT NULL DEFAULT txid_current()')
    expect(migrationSql).toContain('sealed_at TIMESTAMPTZ NULL')
    expect(migrationSql).toContain('NEW.sealed_at <> transaction_timestamp()')
    expect(migrationSql).toContain('candidate_record.intake_transaction_id <> txid_current()')
    expect(migrationSql).toContain('Atomic Unit candidate children are incomplete')
    expect(migrationSql).toContain('DEFERRABLE INITIALLY DEFERRED')
  })

  it('rejects plaintext sensitive values, qualifiers, and locators', () => {
    expect(migrationSql).toContain('atomic_unit_candidate_sensitive_value_check')
    expect(migrationSql).toContain('atomic_unit_candidate_sensitive_qualifier_check')
    expect(migrationSql).toContain('atomic_unit_candidate_evidence_sensitive_locator_check')
    expect(migrationSql).toContain('atomic_unit_sensitive_value_check')
    expect(migrationSql).toContain('atomic_unit_sensitive_qualifier_check')
    expect(migrationSql).toContain('atomic_unit_evidence_sensitive_locator_check')
    expect(migrationSql).toContain("policy_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb")
    expect(migrationSql).toContain('atomic_unit_evidence_policy_bounds_check')
    expect(migrationSql).toContain('pg_column_size(policy_snapshot_json) <= 32768')
  })

  it('uses composite references, immutable history grants, and fenced mutation entrypoints', () => {
    expect(migrationSql).toContain('REFERENCES public.object_ref(tenant_id, id)')
    expect(migrationSql).toContain('REFERENCES public.atomic_unit(tenant_id, workspace_key, id)')
    expect(migrationSql).toContain('atomic_unit_fence_candidate_status_v1')
    expect(migrationSql).toContain('Atomic Unit candidate status fence mismatch')
    expect(migrationSql).toContain('atomic_unit_fence_candidate_child_v1')
    expect(migrationSql).toContain(
      'Atomic Unit candidate children require the unsealed intake transaction'
    )
    expect(migrationSql).toContain('atomic_unit_fence_head_v1')
    expect(migrationSql).toContain('Atomic Unit head mutation lacks its immutable transition fence')
    expect(migrationSql).toContain('idx_atomic_unit_transition_head_version_unique')
    expect(migrationSql).toContain('transition_record.prior_head_unit_id IS NOT DISTINCT FROM')
    expect(migrationSql).toContain('transition_record.new_head_exposure_state = NEW.exposure_state')
    expect(migrationSql).toContain(
      'GRANT SELECT, INSERT ON public.atomic_unit_transition TO sara_app'
    )
    expect(migrationSql).not.toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON public.atomic_unit_transition TO sara_app'
    )
  })

  it('forces RLS, removes public access, and exposes only encrypted tenant key material', () => {
    const forcedTables = [
      'atomic_unit_tenant_fingerprint_key',
      'atomic_unit_candidate_key_registry',
      'atomic_unit_candidate',
      'atomic_unit_candidate_source',
      'atomic_unit_candidate_evidence',
      'atomic_unit',
      'atomic_unit_derivation_source',
      'atomic_unit_evidence',
      'atomic_unit_assessment',
      'atomic_unit_transition',
      'atomic_unit_head',
      'atomic_unit_materialization_operation',
      'atomic_unit_outbox',
    ]

    for (const table of forcedTables) {
      expect(migrationSql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`)
      expect(migrationSql).toContain(`REVOKE ALL ON TABLE public.${table}`)
    }

    expect(migrationSql).toContain('atomic_unit_get_encrypted_fingerprint_key_v1')
    expect(migrationSql).toContain('atomic_unit_put_fingerprint_key_if_absent_v1')
    expect(migrationSql).toContain('atomic_unit_compare_and_swap_fingerprint_key_v1')
    expect(migrationSql).toContain('ON CONFLICT (tenant_id) DO NOTHING')
    expect(migrationSql).toContain('GET DIAGNOSTICS affected_rows = ROW_COUNT')
    expect(migrationSql).toContain('atomic_unit_resolve_object_ref_v1')
    expect(migrationSql).toContain(
      'GRANT EXECUTE ON FUNCTION public.atomic_unit_resolve_object_ref_v1(UUID, UUID)'
    )
    expect(migrationSql).toContain('SECURITY DEFINER')
    expect(migrationSql).toContain('key_record.encrypted_key')
    expect(migrationSql).toContain(
      'GRANT EXECUTE ON FUNCTION public.atomic_unit_put_fingerprint_key_if_absent_v1('
    )
    expect(migrationSql).toContain(
      'GRANT EXECUTE ON FUNCTION public.atomic_unit_compare_and_swap_fingerprint_key_v1('
    )
    expect(migrationSql).not.toMatch(/plaintext_key|decrypted_key|pgp_sym_decrypt/i)
    expect(migrationSql).toContain('atomic_unit_candidate_visible_v1')
    expect(migrationSql).toContain('atomic_unit_visible_v1')
    expect(migrationSql).toContain('object_record.no_ai_usage = FALSE')
    expect(migrationSql).toContain('object_record.deleted_at IS NULL')
    expect(migrationSql).toContain('public.app_current_tenant_id() = tenant_id')
    expect(migrationSql).not.toContain('public.app_can_access_tenant(tenant_id)')
  })

  it('installs the AU0 lookup and invalidation indexes', () => {
    const expectedIndexes = [
      'idx_atomic_unit_candidate_status_expiry',
      'idx_atomic_unit_candidate_origin',
      'idx_atomic_unit_candidate_fingerprint',
      'idx_atomic_unit_candidate_source_object_version',
      'idx_atomic_unit_candidate_evidence_object_version',
      'idx_atomic_unit_fingerprint',
      'idx_atomic_unit_subject_scope_label_created',
      'idx_atomic_unit_value_object',
      'idx_atomic_unit_validity',
      'idx_atomic_unit_derivation_source_to_unit',
      'idx_atomic_unit_evidence_source_to_unit',
      'idx_atomic_unit_assessment_unit_created',
      'idx_atomic_unit_transition_unit_time',
      'idx_atomic_unit_head_subject_scope_current',
      'idx_atomic_unit_head_current_unit',
    ]

    for (const index of expectedIndexes) {
      expect(migrationSql).toContain(index)
    }
  })

  it('uses additive rollback that disables access without deleting audit data', () => {
    expect(rollbackSql).toContain('REVOKE ALL ON TABLE public.atomic_unit_head FROM sara_app')
    expect(rollbackSql).toContain(
      'DROP POLICY IF EXISTS sara_app_atomic_unit_select ON public.atomic_unit'
    )
    expect(rollbackSql).toContain(
      'REVOKE ALL ON TABLE public.atomic_unit_materialization_operation FROM sara_app'
    )
    expect(rollbackSql).toContain('REVOKE ALL ON TABLE public.atomic_unit_outbox FROM sara_app')
    expect(rollbackSql).toContain(
      'REVOKE EXECUTE ON FUNCTION public.atomic_unit_put_fingerprint_key_if_absent_v1('
    )
    expect(rollbackSql).toContain(
      'REVOKE EXECUTE ON FUNCTION public.atomic_unit_compare_and_swap_fingerprint_key_v1('
    )
    expect(rollbackSql).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM/i)
  })
})
