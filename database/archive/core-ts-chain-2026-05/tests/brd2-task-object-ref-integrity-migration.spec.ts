import { describe, expect, it, vi } from 'vitest'

import {
  down,
  migrationSql,
  rollbackSql,
  up,
} from '../migrations/20260713_brd2_01_task_object_ref_integrity_v1'

function executableSql(statement: string): string {
  return statement.replace(/--.*$/gm, '')
}

describe('BRD2 Task object-reference integrity migration', () => {
  it('fails closed on every-row legacy Board and Task integrity violation', () => {
    expect(migrationSql).toContain('DO $brd2_task_ref_preflight$')
    expect(migrationSql).toMatch(
      /FROM public\.task_board AS board[\s\S]*board\.initiative_id IS NOT NULL[\s\S]*initiative\.tenant_id = board\.tenant_id/i
    )
    expect(migrationSql).toMatch(
      /FROM public\.task_board AS board[\s\S]*board\.goal_id IS NOT NULL[\s\S]*goal\.tenant_id = board\.tenant_id/i
    )
    expect(migrationSql).toMatch(
      /FROM public\.task AS task_record[\s\S]*task_record\.board_id IS NOT NULL[\s\S]*board\.tenant_id = task_record\.tenant_id/i
    )
    expect(migrationSql).toMatch(
      /FROM public\.task AS task_record[\s\S]*task_record\.goal_id IS NOT NULL[\s\S]*goal\.tenant_id = task_record\.tenant_id/i
    )

    const preflight = migrationSql.slice(
      migrationSql.indexOf('DO $brd2_task_ref_preflight$'),
      migrationSql.indexOf('$brd2_task_ref_preflight$;', 10) + '$brd2_task_ref_preflight$;'.length
    )
    expect(preflight).not.toMatch(/task_record\.deleted_at IS NULL/i)
    expect(preflight).not.toMatch(/board\.archived_at IS NULL/i)
  })

  it('repairs missing/deleted live refs and tombstones stale active refs deterministically', () => {
    expect(migrationSql).toMatch(/WITH live_task_identity AS/i)
    expect(migrationSql).toMatch(/jsonb_build_object\([\s\S]*'title'/i)
    expect(migrationSql).toMatch(/digest\([\s\S]*'sha256'/i)
    expect(migrationSql).toMatch(/INSERT INTO public\.object_ref/i)
    expect(migrationSql).toMatch(/source_provider,[\s\S]*'sara'/i)
    expect(migrationSql).toMatch(
      /ON CONFLICT \(tenant_id, object_type, object_id\) DO UPDATE[\s\S]*deleted_at = NULL[\s\S]*WHERE object_ref\.deleted_at IS NOT NULL/i
    )
    expect(migrationSql).toMatch(
      /UPDATE public\.object_ref AS ref[\s\S]*ai_enrichment_state = 'stale'[\s\S]*NOT EXISTS \([\s\S]*task_record\.deleted_at IS NULL/i
    )
    expect(migrationSql).toContain('DO $brd2_task_ref_postcheck$')

    const executable = executableSql(migrationSql)
    expect(executable).not.toMatch(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.task\b/i)
    expect(executable).not.toMatch(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.task_board\b/i)
  })

  it('validates every historical foreign key under bounded timeouts', () => {
    expect(migrationSql).toMatch(/SET LOCAL lock_timeout = '5s'/i)
    expect(migrationSql).toMatch(/SET LOCAL statement_timeout = '5min'/i)
    expect(migrationSql).toMatch(/SET LOCAL row_security = off/i)
    expect(migrationSql).toMatch(
      /LOCK TABLE\s+public\.initiative,\s+public\.initiative_goal,\s+public\.task_board,\s+public\.task,\s+public\.object_ref\s+IN SHARE MODE/i
    )
    expect(migrationSql.indexOf('LOCK TABLE')).toBeLessThan(
      migrationSql.indexOf('DO $brd2_task_ref_preflight$')
    )
    expect(migrationSql).toContain('DO $brd2_validate_legacy_constraints$')
    for (const name of [
      'fk_task_board_goal_tenant',
      'fk_task_board_initiative_tenant',
      'fk_task_board_tenant',
      'fk_task_goal_tenant',
    ]) {
      expect(migrationSql).toContain(name)
    }
    expect(migrationSql).toMatch(/ALTER TABLE %s VALIDATE CONSTRAINT %I/i)
  })

  it('retains repaired identity and validated constraints on down', () => {
    const executable = executableSql(rollbackSql)
    expect(rollbackSql).toMatch(/SET LOCAL row_security = off/i)
    expect(rollbackSql).toMatch(/retained repaired refs and validated foreign keys/i)
    expect(executable).not.toMatch(
      /\b(?:INSERT INTO|UPDATE|DELETE FROM|ALTER TABLE|DROP TABLE|DROP INDEX)\b/i
    )
  })

  it('executes one reviewed SQL source through each transaction wrapper', async () => {
    const upExecuteQuery = vi.fn().mockResolvedValue(undefined)
    const upExecute = vi.fn(async (callback: (trx: unknown) => Promise<void>) =>
      callback({ executeQuery: upExecuteQuery })
    )
    await up({ transaction: () => ({ execute: upExecute }) } as never)
    expect(upExecuteQuery).toHaveBeenCalledOnce()
    expect(upExecuteQuery).toHaveBeenCalledWith(
      expect.objectContaining({ sql: migrationSql, parameters: [] })
    )

    const downExecuteQuery = vi.fn().mockResolvedValue(undefined)
    const downExecute = vi.fn(async (callback: (trx: unknown) => Promise<void>) =>
      callback({ executeQuery: downExecuteQuery })
    )
    await down({ transaction: () => ({ execute: downExecute }) } as never)
    expect(downExecuteQuery).toHaveBeenCalledOnce()
    expect(downExecuteQuery).toHaveBeenCalledWith(
      expect.objectContaining({ sql: rollbackSql, parameters: [] })
    )
  })
})
