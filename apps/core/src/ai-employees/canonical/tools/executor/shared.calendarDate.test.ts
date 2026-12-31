import { describe, expect, it } from 'vitest'
import { proactiveCalendarState } from '../../../../services/ProactiveCalendarState'
import { calendarEventResponse, type CalendarEventRow } from './shared'

describe('all-day calendar dates', () => {
  it('serializes a database DATE as its civil date while preserving observation state', () => {
    const date = new Date(2028, 11, 6)
    const row = {
      id: 'event',
      title: 'Calendar fixture',
      is_all_day: true,
      start_date: date,
      end_date: date,
      status: 'confirmed',
      source_provider: 'google',
    }
    const input = { tenantId: 'tenant', userId: 'user', agentId: 'agent', toolName: 'calendar_event_lookup_one', payload: {} } as const
    // At runtime the database driver supplies Date objects for these columns.
    const record = calendarEventResponse(input, row as unknown as CalendarEventRow, [], true)

    expect(record).toMatchObject({
      starts_at: '2028-12-06',
      ends_at: '2028-12-06',
      start_date: '2028-12-06',
      end_date: '2028-12-06',
      time_label: '2028-12-06',
      start_weekday: 'Mittwoch',
    })

    const priorState = proactiveCalendarState({ ...row, attendees: [] })
    expect(priorState).toBe(JSON.stringify([row.title, date.toISOString(), date.toISOString(), row.status, []]))
    expect(proactiveCalendarState(record)).toBe(priorState)
  })
})
