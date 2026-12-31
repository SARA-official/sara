import { describe, expect, it } from 'vitest'
import {
  migrationSql,
  rollbackSql,
  up,
  down,
} from './20260713_uconnector_governed_delete_transport_v1'

describe('uConnector governed DELETE transport migration', () => {
  it('adds DELETE method and role constraints without changing rollout state', () => {
    expect(migrationSql).toContain("'create', 'update', 'comment', 'delete'")
    expect(migrationSql).toContain("'GET', 'POST', 'PUT', 'PATCH', 'DELETE'")
    expect(migrationSql).toContain("operation_role = 'delete' AND method = 'DELETE'")
    expect(migrationSql).toContain(') NOT VALID;')
    expect(migrationSql).toContain("operation_role <> 'delete' OR target_external_id IS NOT NULL")
    expect(migrationSql).not.toMatch(/INSERT INTO public\.tool_broker_capability_rollout/i)
    expect(migrationSql).not.toMatch(/UPDATE public\.uconnector_operation_binding[\s\S]*enabled/i)
  })

  it('preserves forced tenant isolation on both affected tables', () => {
    for (const table of ['uconnector_operation_binding', 'uconnector_write_request']) {
      expect(migrationSql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`)
      expect(migrationSql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`)
      expect(rollbackSql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`)
    }
  })

  it('fails closed before rollback when governed DELETE rows exist', () => {
    expect(rollbackSql).toContain("operation_role = 'delete'")
    expect(rollbackSql).toContain("method = 'DELETE'")
    expect(rollbackSql).toContain('Cannot roll back governed DELETE transport')
  })

  it('exports migration-runner compatible up and down handlers', () => {
    expect(typeof up).toBe('function')
    expect(typeof down).toBe('function')
  })
})
