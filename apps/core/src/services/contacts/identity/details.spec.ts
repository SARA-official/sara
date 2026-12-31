import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContactsV2DetailsResponseSchema } from '@sara/contracts'
import { getDatabase } from '../../../config/database'

const mocks = vi.hoisted(() => ({
  repository: {
    getDetailRecord: vi.fn(),
    getRelationSummaries: vi.fn(),
    getLabels: vi.fn(),
    getPrimaryCompany: vi.fn(),
    getOriginFacts: vi.fn(),
    getMergeRedirect: vi.fn(),
  },
  current: vi.fn(),
}))

vi.mock('./repository', () => ({ contactsIdentityRepository: mocks.repository }))
vi.mock('../channels/service', () => ({ contactChannelService: { current: mocks.current } }))
vi.mock('../../../queues', () => ({ getLearnerQueue: vi.fn() }))
vi.mock('../../prepared-metadata/PreparedObjectRegistrationService', () => ({
  preparedObjectRegistrationService: { registerContactById: vi.fn() },
}))

import { contactsIdentityService } from './service'
import { contactDetailAccess, detailPermissionRevision } from './access'

const tenant = '00000000-0000-4000-8000-000000000001'
const principal = '00000000-0000-4000-8000-000000000002'
const id = '00000000-0000-4000-8000-000000000003'
const survivor = '00000000-0000-4000-8000-000000000004'
const now = new Date('2026-09-19T10:00:00.000Z')
const writer = { canWrite: true, tenantRole: 'user' }
const executor = {}
const executeRead = vi.fn(async (read: (db: any) => Promise<unknown>) => read(executor))
afterEach(() => { vi.restoreAllMocks() })

function record() {
  return {
    person: {
      id,
      tenant_id: tenant,
      record_version: 2,
      first_name: 'Ada',
      last_name: 'Lovelace',
      title_before: null,
      title_after: null,
      nickname: null,
      gender: null,
      formality: null,
      preferred_language: null,
      avatar_url: null,
      avatar_storage_bucket: null,
      avatar_storage_path: null,
      avatar_content_type: null,
      avatar_uploaded_at: null,
      linkedin_url: null,
      notes: null,
      tags: {},
      contacts: { email: 'ada@example.test' },
      metadata: {},
      created_at: now,
      updated_at: now,
      deleted_at: null,
    },
    lifecycle: { deleted_at: null, deleted_by: null, purge_at: null, restorable: false },
    dbNow: now,
  }
}

