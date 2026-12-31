import { describe, expect, it } from 'vitest'
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'

import { NoteService } from './NoteService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const ordinaryAssetId = '22222222-2222-4222-8222-222222222222'
const internalAssetId = '33333333-3333-4333-8333-333333333333'
const internalToolBrokerAssetSchema = 'sara.asset.internal-tool-broker-result.v1'

function capturingDb(respond: (query: CompiledQuery) => unknown[]) {
  const statements: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      return { rows: respond(query) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not used by linkable entity search')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

describe('NoteService.searchLinkableEntities asset visibility', () => {
  it('excludes artifact backing before the search limit while preserving ordinary matching assets', async () => {
    const ordinary = {
      entity_type: 'asset',
      entity_id: ordinaryAssetId,
      label: 'Quarterly report',
      secondary: 'application/pdf',
    }
    const { db, statements } = capturingDb((query) => {
      if (!query.sql.includes('from "assets" as "a"')) return []
      return query.parameters.includes('artifact_render_worker')
        ? [ordinary]
        : [{ ...ordinary, entity_id: internalAssetId, label: 'Private artifact backing' }, ordinary]
    })
    await expect(
      new NoteService(db as any).searchLinkableEntities({
        tenantId,
        query: 'Quarterly report',
        entityType: 'asset',
      })
    ).resolves.toEqual([ordinary])
    expect(statements).toHaveLength(1)
    const query = statements[0]!
    expect(query.sql).toContain('artifact_version.asset_id = "a"."id"')
    expect(query.sql).toContain('artifact_source.asset_id = "a"."id"')
    expect(query.sql).toContain("artifact_version.metadata ->> 'source'")
    expect(query.sql).toContain("artifact_source.source_provider = 'sara'")
    expect(query.sql).toContain(
      "split_part(artifact_source.source_object_id, ':', 1) = 'artifact_render'"
    )
    expect(query.parameters).toContain('artifact_render_worker')
    expect(query.parameters).toContain(internalToolBrokerAssetSchema)
    expect(query.parameters).toContain(tenantId)
    expect(query.sql.indexOf('artifact_version.asset_id')).toBeLessThan(
      query.sql.lastIndexOf('limit')
    )
  })

  it('hides internal Broker backing while keeping an ordinary matching asset visible', async () => {
    const { db, statements } = capturingDb((query) => {
      if (!query.sql.includes('from "assets" as "a"')) return []

      const ordinary = {
        entity_type: 'asset',
        entity_id: ordinaryAssetId,
        label: 'Quarterly report',
        secondary: 'application/pdf',
      }
      const internal = {
        entity_type: 'asset',
        entity_id: internalAssetId,
        label: 'Quarterly report backing',
        secondary: 'application/json',
      }
      return query.parameters.includes(internalToolBrokerAssetSchema)
        ? [ordinary]
        : [internal, ordinary]
    })

    const result = await new NoteService(db as any).searchLinkableEntities({
      tenantId,
      query: 'Quarterly report',
      entityType: 'asset',
      limit: 8,
    })

    expect(result).toEqual([
      {
        entity_type: 'asset',
        entity_id: ordinaryAssetId,
        label: 'Quarterly report',
        secondary: 'application/pdf',
      },
    ])
    const assetSearch = statements.find((query) => query.sql.includes('from "assets" as "a"'))!
    expect(assetSearch.sql).toContain('internal_version.asset_id = "a"."id"')
    expect(assetSearch.sql).toContain("internal_version.metadata ->> 'schema'")
    expect(assetSearch.parameters).toContain(internalToolBrokerAssetSchema)
    expect(assetSearch.sql.indexOf('internal_version.asset_id')).toBeLessThan(
      assetSearch.sql.lastIndexOf('limit')
    )
  })
})
