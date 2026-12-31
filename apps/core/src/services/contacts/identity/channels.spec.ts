import type { Selectable } from 'kysely'
import { describe, expect, it } from 'vitest'
import { ContactsV2DetailsSchema } from '@sara/contracts'
import type { ContactTable } from '../../../config/database'
import type { CurrentChannelState } from '../channels/service'
import { presentContactIdentity } from './presenter'

const id = '00000000-0000-4000-8000-000000000001'
const now = new Date('2026-09-19T10:00:00.000Z')

function person(contacts: ContactTable['contacts']): Selectable<ContactTable> {
  return {
    id,
    tenant_id: '00000000-0000-4000-8000-000000000002',
    record_version: 3,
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
    contacts,
    metadata: {},
    created_at: now,
    updated_at: now,
  }
}

type Link = CurrentChannelState['links'][number]
function link(overrides: Partial<Link> & Pick<Link, 'id' | 'value_norm'>): Link {
  return {
    point_id: '00000000-0000-4000-8000-00000000f000',
    type: 'email',
    value_raw: overrides.value_norm,
    label: null,
    primary: false,
    verified: null,
    ambiguous: false,
    origin: 'legacy_import',
    legacy_field_path: 'contacts.email',
    ...overrides,
  }
}

const linkA = '00000000-0000-4000-8000-00000000a001'
const linkB = '00000000-0000-4000-8000-00000000a002'
const linkC = '00000000-0000-4000-8000-00000000a003'

