import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { repositoryPath } from '../tests/repositoryPath'

import { rollbackSql as fencingRollback } from './20260714_atomic_unit_projection_fencing_v1'
import { rollbackSql as lifecycleRollback } from './20260714_atomic_unit_projection_lifecycle_v1'
import { rollbackSql as securityRollback } from './20260714_atomic_unit_projection_security_v1'
import { rollbackSql as storageRollback } from './20260714_atomic_unit_projection_storage_v1'

const migrationDirectory = repositoryPath('apps/core/src/migrations')

function migrationSource(suffix: string): string {
  return readFileSync(
    join(migrationDirectory, `20260714_atomic_unit_projection_${suffix}_v1.ts`),
    'utf8'
  )
}

describe('AU6 object projection migrations', () => {
  it('defines immutable projection, lineage, transition, and fenced head storage', () => {
    const source = migrationSource('storage')

    expect(source).toContain('CREATE TABLE IF NOT EXISTS public.object_projection (')
    expect(source).toContain('CREATE TABLE IF NOT EXISTS public.object_projection_unit (')
    expect(source).toContain('CREATE TABLE IF NOT EXISTS public.object_projection_transition (')
    expect(source).toContain('CREATE TABLE IF NOT EXISTS public.object_projection_head (')
    expect(source).toContain('unit_set_hash BYTEA NOT NULL')
    expect(source).toContain('coverage_json JSONB NOT NULL')
    expect(source).toContain('omissions_json JSONB NOT NULL')
    expect(source).toContain('contradictions_json JSONB NOT NULL')
    expect(source).toContain('source_lineage_json JSONB NOT NULL')
    expect(source).toContain('renderer_version TEXT NOT NULL')
    expect(source).toContain('prompt_version TEXT NULL')
    expect(source).toContain('expected_head_version BIGINT NOT NULL')
    expect(source).toContain('resulting_head_version BIGINT NOT NULL')
  })

  it('enforces tenant references, immutable rows, head fencing, and exact retry identity', () => {
    const source = `${migrationSource('storage')}\n${migrationSource('fencing')}`

    expect(source).toContain('REFERENCES public.atomic_unit(tenant_id, workspace_key, id)')
    expect(source).toContain('REFERENCES public.object_ref(tenant_id, id)')
    expect(source).toContain('object_projection_identity_unique')
    expect(source).toContain('object_projection_transition_head_version_unique')
    expect(source).toContain('object_projection_reject_mutation_v1')
    expect(source).toContain('object_projection_fence_head_v1')
    expect(source).toContain('Projection head mutation lacks its immutable transition fence')
    expect(source).toMatch(/pg_column_size\(coverage_json\) <= \d+/)
    expect(source).toContain('atomic_unit_compatibility_record_fence_v1')
    expect(source).toContain('FOR SHARE OF head_record, control_record')
    expect(source).toContain("metadata_json->>'included_unit_ids'")
  })

  it('forces RLS and limits the runtime role to append-only history plus fenced heads', () => {
    const source = migrationSource('security')

    for (const table of [
      'object_projection',
      'object_projection_unit',
      'object_projection_transition',
      'object_projection_head',
      'atomic_unit_projection_writer_control',
    ]) {
      expect(source).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`)
    }
    expect(source).toContain('GRANT SELECT, INSERT ON public.object_projection TO sara_app')
    expect(source).toContain('GRANT SELECT, INSERT ON public.object_projection_unit TO sara_app')
    expect(source).toContain(
      'GRANT SELECT, INSERT ON public.object_projection_transition TO sara_app'
    )
    expect(source).toContain('GRANT SELECT, INSERT ON public.object_projection_head TO sara_app')
    expect(source).toContain('GRANT UPDATE (')
    expect(source).not.toContain('GRANT DELETE')
    expect(source).toContain('public.atomic_unit_visible_v1')
    expect(source).toContain('public.atomic_unit_object_ref_visible_v1')
    expect(source).toContain('atomic_unit_projection_lock_writer_control_v1')
    expect(source).toContain('SECURITY DEFINER')
    expect(source).toContain('DROP POLICY IF EXISTS sara_app_object_projection_select')
  })

  it('keeps writer ownership family-local and legacy-primary by default', () => {
    const source = `${migrationSource('storage')}\n${migrationSource('fencing')}`

    expect(source).toContain(
      'CREATE TABLE IF NOT EXISTS public.atomic_unit_projection_writer_control ('
    )
    expect(source).toContain("DEFAULT 'legacy_primary'")
    expect(source).toContain("'legacy_primary', 'shadow', 'compatibility_primary', 'writer_freeze'")
    expect(source).toContain('atomic_unit_projection_writer_control_transition_v1')
    expect(source).toContain("NEW.stage = 'legacy_primary'")
  })

  it('invalidates dependent current projections in the atomic-unit head transaction', () => {
    const source = migrationSource('lifecycle')

    expect(source).toContain('object_projection_invalidate_unit_v1')
    expect(source).toContain('SECURITY DEFINER')
    expect(source).toContain('FOR UPDATE OF head_record')
    expect(source).toContain("'atomic_unit_head_invalidated'")
    expect(source).toContain('source_operation_id = target_operation_id')
    expect(source).toContain('CREATE TRIGGER atomic_unit_projection_lifecycle_v1')
    expect(source).toContain('AFTER UPDATE ON public.atomic_unit_head')
    expect(source).toContain('OLD.current_unit_id IS DISTINCT FROM NEW.current_unit_id')
  })

  it('uses additive rollback and retains immutable projection history for AU8/C16', () => {
    for (const rollback of [
      storageRollback,
      securityRollback,
      fencingRollback,
      lifecycleRollback,
    ]) {
      expect(rollback).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM/i)
    }

    expect(storageRollback).toContain("SET stage = 'legacy_primary'")
    expect(storageRollback).toContain('REVOKE ALL ON TABLE public.object_projection FROM sara_app')
    expect(securityRollback).toContain(
      'REVOKE ALL ON TABLE public.object_projection_transition FROM sara_app'
    )
    expect(fencingRollback).toContain("reason = 'AU6_ADDITIVE_ROLLBACK'")
    expect(fencingRollback).not.toMatch(/DROP TRIGGER|DROP FUNCTION/i)
    expect(lifecycleRollback).toContain('Lifecycle invalidation remains active')
    expect(lifecycleRollback).not.toMatch(/DISABLE TRIGGER|DROP TRIGGER|DROP FUNCTION/i)
  })
})
