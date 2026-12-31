import { describe, expect, it } from 'vitest'
import {
  ContactsCalendarPageSchema,
  ContactsEmailDocumentsPageSchema,
  ContactsV2OverviewSchema,
} from '../index'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const envelope = {
  kind: 'calendar',
  contact_id: id(1),
  when: 'past',
  next_cursor: null,
  scope: { tenant_id: id(2), principal_id: id(3), permission_revision: 'r1' },
  sources: ['calendar_event'],
} as const
const meeting = {
  id: id(4),
  title: null,
  starts_at: '2026-09-01T08:00:00.000Z',
  ends_at: null,
  all_day: false,
  location: null,
  status: 'confirmed',
  contact_role: 'attendee',
  response_status: null,
  attendee_count: 2,
  provider: 'google',
  href: '/calendar?view=day&date=2026-09-01',
} as const

describe('contact activity pages', () => {
  it('keeps a measured none apart from an unknown count', () => {
    expect(
      ContactsCalendarPageSchema.parse({
        ...envelope,
        items: [],
        count: { value: 0, relation: 'exact' },
        coverage: { quality: 'complete', reason_codes: ['no_provider_calendar'] },
      }).count
    ).toEqual({ value: 0, relation: 'exact' })
    // Unknown cannot carry rows, and an exact count cannot rest on an unknown source.
    expect(() =>
      ContactsCalendarPageSchema.parse({
        ...envelope,
        items: [meeting],
        count: { value: null, relation: 'unknown' },
        coverage: { quality: 'unknown', reason_codes: ['contact_has_no_address'] },
      })
    ).toThrow()
    expect(() =>
      ContactsCalendarPageSchema.parse({
        ...envelope,
        items: [],
        count: { value: 0, relation: 'exact' },
        coverage: { quality: 'unknown', reason_codes: [] },
      })
    ).toThrow()
  })

  it('refuses a count below its own rows and a link that leaves the app', () => {
    expect(() =>
      ContactsCalendarPageSchema.parse({
        ...envelope,
        items: [meeting],
        count: { value: 0, relation: 'exact' },
        coverage: { quality: 'complete', reason_codes: [] },
      })
    ).toThrow()
    expect(() =>
      ContactsCalendarPageSchema.parse({
        ...envelope,
        items: [{ ...meeting, href: '//evil.example/x' }],
        count: { value: 1, relation: 'exact' },
        coverage: { quality: 'complete', reason_codes: [] },
      })
    ).toThrow()
  })

  it('carries the inline image count beside e-mail documents', () => {
    const page = ContactsEmailDocumentsPageSchema.parse({
      kind: 'email_documents',
      contact_id: id(1),
      items: [],
      count: { value: 3, relation: 'lower_bound' },
      next_cursor: null,
      coverage: { quality: 'partial', reason_codes: ['source_sync_incomplete'] },
      scope: envelope.scope,
      sources: ['email_message', 'email_attachment'],
      inline: 'exclude',
      inline_count: 7,
    })
    expect(page.inline_count).toBe(7)
  })
})

describe('overview traffic share', () => {
  const overview = {
    contact_id: id(1),
    summary: null,
    attention_items: [],
    ready_items: [],
    quick_facts: [],
    previews: [],
  }
  const exact = (value: number) => ({ value, relation: 'exact' as const })

  it('accepts a share whose parts add up to 10000 and an absent or null share', () => {
    expect(
      ContactsV2OverviewSchema.parse({
        ...overview,
        traffic: {
          inbound: exact(1),
          outbound: exact(3),
          ratio_bps: { inbound: 2500, outbound: 7500 },
        },
      }).traffic.ratio_bps
    ).toEqual({ inbound: 2500, outbound: 7500 })
    expect(() =>
      ContactsV2OverviewSchema.parse({
        ...overview,
        traffic: {
          inbound: exact(1),
          outbound: exact(3),
          ratio_bps: { inbound: 2500, outbound: 7000 },
        },
      })
    ).toThrow()
    ContactsV2OverviewSchema.parse({
      ...overview,
      traffic: { inbound: exact(0), outbound: exact(0), ratio_bps: null },
    })
    ContactsV2OverviewSchema.parse({
      ...overview,
      traffic: { inbound: exact(0), outbound: exact(0) },
    })
  })
})
