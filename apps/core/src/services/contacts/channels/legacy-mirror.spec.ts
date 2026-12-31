import { describe, expect, it } from 'vitest'
import { extractLegacyChannels } from './legacy'
import {
  legacyRecord,
  mirrorAddresses,
  mirrorCarries,
  mirrorChannels,
  type MirrorAddress,
  type MirrorChannel,
} from './legacy-mirror'

const person = () => ({
  id: '00000000-0000-4000-8000-000000000001',
  contacts: {
    email: 'ada@example.test',
    emails: [{ value: 'ada.lovelace@example.test', label: 'Work' }],
    phone: '+43 1 234',
    mobile: '+43 660 111',
    role: 'Researcher',
    organization: 'Analytical Engines',
    addresses: [{ value: 'Baker Street 1\n1010 Vienna', label: 'Home', primary: true }],
  },
  metadata: { website: 'https://ada.example.test/', provider_secret: 'keep' },
})

const channel = (raw: string, over: Partial<MirrorChannel> = {}): MirrorChannel => ({
  raw,
  norm: raw.toLowerCase(),
  label: null,
  primary: false,
  ...over,
})

const address = (raw: string, over: Partial<MirrorAddress> = {}): MirrorAddress => ({
  raw,
  label: null,
  primary: false,
  line_1: null,
  line_2: null,
  locality: null,
  region: null,
  postal_code: null,
  country_code: null,
  ...over,
})

describe('W02-A1 legacy record mirror (one channel writer)', () => {
  it('adds a value to the type list and leaves every other key and the input untouched', () => {
    const source = person()
    const record = legacyRecord(source)
    const next = mirrorChannels(record, 'email', {
      current: [
        channel('ada@example.test', { primary: true }),
        channel('ada.lovelace@example.test', { label: 'Work' }),
        channel('ada@fallback.test', { label: 'Private' }),
      ],
    })
    expect(next.contacts.email).toBe('ada@example.test')
    expect(next.contacts.emails).toEqual([
      { value: 'ada.lovelace@example.test', label: 'Work' },
      { value: 'ada@fallback.test', label: 'Private' },
    ])
    expect(next.contacts.role).toBe('Researcher')
    expect(next.contacts.organization).toBe('Analytical Engines')
    expect(next.contacts.phone).toBe('+43 1 234')
    expect(next.metadata.provider_secret).toBe('keep')
    // Pure: the record it was given is unchanged.
    expect(source.contacts.emails).toEqual([{ value: 'ada.lovelace@example.test', label: 'Work' }])
    expect(record.contacts.emails).toEqual([{ value: 'ada.lovelace@example.test', label: 'Work' }])
  })

  it('moves the displaced primary into the list and takes the new primary out of it', () => {
    const next = mirrorChannels(legacyRecord(person()), 'email', {
      current: [
        channel('ada@example.test', { label: null }),
        channel('ada.lovelace@example.test', { label: 'Work', primary: true }),
      ],
    })
    expect(next.contacts.email).toBe('ada.lovelace@example.test')
    expect(next.contacts.emails).toEqual([{ value: 'ada@example.test', label: null }])
  })

  it('removes an ended value from every legacy key it is read from', () => {
    const phones = mirrorChannels(legacyRecord(person()), 'phone', {
      current: [channel('+43 1 234', { norm: '+43 1 234', primary: true })],
      removed: ['+43 660 111'],
    })
    expect(phones.contacts.mobile).toBeNull()
    expect(phones.contacts.phone).toBe('+43 1 234')

    const urls = mirrorChannels(legacyRecord(person()), 'url', {
      current: [],
      removed: ['https://ada.example.test/'],
    })
    expect(urls.metadata.website).toBeNull()
    expect(urls.contacts.website).toBeUndefined()
    expect(urls.metadata.provider_secret).toBe('keep')
  })

  it('carries a current canonical value the record does not hold yet', () => {
    const record = legacyRecord({ contacts: { email: null }, metadata: {} })
    const next = mirrorChannels(record, 'email', {
      current: [channel('new@example.test', { label: 'Work', primary: true })],
    })
    expect(next.contacts.email).toBe('new@example.test')
    expect(mirrorCarries(next, 'email', 'new@example.test')).toBe(true)
  })

  it('clears the primary scalar when no current channel is the primary any more', () => {
    const next = mirrorChannels(legacyRecord(person()), 'email', {
      current: [channel('ada@example.test'), channel('ada.lovelace@example.test')],
    })
    expect(next.contacts.email).toBeNull()
    // The entry keeps the label it had; only the row being relabelled changes.
    expect(next.contacts.emails).toEqual([
      { value: 'ada.lovelace@example.test', label: 'Work' },
      { value: 'ada@example.test', label: null },
    ])
  })

  it('writes a new label onto the entry it belongs to, and only there', () => {
    const next = mirrorChannels(legacyRecord(person()), 'email', {
      current: [
        channel('ada@example.test', { primary: true }),
        channel('ada.lovelace@example.test', { label: 'Private' }),
      ],
      relabel: 'ada.lovelace@example.test',
    })
    expect(next.contacts.emails).toEqual([{ value: 'ada.lovelace@example.test', label: 'Private' }])
  })

  it('keeps what the extraction reads in step with the canonical values', () => {
    const source = person()
    const next = mirrorChannels(legacyRecord(source), 'email', {
      current: [channel('ada.lovelace@example.test', { label: 'Work', primary: true })],
      removed: ['ada@example.test'],
    })
    const extracted = extractLegacyChannels({
      id: source.id,
      contacts: next.contacts,
      metadata: next.metadata,
    })
    expect(
      extracted.channels.filter((entry) => entry.type === 'email').map((entry) => entry.normalized)
    ).toEqual(['ada.lovelace@example.test'])
    expect(extracted.review).toEqual([])
  })

  it('adds, flags, relabels and removes postal addresses without losing the others', () => {
    const record = legacyRecord(person())
    const added = mirrorAddresses(record, {
      current: [
        address('Baker Street 1\n1010 Vienna', { label: 'Home' }),
        address('Office Road 9\n1020 Vienna', {
          label: 'Office',
          primary: true,
          line_1: 'Office Road 9',
        }),
      ],
      relabel: 'Office Road 9\n1020 Vienna',
    })
    const entries = added.contacts.addresses as Array<Record<string, unknown>>
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ value: 'Baker Street 1\n1010 Vienna', primary: false })
    expect(entries[1]).toMatchObject({
      value: 'Office Road 9\n1020 Vienna',
      label: 'Office',
      primary: true,
      line_1: 'Office Road 9',
    })

    const ended = mirrorAddresses(added, {
      current: [address('Office Road 9\n1020 Vienna', { label: 'Office', primary: true })],
      removed: ['Baker Street 1\n1010 Vienna'],
    })
    expect((ended.contacts.addresses as unknown[]).length).toBe(1)
    expect((ended.contacts.addresses as Array<Record<string, unknown>>)[0]).toMatchObject({
      value: 'Office Road 9\n1020 Vienna',
      primary: true,
    })
  })

  it('turns a plain address string into an entry only to mark it primary or label it', () => {
    const record = legacyRecord({ contacts: { addresses: ['Baker Street 1'] }, metadata: {} })
    const kept = mirrorAddresses(record, { current: [address('Baker Street 1')] })
    expect(kept.contacts.addresses).toEqual(['Baker Street 1'])
    const primary = mirrorAddresses(record, {
      current: [address('Baker Street 1', { primary: true })],
    })
    expect(primary.contacts.addresses).toEqual([{ value: 'Baker Street 1', primary: true }])
  })
})
