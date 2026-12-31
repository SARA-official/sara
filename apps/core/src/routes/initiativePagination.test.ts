import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ list: vi.fn(), getByIdForTenant: vi.fn(), selectFrom: vi.fn() }))
vi.mock('../config/env', () => ({ env: { NODE_ENV: 'test' } }))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
  },
}))
vi.mock('../services/InitiativeService', () => ({
  initiativeService: { list: mocks.list, getByIdForTenant: mocks.getByIdForTenant },
}))
vi.mock('../config/database', () => ({ getDatabase: () => ({ selectFrom: mocks.selectFrom }) }))
vi.mock('../coreengine', () => ({ coreEngine: {} }))
import { initiativeRoutes } from './initiatives'

const records = Array.from({ length: 451 }, (_, index) => ({ id: String(index) }))
beforeEach(() => {
  vi.clearAllMocks()
  mocks.list.mockReset()
})

describe('initiative list continuation', () => {
  it('retrieves every record beyond 200 and terminates at the last page', async () => {
    mocks.list.mockImplementation(async ({ offset, limit }) =>
      records.slice(offset, offset + limit)
    )
    const app = Fastify()
    await app.register(initiativeRoutes, { prefix: '/api/initiatives' })
    const items: any[] = []
    let offset: number | null = 0
    while (offset !== null) {
      const response = await app.inject(`/api/initiatives?paged=true&limit=200&offset=${offset}`)
      expect(response.statusCode).toBe(200)
      const page: { items: Array<{ id: string }>; has_more: boolean; next_offset: number | null } =
        response.json()
      items.push(...page.items)
      expect(page.has_more).toBe(page.next_offset !== null)
      offset = page.next_offset
    }
    expect(items).toEqual(records)
    expect(mocks.list).toHaveBeenCalledTimes(3)
    await app.close()
  })

  it('preserves the default array and passes filters before paging', async () => {
    mocks.list.mockResolvedValue(records.slice(0, 50))
    const app = Fastify()
    await app.register(initiativeRoutes)
    expect((await app.inject('/')).json()).toEqual(records.slice(0, 50))
    const tag = '11111111-1111-4111-8111-111111111111'
    await app.inject(`/?paged=true&tag_id=${tag}&status=paused&offset=200`)
    expect(mocks.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ tagId: tag, status: 'paused', offset: 200, limit: 51 })
    )
    await app.close()
  })

  it('allows goals for an initiative in the authenticated tenant', async () => {
    mocks.getByIdForTenant.mockResolvedValue({ id: 'owned' })
    const query: any = { execute: vi.fn().mockResolvedValue([]) }
    for (const name of ['leftJoin', 'select', 'where', 'orderBy']) query[name] = vi.fn(() => query)
    mocks.selectFrom.mockReturnValue(query)
    const app = Fastify()
    await app.register(initiativeRoutes)
    const owned = '11111111-1111-4111-8111-111111111111'
    expect((await app.inject(`/${owned}/goals`)).statusCode).toBe(200)
    expect(mocks.selectFrom).toHaveBeenCalledWith('initiative_goal')
    await app.close()
  })

  it('rejects a foreign initiative goal read before selecting goals', async () => {
    mocks.getByIdForTenant.mockResolvedValue(null)
    const app = Fastify()
    await app.register(initiativeRoutes)
    const foreign = '22222222-2222-4222-8222-222222222222'
    expect((await app.inject(`/${foreign}/goals`)).statusCode).toBe(404)
    expect(mocks.getByIdForTenant).toHaveBeenCalledWith(
      foreign,
      '00000000-0000-4000-8000-000000000001'
    )
    expect(mocks.selectFrom).not.toHaveBeenCalled()
    await app.close()
  })

  it.each(['-1', '1.5', 'oops', '9007199254740992'])(
    'rejects invalid offset %s before querying',
    async (offset) => {
      const app = Fastify()
      app.setErrorHandler((error, _request, reply) =>
        reply.status(400).send({ error: error instanceof Error ? error.message : String(error) })
      )
      await app.register(initiativeRoutes)
      expect((await app.inject(`/?paged=true&offset=${offset}`)).statusCode).toBe(400)
      expect(mocks.list).not.toHaveBeenCalled()
      await app.close()
    }
  )
})
