import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260710_evidence_dossier_v1'

const dossierTables = [
  'evidence_dossier',
  'evidence_dossier_claim',
  'evidence_dossier_chain',
  'evidence_dossier_file',
  'evidence_dossier_person',
  'evidence_dossier_false_positive',
  'evidence_dossier_limitation',
  'evidence_dossier_reproduction_step',
]

describe('evidence dossier migration', () => {
  it('creates the complete tenant-scoped artifact store with RLS and app grants', () => {
    for (const table of dossierTables) {
      expect(migrationSql).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table}`, 'i'))
      expect(migrationSql).toMatch(
        new RegExp(`ALTER TABLE public\\.${table} FORCE ROW LEVEL SECURITY`, 'i')
      )
      expect(migrationSql).toMatch(
        new RegExp(`GRANT SELECT, INSERT, UPDATE, DELETE ON public\\.${table} TO sara_app`, 'i')
      )
    }

    expect(migrationSql).toMatch(/UNIQUE \(tenant_id, id\)/i)
    expect(migrationSql.match(/FOREIGN KEY \(tenant_id, dossier_id\)/gi)).toHaveLength(7)
    expect(migrationSql).toMatch(/FOREIGN KEY \(tenant_id, workplanner_run_id\)/i)
    expect(migrationSql.match(/app_can_access_tenant\(tenant_id\)/gi)).toHaveLength(16)
  })

  it('bounds lifecycle and claim states and preserves dossier-level quality metadata', () => {
    expect(migrationSql).toMatch(
      /status IN \('draft', 'running', 'partial', 'completed', 'failed', 'cancelled'\)/i
    )
    expect(migrationSql).toMatch(
      /status IN \('supported', 'partially_supported', 'unknown', 'contradicted'\)/i
    )
    expect(migrationSql).toMatch(/trust_score >= 0 AND trust_score <= 1/i)
    expect(migrationSql).toMatch(/freshness_status IN \('current', 'stale', 'mixed', 'unknown'\)/i)
    expect(migrationSql).toMatch(
      /contradiction_status IN \('none', 'present', 'unresolved', 'unknown'\)/i
    )
    expect(migrationSql).toMatch(/jsonb_typeof\(coverage_limits_json\) = 'object'/i)
    expect(migrationSql).toMatch(/jsonb_typeof\(generation_metadata_json\) = 'object'/i)
    expect(migrationSql).toMatch(/jsonb_typeof\(recommended_next_actions_json\) = 'array'/i)
  })

  it('requires evidence for supported claims and visual pages for supported visual claims', () => {
    expect(migrationSql).toMatch(
      /status <> 'supported' OR jsonb_array_length\(evidence_refs_json\) > 0/i
    )
    expect(migrationSql).toMatch(/claim_type NOT IN \('visual_signature', 'visual_stamp'\)/i)
    expect(migrationSql).toMatch(/jsonb_array_length\(visual_page_refs_json\) > 0/i)
  })

  it('rolls back only the additive dossier objects', () => {
    for (const table of dossierTables) {
      expect(rollbackSql).toMatch(new RegExp(`DROP TABLE IF EXISTS public\\.${table}`, 'i'))
    }

    expect(rollbackSql).not.toMatch(/DELETE FROM/i)
    expect(rollbackSql).not.toMatch(
      /DROP TABLE IF EXISTS public\.(tenant|workplanner_run|tool_broker_run)/i
    )
  })
})
