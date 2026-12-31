import { describe, expect, it, vi } from 'vitest'
import { CalendarPreparedSemanticsService, type CalendarPreparedEventRow } from './CalendarPreparedSemanticsService'
import { calendarEventResponse, calendarWeekday, calendarDateRelation, buildCalendarLookupManyResult } from '../ai-employees/canonical/tools/executor/shared'

function fixture(provider = 'google') {
  const source = { id: 'event', tenant_id: 'tenant', user_id: 'actor', source_provider: provider,
    source_account_id: 'account', updated_at: new Date('2026-10-01T00:00:00Z') } as CalendarPreparedEventRow
  const stored = { calendar_event_id: 'event', source_provider: provider, source_account_id: 'account',
    semantic_source: 'event', semantic_inherited: false, display_policy: 'show', series_key: null,
    series_brief_id: null, series_refresh_state: null, attendee_source_state: 'present', attendee_count_source: 2,
    inferred_persons: [{ label: 'Fixture Person' }], detail_required: false, safe_to_answer_from_overview: true,
    prepared_at: new Date('2026-10-02T00:00:00Z'), expires_at: new Date('2099-01-01T00:00:00Z') }
  const query: any = { selectAll: vi.fn(() => query), where: vi.fn(() => query), execute: vi.fn(async () => [stored]) }
  const db = { selectFrom: vi.fn(() => query), insertInto: vi.fn(() => { throw Error('UNEXPECTED_WRITE') }),
    deleteFrom: vi.fn(() => { throw Error('UNEXPECTED_WRITE') }), updateTable: vi.fn(() => { throw Error('UNEXPECTED_WRITE') }) }
  return { source, stored, query, db, service: new CalendarPreparedSemanticsService(db as never) }
}

describe('stored calendar preparation read', () => {
  it.each(['google', 'microsoft', 'imap', 'caldav'])('reads %s preparation once with tenant/user/account provenance and no rebuild writes', async provider => {
    const f = fixture(provider)
    const result = await f.service.readPreparedRowsForTool({ tenantId: 'tenant', userId: 'actor', rows: [f.source] })
    expect(result.get('event')).toMatchObject({ semantic_source: 'event', attendee_count_source: 2,
      inferred_persons: [{ label: 'Fixture Person' }], safe_to_answer_from_overview: true })
    expect(f.db.selectFrom).toHaveBeenCalledOnce()
    expect(f.query.where.mock.calls).toEqual([['tenant_id', '=', 'tenant'], ['user_id', '=', 'actor'], ['calendar_event_id', 'in', ['event']]])
    expect(f.db.insertInto).not.toHaveBeenCalled()
    expect(f.db.deleteFrom).not.toHaveBeenCalled()
    expect(f.db.updateTable).not.toHaveBeenCalled()
  })
  it('rejects foreign input before the query and does not reuse another account preparation', async () => {
    const f = fixture()
    await expect(f.service.readPreparedRowsForTool({ tenantId: 'foreign', userId: 'actor', rows: [f.source] })).rejects.toThrow('CALENDAR_PREPARED_READ_SCOPE_MISMATCH')
    expect(f.db.selectFrom).not.toHaveBeenCalled()
    f.stored.source_account_id = 'different-account'
    expect((await f.service.readPreparedRowsForTool({ tenantId: 'tenant', userId: 'actor', rows: [f.source] })).size).toBe(0)
  })
  it.each([
    {
      scenario: 'provider changed after preparation',
      source: { source_last_modified_at: '2026-10-03T00:00:00Z' },
      expiresAt: new Date('2099-01-01T00:00:00Z'),
      stale: true,
    },
    {
      scenario: 'only the local row changed after preparation',
      source: {
        source_last_modified_at: new Date('2026-10-02T00:00:00Z'),
        updated_at: new Date('2026-10-03T00:00:00Z'),
      },
      expiresAt: new Date('2099-01-01T00:00:00Z'),
      stale: false,
    },
    {
      scenario: 'only the preparation expired',
      source: { source_last_modified_at: new Date('2026-10-01T00:00:00Z') },
      expiresAt: new Date('2000-01-01T00:00:00Z'),
      stale: false,
    },
  ])('keeps stored context when $scenario', async ({ source, expiresAt, stale }) => {
    const f = fixture()
    f.stored.expires_at = expiresAt
    const result = await f.service.readPreparedRowsForTool({
      tenantId: 'tenant',
      userId: 'actor',
      rows: [{ ...f.source, ...source }],
    })
    const prepared = result.get('event')!
    expect(prepared).toMatchObject({
      detail_required: stale,
      safe_to_answer_from_overview: !stale,
      inferred_persons: [{ label: 'Fixture Person' }],
    })
    expect(prepared.missing_data_flags.includes('prepared_metadata_stale')).toBe(stale)
  })
  it('leaves missing preparation explicit instead of inventing an interpretation or writing during a read', async () => {
    const f = fixture(); f.query.execute.mockResolvedValueOnce([])
    expect((await f.service.readPreparedRowsForTool({ tenantId: 'tenant', userId: 'actor', rows: [f.source] })).size).toBe(0)
    expect(f.db.insertInto).not.toHaveBeenCalled()
  })
})

