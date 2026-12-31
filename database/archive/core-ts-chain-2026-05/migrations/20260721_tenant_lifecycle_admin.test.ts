import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const migration = readFileSync(
  resolve(process.cwd(), '../../supabase/migrations/20260721150000_tenant_lifecycle_admin.sql'),
  'utf8'
)
const partitionExclusion = `AND NOT EXISTS (
        SELECT 1 FROM pg_inherits inherited WHERE inherited.inhrelid = relation.oid
      )`

function assertTenantInventoryExcludesPartitionChildren(source: string): void {
  const queryStart = source.indexOf('FOR fk IN')
  const queryEnd = source.indexOf('  LOOP', queryStart)
  const inventoryQuery = source.slice(queryStart, queryEnd)

  expect(queryStart).toBeGreaterThanOrEqual(0)
  expect(queryEnd).toBeGreaterThan(queryStart)
  expect(inventoryQuery).toContain(partitionExclusion)
  expect(inventoryQuery).not.toMatch(/\bOR\b/)
}

describe('tenant lifecycle admin migration', () => {
  it('keeps deletion evidence append-only and platform-admin-only', () => {
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.platform_tenant_deletion_event')
    expect(migration).toContain('FORCE ROW LEVEL SECURITY')
    expect(migration).toContain(
      'GRANT SELECT, INSERT ON TABLE public.platform_tenant_deletion_event TO sara_app'
    )
    expect(migration).not.toContain(
      'GRANT SELECT, INSERT, UPDATE ON TABLE public.platform_tenant_deletion_event'
    )
  })

  it('provides schema-aware inventory and clears closed invitation secrets', () => {
    expect(migration).toContain('FUNCTION public.platform_tenant_row_inventory')
    expect(migration).toContain("constraint_row.confrelid = 'public.tenant'::regclass")
    expect(migration).toContain('CREATE TRIGGER clear_closed_bootstrap_invitation_secret')
    expect(migration).toContain('invitation_token_ciphertext = NULL')
  })

  it('keeps partition children out of the tenant row inventory', () => {
    assertTenantInventoryExcludesPartitionChildren(migration)
  })

  it('fails closed if the partition-child exclusion is removed or relaxed', () => {
    const constructedWithoutExclusion = migration.replace(partitionExclusion, '')
    const constructedWithRelaxedExclusion = migration.replace(
      partitionExclusion,
      "AND relation.relkind IN ('r', 'p')"
    )

    expect(() =>
      assertTenantInventoryExcludesPartitionChildren(constructedWithoutExclusion)
    ).toThrow()
    expect(() =>
      assertTenantInventoryExcludesPartitionChildren(constructedWithRelaxedExclusion)
    ).toThrow()
  })
})
