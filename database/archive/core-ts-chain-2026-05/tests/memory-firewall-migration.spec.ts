import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260710_memory_firewall_v1'

describe('M11 Memory Firewall migration', () => {
  it('adds versioned lifecycle, idempotency, review, rejection, and worker state', () => {
    expect(migrationSql).toMatch(
      /schema_version TEXT NOT NULL DEFAULT 'sara\.identity-candidate\.v1'/i
    )
    expect(migrationSql).toMatch(
      /resolution_tier IN \('deterministic', 'structured_match', 'contextual_link'\)/i
    )
    expect(migrationSql).toMatch(
      /schema_version TEXT NOT NULL DEFAULT 'sara\.memory-candidate\.v1'/i
    )
    expect(migrationSql).toMatch(
      /CREATE TABLE IF NOT EXISTS public\.prepared_candidate_review_event/i
    )
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.object_identity_rejection/i)
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.memory_firewall_job/i)
    expect(migrationSql).toMatch(/UNIQUE \(tenant_id, idempotency_key\)/i)
    expect(migrationSql).toMatch(/lease_generation BIGINT NOT NULL DEFAULT 0/i)
  })

  it('forces tenant RLS on every candidate and lifecycle owner', () => {
    for (const table of [
      'prepared_object_relation_candidate',
      'prepared_memory_candidate',
      'prepared_candidate_review_event',
      'object_identity_rejection',
      'memory_firewall_job',
    ]) {
      expect(migrationSql).toMatch(
        new RegExp(`ALTER TABLE public\\.${table} FORCE ROW LEVEL SECURITY`, 'i')
      )
      expect(migrationSql).toMatch(
        new RegExp(`CREATE POLICY sara_app_tenant_isolation ON public\\.${table}`, 'i')
      )
    }
  })

  it('models sensitive review, contradiction, supersession, validity, and decay', () => {
    expect(migrationSql).toMatch(/sensitive_category IN/i)
    expect(migrationSql).toMatch(/contradiction_refs JSONB/i)
    expect(migrationSql).toMatch(/supersedes_candidate_id UUID/i)
    expect(migrationSql).toMatch(/valid_until TIMESTAMPTZ/i)
    expect(migrationSql).toMatch(/decay_after TIMESTAMPTZ/i)
    expect(migrationSql).toMatch(/invalidated_at TIMESTAMPTZ/i)
  })

  it('rolls back only additive M11 state', () => {
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.memory_firewall_job/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.object_identity_rejection/i)
    expect(rollbackSql).not.toMatch(
      /DROP TABLE IF EXISTS public\.(object_ref|object_relationship|ai_knowledge_record)/i
    )
    expect(rollbackSql).not.toMatch(/DELETE FROM/i)
  })
})