describe('contact detail channels: canonical rows with the legacy record as fallback', () => {
  it('presents the legacy record alone, as before, while the canonical rows are not read', () => {
    const detail = presentContactIdentity(person({ email: 'ada@example.test', phone: '+43 1' }))
    expect(detail.channels.map((channel) => [channel.value, channel.source])).toEqual([
      ['ada@example.test', 'legacy_contacts_json'],
      ['+43 1', 'legacy_contacts_json'],
    ])
    expect(detail.source_quality).toBe('unknown')
  })

  it('shows every legacy value with no canonical rows yet, and says the coverage is partial', () => {
    const detail = presentContactIdentity(person({ email: 'ada@example.test' }), [], {
      channels: {
        quality: 'partial',
        reason_codes: ['legacy_backfill_incomplete'],
        links: [],
        addresses: [],
      },
    })
    expect(detail.channels).toHaveLength(1)
    expect(detail.channels[0]).toMatchObject({
      value: 'ada@example.test',
      primary: true,
      source: 'legacy_contacts_json',
    })
    expect(detail.source_quality).toBe('partial')
  })

  it('gives a backfilled value its canonical identity, verification and ambiguity', () => {
    const detail = presentContactIdentity(person({ email: 'Ada@Example.test' }), [], {
      channels: {
        quality: 'complete',
        reason_codes: [],
        links: [
          link({
            id: linkA,
            value_norm: 'ada@example.test',
            primary: true,
            verified: true,
            ambiguous: true,
          }),
        ],
        addresses: [],
      },
    })
    expect(detail.channels).toEqual([
      {
        id: linkA,
        type: 'email',
        value: 'Ada@Example.test',
        normalized_value: 'ada@example.test',
        label: null,
        primary: true,
        source: 'legacy_contacts_json',
        verified: true,
        ambiguous: true,
      },
    ])
    expect(detail.source_quality).toBe('complete')
    expect(() => ContactsV2DetailsSchema.parse(detail)).not.toThrow()
  })

  it('adds canonical channels the record does not carry and keeps the record primary', () => {
    const detail = presentContactIdentity(person({ email: 'ada@example.test' }), [], {
      channels: {
        quality: 'partial',
        reason_codes: [],
        links: [
          link({ id: linkA, value_norm: 'ada@example.test' }),
          link({
            id: linkB,
            value_norm: 'work@example.test',
            primary: true,
            origin: 'manual',
            legacy_field_path: null,
          }),
          link({
            id: linkC,
            type: 'phone',
            value_norm: '+43 2',
            value_raw: ' +43 2 ',
            origin: 'provider',
            legacy_field_path: null,
          }),
        ],
        addresses: [],
      },
    })
    expect(
      detail.channels.map((channel) => [channel.id, channel.value, channel.primary, channel.source])
    ).toEqual([
      [linkA, 'ada@example.test', true, 'legacy_contacts_json'],
      [linkB, 'work@example.test', false, 'manual'],
      [linkC, '+43 2', false, 'provider'],
    ])
  })

  it('drops a backfilled value the record has since replaced, but keeps edited ones', () => {
    // The record was edited after the backfill: old@ was replaced by new@ through an older writer.
    const detail = presentContactIdentity(person({ email: 'new@example.test' }), [], {
      channels: {
        quality: 'partial',
        reason_codes: ['legacy_backfill_incomplete'],
        links: [
          link({ id: linkA, value_norm: 'old@example.test', primary: true }),
          link({
            id: linkB,
            value_norm: 'kept@example.test',
            origin: 'manual',
            legacy_field_path: null,
          }),
        ],
        addresses: [],
      },
    })
    expect(detail.channels.map((channel) => [channel.value, channel.primary])).toEqual([
      ['new@example.test', true],
      ['kept@example.test', false],
    ])
  })

  it('uses a canonical primary where the record names none', () => {
    const detail = presentContactIdentity(
      person({ emails: [{ value: 'one@example.test' }, { value: 'two@example.test' }] }),
      [],
      {
        channels: {
          quality: 'complete',
          reason_codes: [],
          links: [
            link({
              id: linkA,
              value_norm: 'one@example.test',
              legacy_field_path: 'contacts.emails[0]',
            }),
            link({
              id: linkB,
              value_norm: 'two@example.test',
              primary: true,
              legacy_field_path: 'contacts.emails[1]',
            }),
          ],
          addresses: [],
        },
      }
    )
    expect(detail.channels.map((channel) => [channel.value, channel.primary])).toEqual([
      ['one@example.test', false],
      ['two@example.test', true],
    ])
  })

  it('keeps legacy postal addresses and adds canonical ones the record does not carry', () => {
    const detail = presentContactIdentity(person({ addresses: ['Vienna'] }), [], {
      channels: {
        quality: 'partial',
        reason_codes: [],
        links: [],
        addresses: [
          { id: linkA, value_raw: 'Vienna', primary: false, origin: 'legacy_import' },
          { id: linkB, value_raw: 'Graz ', primary: true, origin: 'manual' },
          { id: linkC, value_raw: 'Linz', primary: false, origin: 'legacy_import' },
        ],
      },
    })
    // Linz was copied from the record and is no longer in it: history, not a current address.
    expect(detail.postal_addresses).toEqual(['Vienna', 'Graz'])
  })

  it('keeps a structured legacy address the backfill copied, which the old reader could not show', () => {
    const detail = presentContactIdentity(
      person({ addresses: [{ line_1: 'Main Street 1', locality: 'Vienna' }] }),
      [],
      {
        channels: {
          quality: 'complete',
          reason_codes: [],
          links: [],
          addresses: [
            {
              id: linkA,
              value_raw: 'Main Street 1, Vienna',
              primary: false,
              origin: 'legacy_import',
            },
          ],
        },
      }
    )
    expect(detail.postal_addresses).toEqual(['Main Street 1, Vienna'])
  })
})

describe('contact detail of a merged-away contact', () => {
  it('names the surviving contact and is read-only', () => {
    const mergedAt = new Date('2026-09-18T08:00:00.000Z')
    const survivor = '00000000-0000-4000-8000-000000000009'
    const detail = presentContactIdentity(person({ email: 'ada@example.test' }), [], {
      mergedInto: { id: survivor, merged_at: mergedAt, state: 'active' },
    })
    expect(detail.merged_into).toEqual({
      id: survivor,
      merged_at: mergedAt.toISOString(),
      state: 'active',
    })
    expect(detail.capability).toEqual({
      read: true,
      write: false,
      manage: false,
      reason_code: 'contact_merged',
      binding_state: 'ready',
      action_types: [],
    })
    expect(detail.lifecycle.state).toBe('active')
    expect(() => ContactsV2DetailsSchema.parse(detail)).not.toThrow()
  })

  it('leaves an unmerged contact without the field', () => {
    const detail = presentContactIdentity(person({}))
    expect(detail).not.toHaveProperty('merged_into')
    expect(detail.capability.write).toBe(true)
  })
})
