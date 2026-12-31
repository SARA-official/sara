import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../middleware/auth', () => ({
  requireAuth: async (request: {
    tenantId?: string
    tenantRole?: string
    user?: { id: string }
  }) => {
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.tenantRole = 'user'
    request.user = { id: '00000000-0000-4000-8000-000000000002' }
  },
}))

import { contactMergeRoutes } from '../../../../routes/contact-merge'
import { contactDuplicateRoutes } from '../../../../routes/contact-duplicates'
import { ContactMergeError } from '../types'

const target = '00000000-0000-4000-8000-000000000101'
const source = '00000000-0000-4000-8000-000000000102'

describe('W05-A2 route contracts', () => {
  it('passes the authenticated request to a single grouped merge job', async () => {
    const preview = vi.fn().mockResolvedValue({ preview_token: 'signed' })
    const confirm = vi.fn().mockResolvedValue({ state: 'complete', groups: [] })
    const server = Fastify()
    await server.register(contactMergeRoutes, {
      prefix: '/api/contacts',
      service: { preview, confirm } as never,
    })
    const prepared = await server.inject({
      method: 'POST',
      url: '/api/contacts/merge/preview',
      payload: { target_contact_id: target, source_contact_ids: [source] },
    })
    expect(prepared.statusCode).toBe(200)
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: '00000000-0000-4000-8000-000000000001',
      }),
      target,
      [source]
    )
    const committed = await server.inject({
      method: 'POST',
      url: '/api/contacts/merge/jobs',
      payload: {
        request_key: 'job-1',
        groups: [
          {
            target_contact_id: target,
            source_contact_ids: [source],
            preview_token: 'signed',
            field_choices: {},
          },
        ],
      },
    })
    expect(committed.statusCode).toBe(200)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: '00000000-0000-4000-8000-000000000001',
      }),
      'job-1',
      expect.arrayContaining([expect.objectContaining({ target_contact_id: target })])
    )
    await server.close()
  })

  it('rejects unknown merge field choices and invalid duplicate decisions before mutation', async () => {
    const confirm = vi.fn()
    const decide = vi.fn()
    const server = Fastify()
    await server.register(contactMergeRoutes, {
      prefix: '/api/contacts',
      service: { preview: vi.fn(), confirm } as never,
    })
    await server.register(contactDuplicateRoutes, {
      prefix: '/api/contacts',
      service: { list: vi.fn(), decide } as never,
    })
    const merge = await server.inject({
      method: 'POST',
      url: '/api/contacts/merge/jobs',
      payload: {
        request_key: 'job-1',
        groups: [
          {
            target_contact_id: target,
            source_contact_ids: [source],
            preview_token: 'signed',
            field_choices: { not_a_person_field: source },
          },
        ],
      },
    })
    expect(merge.statusCode).toBe(400)
    expect(confirm).not.toHaveBeenCalled()
    const duplicate = await server.inject({
      method: 'POST',
      url: '/api/contacts/duplicates/decisions',
      payload: {
        contact_ids: [target, source],
        input_fingerprint: 'bad',
        expected_version: null,
        action: 'dismiss',
        reason: 'Shared mailbox',
      },
    })
    expect(duplicate.statusCode).toBe(400)
    expect(decide).not.toHaveBeenCalled()
    await server.close()
  })

  it('maps an unresolved field conflict to a controlled 409', async () => {
    const server = Fastify()
    await server.register(contactMergeRoutes, {
      prefix: '/api/contacts',
      service: {
        preview: vi.fn(),
        confirm: vi.fn().mockRejectedValue(new ContactMergeError('unresolved_conflict')),
      } as never,
    })
    const response = await server.inject({
      method: 'POST',
      url: '/api/contacts/merge/jobs',
      payload: {
        request_key: 'job-2',
        groups: [
          {
            target_contact_id: target,
            source_contact_ids: [source],
            preview_token: 'signed',
            field_choices: {},
          },
        ],
      },
    })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ error: 'unresolved_conflict' })
    await server.close()
  })
})
