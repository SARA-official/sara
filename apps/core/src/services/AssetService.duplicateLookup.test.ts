import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { AssetNotFoundError, AssetService } from './AssetService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'

vi.mock('../config/env', () => ({
  env: { SARA_CORE_API_ONLY: true },
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
}))

const TENANT = '00000000-0000-4000-8000-000000000001'
const OWNER = '00000000-0000-4000-8000-000000000002'

function scriptedDb(rowsFor: (query: CompiledQuery) => unknown[]) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows: rowsFor(query) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('AssetService duplicate lookup', () => {
  it('returns every exact current owner match and scopes the statement to tenant and actor', async () => {
    const digest = 'a'.repeat(64)
    const match = (id: string, day: number) => ({
      asset_id: id,
      title: null,
      original_filename: 'notes.mp3',
      created_at: new Date(`2026-10-0${day}T10:00:00.000Z`),
      mime: 'audio/mpeg',
      size_bytes: 100,
    })
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('to_regclass')) return [{ present: true }]
      return [match('00000000-0000-4000-8000-000000000010', 1), match('00000000-0000-4000-8000-000000000011', 2)]
    })
    const result = await runWithDatabaseTenantContext({ tenantId: TENANT, userId: OWNER }, () =>
      new AssetService(db).findDuplicateAsset({
        tenant_id: TENANT,
        actor_id: OWNER,
        name: 'notes.mp3',
        size_bytes: 100,
        mime: 'audio/mpeg',
        fingerprint: digest,
        fingerprint_kind: 'full_sha256',
        fingerprint_authority: 'server',
      })
    )

    expect(result).toMatchObject({ status: 'checked', matches_count: 2 })
    expect(result.matches.map((row) => row.confidence)).toEqual(['exact', 'exact'])
    const query = queries[1]!
    expect(query.sql).toContain('"a"."tenant_id" =')
    expect(query.sql).toContain('"a"."owner_id" =')
    expect(query.sql).toContain('"a"."deleted_at" is null')
    expect(query.sql).toContain('"av"."deleted_at" is null')
    expect(query.sql).toContain('"av"."version_number" = "a"."current_version"')
    expect(query.parameters).toContain(TENANT)
    expect(query.parameters).toContain(OWNER)
    expect(query.parameters).toContain(digest)
  })

  it('returns unavailable without searching when the required fingerprint index is absent', async () => {
    const { db, queries } = scriptedDb(() => [{ present: false }])
    const result = await new AssetService(db).findDuplicateAsset({
      tenant_id: TENANT,
      actor_id: OWNER,
      name: 'notes.mp3',
      size_bytes: 100,
      fingerprint: 'b'.repeat(64),
      fingerprint_kind: 'full_sha256',
      fingerprint_authority: 'server',
    })
    expect(result).toEqual({ status: 'unavailable', matches: [], matches_count: 0 })
    expect(queries).toHaveLength(1)
  })

  it('never upgrades a client candidate digest to an exact match', async () => {
    const candidate = 'e'.repeat(64)
    const { db } = scriptedDb((query) => {
      if (query.sql.includes('to_regclass')) return [{ present: true }]
      return [{
        asset_id: '00000000-0000-4000-8000-000000000013',
        title: null,
        original_filename: 'notes.mp3',
        created_at: new Date('2026-10-02T10:00:00.000Z'),
        mime: 'audio/mpeg',
        size_bytes: '100',
      }]
    })
    const result = await new AssetService(db).findDuplicateAsset({
      tenant_id: TENANT,
      actor_id: OWNER,
      name: 'notes.mp3',
      size_bytes: 100,
      fingerprint: candidate,
      fingerprint_kind: 'full_sha256',
      fingerprint_authority: 'candidate',
    })
    expect(result.matches).toMatchObject([{ confidence: 'probable', size_bytes: 100 }])
    expect(typeof result.matches[0]?.size_bytes).toBe('number')
  })

  it('keeps canonical mailbox readability predicates inside the materialized transcript candidates', async () => {
    const mailboxAccess = {
      tenantId: TENANT,
      mailboxOwnerUserId: OWNER,
      hasActiveMailbox: true,
    }
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('to_regclass')) return [{ present: true }]
      if (query.sql.includes('WITH matching_versions')) return []
      return [{
        id: '00000000-0000-4000-8000-000000000014',
        title: 'notes',
        original_filename: 'notes.mp3',
        asset_version_id: '10000000-0000-4000-8000-000000000014',
        checksum: 'f'.repeat(64),
        size_bytes: 100,
      }]
    })
    const result = await new AssetService(db).findAudioPresentationTranscript({
      tenantId: TENANT,
      userId: OWNER,
      assetId: '00000000-0000-4000-8000-000000000014',
      mailbox_access: mailboxAccess,
    })
    expect(result).toEqual({ status: 'checked', source: null })
    const candidateSql = queries.find((query) => query.sql.includes('WITH matching_versions'))
    expect(candidateSql?.sql).toContain('email_attachment')
    expect(candidateSql?.sql).toContain('COALESCE')
    expect(candidateSql?.parameters).toContain(TENANT)
    expect(candidateSql?.parameters).toContain(OWNER)
  })

  it('reports a foreign owner/tenant candidate as absent under the authenticated query scope', async () => {
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('to_regclass')) return [{ present: true }]
      // The fixture contains only a same-checksum foreign asset. The SQL must scope it away.
      return query.parameters.includes(TENANT) && query.parameters.includes(OWNER)
        ? []
        : [{
            asset_id: '00000000-0000-4000-8000-000000000099',
            title: 'foreign.mp3',
            original_filename: 'foreign.mp3',
            created_at: new Date('2026-10-01T10:00:00.000Z'),
            mime: 'audio/mpeg',
            size_bytes: 100,
          }]
    })
    const result = await runWithDatabaseTenantContext({ tenantId: TENANT, userId: OWNER }, () =>
      new AssetService(db).findDuplicateAsset({
        tenant_id: TENANT,
        actor_id: OWNER,
        name: 'foreign.mp3',
        size_bytes: 100,
        fingerprint: 'c'.repeat(64),
        fingerprint_kind: 'full_sha256',
        fingerprint_authority: 'server',
      })
    )

    expect(result).toEqual({ status: 'checked', matches: [], matches_count: 0 })
    expect(queries[1]!.sql).toContain('"a"."tenant_id" =')
    expect(queries[1]!.sql).toContain('"a"."owner_id" =')
  })

  it('keeps a persisted upload successful when its optional duplicate lookup fails', async () => {
    const { db } = scriptedDb(() => {
      throw new Error('injected query failure')
    })
    const service = new AssetService(db)
    const result = await (
      service as unknown as {
        duplicateOfUploadedAsset: (input: {
          tenant_id: string
          actor_id: string
          asset_id: string
          name: string
          size_bytes: number
          mime: string
          checksum: string
        }) => Promise<{ duplicate_check_status: string; duplicate_of: unknown }>
      }
    ).duplicateOfUploadedAsset({
      tenant_id: TENANT,
      actor_id: OWNER,
      asset_id: '00000000-0000-4000-8000-000000000012',
      name: 'notes.mp3',
      size_bytes: 100,
      mime: 'audio/mpeg',
      checksum: 'd'.repeat(64),
    })
    expect(result).toEqual({ duplicate_check_status: 'unavailable', duplicate_of: null })
  })

  it('rejects cross-asset transcript reuse when either full checksum is absent', async () => {
    const { db } = scriptedDb((query) => {
      if (query.sql.includes('to_regclass')) return [{ present: true }]
      return [{
        source_version_id: '10000000-0000-4000-8000-000000000001',
        target_version_id: '10000000-0000-4000-8000-000000000002',
        source_checksum: null,
        target_checksum: null,
        source_size: 100,
        target_size: 100,
      }]
    })
    await expect(
      new AssetService(db).copyAudioPresentationTranscript({
        tenantId: TENANT,
        userId: OWNER,
        sourceAssetId: '00000000-0000-4000-8000-000000000001',
        targetAssetId: '00000000-0000-4000-8000-000000000002',
      })
    ).rejects.toBeInstanceOf(AssetNotFoundError)
  })

  it('rechecks source and target mailbox readability before copying a transcript', async () => {
    const { db, queries } = scriptedDb((query) => {
      if (query.sql.includes('SELECT ia.id')) return [{ id: 'mailbox' }]
      return []
    })
    await expect(
      new AssetService(db).copyAudioPresentationTranscript({
        tenantId: TENANT,
        userId: OWNER,
        sourceAssetId: '00000000-0000-4000-8000-000000000001',
        targetAssetId: '00000000-0000-4000-8000-000000000002',
      })
    ).rejects.toBeInstanceOf(AssetNotFoundError)
    const pairQuery = queries.find((query) => query.sql.includes('source_version_id'))
    expect(pairQuery?.sql).toContain('email_attachment')
    expect(pairQuery?.sql).toContain('COALESCE')
    expect(pairQuery?.sql.match(/email_attachment/g)?.length).toBeGreaterThan(1)
    expect(pairQuery?.sql).toContain('"source"."work_capture_id"')
    expect(pairQuery?.sql).toContain('"target"."work_capture_id"')
    expect(pairQuery?.parameters).toContain(TENANT)
    expect(pairQuery?.parameters).toContain(OWNER)
  })
})
