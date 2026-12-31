import { describe, expect, it, vi } from 'vitest'
import { down, migrationSql, rollbackSql, up } from '../migrations/20260713_board_core_v1'

function executableSql(sql: string): string {
  return sql.replace(/--.*$/gm, '')
}

describe('Board core v1 migration contract', () => {
  it('adds board_scope around the existing physical task_board store', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.board_scope\s*\(/i)
    expect(migrationSql).not.toMatch(/CREATE TABLE IF NOT EXISTS public\.board(?:\s|\()/i)
    expect(migrationSql).not.toMatch(/CREATE TABLE IF NOT EXISTS public\.task_board\b/i)
    expect(migrationSql).not.toContain('primary_board_id')

    expect(migrationSql).toMatch(/id UUID PRIMARY KEY DEFAULT gen_random_uuid\(\)/i)
    expect(migrationSql).toMatch(/tenant_id UUID NOT NULL REFERENCES public\.tenant\(id\)/i)
    expect(migrationSql).toMatch(/board_id UUID NOT NULL/i)
    expect(migrationSql).toMatch(/scope_object_ref_id UUID NOT NULL/i)
    expect(migrationSql).toMatch(/include_descendants BOOLEAN NOT NULL DEFAULT FALSE/i)
    expect(migrationSql).toMatch(/is_default_creation_context BOOLEAN NOT NULL DEFAULT FALSE/i)
    expect(migrationSql).toMatch(/sort_order INTEGER NOT NULL DEFAULT 0/i)
    expect(migrationSql).toMatch(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/i)
    expect(migrationSql).toMatch(/updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/i)
  })

  it('freezes Initiative and Goal include-only BRD1 scope semantics', () => {
    expect(migrationSql).toMatch(
      /board_scope_type_check CHECK \(scope_type IN \('initiative', 'goal'\)\)/i
    )
    expect(migrationSql).toMatch(/board_scope_mode_check CHECK \(mode = 'include'\)/i)
    expect(migrationSql).toMatch(/board_scope_sort_order_check CHECK \(sort_order >= 0\)/i)
    expect(migrationSql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_board_scope_one_default[\s\S]*WHERE is_default_creation_context = TRUE/i
    )
    expect(migrationSql).toMatch(
      /board_scope_identity_unique UNIQUE \([\s\S]*tenant_id,[\s\S]*board_id,[\s\S]*scope_type,[\s\S]*scope_object_ref_id[\s\S]*\)/i
    )

    expect(migrationSql).toMatch(
      /WHEN 'initiative' THEN 'initiative'[\s\S]*WHEN 'goal' THEN 'initiative_goal'/i
    )
    expect(migrationSql).toMatch(
      /CREATE TRIGGER board_scope_validate_object_type[\s\S]*BEFORE INSERT OR UPDATE OF tenant_id, scope_type, scope_object_ref_id/i
    )
  })

  it('uses tenant-qualified Board and object-reference constraints', () => {
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(board_id, tenant_id\)[\s\S]*REFERENCES public\.task_board\(id, tenant_id\)/i
    )
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(tenant_id, scope_object_ref_id\)[\s\S]*REFERENCES public\.object_ref\(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(/board_scope_tenant_id_unique UNIQUE \(tenant_id, id\)/i)
    expect(migrationSql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_object_ref_tenant_id_id_unique[\s\S]*ON public\.object_ref \(tenant_id, id\)/i
    )
  })

  it('fails closed on missing owner refs and idempotently backfills legacy defaults', () => {
    expect(migrationSql).toMatch(/DO \$board_scope_preflight\$/i)
    expect(migrationSql).toMatch(/legacy Board owner lacks its active canonical object_ref/i)
    expect(migrationSql).toMatch(/INSERT INTO public\.board_scope/i)
    expect(migrationSql).toMatch(/FROM public\.task_board AS board/i)
    expect(migrationSql).toMatch(/WHERE board\.owner_type IN \('initiative', 'goal'\)/i)
    expect(migrationSql).toMatch(
      /ON CONFLICT \(tenant_id, board_id, scope_type, scope_object_ref_id\) DO NOTHING/i
    )

    const sql = executableSql(migrationSql)
    expect(sql).not.toMatch(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.object_ref\b/i)
    expect(sql).not.toMatch(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.task\b/i)
    expect(sql).not.toMatch(/\bALTER\s+TABLE\s+public\.(?:task_board|task)\b/i)
  })

  it('forces restricted-role tenant isolation and explicit privileges', () => {
    expect(migrationSql).toMatch(/ALTER TABLE public\.board_scope ENABLE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/ALTER TABLE public\.board_scope FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/REVOKE ALL ON TABLE public\.board_scope FROM PUBLIC/i)
    expect(migrationSql).toMatch(
      /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.board_scope TO sara_app/i
    )
    expect(migrationSql).toMatch(
      /CREATE POLICY sara_app_tenant_isolation ON public\.board_scope[\s\S]*FOR ALL TO sara_app[\s\S]*USING \(public\.app_can_access_tenant\(tenant_id\)\)[\s\S]*WITH CHECK \(public\.app_can_access_tenant\(tenant_id\)\)/i
    )
  })

  it('rolls back only BRD1 additive state', () => {
    expect(rollbackSql).toMatch(/to_regclass\('public\.board_scope'\) IS NOT NULL/i)
    expect(rollbackSql).toMatch(
      /to_regprocedure\('public\.board_scope_validate_object_type_v1\(\)'\) IS NOT NULL/i
    )
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.board_scope/i)
    expect(rollbackSql).toMatch(/DROP FUNCTION IF EXISTS public\.board_scope_/i)
    expect(rollbackSql).toMatch(
      /REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public\.board_scope FROM sara_app/i
    )

    const sql = executableSql(rollbackSql)
    expect(sql).not.toContain('primary_board_id')
    expect(sql).not.toMatch(
      /\b(?:ALTER TABLE|DROP TABLE|UPDATE|DELETE FROM)\s+(?:IF EXISTS\s+)?public\.(?:task_board|task)\b/i
    )
    expect(sql).not.toMatch(
      /\b(?:ALTER TABLE|DROP TABLE|UPDATE|DELETE FROM)\s+(?:IF EXISTS\s+)?public\.object_ref\b/i
    )
  })

  it('executes one reviewable SQL source through each transaction wrapper', async () => {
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
