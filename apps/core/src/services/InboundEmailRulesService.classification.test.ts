import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../config/database'
import { expect, it, vi } from 'vitest'
import { InboundEmailRulesService } from './InboundEmailRulesService'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../db/repositories/emailMessage', () => ({
  countMessagesForInboundRulesRerating: vi.fn(),
}))
vi.mock('./EmailGateLaneAService', () => ({ emailGateLaneAService: {} }))
vi.mock('./EmailGateLaneBService', () => ({ emailGateLaneBService: {} }))
vi.mock('./EmailGateLaneDService', () => ({ emailGateLaneDService: {} }))
vi.mock('./EmailGateScopeService', () => ({ emailGateScopeService: {} }))
vi.mock('./HatService', () => ({ hatService: {} }))

const IDENTITY = { tenantId: 'tenant-1', userId: 'user-1' }

it('serializes classification reasons for members without tenant UPDATE rights', async () => {
  const driver = new DummyDriver()
  const queries: CompiledQuery[] = []
  let member = true
  const rows: { id: string; sort_order: number }[] = []
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('public.user_profiles')) return { rows: [{ allowed: member }] }
        if (query.sql.includes('from "tenant"')) {
          return { rows: query.sql.includes('for update') ? [] : [{ id: IDENTITY.tenantId }] }
        }
        if (query.sql.includes('from "user_preferences"')) return { rows: [{ ui_locale: 'en' }] }
        if (query.sql.startsWith('insert into "email_classification_reason"')) {
          const count = query.parameters.filter((value) => value === IDENTITY.tenantId).length
          for (let i = 0; i < count; i++)
            rows.unshift({ id: String(rows.length), sort_order: rows.length })
          return { rows: [] }
        }
        if (query.sql.includes('from "email_classification_reason"')) return { rows }
        throw new Error('Unexpected classification query')
      },
      streamQuery: async function* () {
        yield { rows: [] }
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
  const service = new InboundEmailRulesService({ db })
  expect((await service.getClassificationReasons(IDENTITY)).rows).toHaveLength(5)
  expect(
    (await service.addClassificationReason({ ...IDENTITY, label: 'Follow up' })).rows
  ).toHaveLength(6)
  const locks = queries.filter((query) => query.sql.includes('pg_advisory_xact_lock'))
  expect(locks.length).toBeGreaterThanOrEqual(2)
  expect(locks.every((query) => query.parameters.includes(IDENTITY.tenantId))).toBe(true)
  member = false
  await expect(service.getClassificationReasons(IDENTITY)).rejects.toMatchObject({
    statusCode: 404,
  })
})
