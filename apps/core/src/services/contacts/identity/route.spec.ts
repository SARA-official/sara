import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OperationError } from '../../../utils/errors'
import { ContactsV2DetailsResponseSchema } from '@sara/contracts'

const mocks = vi.hoisted(() => ({
  getDetails: vi.fn(),
  patch: vi.fn(),
  create: vi.fn(),
}))

vi.mock('../../ContactService', () => ({
  contactService: {},
  getContactDetails: vi.fn(),
  contactsIdentityService: mocks,
}))
vi.mock('../../../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    tenantRole?: string
    headers: Record<string, string | undefined>
    user?: { id: string; email: string }
  }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.tenantRole = request.headers['x-test-role']
    request.user = { id: '00000000-0000-4000-8000-000000000002', email: 'actor@invalid.test' }
  },
}))
vi.mock('../../AssetService', () => ({ assetService: {} }))
vi.mock('../../TenantApiKeyService', () => ({ tenantApiKeyService: {} }))
vi.mock('../../AvatarStorageService', () => ({ avatarStorageService: {} }))

import { contactRoutes } from '../../../routes/contacts'

const id = '00000000-0000-4000-8000-000000000003'
const now = '2026-09-17T10:00:00.000Z'
const detail = {
  id,
  record_kind: 'contact',
  record_version: 5,
  first_name: 'Ada',
  last_name: 'Lovelace',
  display_name: 'Ada Lovelace',
  title_before: null,
  title_after: null,
  nickname: 'Ada',
  gender: 'female',
  avatar_url: null,
  linkedin_url: null,
  role: 'Engineer',
  notes: 'Private note',
  preferred_language: 'en',
  formality: 'Sie',
  channels: [
    {
      id: '00000000-0000-4000-8000-000000000004',
      type: 'email',
      value: 'ada@invalid.test',
      normalized_value: 'ada@invalid.test',
      label: 'Primary',
      primary: true,
      source: 'legacy_contacts_json',
      verified: null,
      ambiguous: false,
    },
  ],
  postal_addresses: ['London'],
  sources: [],
  source_quality: 'unknown',
  labels: [],
  tags: { interests: ['math'] },
  relationship_summaries: [{ kind: 'collaborator', count: 1 }],
  waiting: { quality: 'unknown', value: null, counts: null, reason_code: 'communication_unbound' },
  lifecycle: { state: 'active', deleted_at: null, deleted_by: null, purge_at: null },
  capability: {
    read: true,
    write: true,
    manage: false,
    reason_code: null,
    binding_state: 'ready',
    action_types: ['patch'],
  },
  created_at: now,
  updated_at: now,
}
const envelope = ContactsV2DetailsResponseSchema.parse({
  schema_version: 'sara.contacts.v2',
  request_id: 'req-1',
  scope: {
    tenant_id: '00000000-0000-4000-8000-000000000001',
    workspace_id: null,
    principal_id: '00000000-0000-4000-8000-000000000002',
    perspective: 'personal',
    account_ids: [],
    permission_revision: 'unversioned',
    applied_filters: {},
  },
  availability: { state: 'ready', reason_code: null, binding_wave: null },
  coverage: {
    quality: 'partial',
    reason_codes: ['source_links_unbound'],
    sources: [],
    from: null,
    to: null,
  },
  freshness: {
    state: 'current',
    generated_at: now,
    source_watermark: null,
    projection_version: null,
  },
  server_now: now,
  data: detail,
})

describe('W01-A1 canonical identity HTTP route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('T01 serializes v2 details and ignores a client tenant selector', async () => {
    mocks.getDetails.mockResolvedValue(envelope)
    const app = Fastify()
    await app.register(contactRoutes, { prefix: '/api/contacts' })
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/api/contacts/${id}/details?tenant_id=00000000-0000-4000-8000-000000000099`,
        headers: { 'x-contacts-contract': 'sara.contacts.v2' },
      })
      expect(response.statusCode).toBe(200)
      expect(ContactsV2DetailsResponseSchema.parse(response.json())).toEqual(envelope)
      expect(mocks.getDetails).toHaveBeenCalledWith(
        id,
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        expect.any(String),
        // No tenant role on the request: nothing grants a write.
        { canWrite: false, tenantRole: null }
      )
    } finally {
      await app.close()
    }
  })

  it('derives the detail’s write access from the tenant role Core enforces on writes', async () => {
    mocks.getDetails.mockResolvedValue(envelope)
    const app = Fastify()
    await app.register(contactRoutes, { prefix: '/api/contacts' })
    try {
      for (const [role, canWrite] of [
        ['admin', true],
        ['user', true],
        ['viewer', false],
      ] as const) {
        mocks.getDetails.mockClear()
        const response = await app.inject({
          method: 'GET',
          url: `/api/contacts/${id}`,
          headers: { 'x-contacts-contract': 'sara.contacts.v2', 'x-test-role': role },
        })
        expect(response.statusCode, role).toBe(200)
        expect(mocks.getDetails.mock.calls[0]![4], role).toEqual({ canWrite, tenantRole: role })
      }
    } finally {
      await app.close()
    }
  })

  it('T03 maps a version conflict to 409 without disclosing contact data', async () => {
    mocks.patch.mockRejectedValue(
      new OperationError('Contact version changed', 'VERSION_CONFLICT', 409)
    )
    const app = Fastify()
    await app.register(contactRoutes, { prefix: '/api/contacts' })
    try {
      const response = await app.inject({
        method: 'PATCH',
        url: `/api/contacts/${id}`,
        headers: { 'x-contacts-contract': 'sara.contacts.v2', 'x-test-role': 'user' },
        payload: {
          request_id: 'req-2',
          idempotency_key: 'key-2',
          expected_version: 4,
          changes: { role: 'Engineer' },
        },
      })
      expect(response.statusCode).toBe(409)
      expect(response.json().error.code).toBe('VERSION_CONFLICT')
      expect(response.body).not.toContain('Private note')
    } finally {
      await app.close()
    }
  })
})
