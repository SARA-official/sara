import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tenant = '00000000-0000-4000-8000-000000000001'
const principal = '00000000-0000-4000-8000-000000000002'
const contact = '00000000-0000-4000-8000-000000000003'
const channel = '00000000-0000-4000-8000-00000000a001'
const address = '00000000-0000-4000-8000-00000000c001'

const mock = vi.hoisted(() => ({
  read: vi.fn(),
  writer: {
    addChannel: vi.fn(),
    updateChannel: vi.fn(),
    endChannel: vi.fn(),
    undoChannel: vi.fn(),
    addAddress: vi.fn(),
    updateAddress: vi.fn(),
    endAddress: vi.fn(),
    undoAddress: vi.fn(),
  },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    tenantRole?: string
    headers: Record<string, string | undefined>
    user?: { id: string }
  }) => {
    request.tenantId = tenant
    request.tenantRole = request.headers['x-test-role'] ?? 'user'
    request.user = { id: principal }
  },
}))
vi.mock('../middleware/request-context', () => ({
  getRequestActorContext: () => ({
    traceId: 'trace',
    actorType: 'user',
    actorId: principal,
    source: 'api',
  }),
}))
vi.mock('../services/contacts/channels/service', () => ({
  contactChannelService: { read: mock.read },
}))
vi.mock('../services/contacts/channels/writer', () => ({ contactChannelWriter: mock.writer }))

import { contactChannelRoutes } from './contact-channels'
import { ChannelWriteError } from '../services/contacts/channels/errors'

const result = {
  contact_id: contact,
  record_version: 8,
  id: channel,
  state: 'added' as const,
}

const emptyRead = {
  contact_id: contact,
  quality: 'complete' as const,
  reason_codes: [],
  channels: [],
  postal_addresses: [],
  sources: [],
  field_observations: [],
  review: [],
  record_version: 7,
  actions: ['channel.add' as const, 'postal_address.add' as const],
  write_reason_code: null,
}

async function server() {
  const app = Fastify()
  await app.register(contactChannelRoutes, { prefix: '' })
  await app.ready()
  return app
}

beforeEach(() => {
  vi.clearAllMocks()
  mock.read.mockResolvedValue(emptyRead)
  for (const write of Object.values(mock.writer)) write.mockResolvedValue(result)
})

