import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const download = vi.hoisted(() => vi.fn())
vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({ storage: { from: () => ({ download }) } }),
}))

import type { AssetVersionStatus, Database } from '../config/database'
import { AssetService } from './AssetService'

/**
 * Artifact export downloads (GET /api/artifact-outputs/:id/content) and PPTX figure embedding
 * both read sealed output bytes through `readPersistedVersion`. Generated PDF/DOCX/SVG/PNG
 * versions sit in `processing` while their derivative jobs (previews, text extraction, image
 * variants) are pending; only PPTX (no post-upload jobs) goes straight to `ready`. The read must
 * serve every byte-complete version to its own tenant and nothing to a foreign tenant.
 */

const OWNER_TENANT = '00000000-0000-4000-8000-000000000001'
const FOREIGN_TENANT = '00000000-0000-4000-8000-0000000000ff'

interface VersionFixture {
  id: string
  tenant_id: string
  status: AssetVersionStatus
}

/**
 * A scripted driver that applies the statement's own tenant / version / status predicates to
 * one fixture row, so the test fails if the compiled filter refuses a byte-complete version.
 */
function scriptedDb(fixture: VersionFixture) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const params = query.parameters as unknown[]
        const sql = query.sql
        const paramAt = (pattern: RegExp): unknown[] => {
          const match = pattern.exec(sql)
          if (!match) return []
          return [...match[1].matchAll(/\$(\d+)/g)].map((m) => params[Number(m[1]) - 1])
        }
        const tenants = paramAt(/"a"\."tenant_id" = (\$\d+)/)
        const ids = paramAt(/"av"\."id" = (\$\d+)/)
        const statuses = [
          ...paramAt(/"av"\."status" = (\$\d+)/),
          ...paramAt(/"av"\."status" in \(([^)]*)\)/),
        ]
        const matches =
          tenants.includes(fixture.tenant_id) &&
          ids.includes(fixture.id) &&
          statuses.includes(fixture.status)
        return {
          rows: matches
            ? [
                {
                  storage_bucket: 'assets',
                  storage_path: `tenant/${fixture.tenant_id}/asset/x/v/1/out`,
                  checksum: 'abc123',
                },
              ]
            : [],
        }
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

const BYTES = Buffer.from('rendered-output')

beforeEach(() => {
  download.mockReset()
  download.mockResolvedValue({
    data: { arrayBuffer: async () => BYTES.buffer.slice(BYTES.byteOffset, BYTES.byteOffset + BYTES.byteLength) },
    error: null,
  })
})

describe('AssetService.readPersistedVersion — artifact output bytes', () => {
  // Status as measured on Demo for one render operation: pdf/docx/svg/png `processing`, pptx `ready`.
  const formats: Array<[string, AssetVersionStatus]> = [
    ['pdf', 'processing'],
    ['docx', 'processing'],
    ['svg', 'processing'],
    ['png', 'processing'],
    ['pptx', 'ready'],
  ]

  it.each(formats)('serves a %s output version (%s) to its own tenant', async (_format, status) => {
    const versionId = '5ecf97d3-e96a-41b7-817f-42009f8e556f'
    const { db } = scriptedDb({ id: versionId, tenant_id: OWNER_TENANT, status })
    const service = new AssetService(db)
    const read = await service.readPersistedVersion({
      tenantId: OWNER_TENANT,
      assetVersionId: versionId,
    })
    expect(read).not.toBeNull()
    expect(read?.bytes.equals(BYTES)).toBe(true)
    expect(read?.checksum).toBe('abc123')
  })

  it.each(formats)('refuses a %s output version (%s) to a foreign tenant', async (_format, status) => {
    const versionId = '5ecf97d3-e96a-41b7-817f-42009f8e556f'
    const { db } = scriptedDb({ id: versionId, tenant_id: OWNER_TENANT, status })
    const service = new AssetService(db)
    const read = await service.readPersistedVersion({
      tenantId: FOREIGN_TENANT,
      assetVersionId: versionId,
    })
    expect(read).toBeNull()
    expect(download).not.toHaveBeenCalled()
  })

  it.each<AssetVersionStatus>(['uploading', 'uploaded', 'failed', 'deleted'])(
    'still refuses a version whose bytes are not complete or are retired (%s)',
    async (status) => {
      const versionId = 'a5577aa0-0c7f-4fb1-93cb-c1e4e3e7c0ad'
      const { db } = scriptedDb({ id: versionId, tenant_id: OWNER_TENANT, status })
      const service = new AssetService(db)
      const read = await service.readPersistedVersion({
        tenantId: OWNER_TENANT,
        assetVersionId: versionId,
      })
      expect(read).toBeNull()
      expect(download).not.toHaveBeenCalled()
    }
  )
})
