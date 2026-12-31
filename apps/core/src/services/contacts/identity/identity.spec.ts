import Fastify from 'fastify'
import type { Selectable } from 'kysely'
import { describe, expect, it } from 'vitest'
import { ContactsV2DetailsResponseSchema, contactsV2ResponseJsonSchema } from '@sara/contracts'
import type { ContactTable } from '../../../config/database'
import { patchPrimaryContactFields } from './patch'
import { presentContactIdentity } from './presenter'
import { dualIdentityResponse } from './serialization'

const id = '00000000-0000-4000-8000-000000000001'
const now = new Date('2026-09-17T10:00:00.000Z')

function person(): Selectable<ContactTable> {
  return {
    id,
    tenant_id: '00000000-0000-4000-8000-000000000002',
    record_version: 7,
    first_name: 'Ada',
    last_name: 'Lovelace',
    title_before: 'Dr.',
    title_after: null,
    nickname: 'Ada',
    gender: 'female',
    formality: 'Sie',
    preferred_language: 'en',
    avatar_url: '/avatar/contact/00000000-0000-4000-8000-000000000001',
    avatar_storage_bucket: null,
    avatar_storage_path: null,
    avatar_content_type: null,
    avatar_uploaded_at: null,
    linkedin_url: 'https://example.invalid/ada',
    notes: 'Keep this note',
    tags: { interests: ['mathematics'] },
    contacts: {
      email: 'ada@example.invalid',
      emails: [{ label: 'Other', value: 'other@example.invalid' }],
      phone: '+43 123',
      role: 'Researcher',
      addresses: ['London'],
      mobile: '+43 456',
    },
    metadata: { website: 'https://example.invalid', provider_secret: 'do not serialize' },
    created_at: now,
    updated_at: now,
  }
}

describe('W01-A1 identity', () => {
  it('T01 preserves the complete identity DTO through actual Fastify serialization', async () => {
    const app = Fastify()
    const detail = presentContactIdentity(person(), [{ kind: 'collaborator', count: 2 }])
    const envelope = ContactsV2DetailsResponseSchema.parse({
      schema_version: 'sara.contacts.v2',
      request_id: 'req-1',
      scope: {
        tenant_id: person().tenant_id,
        workspace_id: null,
        principal_id: id,
        perspective: 'personal',
        account_ids: [],
        permission_revision: 'tenant-auth-v1',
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
        generated_at: now.toISOString(),
        source_watermark: now.toISOString(),
        projection_version: null,
      },
      server_now: now.toISOString(),
      data: detail,
    })
    app.get(
      '/detail',
      {
        schema: {
          response: {
            200: dualIdentityResponse(
              { type: 'object', required: ['person'], properties: { person: { type: 'object' } } },
              contactsV2ResponseJsonSchema(ContactsV2DetailsResponseSchema)
            ),
          },
        },
      },
      async () => envelope
    )
    try {
      const response = await app.inject('/detail')
      expect(response.statusCode).toBe(200)
      const actual = response.json()
      expect(ContactsV2DetailsResponseSchema.parse(actual)).toEqual(envelope)
      expect(actual.data.channels.map((channel: { value: string }) => channel.value)).toEqual([
        'ada@example.invalid',
        'other@example.invalid',
        '+43 123',
        '+43 456',
        'https://example.invalid',
      ])
      expect(actual.data.postal_addresses).toEqual(['London'])
      expect(actual.data.relationship_summaries).toEqual([{ kind: 'collaborator', count: 2 }])
      expect(JSON.stringify(actual)).not.toContain('provider_secret')
    } finally {
      await app.close()
    }
  })

  it('T02 changes only supplied contact scalars and distinguishes absent from null', () => {
    const before = person().contacts
    const roleOnly = patchPrimaryContactFields(before, { role: 'Engineer' })
    expect(roleOnly).toMatchObject({
      role: 'Engineer',
      email: 'ada@example.invalid',
      phone: '+43 123',
      emails: [{ label: 'Other', value: 'other@example.invalid' }],
      addresses: ['London'],
    })
    expect(patchPrimaryContactFields(before, { email: null })).toMatchObject({
      email: null,
      role: 'Researcher',
      emails: [{ label: 'Other', value: 'other@example.invalid' }],
    })
    expect(before?.role).toBe('Researcher')
  })

  it('T03 presents an active contact as editable and deletable', () => {
    const detail = presentContactIdentity(person())
    expect(detail.lifecycle).toEqual({
      state: 'active',
      deleted_at: null,
      deleted_by: null,
      purge_at: null,
    })
    expect(detail.capability).toMatchObject({ write: true, action_types: ['patch', 'delete'] })
  })

  it('T04 presents a trashed contact read-only with the Core restore deadline', () => {
    const deletedAt = new Date('2026-09-18T10:00:00.000Z')
    const purgeAt = new Date('2026-10-18T10:00:00.000Z')
    const deletedBy = '00000000-0000-4000-8000-000000000009'
    const restorable = presentContactIdentity(person(), [], {
      lifecycle: {
        deleted_at: deletedAt,
        deleted_by: deletedBy,
        purge_at: purgeAt,
        restorable: true,
      },
    })
    expect(restorable.lifecycle).toEqual({
      state: 'trash',
      deleted_at: deletedAt.toISOString(),
      deleted_by: deletedBy,
      purge_at: purgeAt.toISOString(),
    })
    expect(restorable.capability).toMatchObject({
      write: false,
      reason_code: 'contact_in_trash',
      action_types: ['restore'],
    })
    const expired = presentContactIdentity(person(), [], {
      lifecycle: {
        deleted_at: deletedAt,
        deleted_by: deletedBy,
        purge_at: purgeAt,
        restorable: false,
      },
    })
    expect(expired.capability).toMatchObject({
      write: false,
      reason_code: 'restore_expired',
      action_types: [],
    })
  })

  it('T05 presents assigned labels in the contract shape', () => {
    const detail = presentContactIdentity(person(), [], {
      labels: [
        {
          id: '00000000-0000-4000-8000-000000000010',
          name: 'Board',
          color_key: 'blue',
          sort_order: 0,
          archived_at: null,
          version: 2,
        },
      ],
    })
    expect(detail.labels).toEqual([
      {
        id: '00000000-0000-4000-8000-000000000010',
        name: 'Board',
        color_key: 'blue',
        sort_order: 0,
        archived_at: null,
        version: 2,
      },
    ])
  })
})
