import { describe, expect, it } from 'vitest'
import { BRIEFING_HINT_VIEW_VERSION } from '../lagebild/types'
import { projectSavedTodayOverlaps } from './TodayOverlapProjection'

const timeZone = 'Europe/Vienna'
const baseCalendar = {
  time_zone: timeZone,
  from_day: '2026-11-09',
  through_day: '2026-11-16',
  hint_source_signature: 'calendar-signature-1',
  briefing_scope: { test_data: 'collapsed' },
  collapsed_test_count: 0,
  source_refs: [],
  limitations: [],
  test_items: [],
}

function input(calendarItems: Record<string, unknown>[], hints: Record<string, unknown>[]) {
  return {
    calendar: { ...baseCalendar, items: calendarItems },
    savedHints: {
      version: BRIEFING_HINT_VIEW_VERSION,
      calendar_signature: 'calendar-signature-1',
      composition: { state: 'ready' },
      enabled: true,
      items: hints,
      test_items: [],
    },
    calendarState: 'ready' as const,
    hintsState: 'ready' as const,
  }
}

describe('S-09 saved overlap projection', () => {
  it('joins exactly two authoritative sources through aliases and reports a 20-minute local overlap', () => {
    const result = projectSavedTodayOverlaps(input([
      {
        ref: 'calendar_event:b', source_refs: ['calendar_event:b'], title: 'Appointment B',
        start_at: '2026-11-11T15:40:00.000Z', end_at: '2026-11-11T16:20:00.000Z',
        is_all_day: false, days: ['2026-11-11'],
      },
      {
        ref: 'calendar_event:a', source_refs: ['calendar_event:a', 'calendar_event:a-alias'], title: 'Appointment A',
        start_at: '2026-11-11T15:00:00.000Z', end_at: '2026-11-11T16:00:00.000Z',
        is_all_day: false, days: ['2026-11-11'],
      },
    ], [{
      ref: 'lagebild_hint:overlap:pair-a-b', type: 'overlap', sentence: 'Saved overlap fact',
      source_refs: ['calendar_event:a-alias', 'calendar_event:b'],
    }]))

    expect(result.state).toBe('ready')
    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0]).toMatchObject({
      id: 'lagebild_hint:overlap:pair-a-b', type: 'overlap', sentence: 'Saved overlap fact',
      state: 'ready', source_refs: ['calendar_event:a-alias', 'calendar_event:b'],
      date_iso: '2026-11-11', from: 960, to: 1040, overlap: [1000, 1020], duration_minutes: 20,
      choice_keys: ['move_a', 'move_b', 'keep'],
      bars: [
        {
          row: 0, ref: 'calendar_event:a', id: 'calendar_event:a', title: 'Appointment A',
          start: 960, end: 1020, start_min: 960, end_min: 1020, all_day: false,
          old_start_at: '2026-11-11T15:00:00.000Z', old_end_at: '2026-11-11T16:00:00.000Z',
          old_start_date: null, old_end_date: null,
          source_refs: ['calendar_event:a', 'calendar_event:a-alias'],
        },
        {
          row: 1, ref: 'calendar_event:b', id: 'calendar_event:b', title: 'Appointment B',
          start: 1000, end: 1040, start_min: 1000, end_min: 1040, all_day: false,
          old_start_at: '2026-11-11T15:40:00.000Z', old_end_at: '2026-11-11T16:20:00.000Z',
          old_start_date: null, old_end_date: null, source_refs: ['calendar_event:b'],
        },
      ],
    })
  })

  it('keeps the saved hint but withholds bars when source cardinality is not exactly two', () => {
    const calendarItems = ['a', 'b', 'c'].map((id, index) => ({
      ref: `calendar_event:${id}`, source_refs: [`calendar_event:${id}`], title: `Event ${id}`,
      start_at: `2026-11-11T1${index}:00:00.000Z`, end_at: `2026-11-11T1${index}:30:00.000Z`,
      is_all_day: false, days: ['2026-11-11'],
    }))
    const result = projectSavedTodayOverlaps(input(calendarItems, [{
      ref: 'saved-overlap', type: 'overlap', sentence: 'Keep this overlap fact',
      source_refs: ['calendar_event:a', 'calendar_event:b', 'calendar_event:c'],
    }]))
    expect(result.state).toBe('unavailable')
    expect(result.conflicts).toEqual([{
      id: 'saved-overlap', type: 'overlap', sentence: 'Keep this overlap fact',
      source_refs: ['calendar_event:a', 'calendar_event:b', 'calendar_event:c'],
      state: 'unavailable', bars: [],
    }])
  })

  it('retains facts without actionable bars when the signature, view version, or source state is stale', () => {
    const base = input([
      { ref: 'calendar_event:a', source_refs: ['calendar_event:a'], title: 'A', start_at: '2026-11-11T15:00Z', end_at: '2026-11-11T16:00Z', days: ['2026-11-11'] },
      { ref: 'calendar_event:b', source_refs: ['calendar_event:b'], title: 'B', start_at: '2026-11-11T15:30Z', end_at: '2026-11-11T16:30Z', days: ['2026-11-11'] },
    ], [{ ref: 'saved', type: 'overlap', sentence: 'Retained fact', source_refs: ['calendar_event:a', 'calendar_event:b'] }])

    const signatureMismatch = projectSavedTodayOverlaps({
      ...base,
      calendar: { ...base.calendar, hint_source_signature: 'new-calendar-signature' },
    })
    const oldVersion = projectSavedTodayOverlaps({
      ...base,
      savedHints: { ...base.savedHints, version: BRIEFING_HINT_VIEW_VERSION - 1 },
    })
    const staleReader = projectSavedTodayOverlaps({ ...base, calendarState: 'stale' })
    for (const result of [signatureMismatch, oldVersion, staleReader]) {
      expect(result.state).toBe('stale')
      expect(result.conflicts).toHaveLength(1)
      expect(result.conflicts[0]).toMatchObject({ sentence: 'Retained fact', state: 'stale', bars: [] })
      expect(result.conflicts[0]).not.toHaveProperty('choice_keys')
    }
  })

  it('clips all-day and overnight source bars on the actual DST-boundary day without fabricating prior values', () => {
    const result = projectSavedTodayOverlaps({
      ...input([
      {
        ref: 'calendar_event:all-day', source_refs: ['calendar_event:all-day'], title: 'All-day event',
        is_all_day: true, start_date: '2026-10-25', end_date: '2026-10-25', days: ['2026-10-25'],
      },
      {
        ref: 'calendar_event:overnight', source_refs: ['calendar_event:overnight'], title: 'Overnight event',
        is_all_day: false, start_at: '2026-10-25T22:30:00.000Z', end_at: '2026-10-26T00:30:00.000Z',
        days: ['2026-10-25', '2026-10-26'],
      },
      ], [{ ref: 'saved-dst', type: 'overlap', sentence: 'DST overlap', source_refs: ['calendar_event:all-day', 'calendar_event:overnight'] }]),
      calendar: {
        ...input([], []).calendar,
        from_day: '2026-10-25', through_day: '2026-11-01',
        items: [
          {
            ref: 'calendar_event:all-day', source_refs: ['calendar_event:all-day'], title: 'All-day event',
            is_all_day: true, start_date: '2026-10-25', end_date: '2026-10-25', days: ['2026-10-25'],
          },
          {
            ref: 'calendar_event:overnight', source_refs: ['calendar_event:overnight'], title: 'Overnight event',
            is_all_day: false, start_at: '2026-10-25T22:30:00.000Z', end_at: '2026-10-26T00:30:00.000Z',
            days: ['2026-10-25', '2026-10-26'],
          },
        ],
      },
    })
    const conflict = result.conflicts[0]
    expect(conflict).toMatchObject({ date_iso: '2026-10-25', from: 0, to: 1440, overlap: [1410, 1440], duration_minutes: 30 })
    expect(conflict?.bars[0]).toMatchObject({
      all_day: true, start_min: 0, end_min: 1440,
      old_start_at: null, old_end_at: null, old_start_date: '2026-10-25', old_end_date: '2026-10-25',
    })
    expect(conflict?.bars[1]).toMatchObject({
      all_day: false, start_min: 1410, end_min: 1440,
      old_start_at: '2026-10-25T22:30:00.000Z', old_end_at: '2026-10-26T00:30:00.000Z',
      old_start_date: null, old_end_date: null,
    })
  })

  it('projects each shared day of a multi-day saved overlap with full-day bars and a clipped overlap', () => {
    const result = projectSavedTodayOverlaps(input([
      {
        ref: 'calendar_event:a', source_refs: ['calendar_event:a'], title: 'A',
        start_at: '2026-11-11T22:00:00.000Z', end_at: '2026-11-12T03:00:00.000Z',
        days: ['2026-11-11', '2026-11-12'],
      },
      {
        ref: 'calendar_event:b', source_refs: ['calendar_event:b'], title: 'B',
        start_at: '2026-11-11T22:30:00.000Z', end_at: '2026-11-12T02:00:00.000Z',
        days: ['2026-11-11', '2026-11-12'],
      },
    ], [{ ref: 'saved-two-day', type: 'overlap', sentence: 'Two-day saved fact', source_refs: ['calendar_event:a', 'calendar_event:b'] }]))

    expect(result.conflicts).toHaveLength(2)
    expect(result.conflicts.map(({ id, date_iso, from, to, overlap, duration_minutes }) => ({ id, date_iso, from, to, overlap, duration_minutes }))).toEqual([
      { id: 'saved-two-day', date_iso: '2026-11-11', from: 1380, to: 1440, overlap: [1410, 1440], duration_minutes: 30 },
      { id: 'saved-two-day', date_iso: '2026-11-12', from: 0, to: 240, overlap: [0, 180], duration_minutes: 180 },
    ])
    expect(result.conflicts[0]?.bars.map(({ start_min, end_min }) => [start_min, end_min])).toEqual([[1380, 1440], [1410, 1440]])
    expect(result.conflicts[1]?.bars.map(({ start_min, end_min }) => [start_min, end_min])).toEqual([[0, 240], [0, 180]])
  })

  it('retains a fall-back repeated-hour fact without emitting reversed wall-clock bars', () => {
    const result = projectSavedTodayOverlaps({
      ...input([
        { ref: 'calendar_event:a', source_refs: ['calendar_event:a'], title: 'A', start_at: '2026-10-25T00:50:00.000Z', end_at: '2026-10-25T01:10:00.000Z', days: ['2026-10-25'] },
        { ref: 'calendar_event:b', source_refs: ['calendar_event:b'], title: 'B', start_at: '2026-10-25T00:50:00.000Z', end_at: '2026-10-25T01:10:00.000Z', days: ['2026-10-25'] },
      ], [{ ref: 'saved-repeated-hour', type: 'overlap', sentence: 'Repeated-hour saved fact', source_refs: ['calendar_event:a', 'calendar_event:b'] }]),
      calendar: { ...input([], []).calendar, from_day: '2026-10-25', through_day: '2026-11-01', items: [
        { ref: 'calendar_event:a', source_refs: ['calendar_event:a'], title: 'A', start_at: '2026-10-25T00:50:00.000Z', end_at: '2026-10-25T01:10:00.000Z', days: ['2026-10-25'] },
        { ref: 'calendar_event:b', source_refs: ['calendar_event:b'], title: 'B', start_at: '2026-10-25T00:50:00.000Z', end_at: '2026-10-25T01:10:00.000Z', days: ['2026-10-25'] },
      ] },
    })
    expect(result.state).toBe('unavailable')
    expect(result.conflicts).toEqual([{
      id: 'saved-repeated-hour', type: 'overlap', sentence: 'Repeated-hour saved fact',
      source_refs: ['calendar_event:a', 'calendar_event:b'], date_iso: '2026-10-25',
      state: 'unavailable', bars: [],
    }])
  })

  it('excludes test facts by default and supports explicit projection from saved test groups', () => {
    const calendar = {
      ...baseCalendar,
      items: [],
      test_items: [
        { ref: 'calendar_event:test-a', source_refs: ['calendar_event:test-a'], title: 'TEST 10.78 A', is_test: true, start_at: '2026-11-11T15:00Z', end_at: '2026-11-11T16:00Z', days: ['2026-11-11'] },
        { ref: 'calendar_event:test-b', source_refs: ['calendar_event:test-b'], title: 'TEST 10.78 B', is_test: true, start_at: '2026-11-11T15:30Z', end_at: '2026-11-11T16:30Z', days: ['2026-11-11'] },
      ],
      collapsed_test_count: 2,
    }
    const savedHints = {
      version: BRIEFING_HINT_VIEW_VERSION,
      calendar_signature: 'calendar-signature-1',
      composition: { state: 'ready' },
      enabled: true,
      items: [],
      test_items: [{
        ref: 'saved-test-overlap', type: 'overlap', is_test: true, sentence: 'TEST overlap',
        source_refs: ['calendar_event:test-a', 'calendar_event:test-b'],
      }],
    }
    const defaults = projectSavedTodayOverlaps({ calendar, savedHints, calendarState: 'ready', hintsState: 'ready' })
    const explicit = projectSavedTodayOverlaps({ calendar, savedHints, calendarState: 'ready', hintsState: 'ready', includeTests: true })
    expect(defaults).toEqual({ state: 'empty', conflicts: [] })
    expect(explicit.conflicts[0]).toMatchObject({ state: 'ready', sentence: 'TEST overlap', choice_keys: ['move_a', 'move_b', 'keep'] })
  })

  it('retains unreadable overlap hints without inventing identities or old values', () => {
    const result = projectSavedTodayOverlaps(input([
      { ref: 'calendar_event:a', source_refs: ['calendar_event:a'], title: 'A', start_at: '2026-11-11T15:00Z', end_at: '2026-11-11T16:00Z', days: ['2026-11-11'] },
    ], [{ ref: 'saved-inaccessible', type: 'overlap', sentence: 'Source unavailable', source_refs: ['calendar_event:a', 'calendar_event:inaccessible'] }]))
    expect(result.conflicts).toEqual([{
      id: 'saved-inaccessible', type: 'overlap', sentence: 'Source unavailable',
      source_refs: ['calendar_event:a', 'calendar_event:inaccessible'], state: 'unavailable', bars: [],
    }])
    expect(result.conflicts[0]).not.toHaveProperty('date_iso')
    expect(result.conflicts[0]).not.toHaveProperty('choice_keys')
  })
})


