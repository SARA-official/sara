import Fastify from 'fastify'
import { ContactsV2ErrorSchema } from '@sara/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OperationError } from '../utils/errors'

const tenantId = '00000000-0000-4000-8000-000000000001'
const principalId = '00000000-0000-4000-8000-000000000002'
const id = '00000000-0000-4000-8000-000000000003'
const other = '00000000-0000-4000-8000-000000000004'

const mock = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  getByIdForTenant: vi.fn(),
  updateContactFormality: vi.fn(),
  updateContactTags: vi.fn(),
  assignInitiative: vi.fn(),
  unassignInitiative: vi.fn(),
  participationUpsert: vi.fn(),
  participationRemove: vi.fn(),
  assignProject: vi.fn(),
  identityCreate: vi.fn(),
  identityPatch: vi.fn(),
  mergeLegacy: vi.fn(),
  restore: vi.fn(),
  trash: vi.fn(),
}))

vi.mock('../services/ContactService', () => ({
  contactService: {
    create: mock.create,
    update: mock.update,
    delete: mock.delete,
    getByIdForTenant: mock.getByIdForTenant,
    updateContactFormality: mock.updateContactFormality,
    updateContactTags: mock.updateContactTags,
    assignInitiative: mock.assignInitiative,
    unassignInitiative: mock.unassignInitiative,
    assignProject: mock.assignProject,
  },
  contactsIdentityService: { create: mock.identityCreate, patch: mock.identityPatch },
  getContactDetails: vi.fn(),
}))
// Initiative participation goes through the initiative's own intent, not a direct table write.
vi.mock('../services/contacts/relations/ContactInitiativeParticipationService', () => ({
  getContactInitiativeParticipationService: () => ({
    upsert: mock.participationUpsert,
    remove: mock.participationRemove,
  }),
}))
vi.mock('../services/contacts/merge/service', () => ({
  ContactMergeService: vi.fn().mockImplementation(() => ({ mergeLegacy: mock.mergeLegacy })),
}))
vi.mock('../services/contacts/lifecycle/service', () => ({
  ContactLifecycleService: vi.fn().mockImplementation(() => ({
    trash: mock.trash,
    restore: mock.restore,
  })),
}))
// The role comes from the test header; `requireAuth` itself is covered elsewhere.
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    tenantRole?: string
    headers: Record<string, string | undefined>
    user?: { id: string }
  }) => {
    request.tenantId = tenantId
    request.tenantRole = request.headers['x-test-role']
    request.user = { id: principalId }
  },
}))
vi.mock('../middleware/request-context', () => ({
  getRequestActorContext: () => ({
    traceId: 'trace',
    actorType: 'user',
    actorId: principalId,
    source: 'api',
  }),
}))
vi.mock('../services/AssetService', () => ({ assetService: {} }))
vi.mock('../services/TenantApiKeyService', () => ({ tenantApiKeyService: {} }))
vi.mock('../services/AvatarStorageService', () => ({ avatarStorageService: {} }))

import { contactRoutes } from './contacts'
import { contactLifecycleRoutes } from './contact-lifecycle'

const v2 = { 'x-contacts-contract': 'sara.contacts.v2' }
const person = {
  id,
  tenant_id: tenantId,
  first_name: 'Ada',
  last_name: 'Lovelace',
  contacts: {},
  formality: 'Sie',
  record_version: 2,
  created_at: '2026-09-19T10:00:00.000Z',
  updated_at: '2026-09-19T10:00:00.000Z',
}

interface WriteCase {
  name: string
  method: 'POST' | 'PATCH' | 'DELETE'
  url: string
  headers?: Record<string, string>
  payload?: unknown
  /** The service call a writer reaches once the role check lets it through. */
  reaches: () => unknown
}

/** Every shared contact write this lane guards; bodies are valid so only the role decides. */
const writes: WriteCase[] = [
  {
    name: 'create (legacy)',
    method: 'POST',
    url: '/api/contacts',
    payload: { first_name: 'Ada', last_name: 'Lovelace' },
    reaches: () => mock.create,
  },
  {
    name: 'create (v2)',
    method: 'POST',
    url: '/api/contacts',
    headers: v2,
    payload: { request_id: 'r1', idempotency_key: 'k1', first_name: 'Ada', last_name: 'L' },
    reaches: () => mock.identityCreate,
  },
  {
    name: 'identity patch (legacy)',
    method: 'PATCH',
    url: `/api/contacts/${id}`,
    payload: { nickname: 'Ada' },
    reaches: () => mock.update,
  },
  {
    name: 'identity patch (v2)',
    method: 'PATCH',
    url: `/api/contacts/${id}`,
    headers: v2,
    payload: {
      request_id: 'r2',
      idempotency_key: 'k2',
      expected_version: 2,
      changes: { nickname: 'Ada' },
    },
    reaches: () => mock.identityPatch,
  },
  {
    name: 'legacy merge',
    method: 'POST',
    url: `/api/contacts/${id}/merge`,
    payload: { target_contact_id: other },
    reaches: () => mock.mergeLegacy,
  },
  {
    name: 'delete to trash',
    method: 'DELETE',
    url: `/api/contacts/${id}`,
    headers: v2,
    payload: { expected_version: 2 },
    reaches: () => mock.delete,
  },
  {
    name: 'avatar upload',
    method: 'POST',
    url: `/api/contacts/${id}/avatar`,
    payload: { image_url: 'https://images.example.test/ada.png' },
    reaches: () => mock.getByIdForTenant,
  },
  {
    name: 'avatar removal',
    method: 'DELETE',
    url: `/api/contacts/${id}/avatar`,
    reaches: () => mock.getByIdForTenant,
  },
  {
    name: 'formality',
    method: 'PATCH',
    url: `/api/contacts/${id}/formality`,
    payload: { formality: 'du' },
    reaches: () => mock.updateContactFormality,
  },
  {
    name: 'tags',
    method: 'PATCH',
    url: `/api/contacts/${id}/tags?tenant_id=${tenantId}`,
    payload: { tags: { interests: ['math'] } },
    reaches: () => mock.updateContactTags,
  },
  {
    name: 'initiative assignment',
    method: 'POST',
    url: `/api/contacts/${id}/initiatives`,
    payload: { initiative_id: other },
    reaches: () => mock.participationUpsert,
  },
  {
    name: 'initiative removal',
    method: 'DELETE',
    url: `/api/contacts/${id}/initiatives/${other}`,
    reaches: () => mock.participationRemove,
  },
  {
    name: 'legacy project assignment',
    method: 'POST',
    url: `/api/contacts/${id}/projects`,
    payload: { project_id: other },
    reaches: () => mock.assignProject,
  },
  {
    name: 'restore from trash',
    method: 'POST',
    url: `/api/contacts/${id}/restore`,
    headers: v2,
    payload: { expected_version: 3 },
    reaches: () => mock.restore,
  },
]