describe('contact detail read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(getDatabase(), 'connection').mockReturnValue({ execute: executeRead } as never)
    mocks.repository.getDetailRecord.mockResolvedValue(record())
    mocks.repository.getRelationSummaries.mockResolvedValue([])
    mocks.repository.getLabels.mockResolvedValue([])
    mocks.repository.getPrimaryCompany.mockResolvedValue(null)
    mocks.repository.getOriginFacts.mockResolvedValue({ candidate: null, links: [] })
    mocks.repository.getMergeRedirect.mockResolvedValue(null)
    mocks.current.mockResolvedValue({
      quality: 'partial',
      reason_codes: ['legacy_backfill_incomplete'],
      links: [],
      addresses: [],
    })
  })

  it.each(['email_contact_import', 'sent_contact_candidate'])('keeps %s origins with their member', async (source) => {
    const row = record()
    row.person.metadata = { source, candidate_id: survivor }
    mocks.repository.getDetailRecord.mockResolvedValue(row)
    const result = await contactsIdentityService.getDetails(id, tenant, principal, 'req-origin', writer)
    expect(result.data?.origin?.entries).toEqual([])
    expect(mocks.repository.getOriginFacts).toHaveBeenCalledWith(id, tenant, survivor, principal, executor)
    mocks.repository.getOriginFacts.mockResolvedValue({
      candidate: { email_norm: 'test@example.invalid', inbound_count: 2, outbound_count: 4, created_at: now }, links: [],
    })
    const own = await contactsIdentityService.getDetails(id, tenant, principal, 'req-own-origin', writer)
    expect(own.data?.origin?.entries[0]?.code).toBe(source === 'email_contact_import' ? 'mail_candidate' : 'sent_mail_candidate')
  })

  it('reads the canonical channels for the principal and reports their coverage', async () => {
    const response = ContactsV2DetailsResponseSchema.parse(
      await contactsIdentityService.getDetails(id, tenant, principal, 'req-1', writer)
    )
    expect(mocks.current).toHaveBeenCalledWith(tenant, id, principal, executor)
    expect(executeRead).toHaveBeenCalledOnce()
    for (const read of Object.values(mocks.repository)) {
      expect(read).toHaveBeenCalledOnce()
      expect(read.mock.calls[0]?.at(-1)).toBe(executor)
    }
    expect(response.availability).toEqual({ state: 'ready', reason_code: null, binding_wave: null })
    expect(response.data?.source_quality).toBe('partial')
    expect(response.data?.channels.map((channel) => channel.value)).toEqual(['ada@example.test'])
    expect(response.data).not.toHaveProperty('merged_into')
  })

  it('answers a merged-away contact with its survivor, read-only, and a reason to act on', async () => {
    const mergedAt = new Date('2026-09-18T08:00:00.000Z')
    mocks.repository.getMergeRedirect.mockResolvedValue({
      id: survivor,
      merged_at: mergedAt,
      state: 'active',
    })
    const response = ContactsV2DetailsResponseSchema.parse(
      await contactsIdentityService.getDetails(id, tenant, principal, 'req-2', writer)
    )
    expect(mocks.repository.getMergeRedirect).toHaveBeenCalledWith(id, tenant, executor)
    expect(response.availability.reason_code).toBe('contact_merged')
    expect(response.data?.merged_into).toEqual({
      id: survivor,
      merged_at: mergedAt.toISOString(),
      state: 'active',
    })
    expect(response.data?.capability).toMatchObject({
      write: false,
      reason_code: 'contact_merged',
      action_types: [],
    })
  })

  it('stops an unexpected channel failure before queuing more reads on the released connection', async () => {
    mocks.current.mockRejectedValue(new Error('CHANNEL_READ_DENIED'))
    await expect(contactsIdentityService.getDetails(id, tenant, principal, 'req-denied', writer))
      .rejects.toThrow('CHANNEL_READ_DENIED')
    expect(mocks.repository.getMergeRedirect).not.toHaveBeenCalled()
  })

  it('falls back to the legacy record where the canonical tables do not exist', async () => {
    mocks.current.mockRejectedValue(
      Object.assign(new Error('relation "contact_channel_link" does not exist'), { code: '42P01' })
    )
    const response = await contactsIdentityService.getDetails(
      id,
      tenant,
      principal,
      'req-3',
      writer
    )
    expect(response.data.source_quality).toBe('unknown')
    expect(response.data.channels).toHaveLength(1)
  })

  it('computes coverage from the channel read instead of a fixed partial list', async () => {
    const partial = await contactsIdentityService.getDetails(id, tenant, principal, 'req-5', writer)
    expect(partial.coverage).toMatchObject({
      quality: 'partial',
      reason_codes: ['legacy_backfill_incomplete'],
    })
    expect(partial.coverage.reason_codes).not.toContain('source_links_unbound')
    expect(partial.coverage.sources).toContainEqual({
      source: 'contact_channel_link',
      quality: 'partial',
    })
    mocks.current.mockResolvedValue({
      quality: 'complete',
      reason_codes: [],
      links: [],
      addresses: [],
    })
    const complete = await contactsIdentityService.getDetails(
      id,
      tenant,
      principal,
      'req-6',
      writer
    )
    expect(complete.coverage).toMatchObject({ quality: 'complete', reason_codes: [] })
    mocks.current.mockRejectedValue(Object.assign(new Error('missing'), { code: '42P01' }))
    const unread = await contactsIdentityService.getDetails(id, tenant, principal, 'req-7', writer)
    expect(unread.coverage).toMatchObject({
      quality: 'partial',
      reason_codes: ['channel_source_unavailable'],
    })
    // A versioned permission scope: tenant, principal and role, not an unversioned marker.
    expect(unread.scope.permission_revision).toBe(
      detailPermissionRevision(tenant, principal, 'user')
    )
    expect(unread.coverage.reason_codes).not.toContain('permission_revision_unavailable')
  })

  it('offers writes to admins and users and a precise read-only reason to viewers', async () => {
    const as = (role: string) =>
      contactDetailAccess({ tenantRole: role, user: { id: principal } } as never)
    const admin = await contactsIdentityService.getDetails(id, tenant, principal, 'r', as('admin'))
    const user = await contactsIdentityService.getDetails(id, tenant, principal, 'r', as('user'))
    const viewer = await contactsIdentityService.getDetails(
      id,
      tenant,
      principal,
      'r',
      as('viewer')
    )
    for (const response of [admin, user])
      expect(response.data.capability).toEqual({
        read: true,
        write: true,
        manage: false,
        reason_code: null,
        binding_state: 'ready',
        action_types: ['patch', 'delete'],
      })
    expect(viewer.data.capability).toEqual({
      read: true,
      write: false,
      manage: false,
      reason_code: 'role_read_only',
      binding_state: 'ready',
      action_types: [],
    })
    // A role change is a permission change the client must notice.
    expect(viewer.scope.permission_revision).not.toBe(user.scope.permission_revision)
    // A trashed contact offers no restore to a viewer either, and still reads as trash.
    mocks.repository.getDetailRecord.mockResolvedValue({
      ...record(),
      lifecycle: {
        deleted_at: now,
        deleted_by: principal,
        purge_at: new Date('2026-10-19T10:00:00.000Z'),
        restorable: true,
      },
    })
    const trashedViewer = await contactsIdentityService.getDetails(
      id,
      tenant,
      principal,
      'r',
      as('viewer')
    )
    expect(trashedViewer.data.lifecycle.state).toBe('trash')
    expect(trashedViewer.data.capability).toMatchObject({ write: false, action_types: [] })
    const trashedUser = await contactsIdentityService.getDetails(
      id,
      tenant,
      principal,
      'r',
      as('user')
    )
    expect(trashedUser.data.capability.action_types).toEqual(['restore'])
  })

  it('does not hide any other failure of the channel read', async () => {
    mocks.current.mockRejectedValue(new Error('connection reset'))
    await expect(
      contactsIdentityService.getDetails(id, tenant, principal, 'req-4', writer)
    ).rejects.toThrow('connection reset')
  })
})
