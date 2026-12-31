import { describe, expect, it } from 'vitest'
import {
  migrationSql,
  rollbackSql,
} from '../migrations/20260710_memory_firewall_tenant_integrity_v1'

describe('M11 Memory Firewall tenant-integrity migration', () => {
  it('guards candidate, rejection, and canonical relation writes', () => {
    expect(migrationSql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.assert_memory_firewall_tenant_integrity/i
    )
    expect(migrationSql).toMatch(/SECURITY DEFINER/i)
    expect(migrationSql).toMatch(/relation_candidate_tenant_integrity/i)
    expect(migrationSql).toMatch(/memory_candidate_tenant_integrity/i)
    expect(migrationSql).toMatch(/identity_rejection_tenant_integrity/i)
    expect(migrationSql).toMatch(/object_relationship_tenant_integrity/i)
  })

  it('validates object-ref evidence and source references inside JSON state', () => {
    expect(migrationSql).toMatch(/Memory source reference must use object_ref:<uuid>/i)
    expect(migrationSql).toMatch(/Candidate evidence reference must use object_ref:<uuid>/i)
    expect(migrationSql).toMatch(/Memory contradiction reference must use object_ref:<uuid>/i)
    expect(migrationSql).toMatch(/Cross-tenant or missing candidate evidence reference/i)
  })

  it('removes every trigger before dropping its function', () => {
    expect(rollbackSql).toMatch(/DROP TRIGGER IF EXISTS relation_candidate_tenant_integrity/i)
    expect(rollbackSql).toMatch(/DROP TRIGGER IF EXISTS memory_candidate_tenant_integrity/i)
    expect(rollbackSql).toMatch(/DROP TRIGGER IF EXISTS identity_rejection_tenant_integrity/i)
    expect(rollbackSql).toMatch(/DROP TRIGGER IF EXISTS object_relationship_tenant_integrity/i)
    expect(rollbackSql).toMatch(
      /DROP FUNCTION IF EXISTS public\.assert_memory_firewall_tenant_integrity/i
    )
  })
})
