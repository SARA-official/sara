import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

const contact = '00000000-0000-4000-8000-000000000003'
const group = '00000000-0000-4000-8000-0000000000b1'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: { tenantId?: string; user?: { id: string } }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))

import { contactGroupRoutes } from './contact-groups'
import { ContactGroupError, type ContactGroupService } from '../services/contacts/groups/service'

/*
 * Every method as a vitest mock. The previous cast was an intersection with the real interface,
 * and TypeScript resolves a named property before an index signature, so `mockResolvedValue` was
 * invisible on every one of them.
 */
type MockedContactGroupService = Record<keyof ContactGroupService, ReturnType<typeof vi.fn>>

function service(overrides: Partial<Record<keyof ContactGroupService, unknown>> = {}) {
  return {
    list: vi.fn(),
    members: vi.fn(),
    forContact: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    setMembership: vi.fn(),
    ...overrides,
  } as unknown as MockedContactGroupService
}

async function server(instance: ReturnType<typeof service>) {
  const app = Fastify()
  const asService = instance as unknown as ContactGroupService
  await app.register(async (child) => contactGroupRoutes(child, asService), {
    prefix: '/api/contacts',
  })
  await app.ready()
  return app
}

const pendingList = {
  availability: 'schema_pending',
  reason_code: 'contact_group_schema_pending',
  items: [],
  count: { value: null, relation: 'unknown' },
  page: 1,
  page_size: 25,
  has_more: false,
  actions: [],
}

describe('contact group routes', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('serves the catalogue, the members and one contact’s groups', async () => {
    const groups = service()
    groups.list.mockResolvedValue(pendingList)
    groups.members.mockResolvedValue({ ...pendingList, group: null })
    groups.forContact.mockResolvedValue(pendingList)
    const app = await server(groups)

    const catalogue = await app.inject({
      method: 'GET',
      url: '/api/contacts/groups?search=bei&page=2&page_size=50',
    })
    expect(catalogue.statusCode).toBe(200)
    expect(groups.list).toHaveBeenCalledWith(expect.anything(), {
      search: 'bei',
      page: 2,
      page_size: 50,
    })
    // The static `/groups` path wins over the generic contact id route.
    expect(catalogue.json().reason_code).toBe('contact_group_schema_pending')

    const members = await app.inject({
      method: 'GET',
      url: `/api/contacts/groups/${group}/members`,
    })
    expect(members.statusCode).toBe(200)
    expect(groups.members).toHaveBeenCalledWith(expect.anything(), group, {})

    const ofContact = await app.inject({ method: 'GET', url: `/api/contacts/${contact}/groups` })
    expect(ofContact.statusCode).toBe(200)
    expect(groups.forContact).toHaveBeenCalledWith(expect.anything(), contact, {})
    await app.close()
  })

  it('creates, edits and changes a membership', async () => {
    const groups = service()
    groups.create.mockResolvedValue({ id: group })
    groups.update.mockResolvedValue({ id: group })
    groups.setMembership.mockResolvedValue({ contact_id: contact, group_id: group, assigned: true })
    const app = await server(groups)

    const created = await app.inject({
      method: 'POST',
      url: '/api/contacts/groups',
      payload: { name: 'Beirat', description: 'Quartalsrunde' },
    })
    expect(created.statusCode).toBe(201)
    expect(groups.create).toHaveBeenCalledWith(expect.anything(), {
      name: 'Beirat',
      description: 'Quartalsrunde',
    })

    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/groups/${group}`,
      payload: { expected_version: 3, name: 'Beirat neu' },
    })
    expect(edited.statusCode).toBe(200)
    expect(groups.update).toHaveBeenCalledWith(expect.anything(), group, {
      expected_version: 3,
      name: 'Beirat neu',
    })

    const added = await app.inject({
      method: 'PUT',
      url: `/api/contacts/${contact}/groups/${group}`,
    })
    expect(added.statusCode).toBe(200)
    expect(groups.setMembership).toHaveBeenLastCalledWith(expect.anything(), contact, group, true)
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/contacts/${contact}/groups/${group}`,
    })
    expect(removed.statusCode).toBe(200)
    expect(groups.setMembership).toHaveBeenLastCalledWith(expect.anything(), contact, group, false)
    await app.close()
  })

  it('answers a named code and its status, never a 500, for every refusal', async () => {
    const groups = service()
    groups.create.mockRejectedValue(new ContactGroupError('schema_pending'))
    groups.update.mockRejectedValue(new ContactGroupError('version_conflict'))
    groups.setMembership.mockRejectedValue(new ContactGroupError('contact_in_trash'))
    const app = await server(groups)

    const pending = await app.inject({
      method: 'POST',
      url: '/api/contacts/groups',
      payload: { name: 'Beirat' },
    })
    expect(pending.statusCode).toBe(409)
    expect(pending.json()).toEqual({
      error: { code: 'schema_pending', message: 'schema_pending' },
    })

    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/groups/${group}`,
      payload: { expected_version: 1, name: 'x' },
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('version_conflict')

    const trashed = await app.inject({
      method: 'PUT',
      url: `/api/contacts/${contact}/groups/${group}`,
    })
    expect(trashed.statusCode).toBe(409)
    expect(trashed.json().error.code).toBe('contact_in_trash')
    await app.close()
  })

  it('refuses a malformed request before it reaches the service', async () => {
    const groups = service()
    const app = await server(groups)
    const badName = await app.inject({
      method: 'POST',
      url: '/api/contacts/groups',
      payload: { name: '' },
    })
    expect(badName.statusCode).toBe(400)
    const noChange = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/groups/${group}`,
      payload: { expected_version: 1 },
    })
    expect(noChange.statusCode).toBe(400)
    const badId = await app.inject({ method: 'GET', url: '/api/contacts/groups/nope/members' })
    expect(badId.statusCode).toBe(400)
    expect(groups.create).not.toHaveBeenCalled()
    expect(groups.update).not.toHaveBeenCalled()
    expect(groups.members).not.toHaveBeenCalled()
    await app.close()
  })
})
