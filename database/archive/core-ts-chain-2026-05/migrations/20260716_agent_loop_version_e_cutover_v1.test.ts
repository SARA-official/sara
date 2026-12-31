import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260716_agent_loop_version_e_cutover_v1'

describe('Version E canonical runtime migration', () => {
  it('changes every future AI Employee insertion default to Version E', () => {
    for (const table of [
      'task',
      'agent_session',
      'agent_session_run',
      'action_log',
      'ai_employee_task_trigger',
      'ai_chore',
      'chat_threads',
    ]) {
      expect(migrationSql).toMatch(
        new RegExp(
          `ALTER TABLE IF EXISTS public\\.${table}[\\s\\S]*?agent_loop_version SET DEFAULT 'v2_E'`,
          'i'
        )
      )
    }
  })

  it('does not rewrite historical runtime records', () => {
    expect(migrationSql).not.toMatch(/\bUPDATE\b/i)
    expect(migrationSql).not.toMatch(/\bDELETE\b/i)
    expect(migrationSql).not.toMatch(/\bTRUNCATE\b/i)
  })

  it('restores the prior defaults without changing stored data', () => {
    expect(rollbackSql).toMatch(/public\.task[\s\S]*DEFAULT 'legacy_A'/i)
    expect(rollbackSql).toMatch(/public\.ai_chore[\s\S]*DEFAULT 'v2_D'/i)
    expect(rollbackSql).toMatch(/public\.chat_threads[\s\S]*DROP DEFAULT/i)
    expect(rollbackSql).not.toMatch(/\bUPDATE\b/i)
  })
})
