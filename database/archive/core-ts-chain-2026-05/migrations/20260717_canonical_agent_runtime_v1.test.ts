import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260717_canonical_agent_runtime_v1'

describe('canonical agent runtime migration', () => {
  it('normalizes every loop owner and insertion default', () => {
    for (const table of [
      'task',
      'agent_session_run',
      'action_log',
      'ai_employee_task_trigger',
      'chat_threads',
      'chat_turn',
    ]) {
      expect(migrationSql).toMatch(
        new RegExp(
          `public\\.${table}[\\s\\S]*?SET DEFAULT 'canonical'[\\s\\S]*?UPDATE public\\.${table}[\\s\\S]*?SET agent_loop_version = 'canonical'`,
          'i'
        )
      )
    }

    expect(migrationSql).toContain('ALTER TABLE IF EXISTS public.agent_session')
    expect(migrationSql).toContain('ROW_NUMBER() OVER')
    expect(migrationSql).toContain("WHEN 'v2_E' THEN 1")
    expect(migrationSql).toContain('ranked.runtime_rank = 1')
    expect(migrationSql).toContain('source_entity_type IS NULL OR source_entity_id IS NULL')
    expect(migrationSql).toContain("to_regclass('public.ai_chore')")
  })

  it('preserves tenant model choices under canonical runtime keys', () => {
    expect(migrationSql).toContain("'canonical_agent.' || split_part(profile_key, '.', 2)")
    expect(migrationSql).toContain("'canonical_agent.' || split_part(runtime_key, '.', 2)")
    expect(migrationSql).toContain("'tool_intent_normalizer'")
    expect(migrationSql).toContain("'relationship_research'")
  })

  it('rolls back defaults without rewriting runtime history again', () => {
    expect(rollbackSql).toContain('ALTER COLUMN agent_loop_version DROP DEFAULT')
    expect(rollbackSql).not.toMatch(/\bUPDATE\b/i)
  })
})