async function app() {
  const server = Fastify()
  await server.register(async (instance) => contactLifecycleRoutes(instance), {
    prefix: '/api/contacts',
  })
  await server.register(contactRoutes, { prefix: '/api/contacts' })
  return server
}

function inject(
  server: Awaited<ReturnType<typeof app>>,
  write: WriteCase,
  role: string | undefined
) {
  return server.inject({
    method: write.method,
    url: write.url,
    headers: { ...(write.headers ?? {}), ...(role ? { 'x-test-role': role } : {}) },
    ...(write.payload === undefined ? {} : { payload: write.payload as object }),
  })
}

describe('D-2 contact writes follow the tenant role', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mock.create.mockResolvedValue(person)
    mock.update.mockResolvedValue(person)
    mock.delete.mockResolvedValue(undefined)
    // A writer passes the role check and reaches the contact read; "missing" ends the request.
    mock.getByIdForTenant.mockResolvedValue(null)
    mock.updateContactFormality.mockResolvedValue(person)
    mock.updateContactTags.mockResolvedValue(person)
    mock.assignInitiative.mockResolvedValue({ id: other })
    mock.unassignInitiative.mockResolvedValue(undefined)
    mock.assignProject.mockResolvedValue({ id: other, contact_id: id, project_id: other })
    mock.identityCreate.mockRejectedValue(new Error('reached'))
    mock.identityPatch.mockRejectedValue(new Error('reached'))
    mock.mergeLegacy.mockResolvedValue(person)
    mock.restore.mockResolvedValue({ id, record_version: 4 })
  })

  it.each(writes.map((write) => [write.name, write] as const))(
    'refuses a viewer %s with 403 before reading or writing anything',
    async (_name, write) => {
      const server = await app()
      try {
        const response = await inject(server, write, 'viewer')
        expect(response.statusCode).toBe(403)
        const body = ContactsV2ErrorSchema.parse(response.json())
        expect(body.error.code).toBe('FORBIDDEN')
        expect(body.error.message).toMatch(/only read contacts/)
        expect(write.reaches()).not.toHaveBeenCalled()
      } finally {
        await server.close()
      }
    }
  )

  it.each(['user', 'admin'])('lets a %s through every guarded write', async (role) => {
    const server = await app()
    try {
      for (const write of writes) {
        const response = await inject(server, write, role)
        expect(response.statusCode, write.name).not.toBe(403)
        expect(write.reaches(), write.name).toHaveBeenCalled()
      }
    } finally {
      await server.close()
    }
  })

  it('refuses a platform admin outside their tenants and a principal without a role', async () => {
    const server = await app()
    try {
      const write = writes.find((entry) => entry.name === 'delete to trash')!
      expect((await inject(server, write, 'platform_admin')).statusCode).toBe(403)
      expect((await inject(server, write, undefined)).statusCode).toBe(403)
      expect(mock.delete).not.toHaveBeenCalled()
    } finally {
      await server.close()
    }
  })

  it('answers a writer’s PATCH on a trashed contact with CONTACT_IN_TRASH in the v2 envelope', async () => {
    mock.identityPatch.mockRejectedValue(
      new OperationError('Contact is in Trash; restore it before editing', 'CONTACT_IN_TRASH', 409)
    )
    const server = await app()
    try {
      const write = writes.find((entry) => entry.name === 'identity patch (v2)')!
      const response = await inject(server, write, 'user')
      expect(response.statusCode).toBe(409)
      expect(ContactsV2ErrorSchema.parse(response.json()).error.code).toBe('CONTACT_IN_TRASH')
    } finally {
      await server.close()
    }
  })

  it('offers restore on no trash row to a viewer and keeps Core’s answer for a writer', async () => {
    mock.trash.mockResolvedValue({
      items: [
        {
          id,
          display_name: 'Ada Lovelace',
          record_version: 3,
          lifecycle: {
            state: 'trash',
            deleted_at: '2026-09-01T00:00:00.000Z',
            deleted_by: principalId,
            purge_at: '2026-10-01T00:00:00.000Z',
          },
          can_restore: true,
        },
      ],
      total: 1,
      revision: 'r1',
      serverNow: new Date('2026-09-19T10:00:00.000Z'),
    })
    const server = await app()
    try {
      const read = async (role: string) =>
        (
          await server.inject({
            method: 'GET',
            url: '/api/contacts/trash',
            headers: { 'x-test-role': role },
          })
        ).json().data.items[0].can_restore
      expect(await read('viewer')).toBe(false)
      expect(await read('user')).toBe(true)
      expect(await read('admin')).toBe(true)
    } finally {
      await server.close()
    }
  })
})
