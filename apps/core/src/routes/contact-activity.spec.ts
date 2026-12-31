import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: { tenantId?: string; user?: { id: string } }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))

import { contactActivityRoutes } from './contact-activity'
import { ActivityCursorError } from '../services/contacts/activity/page'
import { ContactScopeError } from '../services/contacts/read/scope/AuthorizedContactScope'

const contact = '00000000-0000-4000-8000-000000000003'
const readers = {
  calendar: { read: vi.fn() },
  timeline: { read: vi.fn() },
  notes: { read: vi.fn() },
  records: { read: vi.fn() },
  closedTasks: { read: vi.fn() },
  emailDocuments: { read: vi.fn() },
}

let app: ReturnType<typeof Fastify>

beforeEach(async () => {
  for (const reader of Object.values(readers)) reader.read.mockReset().mockResolvedValue({ ok: 1 })
  app = Fastify()
  await app.register(
    async (instance: FastifyInstance) => contactActivityRoutes(instance, readers as never),
    { prefix: '/api/contacts' }
  )
})

afterEach(async () => {
  await app.close()
})

describe('contact activity routes', () => {
  it('passes paging, the meeting window and the viewer’s time zone to the calendar read', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/contacts/${contact}/calendar?when=past&limit=10&cursor=abc&time_zone=Europe%2FVienna`,
    })
    expect(response.statusCode).toBe(200)
    expect(readers.calendar.read).toHaveBeenCalledWith(expect.anything(), contact, {
      when: 'past',
      limit: 10,
      cursor: 'abc',
      timeZone: 'Europe/Vienna',
    })
    const upcoming = await app.inject({ method: 'GET', url: `/api/contacts/${contact}/calendar` })
    expect(upcoming.statusCode).toBe(200)
    expect(readers.calendar.read.mock.calls[1]![2]).toMatchObject({ when: 'upcoming' })
  })

  it('serves every read under its own path and lists inline e-mail images only on request', async () => {
    for (const [path, reader] of [
      ['timeline', readers.timeline],
      ['linked-notes', readers.notes],
      ['linked-records', readers.records],
      ['closed-tasks', readers.closedTasks],
      ['email-documents', readers.emailDocuments],
    ] as const) {
      const response = await app.inject({ method: 'GET', url: `/api/contacts/${contact}/${path}` })
      expect(response.statusCode, path).toBe(200)
      expect(reader.read).toHaveBeenCalledTimes(1)
    }
    expect(readers.emailDocuments.read.mock.calls[0]![2]).toEqual({ inline: 'exclude' })
    await app.inject({
      method: 'GET',
      url: `/api/contacts/${contact}/email-documents?inline=include`,
    })
    expect(readers.emailDocuments.read.mock.calls[1]![2]).toEqual({ inline: 'include' })
  })

  it('refuses a bad query or cursor and maps an unreadable contact without a body leak', async () => {
    expect(
      (await app.inject({ method: 'GET', url: `/api/contacts/${contact}/calendar?when=soon` }))
        .statusCode
    ).toBe(400)
    expect(
      (await app.inject({ method: 'GET', url: `/api/contacts/not-a-uuid/timeline` })).statusCode
    ).toBe(400)
    expect(
      (await app.inject({ method: 'GET', url: `/api/contacts/${contact}/timeline?tenant_id=x` }))
        .statusCode
    ).toBe(400)
    readers.timeline.read.mockRejectedValueOnce(new ActivityCursorError())
    const cursor = await app.inject({ method: 'GET', url: `/api/contacts/${contact}/timeline` })
    expect(cursor.statusCode).toBe(400)
    expect(cursor.json()).toEqual({ error: 'invalid_cursor' })
    readers.notes.read.mockRejectedValueOnce(new ContactScopeError('not_found'))
    const missing = await app.inject({
      method: 'GET',
      url: `/api/contacts/${contact}/linked-notes`,
    })
    expect(missing.statusCode).toBe(404)
    readers.records.read.mockRejectedValueOnce(new Error('boom: secret detail'))
    const failed = await app.inject({
      method: 'GET',
      url: `/api/contacts/${contact}/linked-records`,
    })
    expect(failed.statusCode).toBe(500)
    expect(failed.body).not.toContain('secret')
  })
})
