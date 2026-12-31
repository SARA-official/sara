import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { HatDiscoveryService } from './HatDiscoveryService'
import { HatMailSuggestionService } from './HatMailSuggestionService'

const state = vi.hoisted(() => ({ db: null as unknown as Kysely<Database> }))
vi.mock('../config/database', () => ({ getDatabase: () => state.db }))
vi.mock('../lib/auth', () => ({}))
vi.mock('../ai-runtime/workloads', () => ({}))
vi.mock('./AIService', () => ({}))
vi.mock('./HatService', () => ({}))

const tenantId = '00000000-0000-4000-8000-000000000021'
const hatId = '00000000-0000-4000-8000-000000000022'
const owner = '00000000-0000-4000-8000-000000000023'
const colleague = '00000000-0000-4000-8000-000000000024'

it.each([
  ['discovery', HatDiscoveryService],
  ['mail suggestions', HatMailSuggestionService],
] as const)('%s keeps personal filters separate on one hat', async (_, Service) => {
  const driver = new DummyDriver()
  const statements: CompiledQuery[] = []
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      statements.push(query)
      if (query.sql.includes('from "hats"')) return { rows: [{ id: hatId }] }
      if (query.sql.includes('from "hat_filter_profile"') && !query.parameters.includes(colleague)) {
        return { rows: [{ window_default: '3y', account_scope_default: 'all', subject_include: ['owner'] }] }
      }
      return { rows: [] }
    },
  }) as never
  state.db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const service = new Service()
  expect(await service.getHatFilterProfile({ tenantId, userId: owner, hatId })).toMatchObject({
    window_default: '3y', subject_include: ['owner'],
  })
  expect(await service.updateHatFilterProfile({
    tenantId, userId: colleague, hatId, patch: { receiver_include: ['colleague'] },
  })).toMatchObject({ window_default: '6m', subject_include: [], receiver_include: ['colleague'] })
  const write = statements.find((query) => query.sql.startsWith('insert into "hat_filter_profile"'))!
  expect(write.sql).toContain('on conflict ("tenant_id", "user_id", "hat_id")')
  expect(write.parameters).toContain(colleague)
  expect(write.parameters).toContain(JSON.stringify(['colleague']))
})