describe('canonical calendar Vienna weekdays', () => {
  it('computes Friday for the Notar date, date-only values and local-midnight instants, including DST', () => {
    expect(calendarWeekday('2026-10-30T09:00:00Z')).toBe('Freitag')
    expect(calendarWeekday('2026-10-30')).toBe('Freitag')
    expect(calendarWeekday('2026-10-29T23:30:00Z')).toBe('Freitag')
    expect(calendarWeekday('2026-07-02T22:30:00Z')).toBe('Freitag')
    expect(calendarWeekday(null)).toBeNull()
    expect(calendarWeekday('invalid')).toBeNull()
  })
  it.each(['default', 'private'])('retains computed weekdays on %s source responses', visibility => {
    const row = { id: 'event', title: 'Fixture', visibility, start_time: new Date('2026-10-30T09:00:00Z'),
      end_time: new Date('2026-10-30T10:00:00Z'), is_all_day: false, raw: {}, conference: null,
      source_provider: 'google', recurrence_raw: null } as any
    const record = calendarEventResponse({ tenantId: 'tenant', userId: 'actor', agentId: 'fixture' } as any, row, [], false)
    expect(record).toMatchObject({ start_weekday: 'Freitag', end_weekday: 'Freitag', weekday_timezone: 'Europe/Vienna' })
    if (visibility === 'private') expect(record.title).toBe('Private event')
  })
})


describe('canonical calendar relation to the current Vienna date', () => {
  const now = new Date('2026-10-23T08:00:00Z')
  it.each([
    ['2026-10-30T09:00:00Z', 7, 'future'],
    ['2026-11-06T09:00:00Z', 14, 'future'],
    ['2026-10-23T00:00:00Z', 0, 'today'],
    ['2026-10-22', -1, 'past'],
  ])('classifies %s by local start date', (value, days, relation) => {
    expect(calendarDateRelation(String(value), now)).toEqual({ relative_to_now: relation, days_from_now: days })
  })
  it.each([
    ['2026-10-23', '2026-10-23T22:30:00Z', -1],
    ['2026-10-24T00:15:00+02:00', '2026-10-23T22:30:00Z', 0],
    ['2026-03-30', '2026-03-28T23:30:00Z', 1],
    ['2026-10-26', '2026-10-24T22:30:00Z', 1],
  ])('keeps local midnight and DST day counts for %s at %s', (value, clock, days) => {
    expect(calendarDateRelation(String(value), new Date(String(clock))).days_from_now).toBe(days)
  })
  it.each([null, 'invalid', '2026-02-30'])('leaves an unavailable/invalid date %s unknown', value => {
    expect(calendarDateRelation(value, now)).toEqual({ relative_to_now: null, days_from_now: null })
  })
  it('does not manufacture a date relation when the reference clock is invalid', () => {
    expect(calendarDateRelation('2026-10-30', new Date(NaN)))
      .toEqual({ relative_to_now: null, days_from_now: null })
  })
  it.each(['google', 'microsoft', 'imap', 'caldav'])('computes the same %s source facts for public/private and timed/all-day entries', provider => {
    for (const visibility of ['default', 'private']) for (const allDay of [false, true]) {
      const row = { id: 'event', title: 'Notar', visibility, start_time: new Date('2026-10-30T09:00:00Z'),
        end_time: new Date('2026-10-30T10:00:00Z'), start_date: '2026-10-30', end_date: '2026-10-31',
        is_all_day: allDay, raw: {}, conference: null, source_provider: provider, recurrence_raw: null } as any
      for (const detail of [false, true]) {
        const record = calendarEventResponse({ tenantId: 'tenant', userId: 'actor', agentId: 'fixture' } as any,
          row, [], detail, undefined, now)
        expect(record).toMatchObject({ start_weekday: 'Freitag', weekday_timezone: 'Europe/Vienna',
          relative_to_now: 'future', days_from_now: 7 })
        if (visibility === 'private') expect(record.title).toBe('Private event')
      }
    }
  })
  it('uses one captured reference date for the whole calendar list', () => {
    const rows = ['2026-10-30', '2026-11-06'].map((start_date, i) => ({ id: 'event-'+i,
      title: 'Event '+i, start_date, end_date: start_date, is_all_day: true, raw: {}, conference: null,
      source_provider: 'google', visibility: 'default', recurrence_raw: null })) as any
    const result = buildCalendarLookupManyResult({ tenantId: 'tenant', userId: 'actor', agentId: 'fixture' } as any,
      { range: { start: '2026-10-01T00:00:00Z', end: '2026-12-01T00:00:00Z' } } as any,
      rows, new Map(), new Map(), now)
    expect(result.events).toMatchObject([
      { relative_to_now: 'future', days_from_now: 7 }, { relative_to_now: 'future', days_from_now: 14 },
    ])
  })
})