describe('N7 copied calendar sources', () => {
  const copies = ['one', 'two', 'three'].map((calendar, index) => ({
    ref: `calendar_event:copy-${index}`, source_refs: [`calendar_event:copy-${index}`],
    title: 'Jour Fix', calendar_container_id: calendar, status: ['accepted', 'tentative', 'declined'][index],
    start_at: '2026-11-11T08:15:00Z', end_at: '2026-11-11T09:00:00Z', days: ['2026-11-11'],
  }))

  it('suppresses a saved self-overlap between copies and identifies the hint for the composer', () => {
    const result = projectSavedTodayOverlaps(input(copies, [{ref: 'copy-overlap', type: 'overlap',
      sentence: 'Saved copy overlap', source_refs: copies.slice(0, 2).map(copy => copy.ref)}]))
    expect(result).toEqual({state: 'empty', conflicts: [], suppressed_hint_refs: ['copy-overlap']})
  })

  it('keeps a real overlap with another appointment and preserves all copied aliases in its bar', () => {
    const other = {ref: 'calendar_event:other', title: 'Other appointment', start_at: '2026-11-11T08:40:00Z',
      end_at: '2026-11-11T09:30:00Z', days: ['2026-11-11']}
    const result = projectSavedTodayOverlaps(input([...copies, other], [{ref: 'real-overlap', type: 'overlap',
      source_refs: [copies[1].ref, other.ref]}]))
    expect(result.state).toBe('ready')
    expect(result.conflicts[0]).toMatchObject({duration_minutes: 20,
      bars: [{ref: copies[0].ref, source_refs: copies.map(copy => copy.ref)}, {ref: other.ref}]})
    expect(result).not.toHaveProperty('suppressed_hint_refs')
  })

  it('retains a hint as unavailable when even one source has no readable copy', () => {
    const result = projectSavedTodayOverlaps(input(copies, [{ref: 'unreadable-overlap', type: 'overlap',
      source_refs: [copies[0].ref, 'calendar_event:withheld']}]))
    expect(result.conflicts).toHaveLength(1)
    expect(result.conflicts[0]).toMatchObject({state: 'unavailable', bars: []})
    expect(result).not.toHaveProperty('suppressed_hint_refs')
  })
})
