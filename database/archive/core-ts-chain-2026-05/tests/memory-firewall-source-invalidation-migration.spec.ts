import { describe, expect, it } from 'vitest'
import {
  migrationSql,
  rollbackSql,
} from '../migrations/20260710_memory_firewall_source_invalidation_v1'

describe('M11 Memory Firewall source invalidation migration', () => {
  it('installs a security-definer object source-policy trigger', () => {
    expect(migrationSql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.invalidate_memory_firewall_dependents/i
    )
    expect(migrationSql).toMatch(/SECURITY DEFINER/i)
    expect(migrationSql).toMatch(/SET search_path = public, pg_temp/i)
    expect(migrationSql).toMatch(
      /BEFORE UPDATE OF source_hash, source_version, deleted_at, no_ai_usage OR DELETE/i
    )
    expect(migrationSql).toMatch(
      /REVOKE ALL ON FUNCTION public\.invalidate_memory_firewall_dependents\(\) FROM PUBLIC/i
    )
  })

  it('propagates source policy into candidates and canonical retrieval state', () => {
    expect(migrationSql).toMatch(/UPDATE public\.object_relationship/i)
    expect(migrationSql).toMatch(/UPDATE public\.ai_knowledge_record/i)
    expect(migrationSql).toMatch(/UPDATE public\.prepared_object_relation_candidate/i)
    expect(migrationSql).toMatch(/UPDATE public\.prepared_memory_candidate/i)
    expect(migrationSql).toMatch(/UPDATE public\.object_identity_rejection/i)
    expect(migrationSql).toMatch(/INSERT INTO public\.prepared_candidate_review_event/i)
  })

  it('has a bounded rollback', () => {
    expect(rollbackSql).toMatch(/DROP TRIGGER IF EXISTS object_ref_memory_firewall_invalidation/i)
    expect(rollbackSql).toMatch(
      /DROP FUNCTION IF EXISTS public\.invalidate_memory_firewall_dependents\(\)/i
    )
  })
})
