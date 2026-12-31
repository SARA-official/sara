import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const repoRoot = join(__dirname, '../../../../../..')
const designPath = join(repoRoot, 'docs/agent0826/draft-sql/DRAFT_agent_subprocess_dispatch_v1.sql')
const progressPath = join(
  repoRoot,
  'docs/progress/p10-subprocess-productive-foundation-2026-08-14.md'
)

describe('P10 deferred subprocess dispatch migration', () => {
  it('keeps one byte-exact design artifact outside every migration scan directory', () => {
    const sql = readFileSync(designPath)
    expect(createHash('sha256').update(sql).digest('hex')).toBe(
      'e0073ced0db2769d6426729c5bca8370483a113b871fa5ba9e169badcec107d5'
    )
    expect(
      existsSync(
        join(repoRoot, 'database/forward/migrations/DRAFT_agent_subprocess_dispatch_v1.sql')
      )
    ).toBe(false)
    expect(
      existsSync(join(repoRoot, 'supabase/migrations/DRAFT_agent_subprocess_dispatch_v1.sql'))
    ).toBe(false)
  })

  it('binds the immutable archive entry to Schema V1 while active legacy aliases refuse mutation', () => {
    const migrationId = '20260912060000_agent_subprocess_dispatch_v1'
    const migrationPath = `database/forward/migrations/${migrationId}.sql`
    const migrationSha = '51cf48fc55e8abf9d75a22fb2eb3bfceef06e505fdd82e24a31e798b22aee9c7'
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
      'CREATE TABLE public.agent_subprocess_dispatch ('
    )

    const packageScripts = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts
    for (const alias of [
      'db:demo:provision',
      'db:forward-shared',
      'db:forward-shared:calibrate-child',
      'db:forward-shared:calibrate-chain',
      'db:forward-shared:finalize-chain',
      'db:forward-shared:provision-restore-template',
      'supabase:start',
    ]) {
      expect(packageScripts[alias]).toBe(
        `node scripts/db-forward-shared/refuse-legacy-mutation.mjs ${alias}`
      )
    }
  })

  it('records the original artifact provenance and exact SQL hash', () => {
    const progress = readFileSync(progressPath, 'utf8')
    expect(progress).toContain('c60335d2b')
    expect(progress).toContain('agent/agent0826-p10-subprocess-draft-artifact-20260815')
    expect(progress).toContain('e0073ced0db2769d6426729c5bca8370483a113b871fa5ba9e169badcec107d5')
  })
})
