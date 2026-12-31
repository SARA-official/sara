import { describe, expect, it } from 'vitest'
import type { ContactTable } from '../../../config/database'
import { legacySourceVersion } from './backfill'
import { extractLegacyChannels } from './legacy'
import { normalizeChannel } from './normalize'

const contactId = '00000000-0000-4000-8000-000000000001'
const otherId = '00000000-0000-4000-8000-000000000002'
const person = (
  id: string,
  contacts: ContactTable['contacts'],
  metadata: ContactTable['metadata'] = {}
) => ({ id, contacts, metadata })

describe('W02-A1 contact channels', () => {
  it('T01 keeps shared-mailbox contacts as separate identities', () => {
    const first = extractLegacyChannels(person(contactId, { email: ' Team@Example.com ' }))
    const second = extractLegacyChannels(person(otherId, { email: 'team@example.com' }))
    expect(first.channels[0].normalized).toBe('team@example.com')
    expect(second.channels[0].normalized).toBe('team@example.com')
    expect(first.channels[0].id).not.toBe(second.channels[0].id)
    expect(first.channels[0].raw).toBe(' Team@Example.com ')
  })

  it('T02 retains old addresses and mail values as distinct associations', () => {
    const result = extractLegacyChannels(
      person(contactId, {
        email: 'new@example.com',
        emails: ['old@example.com'],
        addresses: [
          { value: 'Old Street 1', label: 'Former' },
          { line_1: 'New Street 2', locality: 'Vienna', primary: true },
        ],
      })
    )
    expect(result.channels.map((item) => item.normalized)).toEqual([
      'new@example.com',
      'old@example.com',
    ])
    expect(result.addresses.map((item) => item.raw)).toEqual([
      'Old Street 1',
      'New Street 2, Vienna',
    ])
    expect(result.addresses.map((item) => item.primary)).toEqual([false, true])
  })

  it('T03 distinguishes missing, empty, invalid and conflicting observations', () => {
    const result = extractLegacyChannels(
      person(contactId, {
        email: null,
        emails: ['same@example.com', 'SAME@example.com'],
        phone: '',
      })
    )
    expect(result.fields.find((item) => item.fieldPath === 'contacts.email')?.presence).toBe(
      'empty'
    )
    expect(result.fields.find((item) => item.fieldPath === 'contacts.phone')?.presence).toBe(
      'empty'
    )
    expect(result.fields.find((item) => item.fieldPath === 'contacts.mobile')?.presence).toBe(
      'missing'
    )
    expect(result.channels).toHaveLength(1)
    expect(result.review).toContainEqual({
      field_path: 'contacts.emails[1]',
      reason: 'duplicate_legacy_value',
    })
    expect(normalizeChannel('url', 'javascript:alert(1)')).toBeNull()
    expect(normalizeChannel('phone', ' 0043 123 ')).toBe('0043 123')
  })

  it('T04 derives stable backfill identities and source versions on repeat extraction', () => {
    const input = person(contactId, { email: 'one@example.com', emails: ['two@example.com'] })
    expect(extractLegacyChannels(input)).toEqual(extractLegacyChannels(input))
    expect(legacySourceVersion(input)).toBe(legacySourceVersion(input))
    expect(legacySourceVersion(person(contactId, { email: null }))).not.toBe(
      legacySourceVersion(person(contactId, {}))
    )
  })
})
