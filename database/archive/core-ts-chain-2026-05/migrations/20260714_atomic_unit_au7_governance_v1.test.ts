import { PostgresQueryCompiler, type QueryId, type RootOperationNode } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import { down, migrationSql, rollbackSql } from './20260714_atomic_unit_au7_governance_v1'

const TABLES = [
  'atomic_unit_au7_governance_decision',
  'atomic_unit_memory_lineage',
  'atomic_unit_relation_candidate',
  'atomic_unit_governed_action',
  'atomic_unit_governed_action_transition',
  'atomic_unit_legacy_retirement_transition',
] as const

describe('AU7 governance persistence migration', () => {
  it('creates forced-RLS tenant stores for every AU7 durable artifact', () => {
    for (const table of TABLES) {
      expect(migrationSql).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`)
      expect(migrationSql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`)
      expect(migrationSql).toContain(`ON public.${table}`)
      expect(rollbackSql).not.toContain(`DROP TABLE IF EXISTS public.${table}`)
    }
  })

  it('keeps decisions default-off and relation output candidate-only', () => {
    expect(migrationSql).toContain('decision_sequence BIGINT GENERATED ALWAYS AS IDENTITY')
    expect(migrationSql).toContain('atomic_unit_au7_decision_scope_revision_unique')
    expect(migrationSql).toContain("CHECK (enabled = FALSE OR evidence_hash ~ '^[a-f0-9]{64}$')")
    expect(migrationSql).toContain('canonical_relationship_created BOOLEAN NOT NULL DEFAULT FALSE')
    expect(migrationSql).toContain('CHECK (canonical_relationship_created = FALSE)')
    expect(migrationSql).not.toMatch(/INSERT INTO public\.atomic_unit_au7_governance_decision/i)
    expect(migrationSql).not.toMatch(/object_relationship\s*\(/i)
  })

  it('makes audit and retirement history append-only with bounded runtime grants', () => {
    expect(migrationSql).toContain(
      'GRANT SELECT, INSERT ON TABLE public.atomic_unit_governed_action'
    )
    expect(migrationSql).not.toContain(
      'GRANT SELECT, INSERT, UPDATE ON TABLE public.atomic_unit_governed_action'
    )
    expect(migrationSql).toContain('UNIQUE (tenant_id, operation_id)')
    expect(migrationSql).toContain('UNIQUE (tenant_id, action_id, transition_sequence)')
    expect(migrationSql).toContain('physical_deletion_performed BOOLEAN NOT NULL DEFAULT FALSE')
    expect(migrationSql).toContain('CHECK (physical_deletion_performed = FALSE)')
    expect(rollbackSql).toContain('INSERT INTO public.atomic_unit_au7_governance_decision')
    expect(rollbackSql).toContain("'disabled', FALSE")
    expect(rollbackSql).not.toMatch(/\bDROP\s+(TABLE|SCHEMA)\b/i)
  })

  it('uses the additive logical-disable rollback from the migration CLI down handler', async () => {
    const executeQuery = vi.fn().mockResolvedValue(undefined)
    const compiler = new PostgresQueryCompiler()
    const executor = {
      transformQuery: vi.fn((query: RootOperationNode) => query),
      compileQuery: vi.fn((query: RootOperationNode, queryId: QueryId) =>
        compiler.compileQuery(query, queryId)
      ),
      executeQuery,
    }
    const execute = vi.fn(
      async (callback: (transaction: { getExecutor: () => typeof executor }) => unknown) =>
        callback({ getExecutor: () => executor })
    )
    const db = {
      transaction: vi.fn(() => ({ execute })),
    }

    await down(db as never)

    expect(executeQuery).toHaveBeenCalledOnce()
    expect(executeQuery.mock.calls[0]?.[0]).toMatchObject({ sql: rollbackSql, parameters: [] })
    expect(executeQuery.mock.calls[0]?.[0].sql).not.toMatch(/\bDROP\s+(TABLE|SCHEMA)\b/i)
  })

  it('binds authenticated actors and persisted JSON scopes to the row tenant', () => {
    expect(migrationSql).toContain('FOREIGN KEY (actor_user_id, tenant_id)')
    expect(migrationSql).toContain('REFERENCES public.user_roles(user_id, tenant_id)')
    expect(migrationSql.match(/scope_json\s*->>\s*'tenantId'/g)).toHaveLength(4)
    expect(migrationSql).toContain("lineage_json ->> 'tenantId'")
    expect(migrationSql).toContain("candidate_json ->> 'tenantId'")
    expect(migrationSql.match(/ELSE FALSE/g)).toHaveLength(5)
    expect(migrationSql.match(/\[1-5\]\[0-9a-f\]\{3\}/g)).toHaveLength(5)
  })

  it('enforces action-specific optimistic preconditions in the database', () => {
    expect(migrationSql).toContain('atomic_unit_governed_action_precondition_check')
    expect(migrationSql).toContain("action IN ('confirm', 'reject') AND target_kind = 'candidate'")
    expect(migrationSql).toContain("action IN ('correct', 'invalidate', 'retract', 'forget')")
    expect(migrationSql).toContain("'proposal_pending_confirmation', 'completed'")
    expect(migrationSql).not.toContain("action = 'restore' AND target_kind = 'legacy_family'")
  })
})
