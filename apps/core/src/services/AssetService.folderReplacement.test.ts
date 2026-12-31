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

const TENANT = '00000000-0000-4000-8000-00000000000a'
const OWNER = '00000000-0000-4000-8000-00000000000b'
const ASSET = '00000000-0000-4000-8000-00000000000c'
const OLD_FOLDER = '00000000-0000-4000-8000-00000000000d'
const NEW_FOLDER = '00000000-0000-4000-8000-00000000000e'
const FOREIGN_FOLDER = '00000000-0000-4000-8000-00000000000f'

function folderDb(options: { failInsert?: boolean; denyScopedWrite?: boolean } = {}) {
  const queries: CompiledQuery[] = []
  let folders = new Set([OLD_FOLDER])
  let assetWrites = 0
  let snapshot: { folders: Set<string>; assetWrites: number } | null = null
  let rollbacks = 0
  const driver = new DummyDriver()
  driver.beginTransaction = async () => {
    snapshot = { folders: new Set(folders), assetWrites }
  }
  driver.commitTransaction = async () => {
    snapshot = null
  }
  driver.rollbackTransaction = async () => {
    if (snapshot) {
      folders = snapshot.folders
      assetWrites = snapshot.assetWrites
    }
    snapshot = null
    rollbacks += 1
  }
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const statement = query.sql.toLowerCase()
        if (statement.startsWith('select ') && statement.includes(' from "assets" ')) {
          return { rows: [{ id: ASSET, read_only: false }] }
        }
        if (statement.startsWith('update "assets"')) {
          if (options.denyScopedWrite) return { rows: [] }
          assetWrites += 1
          return { rows: [{ id: ASSET }] }
        }
        if (statement.startsWith('select ') && statement.includes(' from "asset_folders" ')) {
          return { rows: query.parameters.includes(NEW_FOLDER) ? [{ id: NEW_FOLDER }] : [] }
        }
        if (statement.startsWith('delete from "asset_folder_map"')) {
          folders.clear()
          return { rows: [] }
        }
        if (statement.startsWith('insert into "asset_folder_map"')) {
          if (options.failInsert) throw new Error('folder map insert failed')
          const id = query.parameters.find((value) => value === NEW_FOLDER || value === OLD_FOLDER)
          if (typeof id === 'string') folders.add(id)
          return { rows: [] }
        }
        throw new Error(`Unexpected SQL in folder replacement test: ${query.sql}`)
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
  const service = new AssetService(db)
  vi.spyOn(service, 'getById').mockResolvedValue({ id: ASSET } as never)
  vi.spyOn(service as never, 'insertAuditLog').mockResolvedValue(undefined as never)
  vi.spyOn(service as never, 'queueAssetKnowledgeRefresh').mockImplementation(() => undefined)
  const input = {
    tenant_id: TENANT,
    actor_id: OWNER,
    asset_id: ASSET,
    mailbox_access: {
      tenantId: TENANT,
      mailboxOwnerUserId: OWNER,
      hasActiveMailbox: true,
    },
  }
  return {
    service,
    input,
    queries,
    folders: () => [...folders],
    assetWrites: () => assetWrites,
    rollbacks: () => rollbacks,
  }
}

describe('AssetService folder replacement', () => {
  it('rejects a wrong-tenant or vanished target before deleting any existing membership', async () => {
    const fixture = folderDb()
    await expect(
      fixture.service.updateAsset({ ...fixture.input, folder_ids: [NEW_FOLDER, FOREIGN_FOLDER] })
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOT_FOUND',
      message: 'Folder not found',
    })
    expect(fixture.folders()).toEqual([OLD_FOLDER])
    expect(fixture.assetWrites()).toBe(0)
    expect(fixture.rollbacks()).toBe(1)
    expect(
      fixture.queries.some((query) => query.sql.startsWith('delete from "asset_folder_map"'))
    ).toBe(false)
    const folderReads = fixture.queries.filter((query) =>
      query.sql.includes('from "asset_folders"')
    )
    expect(folderReads).toHaveLength(2)
    expect(folderReads.every((query) => query.sql.includes('for update'))).toBe(true)
    expect(folderReads.every((query) => query.sql.includes('"tenant_id" ='))).toBe(true)
    expect(folderReads.every((query) => query.sql.includes('"deleted_at" is null'))).toBe(true)
  })

  it('rolls back the old membership and asset update if map insertion fails', async () => {
    const fixture = folderDb({ failInsert: true })
    await expect(
      fixture.service.updateAsset({ ...fixture.input, folder_ids: [NEW_FOLDER] })
    ).rejects.toThrow('folder map insert failed')
    expect(fixture.folders()).toEqual([OLD_FOLDER])
    expect(fixture.assetWrites()).toBe(0)
    expect(fixture.rollbacks()).toBe(1)
    expect(
      fixture.queries.some((query) => query.sql.startsWith('delete from "asset_folder_map"'))
    ).toBe(true)
  })

  it('replaces with a deduplicated destination and supports intentional Unfiled', async () => {
    const fixture = folderDb()
    await fixture.service.updateAsset({ ...fixture.input, folder_ids: [NEW_FOLDER, NEW_FOLDER] })
    expect(fixture.folders()).toEqual([NEW_FOLDER])
    expect(
      fixture.queries.filter((query) => query.sql.includes('from "asset_folders"'))
    ).toHaveLength(1)
    await fixture.service.updateAsset({ ...fixture.input, folder_ids: [] })
    expect(fixture.folders()).toEqual([])
    expect(fixture.assetWrites()).toBe(2)
    expect(fixture.rollbacks()).toBe(0)
  })

  it('preserves the existing scoped write gate before any folder-map mutation', async () => {
    const fixture = folderDb({ denyScopedWrite: true })
    await expect(
      fixture.service.updateAsset({ ...fixture.input, folder_ids: [NEW_FOLDER] })
    ).rejects.toBeInstanceOf(AssetNotFoundError)
    expect(fixture.folders()).toEqual([OLD_FOLDER])
    expect(fixture.queries.filter((query) => query.sql.startsWith('update "assets"'))).toHaveLength(
      1
    )
    expect(fixture.queries.some((query) => query.sql.includes('asset_folder_map'))).toBe(false)
  })
})
