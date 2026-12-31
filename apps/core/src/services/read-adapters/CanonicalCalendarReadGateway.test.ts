import { describe, expect, it } from 'vitest'

import { createRecordingKysely } from '../../tests/recording-kysely'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { calendarPreviewRecord, CanonicalCalendarReadGateway } from './CanonicalCalendarReadGateway'

/**
 * A canonical calendar event record with the field set and the field sizes measured on a real
 * `calendar.next_n` broker run row on 2026-08-28 (`tool_broker_run`, tenant 0000…0001, 3 records,
 * `result_json` 20,206 bytes, `provider_latency_ms` 12,080).
 *
 * The per-field byte costs that record carried, largest first: `inferred_persons` 2,389,
 * `attendees` 1,168, `description_preview` 502, `description_summary` 502, `enrichment` 234,
 * `inferred_companies` 227, `recommended_next_tool_calls` 174, then eight time encodings at ~26
 * each and forty scalars. This fixture reproduces those magnitudes with synthetic content so the
 * budget assertion below measures the projection rather than one tenant's data.
 */
function canonicalEventRecord(): Record<string, unknown> {
  const description = 'Agenda point. '.repeat(40).trim()
  return {
    ref: 'calendar_event:11111111-1111-4111-8111-111111111111',
    title: 'Quarterly review with the platform team',
    has_meaningful_title: true,
    time_label: 'Fri 28 Aug 2026, 14:00-15:30 (Europe/Vienna)',
    relative_to_now: 'past',
    days_from_now: -56,
    starts_at: '2026-08-28T12:00:00.000Z',
    ends_at: '2026-08-28T13:30:00.000Z',
    start: '2026-08-28T12:00:00.000Z',
    end: '2026-08-28T13:30:00.000Z',
    timezone: null,
    start_time: '2026-08-28T12:00:00.000Z',
    end_time: '2026-08-28T13:30:00.000Z',
    start_date: null,
    end_date: null,
    is_all_day: false,
    status: 'confirmed',
    visibility: 'default',
    location: 'Meeting room 3, second floor',
    meeting_url: 'https://meet.example.com/abc-defg-hij',
    calendar_ref: 'calendar:33333333-3333-4333-8333-333333333333',
    calendar_label: 'Work',
    attendee_count: 8,
    organizer: { name: 'Organizer Person', email: 'organizer@example.com' },
    self_response_status: 'accepted',
    attendees: Array.from({ length: 8 }, (_value, index) => ({
      name: `Attendee Number ${index}`,
      email: `attendee.number.${index}@partner-company.example.com`,
      role: 'required',
      response_status: 'needsAction',
      is_organizer: index === 0,
      is_self: index === 1,
    })),
    ai_summary: null,
    description_summary: description.slice(0, 500),
    description_preview: description.slice(0, 500),
    enrichment: {
      attendee_count: 8,
      has_attendees: true,
      has_agenda: true,
      has_location: true,
      is_recurring: true,
      is_external: true,
      has_conference_link: true,
      preparation_signals: ['has agenda', 'has external attendees', 'has conference link'],
    },
    semantic_source: 'event',
    semantic_inherited: false,
    series_ref: 'calendar_series:1',
    series_refresh_state: 'fresh',
    display_policy: 'show',
    attendee_source_state: 'provider',
    attendee_count_source: 8,
    attendee_count_inferred: 0,
    calendar_intent_type: 'confirmed_meeting',
    confirmation_state: 'confirmed',
    availability_semantics: 'busy',
    semantic_matches: [],
    semantic_interpretations: [],
    inferred_persons: Array.from({ length: 12 }, (_value, index) => ({
      label: `Inferred Person ${index}`,
      entity_id: `9999999${index}-9999-4999-8999-999999999999`,
      entity_type: 'contact',
      match_source: 'attendee_email_exact',
      confidence: 0.82,
      evidence: { field: 'attendee_email', value: `attendee.number.${index}@partner.example.com` },
    })),
    inferred_companies: [
      {
        label: 'Partner Company GmbH',
        entity_id: '88888888-8888-4888-8888-888888888888',
        entity_type: 'company',
        match_source: 'attendee_domain',
        confidence: 0.71,
        evidence: { field: 'attendee_domain', value: 'partner-company.example.com' },
      },
    ],
    inferred_topics: [],
    preparation_status: 'ready',
    importance_score: 0.6,
    urgency_score: 0.4,
    preparation_score: 0.8,
    confidence_score: 0.75,
    missing_data_flags: [],
    ambiguity_flags: [],
    detail_required: false,
    detail_reason: null,
    safe_to_answer_from_overview: true,
    recommended_next_tool_calls: [
      {
        tool: 'calendar_event_lookup_one',
        reason: 'Prepared calendar metadata is available; open the event for full detail.',
        payload_preview: {
          selector_type: 'event_ref',
          event_ref: 'calendar_event:11111111-1111-4111-8111-111111111111',
        },
      },
    ],
  }
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

describe('calendarPreviewRecord', () => {
  it('keeps everything an answer is built from', () => {
    const preview = calendarPreviewRecord(canonicalEventRecord(), 'preview')

    expect(preview).toMatchObject({
      ref: 'calendar_event:11111111-1111-4111-8111-111111111111',
      title: 'Quarterly review with the platform team',
      time_label: 'Fri 28 Aug 2026, 14:00-15:30 (Europe/Vienna)',
      starts_at: '2026-08-28T12:00:00.000Z',
      ends_at: '2026-08-28T13:30:00.000Z',
      is_all_day: false,
      status: 'confirmed',
      visibility: 'default',
      location: 'Meeting room 3, second floor',
      meeting_url: 'https://meet.example.com/abc-defg-hij',
      calendar_ref: 'calendar:33333333-3333-4333-8333-333333333333',
      calendar_label: 'Work',
      attendee_count: 8,
      organizer: { name: 'Organizer Person', email: 'organizer@example.com' },
      self_response_status: 'accepted',
    })
    // Every attendee, with the name and the address an answer needs to say who is in the room.
    expect(preview.attendees).toHaveLength(8)
    expect((preview.attendees as Array<Record<string, unknown>>)[0]).toEqual({
      name: 'Attendee Number 0',
      email: 'attendee.number.0@partner-company.example.com',
      response_status: 'needsAction',
      is_organizer: true,
      is_self: false,
    })
  })

  it.each(['preview', 'detail'] as const)('keeps the complete owner calendar description at %s level', level => {
    const description = ('Fortbildung, nur zur Info. '.repeat(100)).slice(0, 2000)
    const record = { ...canonicalEventRecord(), calendar_label: 'Kurs (irrelevant)', calendar_description: description }
    const projected = calendarPreviewRecord(record, level)
    expect(projected.calendar_label).toBe('Kurs (irrelevant)')
    expect(projected.calendar_description).toBe(description)
    expect(String(projected.calendar_description)).toHaveLength(2000)
    expect(record.calendar_description).toBe(description)
  })

  it.each(['preview','detail'] as const)('keeps unavailable Google reminder defaults at %s level', level => {
    const reminder_policy = { mode: 'calendar_defaults', effective: null }
    expect(calendarPreviewRecord({ ...canonicalEventRecord(), reminder_policy }, level).reminder_policy)
      .toEqual(reminder_policy)
  })

  it('preserves code-computed Vienna weekdays in preview and detail records', () => {
    const record = {
      ...canonicalEventRecord(),
      starts_at: '2026-10-30T09:00:00.000Z',
      ends_at: '2026-10-30T10:00:00.000Z',
      start_weekday: 'Freitag',
      end_weekday: 'Freitag',
      weekday_timezone: 'Europe/Vienna',
      relative_to_now: 'future',
      days_from_now: 7,
    }
    for (const level of ['preview', 'detail'] as const) {
      expect(calendarPreviewRecord(record, level)).toMatchObject({
        start_weekday: 'Freitag',
        end_weekday: 'Freitag',
        weekday_timezone: 'Europe/Vienna',
        relative_to_now: 'future',
        days_from_now: 7,
      })
    }
  })

  it('keeps the prepared gates the loop routes on', () => {
    const preview = calendarPreviewRecord({ ...canonicalEventRecord(), description_preview: 'Agenda. '.repeat(400) }, 'preview')

    expect(preview).toMatchObject({
      display_policy: 'show',
      semantic_source: 'event',
      series_ref: 'calendar_series:1',
      attendee_source_state: 'provider',
      calendar_intent_type: 'confirmed_meeting',
      confirmation_state: 'confirmed',
      availability_semantics: 'busy',
      preparation_status: 'ready',
      // This description is longer than a list carries, so only a detail read has the rest.
      detail_required: true,
      detail_reason: 'Not in this record: description text.',
      safe_to_answer_from_overview: false,
    })
  })

  it('asks for a detail read only when the record left something out', () => {
    const stored = { ...canonicalEventRecord(), description_text: undefined, description_summary: undefined,
      description_preview: 'Short agenda', detail_required: true, detail_reason: 'known person, company, or topic inferred',
      safe_to_answer_from_overview: false, attendees: [{ name: 'A' }], attendee_count: 1 }
    expect(calendarPreviewRecord(stored, 'preview')).toMatchObject({
      detail_required: false, detail_reason: null, safe_to_answer_from_overview: true, preparation_status: 'ready' })
    expect(calendarPreviewRecord({ ...stored, attendee_count: 15 }, 'preview')).toMatchObject({
      detail_required: true, detail_reason: 'Not in this record: 14 of 15 attendees.', safe_to_answer_from_overview: false })
  })

  it('cuts only a very long description in a list and says so on the record', () => {
    const preview = calendarPreviewRecord({ ...canonicalEventRecord(), description_preview: 'x'.repeat(2_001) }, 'preview')

    expect(String(preview.description_preview)).toHaveLength(2_000)
    expect(String(preview.description_preview).endsWith('...')).toBe(true)
    expect(preview.description_truncated).toBe(true)
    expect(preview.description_summary).toBeUndefined()
    expect(preview.description_text).toBeUndefined()
  })

  it('carries the words of a pasted invitation without its layout', () => {
    const preview = calendarPreviewRecord({ ...canonicalEventRecord(), description_preview: 'Sabine &quot;Jour Fix&quot;' + ' '.repeat(900) + 'Zeit: 09:15\n \u00a0 \n\tLink: a' }, 'preview')
    expect(preview.description_preview).toBe('Sabine "Jour Fix" Zeit: 09:15\nLink: a')
    expect(preview.description_truncated).toBe(false)
  })

  it('does not claim truncation for a description that fits', () => {
    const preview = calendarPreviewRecord(
      {
        ...canonicalEventRecord(),
        description_preview: 'Short agenda.',
        description_summary: null,
      },
      'preview'
    )

    expect(preview.description_preview).toBe('Short agenda.')
    expect(preview.description_truncated).toBe(false)
  })

  it('reduces inferred entity records to their labels', () => {
    const preview = calendarPreviewRecord(canonicalEventRecord(), 'preview')

    expect(preview.inferred_persons).toHaveLength(12)
    expect((preview.inferred_persons as string[])[0]).toBe('Inferred Person 0')
    expect(preview.inferred_companies).toEqual(['Partner Company GmbH'])
    expect(preview.inferred_topics).toEqual([])
  })

  it('reads the topic label off the key topics actually use', () => {
    // EntityCandidate carries `label` and TopicCandidate carries `topic_label`. Reading only one
    // would turn the other array into a silent empty list rather than an obvious error.
    const preview = calendarPreviewRecord(
      {
        ...canonicalEventRecord(),
        inferred_topics: [
          {
            topic_key: 'quarterly_review',
            topic_label: 'Quarterly review',
            confidence: 0.9,
            match_source: 'title_vocabulary',
            strategic_priority: 'normal',
            evidence: { field: 'title' },
          },
        ],
      },
      'preview'
    )

    expect(preview.inferred_topics).toEqual(['Quarterly review'])
  })

  it('drops the duplicated encodings and the evidence payloads', () => {
    const preview = calendarPreviewRecord(canonicalEventRecord(), 'preview')

    // Six re-encodings of starts_at/ends_at/is_all_day.
    for (const key of ['start', 'end', 'start_time', 'end_time', 'start_date', 'end_date']) {
      expect(preview[key]).toBeUndefined()
    }
    // shared.ts assigns semantic_interpretations from semantic_matches: the same array twice.
    expect(preview.semantic_matches).toBeUndefined()
    expect(preview.semantic_interpretations).toBeUndefined()
    // Names a tool that is not this surface's escalation path; detail_required says the same thing.
    expect(preview.recommended_next_tool_calls).toBeUndefined()
    // Free-text reason list that repeats preparation_status and the enrichment booleans.
    expect((preview.enrichment as Record<string, unknown>).preparation_signals).toBeUndefined()
    expect(preview.enrichment).toMatchObject({ is_recurring: true, is_external: true })
  })

  it('gives the detail level a larger text budget and the detail-only fields', () => {
    const long = 'x'.repeat(13_000)
    const detail = calendarPreviewRecord(
      {
        ...canonicalEventRecord(),
        description_text: long,
        ai_action_items: ['Prepare the numbers'],
        recurrence_rule: 'FREQ=WEEKLY',
      },
      'detail'
    )

    expect(String(detail.description_preview)).toHaveLength(12_000)
    expect(detail.description_truncated).toBe(true)
    expect(detail.ai_action_items).toEqual(['Prepare the numbers'])
    expect(detail.recurrence_rule).toBe('FREQ=WEEKLY')

    // The same fields are detail-only: a preview record never carries them.
    const preview = calendarPreviewRecord(
      { ...canonicalEventRecord(), ai_action_items: ['Prepare the numbers'] },
      'preview'
    )
    expect(preview.ai_action_items).toBeUndefined()
    expect(preview.recurrence_rule).toBeUndefined()
  })

  it('holds a preview record and a default-count read inside the preview budget', () => {
    const canonical = canonicalEventRecord()
    const preview = calendarPreviewRecord(canonical, 'preview')

    const before = bytes(canonical)
    const after = bytes(preview)

    // Measured 2026-08-28 by replaying this projection over ten real records off a stored
    // calendar.next_n run row: 50,906 bytes in, 21,112 out -- 5,091 to 2,111 bytes per record, a
    // 59% cut. This fixture carries the widest real magnitudes (twelve inferred persons, eight
    // attendees at long addresses) and so lands above that, which is the direction a budget
    // assertion should err in.
    expect(before).toBeGreaterThan(6_000)
    expect(after).toBeLessThan(before / 2)
    // The schema default is count=3 (workspaceReadRequest.ts). Under 10 KB for a default read is
    // the point of the exercise: two turns died on 2026-08-28 with provider HTTP 400 after a batch
    // of two workspace_reads returned 75,583 and 75,459 bytes of result JSON.
    expect(after * 3).toBeLessThan(10_240)
  })

  it('passes a redacted record through without inventing the fields it withholds', () => {
    const redacted = calendarPreviewRecord(
      {
        ref: 'calendar_event:11111111-1111-4111-8111-111111111111',
        title: 'Private event',
        display_policy: 'redacted',
        time_label: 'Fri 28 Aug 2026, 14:00-15:30',
        starts_at: '2026-08-28T12:00:00.000Z',
        ends_at: '2026-08-28T13:30:00.000Z',
        timezone: null,
        is_all_day: false,
        status: 'confirmed',
        calendar_label: 'Work',
      },
      'preview'
    )

    expect(redacted).toEqual({
      ref: 'calendar_event:11111111-1111-4111-8111-111111111111',
      title: 'Private event',
      display_policy: 'redacted',
      time_label: 'Fri 28 Aug 2026, 14:00-15:30',
      starts_at: '2026-08-28T12:00:00.000Z',
      ends_at: '2026-08-28T13:30:00.000Z',
      timezone: null,
      is_all_day: false,
      status: 'confirmed',
      calendar_label: 'Work',
      description_truncated: false,
    })
  })
})

it('marks the user’s own addresses among the attendees, and says when they could not be read', async () => {
  const row = { id: '11111111-1111-4111-8111-111111111111', title: 'Weekly', visibility: 'default', status: 'confirmed', start_time: new Date('2026-10-30T09:00:00Z'),
    end_time: new Date('2026-10-30T10:00:00Z'), is_all_day: false, raw: {}, conference: null, source_provider: 'google', recurrence_raw: null, total_count: 1 }
  const people = ['Me@Work.example', 'ada@example.com'].map((email, index) => ({ id: String(index), calendar_event_id: row.id, name: null, email, response_status: 'accepted' }))
  const scope = { tenantId: 't', userId: 'u' }
  const read = async (own: () => Promise<ReadonlySet<string>>) => {
    const { db } = createRecordingKysely(() => [])
    const gateway = new CanonicalCalendarReadGateway(db, undefined, own)
    const page = { records: [calendarPreviewRecord({ ref: 'calendar_event:' + row.id, title: row.title, attendees: people, attendee_count: 2 }, 'preview')], source_refs: [], total_count: 1, returned_count: 1, limitations: [] }
    return (gateway as unknown as { marked: (scope: object, result: typeof page) => Promise<typeof page> }).marked(scope, page)
  }
  const addresses = async () => new Set(['me@work.example'])
  await expect(runWithDatabaseTenantContext({ ...scope, userId: 'other' }, () => read(addresses)))
    .rejects.toMatchObject({ message: 'CALENDAR_OWNER_REQUIRED', code: 'FORBIDDEN', statusCode: 403 })
  const found = await runWithDatabaseTenantContext(scope, () => read(addresses))
  expect((found.records[0]!.attendees as Record<string, unknown>[]).map(who => who.is_own_address)).toEqual([true, undefined])
  expect(found.limitations).toEqual([])
  const failed = await runWithDatabaseTenantContext(scope, () => read(async () => { throw new Error('unavailable') }))
  expect((failed.records[0]!.attendees as Record<string, unknown>[]).map(who => who.is_own_address)).toEqual([undefined, undefined])
  expect(failed.limitations).toEqual(['The user’s own addresses could not be read. One of them can stand under Others.'])
})

it('never broadens a missing or disabled calendar name to all events', async () => {
  const { db, queries } = createRecordingKysely(() => [
    { id: 'one', name: 'Team', accessible: true, owner_settings: { enabled: false } },
    { id: 'two', name: 'Team', accessible: false },
    { id: 'three', name: 'Team', accessible: true, owner_settings: { display_name: 'Other' } },
  ])
  const scope = { tenantId: 't', userId: 'u' }
  const page = await runWithDatabaseTenantContext(scope, () => new CanonicalCalendarReadGateway(db).search({
    ...scope, domain: 'calendar', readMode: 'range', answerContract: 'list', count: 10,
    timeRange: { start: '2026-03-03T00:00:00Z', end: '2026-03-04T00:00:00Z' }, filters: { calendar_names: ['team'] },
  }))
  expect(page).toMatchObject({ records: [], unmatched_calendar_names: true, total_count: 0 })
  expect(page.limitations?.join(' ')).toContain('Unmatched names: 1')
  expect(queries).toHaveLength(1)
  expect(queries[0]?.parameters).toEqual(expect.arrayContaining(['t', 'u', 'calendar']))
})