describe('W04-A3 channel and address write routes', () => {
  it('adds a channel and answers with what the write did', async () => {
    const app = await server()
    const response = await app.inject({
      method: 'POST',
      url: `/api/contacts/${contact}/channels`,
      payload: { type: 'email', value_raw: 'new@example.test', expected_version: 7 },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual(result)
    expect(mock.writer.addChannel).toHaveBeenCalledWith(
      { tenantId: tenant, principalId: principal, actor: expect.anything() },
      contact,
      { type: 'email', value_raw: 'new@example.test', expected_version: 7 }
    )
    await app.close()
  })

  it('refuses every write of a role that only reads, before it reads anything', async () => {
    const app = await server()
    for (const [method, url, payload] of [
      [
        'POST',
        `/api/contacts/${contact}/channels`,
        { type: 'email', value_raw: 'a@b.test', expected_version: 7 },
      ],
      [
        'PATCH',
        `/api/contacts/${contact}/channels/${channel}`,
        { label: 'Work', expected_version: 7 },
      ],
      ['POST', `/api/contacts/${contact}/channels/${channel}/end`, { expected_version: 7 }],
      ['DELETE', `/api/contacts/${contact}/channels/${channel}?expected_version=7`, undefined],
      [
        'POST',
        `/api/contacts/${contact}/postal-addresses`,
        { line_1: 'Baker Street 1', expected_version: 7 },
      ],
      [
        'PATCH',
        `/api/contacts/${contact}/postal-addresses/${address}`,
        { label: 'Home', expected_version: 7 },
      ],
      ['POST', `/api/contacts/${contact}/postal-addresses/${address}/end`, { expected_version: 7 }],
      [
        'DELETE',
        `/api/contacts/${contact}/postal-addresses/${address}?expected_version=7`,
        undefined,
      ],
    ] as const) {
      const response = await app.inject({
        method,
        url,
        headers: { 'x-test-role': 'viewer' },
        ...(payload ? { payload } : {}),
      })
      expect([method, url, response.statusCode]).toEqual([method, url, 403])
      expect(response.json().error.code).toBe('forbidden')
    }
    expect(Object.values(mock.writer).every((write) => write.mock.calls.length === 0)).toBe(true)
    await app.close()
  })

  it('names the field a rejected request failed on', async () => {
    const app = await server()
    const response = await app.inject({
      method: 'POST',
      url: `/api/contacts/${contact}/channels`,
      payload: { type: 'fax', value_raw: '', expected_version: 0 },
    })
    expect(response.statusCode).toBe(400)
    const body = response.json()
    expect(body.error.code).toBe('invalid_request')
    expect(body.details.map((entry: { field: string }) => entry.field)).toEqual(
      expect.arrayContaining(['type', 'value_raw', 'expected_version'])
    )
    expect(mock.writer.addChannel).not.toHaveBeenCalled()
    await app.close()
  })

  it('passes Core’s refusal on with its code and what it is about', async () => {
    mock.writer.addChannel.mockRejectedValue(
      new ChannelWriteError('CONTACT_IN_TRASH', 'This address belongs to a contact in the trash', {
        contact_id: '00000000-0000-4000-8000-0000000000ff',
      })
    )
    mock.writer.undoChannel.mockRejectedValue(
      new ChannelWriteError('undo_not_allowed', 'End it instead', { reason: 'schema_pending' })
    )
    const app = await server()
    const conflict = await app.inject({
      method: 'POST',
      url: `/api/contacts/${contact}/channels`,
      payload: { type: 'email', value_raw: 'new@example.test', expected_version: 7 },
    })
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json()).toEqual({
      error: {
        code: 'CONTACT_IN_TRASH',
        message: 'This address belongs to a contact in the trash',
        contact_id: '00000000-0000-4000-8000-0000000000ff',
      },
    })
    const undo = await app.inject({
      method: 'DELETE',
      url: `/api/contacts/${contact}/channels/${channel}?expected_version=7`,
    })
    expect(undo.statusCode).toBe(409)
    expect(undo.json().error).toMatchObject({
      code: 'undo_not_allowed',
      reason: 'schema_pending',
    })
    await app.close()
  })

  it('ends, corrects and removes through the writer, with the version the caller sent', async () => {
    const app = await server()
    await app.inject({
      method: 'POST',
      url: `/api/contacts/${contact}/channels/${channel}/end`,
      payload: { expected_version: 9 },
    })
    expect(mock.writer.endChannel).toHaveBeenCalledWith(expect.anything(), contact, channel, 9)
    await app.inject({
      method: 'DELETE',
      url: `/api/contacts/${contact}/postal-addresses/${address}?expected_version=11`,
    })
    expect(mock.writer.undoAddress).toHaveBeenCalledWith(expect.anything(), contact, address, 11)
    await app.inject({
      method: 'PATCH',
      url: `/api/contacts/${contact}/postal-addresses/${address}`,
      payload: { line_1: 'Baker Street 2', expected_version: 9 },
    })
    expect(mock.writer.updateAddress).toHaveBeenCalledWith(expect.anything(), contact, address, {
      line_1: 'Baker Street 2',
      expected_version: 9,
    })
    await app.close()
  })

  it('tells the channel read whether this role may write', async () => {
    const app = await server()
    const writer = await app.inject({ method: 'GET', url: `/api/contacts/${contact}/channels` })
    expect(writer.statusCode).toBe(200)
    expect(mock.read).toHaveBeenCalledWith(tenant, contact, principal, { canWrite: true })
    await app.inject({
      method: 'GET',
      url: `/api/contacts/${contact}/channels`,
      headers: { 'x-test-role': 'viewer' },
    })
    expect(mock.read).toHaveBeenLastCalledWith(tenant, contact, principal, { canWrite: false })
    await app.close()
  })
})
