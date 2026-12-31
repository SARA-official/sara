import { describe, expect, it } from 'vitest'
import { down, migrationSql, rollbackSql, up } from './20260715_tool_broker_operator_activation_v1'

describe('Tool Broker operator activation migration', () => {
  it('keeps ordinary live rollout decisions scorecard-gated', () => {
    expect(migrationSql).toContain('OR scorecard_id IS NOT NULL')
    expect(migrationSql).toContain("to_stage IN ('disabled', 'shadow')")
    expect(migrationSql).not.toMatch(/OR scorecard_id IS NULL/)
  })

  it('permits only canonical audited operator activation evidence', () => {
    expect(migrationSql).toContain('sara.toolbroker.rollout-decision-evidence.v1')
    expect(migrationSql).toContain('operator_activation_opt_in')
    expect(migrationSql).toContain('operator_activation_allowed')
    expect(migrationSql).toContain('operator_activation_scorecard_required')
    expect(migrationSql).toContain('target_scorecard_required')
    expect(migrationSql).toContain('legal_transition')
    expect(migrationSql).toContain('operator_activation_target_stage')
    expect(migrationSql).toContain('= to_stage')
  })

  it('does not activate capabilities or mutate rollout history', () => {
    expect(migrationSql).not.toMatch(/INSERT INTO/i)
    expect(migrationSql).not.toMatch(/UPDATE public\.tool_broker_capability_rollout_decision/i)
    expect(migrationSql).not.toMatch(/DELETE FROM/i)
  })

  it('fails closed when immutable live operator decisions prevent rollback', () => {
    expect(rollbackSql).toContain("decision = 'applied'")
    expect(rollbackSql).toContain("to_stage IN ('canary', 'preferred', 'default')")
    expect(rollbackSql).toContain('operator_activation_allowed')
    expect(rollbackSql).toContain('Cannot roll back operator activation policy')
  })

  it('exports migration-runner compatible handlers', () => {
    expect(typeof up).toBe('function')
    expect(typeof down).toBe('function')
  })
})
