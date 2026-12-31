import { describe, expect, it } from 'vitest'

import { migrationSql, rollbackSql } from './20260714_atomic_unit_projection_writer_freeze_fence_v2'

describe('AU6 writer-freeze race fence migration', () => {
  it('publishes a discoverable v2 fence identity and locks governed controls', () => {
    expect(migrationSql).toContain('AU6_EXISTING_KNOWLEDGE_BASELINE')
    expect(migrationSql).toContain("'legacy_primary'")
    expect(migrationSql).toContain('ON CONFLICT DO NOTHING')
    expect(migrationSql).toContain('tenant_record.id = knowledge_record.tenant_id')
    expect(migrationSql).toContain(
      'CREATE OR REPLACE FUNCTION public.atomic_unit_projection_lock_heads_v1('
    )
    expect(migrationSql).toContain(
      'GRANT EXECUTE ON FUNCTION public.atomic_unit_projection_lock_heads_v1(UUID, UUID, UUID)'
    )
    expect(migrationSql).toContain('Projection selection tenant access denied')
    expect(migrationSql).toContain(
      'CREATE OR REPLACE FUNCTION public.atomic_unit_compatibility_record_fence_v2()'
    )
    expect(migrationSql).toContain('CREATE TRIGGER atomic_unit_compatibility_record_fence_v2')
    expect(migrationSql).toContain(
      'DROP TRIGGER IF EXISTS atomic_unit_compatibility_record_fence_v1'
    )
    expect(migrationSql).toContain('SARA AU6 writer-freeze enforcement identity v2')
    expect(migrationSql).toContain('control_record.tenant_id = NEW.tenant_id')
    expect(migrationSql).toContain('control_record.object_family = record_object_family')
    expect(migrationSql).toContain('FOR SHARE OF control_record')
    expect(migrationSql).toContain("writer_stage IN ('compatibility_primary', 'writer_freeze')")
    expect(migrationSql).toContain('Legacy Knowledge generation is frozen')
    expect(migrationSql).toContain("USING ERRCODE = '42501'")
    expect(migrationSql).toContain("USING ERRCODE = '55000'")
  })

  it('preserves replacement invalidation and exact Atomic compatibility checks', () => {
    expect(migrationSql).toContain('OLD.is_current IS TRUE')
    expect(migrationSql).toContain('NEW.is_current IS FALSE')
    expect(migrationSql).toContain('NEW.invalidated_at IS NOT NULL')
    expect(migrationSql).toContain(
      "to_jsonb(NEW) - ARRAY['is_current', 'invalidated_at', 'updated_at']"
    )
    expect(migrationSql).toContain(
      "NEW.metadata_json->>'projection_origin' IS DISTINCT FROM 'atomic_units'"
    )
    expect(migrationSql).toContain('Atomic compatibility record lacks selected-unit lineage')
    expect(migrationSql).toContain('Atomic compatibility writer lost its current head')
    expect(migrationSql).toContain(
      "selected_unit_ids IS DISTINCT FROM NEW.metadata_json->'included_unit_ids'"
    )
  })

  it('restores legacy ownership additively without removing enforcement or history', () => {
    expect(rollbackSql).toContain("SET stage = 'legacy_primary'")
    expect(rollbackSql).toContain('control_version = control_version + 1')
    expect(rollbackSql).toContain("reason = 'AU6_WRITER_FREEZE_RACE_ROLLBACK'")
    expect(rollbackSql).not.toMatch(/DROP|TRUNCATE|DELETE FROM/i)
  })
})
