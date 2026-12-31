import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tenant = '00000000-0000-4000-8000-000000000001'
const contact = '00000000-0000-4000-8000-000000000003'
const other = '00000000-0000-4000-8000-000000000004'
const company = '00000000-0000-4000-8000-000000000005'
const link = '00000000-0000-4000-8000-000000000006'
const hat = '00000000-0000-4000-8000-000000000007'
const edge = '00000000-0000-4000-8000-000000000008'
const foreignTenant = '00000000-0000-4000-8000-0000000000ff'

const mock = vi.hoisted(() => ({
  service: {
    createContactRelation: vi.fn(),
    updateContactRelation: vi.fn(),
    deleteContactRelation: vi.fn(),
    assignCompany: vi.fn(),
    updateCompanyLink: vi.fn(),
    endCompanyLink: vi.fn(),
    removeCompanyLink: vi.fn(),
    assignHat: vi.fn(),
    updateHatLink: vi.fn(),
    removeHat: vi.fn(),
    removeProject: vi.fn(),
    options: vi.fn(),
  },
}))
vi.mock('../services/ContactService', () => ({
  contactService: {},
  contactsIdentityService: {},
  getContactDetails: vi.fn(),
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: { tenantId?: string; user?: { id: string } }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))
vi.mock('../middleware/request-context', () => ({
  getRequestActorContext: () => ({
    traceId: 'trace',
    actorType: 'user',
    actorId: '00000000-0000-4000-8000-000000000002',
    source: 'api',
  }),
}))
vi.mock('../services/AssetService', () => ({ assetService: {} }))
vi.mock('../services/TenantApiKeyService', () => ({ tenantApiKeyService: {} }))
vi.mock('../services/AvatarStorageService', () => ({ avatarStorageService: {} }))
vi.mock('../services/contacts/relations/ContactRelationWriteService', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getContactRelationWriteService: () => mock.service,
}))

import { contactRoutes } from './contacts'
import { ContactRelationError } from '../services/contacts/relations/ContactRelationWriteService'

async function server() {
  const app = Fastify()
  await app.register(contactRoutes, { prefix: '/api/contacts' })
  return app
}

