import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const repoRoot = join(__dirname, '../../../../../..')
const designPath = join(repoRoot, 'docs/agent0826/draft-sql/DRAFT_agent_subprocess_result_v1.sql')
const draft = readFileSync(designPath, 'utf8')

describe('P11 inert subprocess result migration', () => {
  it('defines the exact terminal result and durable delivery outbox contract', () => {
    for (const column of [
      'subprocess_id',
      'terminal_status',
      'result_json',
      'evidence_refs_json',
      'artifact_refs_json',
      'created_refs_json',
      'unresolved_json',
      'next_actions_json',
      'schema_valid',
      'outbox_state',
      'attempt',
      'next_attempt_at',
      'lease_owner',
      'lease_generation',
      'lease_until',
      'blocked_reason',
      'created_at',
      'delivered_at',
    ]) {
      expect(draft).toContain(column)
    }
    expect(draft).toContain('subprocess_id uuid NOT NULL UNIQUE')
    expect(draft).toContain('FOREIGN KEY (tenant_id, subprocess_id)')
    expect(draft).toContain("terminal_status <> 'completed' OR schema_valid")
    expect(draft).not.toMatch(/CHECK\s*\([^)]*\bIN\s*\(/isu)
  })

  it('keeps the terminal payload immutable while permitting fenced outbox mechanics', () => {
    expect(draft).toContain('agent_subprocess_result_payload_immutable_v1')
    expect(draft).toContain('NEW.result_json IS DISTINCT FROM OLD.result_json')
    expect(draft).toContain('NEW.schema_valid IS DISTINCT FROM OLD.schema_valid')
    expect(draft).toContain(
      'GRANT SELECT, INSERT, UPDATE ON TABLE public.agent_subprocess_result TO sara_app'
    )
    expect(draft).not.toMatch(/GRANT[^;]*DELETE[^;]*agent_subprocess_result/iu)
  })

  it('forces tenant RLS and exposes explicit pending, reclaim, and blocked indexes', () => {
    expect(draft).toContain('ENABLE ROW LEVEL SECURITY')
    expect(draft).toContain('FORCE ROW LEVEL SECURITY')
    expect(draft).toContain('USING (tenant_id = public.app_current_tenant_id())')
    expect(draft).toContain('WITH CHECK (tenant_id = public.app_current_tenant_id())')
    expect(draft).toContain('agent_subprocess_result_pending_delivery_idx')
    expect(draft).toContain('agent_subprocess_result_expired_delivery_idx')
    expect(draft).toContain('agent_subprocess_result_blocked_visibility_idx')
  })

  it('stays outside migration scans and binds its archive record to the retired Schema V1 path', () => {
    expect(designPath).toContain('/docs/agent0826/draft-sql/DRAFT_agent_subprocess_result_v1.sql')
    expect(
      existsSync(join(repoRoot, 'database/forward/migrations/DRAFT_agent_subprocess_result_v1.sql'))
    ).toBe(false)
    expect(
      existsSync(join(repoRoot, 'supabase/migrations/DRAFT_agent_subprocess_result_v1.sql'))
    ).toBe(false)
    const migrationId = '20260912070000_agent_subprocess_result_v1'
    const migrationPath = `database/forward/migrations/${migrationId}.sql`
    const migrationSha = 'd781afc2594c63bc3a4fa530b1e5b611db8bc7a8931b56696499e8303962fd49'
    const forwardManifest = JSON.parse(
      readFileSync(join(repoRoot, 'database/forward/manifest.json'), 'utf8')
    )
    const cutoverManifest = JSON.parse(
      readFileSync(join(repoRoot, 'database/cutover/schema-v1/manifest.json'), 'utf8')
    )
    expect(forwardManifest.migrations).toContainEqual(
      expect.objectContaining({ id: migrationId, path: migrationPath, sha256: migrationSha })
    )
    expect(cutoverManifest.steps).toContainEqual(
      expect.objectContaining({
        id: migrationId,
        source_path: migrationPath,
        source_sha256: migrationSha,
      })
    )

    const reviewed = readFileSync(
      join(repoRoot, 'scripts/db-forward-shared/reviewed-migrations.mjs'),
      'utf8'
    )
    const reviewedEntryStart = reviewed.indexOf(`'${migrationId}': Object.freeze({`)
    const reviewedEntryEnd = reviewed.indexOf('\n  }),', reviewedEntryStart)
    expect(reviewedEntryStart).toBeGreaterThanOrEqual(0)
    expect(reviewedEntryEnd).toBeGreaterThan(reviewedEntryStart)
    expect(reviewed.slice(reviewedEntryStart, reviewedEntryEnd)).toContain(
      `sha256: '${migrationSha}'`
    )
    expect(readFileSync(join(repoRoot, 'database/schema-v1/schema.sql'), 'utf8')).toContain(
      'CREATE TABLE public.agent_subprocess_result ('
    )

    const retirement = readFileSync(
      join(repoRoot, 'scripts/db-forward-shared/retirement.mjs'),
      'utf8'
    )
    expect(retirement).toContain("to_regclass('public.agent_subprocess_dispatch') IS NOT NULL")
    expect(retirement).toContain("to_regclass('public.agent_subprocess_result') IS NOT NULL")
    expect(retirement).toContain('SARA_SCHEMA_V1_ACTIVE_ARCHIVED_MUTATION_DENIED')

    const legacyCli = readFileSync(join(repoRoot, 'scripts/db-forward-shared/cli.mjs'), 'utf8')
    expect(legacyCli).toContain(
      'if (DATABASE_MUTATION_MODES.has(mode)) {\n    await assertLegacyMutationTargetIsPreSchemaV1({ transport })'
    )
    const mutationFence = legacyCli.indexOf('await assertLegacyMutationTargetIsPreSchemaV1({')
    const archiveLoad = legacyCli.indexOf('const baselineManifestPath = optional(', mutationFence)
    expect(mutationFence).toBeGreaterThanOrEqual(0)
    expect(archiveLoad).toBeGreaterThan(mutationFence)
  })
})
