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
import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  writes: [] as unknown[],
}))

function createDb(): Kysely<any> {
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      if (/^update/i.test(query.sql)) {
        const settings = query.parameters.find(
          (value) => typeof value === 'string' && value.startsWith('{')
        )
        const parsed = settings ? JSON.parse(settings as string) : query.parameters[0]
        store.writes.push(parsed)
        store.settings = parsed as Record<string, unknown>
        return { rows: [] }
      }
      return {
        rows: [{ tenant_row: { id: 'tenant-a', settings: store.settings } }] as R[],
      }
    },
    async *streamQuery() {
      throw new Error('not used')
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
  return new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

vi.mock('../config/database', () => ({ getDatabase: () => createDb() }))

import { ModuleSettingsService, isPluginNavKey } from './ModuleSettingsService'

const PLUGIN_KEY = 'plugin:00000000-0000-4000-8000-0000000000aa'

beforeEach(() => {
  store.settings = {}
  store.writes = []
})

describe('ModuleSettingsService plugin navigation entries', () => {
  it('accepts only plugin:<uuid> keys as plugin entries', () => {
    expect(isPluginNavKey(PLUGIN_KEY)).toBe(true)
    expect(isPluginNavKey('plugin:dev-control')).toBe(false)
    expect(isPluginNavKey('tasks')).toBe(false)
  })

  it('persists a plugin entry show=false next to the module map and reads it back', async () => {
    const service = new ModuleSettingsService()

    const updated = await service.updateSettings('tenant-a', {
      modules: { [PLUGIN_KEY]: { show: false }, 'plugin:not-a-uuid': { show: false } } as never,
    })
    expect((updated.modules as Record<string, unknown>)[PLUGIN_KEY]).toEqual({
      active: true,
      show: false,
    })
    expect((updated.modules as Record<string, unknown>)['plugin:not-a-uuid']).toBeUndefined()

    const read = await service.getSettings('tenant-a')
    expect((read.modules as Record<string, unknown>)[PLUGIN_KEY]).toEqual({
      active: true,
      show: false,
    })
    expect(read.modules.tasks).toEqual({ active: true, show: true })
  })

  it('keeps an existing plugin entry when an unrelated module is patched', async () => {
    store.settings = { modules: { [PLUGIN_KEY]: { active: true, show: false } } }
    const service = new ModuleSettingsService()

    const updated = await service.updateSettings('tenant-a', {
      modules: { notes: { show: false } },
    })

    expect((updated.modules as Record<string, unknown>)[PLUGIN_KEY]).toEqual({
      active: true,
      show: false,
    })
    expect(updated.modules.notes).toEqual({ active: true, show: false })
  })
})

describe('module placement persistence', () => {
  it('registers Work separately from Views and preserves placement through hiding and activation', async () => {
    const service = new ModuleSettingsService()
    expect((await service.getSettings('tenant-a')).modules.work).toEqual({
      active: true,
      show: true,
    })
    await service.updateSettings('tenant-a', {
      modules: { work: { placement: 'more', show: true } },
    })
    await service.updateSettings('tenant-a', { modules: { work: { show: false } } })
    expect((await service.getSettings('tenant-a')).modules.work).toEqual({
      active: true,
      show: false,
      placement: 'more',
    })
    await service.updateSettings('tenant-a', { modules: { work: { active: false, show: true } } })
    expect((await service.getSettings('tenant-a')).modules.work).toEqual({
      active: false,
      show: false,
      placement: 'more',
    })
    const read = await service.updateSettings('tenant-a', { order: ['work', 'tasks', 'work'] })
    expect(read.order.slice(0, 2)).toEqual(['work', 'tasks'])
    expect(new Set(read.order).size).toBe(read.catalog.length)
  })

  it('rejects invalid placement and plugin placement before writing', async () => {
    const service = new ModuleSettingsService()
    await expect(
      service.updateSettings('tenant-a', { modules: { work: { placement: 'hidden' } } } as never)
    ).rejects.toMatchObject({ statusCode: 400 })
    await expect(
      service.updateSettings('tenant-a', {
        modules: { [PLUGIN_KEY]: { placement: 'top' } },
      } as never)
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(store.writes).toHaveLength(0)
  })
})