describe('contact relationship write routes', () => {
  let app: Awaited<ReturnType<typeof server>>
  beforeEach(async () => {
    vi.clearAllMocks()
    app = await server()
  })
  afterEach(async () => {
    await app.close()
  })

  it('records a person relation from the authenticated tenant; a body tenant_id is ignored', async () => {
    mock.service.createContactRelation.mockResolvedValue({ id: edge })
    const response = await app.inject({
      method: 'POST',
      url: '/api/contacts/relations',
      payload: {
        contact_id: contact,
        related_contact_id: other,
        type: 'introduced_by',
        notes: null,
        tenant_id: foreignTenant,
      },
    })
    expect(response.statusCode).toBe(201)
    expect(response.json()).toEqual({ id: edge })
    const [request, input] = mock.service.createContactRelation.mock.calls[0]!
    expect(request.tenantId).toBe(tenant)
    expect(input).toEqual({
      contact_id: contact,
      related_contact_id: other,
      type: 'introduced_by',
      weight: undefined,
      notes: null,
    })
    expect(JSON.stringify(input)).not.toContain(foreignTenant)
  })

  it('rejects the old person_id field names instead of guessing', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/contacts/relations',
      payload: { person_id: contact, related_person_id: other, type: 'collaborator' },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('invalid_request')
    expect(mock.service.createContactRelation).not.toHaveBeenCalled()
  })

  it('answers conflicts with their code, message and the existing link', async () => {
    mock.service.createContactRelation.mockRejectedValue(
      new ContactRelationError('relation_exists', 'Already recorded', edge)
    )
    const response = await app.inject({
      method: 'POST',
      url: '/api/contacts/relations',
      payload: { contact_id: contact, related_contact_id: other, type: 'collaborator' },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({
      error: { code: 'relation_exists', message: 'Already recorded', relation_id: edge },
    })
  })

  it('updates and deletes a relation without a tenant_id query and accepts notes: null', async () => {
    mock.service.updateContactRelation.mockResolvedValue({ id: edge, notes: null })
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/relations/${edge}`,
      payload: { notes: null, contact_id: other, related_contact_id: contact },
    })
    expect(patched.statusCode).toBe(200)
    expect(mock.service.updateContactRelation).toHaveBeenCalledWith(expect.anything(), edge, {
      notes: null,
      contact_id: other,
      related_contact_id: contact,
    })
    const halfPair = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/relations/${edge}`,
      payload: { contact_id: other },
    })
    expect(halfPair.statusCode).toBe(400)

    const deleted = await app.inject({ method: 'DELETE', url: `/api/contacts/relations/${edge}` })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ success: true })
    expect(mock.service.deleteContactRelation).toHaveBeenCalledWith(expect.anything(), edge)
    mock.service.deleteContactRelation.mockRejectedValue(new ContactRelationError('not_found'))
    const missing = await app.inject({ method: 'DELETE', url: `/api/contacts/relations/${edge}` })
    expect(missing.statusCode).toBe(404)
  })

  it('assigns a company with a date and explains a re-join that needs history', async () => {
    mock.service.assignCompany.mockResolvedValue({ id: link, company_id: company })
    const created = await app.inject({
      method: 'POST',
      url: `/api/contacts/${contact}/companies?tenant_id=${foreignTenant}`,
      payload: { company_id: company, role: 'Broker', started_at: '2024-03-01', is_primary: true },
    })
    expect(created.statusCode).toBe(201)
    const [request, id, input] = mock.service.assignCompany.mock.calls[0]!
    expect([request.tenantId, id]).toEqual([tenant, contact])
    expect(input).toMatchObject({ company_id: company, started_at: '2024-03-01', is_primary: true })

    mock.service.assignCompany.mockRejectedValue(
      new ContactRelationError('rejoin_needs_history', 'Worked there before', link)
    )
    const rejoin = await app.inject({
      method: 'POST',
      url: `/api/contacts/${contact}/companies`,
      payload: { company_id: company },
    })
    expect(rejoin.statusCode).toBe(409)
    expect(rejoin.json().error).toMatchObject({ code: 'rejoin_needs_history', relation_id: link })
  })

  it('edits, ends and removes an employment by link id; ending keeps history', async () => {
    mock.service.updateCompanyLink.mockResolvedValue({ id: link })
    mock.service.endCompanyLink.mockResolvedValue({ id: link, is_current: false })
    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/${contact}/companies/links/${link}`,
      payload: { department: 'Sales', phone: '', ended_at: null, expected_version: '123' },
    })
    expect(edited.statusCode).toBe(200)
    expect(mock.service.updateCompanyLink).toHaveBeenCalledWith(expect.anything(), contact, link, {
      department: 'Sales',
      phone: null,
      ended_at: null,
      expected_version: '123',
    })
    const empty = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/${contact}/companies/links/${link}`,
      payload: { expected_version: '123' },
    })
    expect(empty.statusCode).toBe(400)
    const badDate = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/${contact}/companies/links/${link}`,
      payload: { started_at: '2024-02-30' },
    })
    expect(badDate.statusCode).toBe(400)

    const ended = await app.inject({
      method: 'POST',
      url: `/api/contacts/${contact}/companies/links/${link}/end`,
      payload: { ended_at: '2026-09-01' },
    })
    expect(ended.statusCode).toBe(200)
    expect(mock.service.endCompanyLink).toHaveBeenCalledWith(
      expect.anything(),
      contact,
      { linkId: link },
      { ended_at: '2026-09-01' }
    )
    const endedToday = await app.inject({
      method: 'POST',
      url: `/api/contacts/${contact}/companies/links/${link}/end`,
    })
    expect(endedToday.statusCode).toBe(200)

    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/contacts/${contact}/companies/links/${link}`,
    })
    expect(removed.statusCode).toBe(204)
    expect(mock.service.removeCompanyLink).toHaveBeenCalledWith(expect.anything(), contact, link)
  })

  it('no longer hard-deletes through the company-addressed route: it ends the employment', async () => {
    mock.service.endCompanyLink.mockResolvedValue({ id: link })
    const response = await app.inject({
      method: 'DELETE',
      url: `/api/contacts/${contact}/companies/${company}`,
    })
    expect(response.statusCode).toBe(204)
    expect(mock.service.endCompanyLink).toHaveBeenCalledWith(expect.anything(), contact, {
      companyId: company,
    })
    expect(mock.service.removeCompanyLink).not.toHaveBeenCalled()
  })

  it('assigns, edits and removes hats; an inactive primary is refused before Core writes', async () => {
    mock.service.assignHat.mockResolvedValue({ hat_id: hat })
    mock.service.updateHatLink.mockResolvedValue({ hat_id: hat })
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/contacts/${contact}/hats`,
          payload: { hat_id: hat, role_in_context: 'Buyer', is_primary: true },
        })
      ).statusCode
    ).toBe(201)
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/${contact}/hats/${hat}`,
      payload: { is_active: false },
    })
    expect(patched.statusCode).toBe(200)
    expect(mock.service.updateHatLink).toHaveBeenCalledWith(expect.anything(), contact, hat, {
      is_active: false,
    })
    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/contacts/${contact}/hats/${hat}`,
      payload: { is_active: false, is_primary: true },
    })
    expect(invalid.statusCode).toBe(400)
    expect(mock.service.updateHatLink).toHaveBeenCalledTimes(1)
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/contacts/${contact}/hats/${hat}`,
    })
    expect(removed.statusCode).toBe(204)
    expect(mock.service.removeHat).toHaveBeenCalledWith(expect.anything(), contact, hat)
  })

  it('removes a legacy project link and serves the searched assign options', async () => {
    const project = '00000000-0000-4000-8000-000000000009'
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/contacts/${contact}/projects/${project}`,
    })
    expect(removed.statusCode).toBe(204)
    expect(mock.service.removeProject).toHaveBeenCalledWith(expect.anything(), contact, project)

    mock.service.options.mockResolvedValue({
      kind: 'company',
      items: [],
      count: { value: 0, relation: 'exact' },
    })
    const options = await app.inject({
      method: 'GET',
      url: `/api/contacts/${contact}/relationship-options?kind=company&q=mei&limit=10`,
    })
    expect(options.statusCode).toBe(200)
    expect(mock.service.options).toHaveBeenCalledWith(expect.anything(), contact, {
      kind: 'company',
      q: 'mei',
      limit: 10,
    })
    // Initiatives are offered too (C060); an unknown kind is still refused.
    mock.service.options.mockResolvedValue({
      kind: 'initiative',
      items: [],
      count: { value: 0, relation: 'exact' },
    })
    const initiatives = await app.inject({
      method: 'GET',
      url: `/api/contacts/${contact}/relationship-options?kind=initiative`,
    })
    expect(initiatives.statusCode).toBe(200)
    expect(mock.service.options).toHaveBeenLastCalledWith(expect.anything(), contact, {
      kind: 'initiative',
    })
    const wrongKind = await app.inject({
      method: 'GET',
      url: `/api/contacts/${contact}/relationship-options?kind=project`,
    })
    expect(wrongKind.statusCode).toBe(400)
  })
})
