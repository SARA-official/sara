import { describe, expect, it, vi } from 'vitest'

import {
  down,
  migrationSql,
  rollbackSql,
  up,
} from '../migrations/20260713_brd2_02_board_membership_v1'

function executableSql(statement: string): string {
  return statement.replace(/--.*$/gm, '')
}

describe('BRD2 Board membership migration', () => {
  it('adds the exact durable membership and origin contract', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.board_membership \(/i)
    for (const column of [
      'id UUID PRIMARY KEY DEFAULT gen_random_uuid()',
      'tenant_id UUID NOT NULL',
      'board_id UUID NOT NULL',
      'object_ref_id UUID NOT NULL',
      'is_active BOOLEAN NOT NULL DEFAULT FALSE',
      "resolved_effect TEXT NOT NULL DEFAULT 'none'",
      'winning_origin_kind TEXT NULL',
      'winning_origin_id UUID NULL',
      'version BIGINT NOT NULL DEFAULT 1',
      'resolved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
    ]) {
      expect(migrationSql).toContain(column)
    }
    expect(migrationSql).toMatch(
      /board_membership_identity_unique UNIQUE \(tenant_id, board_id, object_ref_id\)/i
    )
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(board_id, tenant_id\)[\s\S]*REFERENCES public\.task_board\(id, tenant_id\)/i
    )
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(tenant_id, object_ref_id\)[\s\S]*REFERENCES public\.object_ref\(tenant_id, id\)/i
    )
    expect(migrationSql).toMatch(/resolved_effect IN \('include', 'exclude', 'none'\)/i)

    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.board_membership_origin \(/i)
    expect(migrationSql).toMatch(/origin_kind IN \('legacy_primary', 'explicit', 'scope'\)/i)
    expect(migrationSql).toMatch(/effect IN \('include', 'exclude'\)/i)
    expect(migrationSql).toMatch(/UNIQUE \(tenant_id, membership_id, origin_key\)/i)
    expect(migrationSql).toMatch(/origin_key = 'scope:' \|\| board_scope_id::text/i)
    expect(migrationSql).toMatch(
      /board_membership_winner_origin_fkey[\s\S]*DEFERRABLE INITIALLY DEFERRED/i
    )
  })

  it('adds only the minimal system view identity and position relation', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.board_view \(/i)
    expect(migrationSql).toMatch(/key TEXT NOT NULL DEFAULT 'legacy-kanban'/i)
    expect(migrationSql).toMatch(/view_type TEXT NOT NULL DEFAULT 'kanban'/i)
    expect(migrationSql).toMatch(/is_system BOOLEAN NOT NULL DEFAULT TRUE/i)
    expect(migrationSql).toMatch(/board_view_identity_unique UNIQUE \(tenant_id, board_id, key\)/i)
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.board_view_item_position \(/i)
    expect(migrationSql).toMatch(/UNIQUE \(tenant_id, view_id, membership_id, group_key\)/i)
    expect(migrationSql).toMatch(/position >= 0/i)
    expect(migrationSql).toMatch(
      /board_view_item_position_validate_v1[\s\S]*membership\.board_id = view_record\.board_id/i
    )

    expect(migrationSql).toMatch(
      /CREATE TRIGGER task_board_ensure_legacy_kanban_view[\s\S]*AFTER INSERT ON public\.task_board/i
    )
    expect(migrationSql).toMatch(
      /INSERT INTO public\.board_view[\s\S]*FROM public\.task_board AS board[\s\S]*ON CONFLICT \(tenant_id, board_id, key\) DO NOTHING/i
    )
    expect(migrationSql).not.toMatch(/INSERT INTO public\.board_view_item_position/i)
  })

  it('owns one locked canonical resolver with the frozen precedence', () => {
    expect(migrationSql).toMatch(
      /FUNCTION public\.board_membership_resolve_v1\([\s\S]*FOR NO KEY UPDATE/i
    )
    expect(migrationSql).not.toMatch(/FOR UPDATE\s*;/i)
    const precedence = [
      "origin.origin_kind = 'pinned' AND origin.effect = 'include' THEN 600",
      "origin.origin_kind = 'legacy_primary' AND origin.effect = 'include' THEN 500",
      "origin.origin_kind = 'explicit' AND origin.effect = 'exclude' THEN 400",
      "origin.origin_kind = 'explicit' AND origin.effect = 'include' THEN 300",
      "origin.origin_kind = 'scope' AND origin.effect = 'exclude' THEN 200",
      "origin.origin_kind = 'scope' AND origin.effect = 'include' THEN 100",
    ]
    let previous = -1
    for (const contract of precedence) {
      const current = migrationSql.indexOf(contract)
      expect(current).toBeGreaterThan(previous)
      previous = current
    }
    expect(migrationSql).toMatch(/winner_effect := 'none'/i)
    expect(migrationSql).toMatch(/version = membership\.version \+ 1/i)
    expect(migrationSql).toMatch(
      /CREATE TRIGGER board_membership_origin_resolve[\s\S]*AFTER INSERT OR UPDATE OR DELETE/i
    )
    expect(migrationSql).toMatch(
      /REVOKE ALL ON FUNCTION public\.board_membership_resolve_v1\(UUID, UUID\) FROM PUBLIC/i
    )
    expect(migrationSql).toMatch(
      /GRANT EXECUTE ON FUNCTION public\.board_membership_resolve_v1\(UUID, UUID\) TO sara_app/i
    )
  })

  it('backfills legacy and scope origins with the locked descendant semantics', () => {
    expect(migrationSql).toMatch(
      /task_record\.board_id IS NOT NULL[\s\S]*ON CONFLICT \(tenant_id, board_id, object_ref_id\) DO NOTHING/i
    )
    expect(migrationSql).toMatch(
      /scope\.scope_type = 'initiative'[\s\S]*task_record\.initiative_id = scope_ref\.object_id[\s\S]*scope\.include_descendants OR task_record\.goal_id IS NULL/i
    )
    expect(migrationSql).toMatch(
      /scope\.scope_type = 'goal'[\s\S]*task_record\.goal_id = scope_ref\.object_id/i
    )
    expect(migrationSql).toMatch(
      /SELECT\s+task_record\.tenant_id,\s+task_record\.board_id,\s+membership\.id,\s+'legacy_primary',\s+'include',\s+'legacy_primary',\s+NULL,\s+NULL\s+FROM public\.task AS task_record/i
    )
    expect(migrationSql).toMatch(/'scope:' \|\| scope\.id::text/i)
    expect(migrationSql).toMatch(
      /ON CONFLICT \(tenant_id, membership_id, origin_key\) DO UPDATE[\s\S]*WHERE board_membership_origin\.effect IS DISTINCT FROM EXCLUDED\.effect/i
    )
    expect(migrationSql).toMatch(/board_scope_mode_check[\s\S]*mode IN \('include', 'exclude'\)/i)
    expect(migrationSql).toMatch(
      /board_membership_origin_validate_v1[\s\S]*task_record\.board_id = NEW\.board_id/i
    )
    expect(migrationSql).toMatch(
      /board_membership_origin_validate_v1[\s\S]*scope\.scope_type = 'initiative'[\s\S]*scope\.include_descendants OR task_record\.goal_id IS NULL[\s\S]*scope\.scope_type = 'goal'[\s\S]*task_record\.goal_id = scope_ref\.object_id/i
    )
    expect(migrationSql).toMatch(
      /scope\.scope_type = 'goal' AND scope_ref\.object_type = 'initiative_goal'/i
    )
    expect(migrationSql).toMatch(/applicable Board scope lacks its exact derived origin\/effect/i)
    expect(migrationSql).toMatch(/does not match canonical origin resolution/i)

    const executable = executableSql(migrationSql)
    expect(executable).not.toMatch(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.task\b/i)
    expect(executable).not.toContain('primary_board_id')
  })

  it('locks source/replay writes, fails closed on RLS filtering, and protects identity keys', () => {
    expect(migrationSql).toMatch(/SET LOCAL row_security = off/i)
    expect(migrationSql).toMatch(
      /LOCK TABLE\s+public\.task_board,\s+public\.task,\s+public\.board_scope,\s+public\.object_ref\s+IN SHARE MODE/i
    )
    expect(migrationSql).toMatch(
      /LOCK TABLE\s+public\.board_membership,\s+public\.board_membership_origin,\s+public\.board_view,\s+public\.board_view_item_position\s+IN SHARE MODE/i
    )
    for (const trigger of [
      'board_membership_identity_immutable',
      'board_membership_origin_identity_immutable',
      'board_view_identity_immutable',
      'board_view_item_position_identity_immutable',
    ]) {
      expect(migrationSql).toContain(`CREATE TRIGGER ${trigger}`)
    }
    expect(migrationSql).toMatch(
      /ALTER TABLE public\.board_membership NO FORCE ROW LEVEL SECURITY;[\s\S]*ALTER TABLE public\.board_membership DISABLE ROW LEVEL SECURITY;/i
    )
    expect(migrationSql).toMatch(
      /ALTER TABLE public\.board_scope ENABLE ROW LEVEL SECURITY;[\s\S]*ALTER TABLE public\.board_scope FORCE ROW LEVEL SECURITY;/i
    )
  })

  it('forces tenant RLS and explicit restricted-role grants on every new table', () => {
    for (const table of [
      'board_membership',
      'board_membership_origin',
      'board_view',
      'board_view_item_position',
    ]) {
      expect(migrationSql).toMatch(
        new RegExp(`ALTER TABLE public\\.${table} FORCE ROW LEVEL SECURITY`, 'i')
      )
      expect(migrationSql).toMatch(
        new RegExp(
          `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\\.${table} TO sara_app`,
          'i'
        )
      )
      expect(migrationSql).toMatch(
        new RegExp(
          `CREATE POLICY sara_app_tenant_isolation ON public\\.${table}[\\s\\S]*app_can_access_tenant\\(tenant_id\\)`,
          'i'
        )
      )
    }
  })

  it('guards destructive down and retains integrity repair and FK validation', () => {
    expect(rollbackSql).toMatch(/SET LOCAL row_security = off/i)
    expect(rollbackSql).toMatch(/LOCK TABLE public\.task_board IN SHARE MODE/i)
    expect(rollbackSql).toMatch(/LOCK TABLE public\.board_membership_origin IN SHARE MODE/i)
    expect(rollbackSql).toMatch(/LOCK TABLE public\.board_view_item_position IN SHARE MODE/i)
    expect(rollbackSql).toMatch(
      /ALTER TABLE public\.board_membership_origin NO FORCE ROW LEVEL SECURITY/i
    )
    expect(rollbackSql).toMatch(/origin_kind = 'explicit'/i)
    expect(rollbackSql).toMatch(/EXISTS \(SELECT 1 FROM public\.board_view_item_position\)/i)
    expect(rollbackSql).toMatch(/board_scope WHERE mode = 'exclude'/i)
    expect(rollbackSql).toMatch(/USING ERRCODE = '55000'/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.board_membership_origin/i)
    expect(rollbackSql).toMatch(/ADD CONSTRAINT board_scope_mode_check CHECK \(mode = 'include'\)/i)
    expect(rollbackSql).toMatch(
      /DROP FUNCTION IF EXISTS public\.board_identity_keys_immutable_v1\(\)/i
    )

    const executable = executableSql(rollbackSql)
    expect(executable).not.toMatch(
      /\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.(?:task|task_board|object_ref)\b/i
    )
    expect(executable).not.toMatch(/VALIDATE CONSTRAINT|NOT VALID/i)
    expect(executable).not.toMatch(/DROP INDEX[^;]*(?:object_ref|task_board)/i)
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
