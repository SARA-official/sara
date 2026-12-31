import { afterEach, describe, expect, it, vi } from 'vitest'
import { PostgresDialect, Kysely } from 'kysely'
import { sha256Digest } from '../artifacts/canonicalization'

const fixture = vi.hoisted(() => ({
  db: undefined as unknown,
  persist: vi.fn(),
}))
vi.mock('../config/database', () => ({ getDatabase: () => fixture.db, suppressDatabaseQueryLog: vi.fn() }))
vi.mock('../services/AssetService', () => ({
  AssetService: class { persistGeneratedArtifactText = fixture.persist },
}))
vi.mock('../services/DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: async (_ctx: unknown, fn: () => Promise<void>) => fn(),
}))
vi.mock('../services/TenantAccessService', () => ({ TenantAccessService: class {
  async resolveTenantContextFresh(input: { requestedTenantId: string }) { return { tenantId: input.requestedTenantId } }
} }))

import { extractArtifactSourceText } from '../artifacts/artifactSourceText'
import { runArtifactSourceTextBackfill } from './backfill-artifact-source-text'

describe('generated-only owner source-text backfill (3.5, offline)', () => {
  const tenant = '00000000-0000-4000-8000-000000000001'
  const owner = '00000000-0000-4000-8000-000000000002'
  const originalUrl = process.env.DATABASE_URL
  const originalExitCode = process.exitCode
  afterEach(() => {
    vi.restoreAllMocks()
    process.env.DATABASE_URL = originalUrl
    process.exitCode = originalExitCode
  })

  it.each([false, true])('counts all missing outputs across pages and preserves existing text (execute=%s)', async execute => {
    process.env.DATABASE_URL = 'postgresql://offline:offline@127.0.0.1:55322/postgres'
    const source = { schema: 'document.v1', title: 'TEST 3.5',
      blocks: [{ block: 'paragraph', text: 'TEST enthält die Zahl 161.' }] }
    const manifest = { ...source, $digest: sha256Digest(source), coverage: { status: 'unknown' } }
    const ids = Array.from({ length: 27 }, (_, index) => `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`)
    const text = new Map<string, string>([[ids[0]!, 'TEST existing text must survive']])
    const records: Array<Record<string, unknown>> = []
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { records.push(JSON.parse(String(chunk))); return true })
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    // Kysely compiles the production SQL; only its database executor is replaced.
    const compiler = new Kysely({ dialect: new PostgresDialect({ pool: {} as never }) })
    const queries: Array<{ sql: string; parameters: readonly unknown[] }> = []
    fixture.db = {
      getExecutor: () => ({
        transformQuery: (node: unknown) => node,
        compileQuery: (node: never) => compiler.getExecutor().compileQuery(node, { queryId: 'offline' }),
        executeQuery: async (query: { sql: string; parameters: readonly unknown[] }) => {
          queries.push(query)
          if (query.sql.includes('current_database()')) return { rows: [{ database: 'postgres' }] }
          if (query.sql.includes('WITH scoped')) return { rows: [{ outputs: 27, slide_images: 0,
            readable_primary: 27, missing_primary: 27 - text.size, by_artifact_kind: [] }] }
          if (query.sql.includes('SELECT version.id FROM')) {
            const cursor = query.parameters.find(value => typeof value === 'string' && ids.includes(value)) as string | undefined
            return { rows: ids.filter(id => !text.has(id) && (!cursor || id > cursor)).slice(0, 25).map(id => ({ id })) }
          }
          if (query.sql.includes('revision.source_manifest AS manifest')) {
            return { rows: [{ type: 'document', title: source.title, manifest }] }
          }
          throw new Error('Unexpected offline SQL')
        },
      }),
      destroy: vi.fn(async () => {}),
    }
    fixture.persist.mockReset().mockImplementation(async input => {
      expect(input).toMatchObject({ tenantId: tenant, ownerUserId: owner })
      const extracted = extractArtifactSourceText(input.artifactType, input.sourceManifest, input.title)
      expect(extracted?.text).toContain('161')
      text.set(input.assetVersionId, extracted!.text)
      return true
    })
    await runArtifactSourceTextBackfill(['--tenant', tenant, '--owner', owner,
      ...(execute ? ['--execute', '--expected-database', '127.0.0.1:55322/postgres'] : [])])
    const before = records.find(record => record.phase === 'before')!
    const after = records.find(record => record.phase === 'after')!
    expect(before.missing_primary).toBe(26)
    expect(after).toMatchObject({ missing_primary: execute ? 0 : 26, complete_scan: true,
      examined_missing_versions: 26, readable_sources: 26, failures: 0, backfill_complete: execute })
    expect(fixture.persist).toHaveBeenCalledTimes(execute ? 26 : 0)
    expect(text.get(ids[0]!)).toBe('TEST existing text must survive')
    // Every population, page and source query binds this tenant and owner. No upload/OCR path.
    for (const query of queries.filter(query => !query.sql.includes('current_database()'))) {
      expect(query.parameters).toContain(tenant)
      expect(query.parameters).toContain(owner)
    }
    expect(queries.filter(query => query.sql.includes('SELECT version.id FROM'))).toHaveLength(3)
    expect(process.exitCode).toBe(originalExitCode)
  })
})
