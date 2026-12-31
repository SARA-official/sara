import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { contactOverviewRoutes } from '../../../../../routes/contact-overview'

const id = '00000000-0000-4000-8000-000000000003'

vi.mock('../../../../../middleware/auth', () => ({
  requireAuth: async (request: { tenantId?: string; user?: { id: string } }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))

describe('W03-A2 contact overview route', () => {
  it('uses server auth context and forwards the request id to the reader', async () => {
    const read = vi.fn(async (_request, contactId: string, requestId: string) => ({
      requestId,
      contactId,
    }))
    const app = Fastify()
    await app.register(contactOverviewRoutes, { reader: { read } as never })
    const response = await app.inject({ method: 'GET', url: `/${id}/overview` })
    expect(response.statusCode).toBe(200)
    expect(read).toHaveBeenCalledWith(
      expect.anything(),
      id,
      expect.any(String),
      'en',
      expect.any(Object)
    )
  })

  it('reads the wiki summary in the requester language, never in a second one', async () => {
    const read = vi.fn(async () => ({}))
    const app = Fastify()
    await app.register(contactOverviewRoutes, { reader: { read } as never })
    // Accept-Language decides, exactly as on the object-wiki route the dossier reads.
    await app.inject({
      method: 'GET',
      url: `/${id}/overview`,
      headers: { 'accept-language': 'de-AT,de;q=0.9,en;q=0.8' },
    })
    expect(read).toHaveBeenLastCalledWith(
      expect.anything(),
      id,
      expect.any(String),
      'de',
      expect.any(Object)
    )
    // An explicit query wins over the header; an unknown value falls back to the header.
    await app.inject({
      method: 'GET',
      url: `/${id}/overview?language=en`,
      headers: { 'accept-language': 'de' },
    })
    expect(read).toHaveBeenLastCalledWith(
      expect.anything(),
      id,
      expect.any(String),
      'en',
      expect.any(Object)
    )
    const response = await app.inject({
      method: 'GET',
      url: `/${id}/overview?language=fr`,
      headers: { 'accept-language': 'de' },
    })
    expect(response.statusCode).toBe(200)
    expect(read).toHaveBeenLastCalledWith(
      expect.anything(),
      id,
      expect.any(String),
      'de',
      expect.any(Object)
    )
  })

  it('rejects malformed ids before reading', async () => {
    const read = vi.fn()
    const app = Fastify()
    await app.register(contactOverviewRoutes, { reader: { read } as never })
    const response = await app.inject({ method: 'GET', url: '/not-a-uuid/overview' })
    expect(response.statusCode).toBe(400)
    expect(read).not.toHaveBeenCalled()
  })
})
