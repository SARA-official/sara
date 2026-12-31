import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../../../../tests/recording-kysely'
import { buildCalendarLookupManyResult, calendarEventResponse, loadCalendarEventRows } from './shared'
import { CanonicalCalendarReadGateway } from '../../../../services/read-adapters/CanonicalCalendarReadGateway'
import { CalendarReadAdapter } from '../../../../services/read-adapters/CalendarReadAdapter'

const range = { start: '2026-10-23T00:00:00.000Z', end: '2027-10-23T00:00:00.000Z' }
const input = { tenantId: 'own-tenant', userId: 'own-user', agentId: 'fixture', payload: {} } as any

describe('calendar query contract', () => {
  it('adds bidirectional compound title matching inside the same tenant/user/window query', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await loadCalendarEventRows(db, input, { range, query_text: 'Notartermin', limit: 50 })
    expect(queries).toHaveLength(1)
    const query = queries[0]!
    expect(query.sql).toContain('"ce"."tenant_id" =')
    expect(query.sql).toContain('"ce"."user_id" =')
    expect(query.parameters).toContain('own-tenant')
    expect(query.parameters).toContain('own-user')
    expect(query.parameters).toContain('%Notartermin%')
    expect(query.parameters).toContain('Notartermin')
    expect(query.sql).toContain("to_tsvector('german'")
    expect(query.sql).toContain('strpos(q.term, t.term) > 0 OR strpos(t.term, q.term) > 0')
    expect(query.sql).toContain('"ce"."source_account_id"')
    expect(query.sql).toContain('count(*) over()')
  })

  it('leaves private events out of a search for a person, and matches them by their placeholder title only', async () => {
    const ask = async (payload: object) => {
      const { db, queries } = createRecordingKysely(() => [])
      await loadCalendarEventRows(db, input, { range, limit: 50, ...payload })
      return queries[0]!.sql
    }
    const closed = "not coalesce(\"ce\".\"visibility\" in ('private', 'confidential'), false)"
    for (const payload of [{ participant_name: 'Ada' }, { participant_email: 'ada@example.com' }, { participant_emails: ['ada@example.com'] }])
      expect(await ask(payload)).toContain(closed)
    // Without a search a private event is listed with its time.
    expect(await ask({})).not.toContain(closed)
    expect(await ask({ query_text: 'Arzt' })).toContain("in ('private', 'confidential'), false) then 'Private event' ILIKE")
  })

  it('discloses query and tokens even with zero matching events', () => {
    const result = buildCalendarLookupManyResult(input, { range, query_text: ' Notartermin Wien ' }, [], new Map(), new Map())
    expect(result).toMatchObject({ total_count: 0, returned_count: 0, search: {
      query: 'Notartermin Wien', terms: ['Notartermin', 'Wien'], matching: 'literal_text_or_german_title_compound',
    } })
    expect(buildCalendarLookupManyResult(input, { range }, [], new Map(), new Map())).not.toHaveProperty('search')
  })

  it.each(['private', 'confidential'])('shows nothing of a %s event in the complete list or the detail', visibility => {
    const row = { id: 'event', title: 'VERBORGEN Befund', description: 'VERBORGEN Text', location: 'VERBORGEN Ort', visibility, start_time: new Date('2026-10-30T09:00:00Z'),
      end_time: new Date('2026-10-30T10:00:00Z'), is_all_day: false, raw: {}, conference: null, source_provider: 'google', recurrence_raw: null, calendar_name: 'Work' } as any
    const attendees = [{ id: 'a', calendar_event_id: 'event', name: 'VERBORGEN Arzt', email: 'verborgen@example.com', response_status: 'accepted' }] as any
    const name = [{ label: 'VERBORGEN Arzt', match_source: 'attendee' }]
    const prepared = { inferred_persons: name, inferred_companies: name, inferred_topics: [{ topic_label: 'VERBORGEN Thema' }], semantic_matches: [{ term: 'VERBORGEN' }],
      missing_data_flags: [], ambiguity_flags: [], recommended_next_tool_calls: [] } as any
    const show = (value: string) => {
      const event = { ...row, visibility: value }
      return JSON.stringify([buildCalendarLookupManyResult(input, { range }, [event], new Map([['event', attendees]]), new Map([['event', prepared]]), new Date(), true, true),
        calendarEventResponse(input, event, attendees, true, prepared)])
    }
    expect(show(visibility)).toContain('Private event')
    expect(show(visibility)).not.toMatch(/verborgen/i)
    // The same event without the mark shows all of it, so the check above would notice a leak.
    for (const part of ['Befund', 'Text', 'Ort', 'Arzt', 'Thema']) expect(show('default')).toContain('VERBORGEN ' + part)
  })

  it('explains the actual empty-window error before any database read', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await expect(new CanonicalCalendarReadGateway(db).search({
      domain: 'calendar', readMode: 'range', tenantId: 'own-tenant', userId: 'own-user', count: 50,
      query: 'Notartermin', timeRange: { start: range.start, end: range.start },
    } as any)).rejects.toThrow('time_range.end must be strictly after time_range.start')
    expect(queries).toHaveLength(0)
  })

  it.each([false, true])('discloses disabled matches (%s) independently of visible rows', async (hidden) => {
    const recorder = createRecordingKysely((index): readonly unknown[] =>
      recorder.queries[index]?.sql.includes('"has_disabled_matches"') ? [{ has_disabled_matches: hidden }] : [])
    const result = await new CalendarReadAdapter(new CanonicalCalendarReadGateway(recorder.db)).read({
      domain: 'calendar', readMode: 'range', tenantId: 'own-tenant', userId: 'own-user', count: 50,
      answerContract: 'list', query: 'Notartermin', timeRange: range,
    })
    const scopeQuery = recorder.queries.find(query => query.sql.includes('"has_disabled_matches"'))
    expect(scopeQuery?.parameters).toContain('Notartermin')
    expect(scopeQuery?.sql).toContain('"ec"."user_id" = "ce"."user_id"')
    expect(scopeQuery?.sql).not.toContain('"ce"."raw"')
    expect(result.records).toEqual([])
    const limitations = result.meta.limitations.join('\n')
    expect(limitations).toContain('Notartermin')
    expect(limitations).toContain('Zero matches describe only these search terms')
    expect(limitations.includes('aus deinen eingeschalteten Kalendern')).toBe(hidden)
  })
})
