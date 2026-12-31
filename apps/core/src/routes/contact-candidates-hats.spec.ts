import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mock = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: { tenantId?: string; user?: { id: string } }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))
vi.mock('../services/contacts/candidates/hat-candidates', () => ({
  hatContactCandidateReadService: { list: mock.list },
}))

import { contactHatCandidateRoutes } from './contact-candidates-hats'

const page = {
  items: [],
  total: 22,
  page: 1,
  page_size: 25,
  status_counts: { pending: 22, accepted: 49, rejected: 0, merged: 3 },
  hats: [],
}

async function app() {
  const server = Fastify()
  await server.register(contactHatCandidateRoutes)
  return server
}

describe('C035 hat-candidate review route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reads the tenant and the reader from the session, never from the query', async () => {
    mock.list.mockResolvedValue(page)
    const server = await app()
    const response = await server.inject({
      url: '/api/contacts/hat-candidates?tenant_id=00000000-0000-4000-8000-000000000099',
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().total).toBe(22)
    expect(mock.list).toHaveBeenCalledWith({
      tenantId: '00000000-0000-4000-8000-000000000001',
      actorId: '00000000-0000-4000-8000-000000000002',
      status: 'pending',
      page: 1,
      pageSize: 25,
      search: undefined,
      hatId: undefined,
    })
    await server.close()
  })

  it('passes status, paging, search and hat through, and refuses an unknown status', async () => {
    mock.list.mockResolvedValue(page)
    const server = await app()
    const ok = await server.inject({
      url: '/api/contacts/hat-candidates?status=all&page=2&page_size=50&q=ada&hat_id=00000000-0000-4000-8000-0000000000a1',
    })
    expect(ok.statusCode).toBe(200)
    expect(mock.list).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'all',
        page: 2,
        pageSize: 50,
        search: 'ada',
        hatId: '00000000-0000-4000-8000-0000000000a1',
      })
    )
    const bad = await server.inject({ url: '/api/contacts/hat-candidates?status=whatever' })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('INVALID_QUERY')
    await server.close()
  })
})
