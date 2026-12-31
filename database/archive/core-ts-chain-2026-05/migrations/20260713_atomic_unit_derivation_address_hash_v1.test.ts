import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260713_atomic_unit_derivation_address_hash_v1'

describe('Atomic Unit derivation address-hash migration', () => {
  it('retains exact canonical lineage and refuses an invented legacy backfill', () => {
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS canonical_address_hash')
    expect(migrationSql).toContain('WHERE canonical_address_hash IS NULL')
    expect(migrationSql).toContain('require an exact canonical-address backfill')
    expect(migrationSql).toContain('octet_length(canonical_address_hash) = 32')
    expect(migrationSql).toContain('atomic_unit_derivation_identity_unique')
  })

  it('provides an explicit rollback contract', () => {
    expect(rollbackSql).toContain('DROP COLUMN IF EXISTS canonical_address_hash')
    expect(rollbackSql).toContain('source_object_ref_id')
  })
})
