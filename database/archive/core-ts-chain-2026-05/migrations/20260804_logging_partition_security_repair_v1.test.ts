import { describe, expect, it } from 'vitest'
import { down, up } from './20260804_logging_partition_security_repair_v1'

describe('interaction_event monthly partition security repair', () => {
  it('repairs existing attached children and hardens future creation', () => {
    expect(up).toContain("IF target_table = 'interaction_event'")
    expect(up).toContain('ENABLE ROW LEVEL SECURITY')
    expect(up).toContain('FORCE ROW LEVEL SECURITY')
    expect(up).toContain('CREATE POLICY sara_app_tenant_isolation')
    expect(up).toContain("inheritance.inhparent = 'public.interaction_event'::REGCLASS")
    expect(up).toContain("child_relation.relname ~ '^interaction_event_y[0-9]{4}m(0[1-9]|1[0-2])$'")
  })

  it('does not broaden the partition helper or weaken rollback security', () => {
    expect(up).toContain("RAISE EXCEPTION 'Unsupported partitioned log table: %'")
    expect(up).not.toMatch(/DISABLE ROW LEVEL SECURITY/i)
    expect(up).not.toMatch(/NO FORCE ROW LEVEL SECURITY/i)
    expect(down).toContain('additive and irreversible')
    expect(down).not.toMatch(/DISABLE ROW LEVEL SECURITY/i)
  })
})
