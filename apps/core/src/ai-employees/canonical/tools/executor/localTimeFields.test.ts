import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { formatLocalTimeLabel, withLocalTimeFields } from './localTimeFields'

vi.mock('../../promptContext', () => ({ loadCanonicalPromptPreferences: vi.fn() }))

function output(calendar: any) {
  return { result: { records: [{format: 'sara.lagebild.model-view.v1', hints: null,
    sections: [{section: 'calendar', as_of: '2026-10-25T04:00:00Z', data: calendar}]}] } }
}
function table(value: any) { return value.result.records[0].sections[0].data.items }

describe('model local-time formatting', () => {
  it('uses the event date offset, including the October winter-time transition', () => {
    expect(formatLocalTimeLabel('2026-10-24T08:15:00Z', 'Europe/Vienna')).toBe('2026-10-24 10:15 (Europe/Vienna)')
    expect(formatLocalTimeLabel('2026-10-26T08:15:00Z', 'Europe/Vienna')).toBe('2026-10-26 09:15 (Europe/Vienna)')
    expect(formatLocalTimeLabel('2026-10-25T00:15:00Z', 'Europe/Vienna')).toBe('2026-10-25 02:15 (Europe/Vienna)')
    expect(formatLocalTimeLabel('2026-10-25T01:15:00Z', 'Europe/Vienna')).toBe('2026-10-25 02:15 (Europe/Vienna)')
  })

  it('formats Lagebild columns beyond the object depth bound, preserving all UTC cells and absent/null distinctions', () => {
    const original = output({items: {columns: ['ref', 'start_at', 'end_at', 'start_date'],
      rows: [['event:1', '2026-10-26T08:15:00Z', '2026-10-26T09:00:00Z', null],
        ['event:2', null, null, '2026-10-26']], absent: {1: [1]}},
      test_items: {columns: ['start_at'], rows: [['2026-10-28T09:00:00Z']]}})
    const before = JSON.stringify(original)
    const result = withLocalTimeFields(original, 'Europe/Vienna')
    const resultTable = table(result)
    expect(result.result.records[0]).toHaveProperty('local_time_zone', 'Europe/Vienna')
    expect(resultTable.columns).toEqual(['ref', 'start_at', 'end_at', 'start_date', 'time_range_local', 'start_at_local', 'end_at_local'])
    expect(resultTable.rows[0]).toEqual(['event:1', '2026-10-26T08:15:00Z', '2026-10-26T09:00:00Z', null, '2026-10-26 09:15–10:00', '2026-10-26 09:15', '2026-10-26 10:00'])
    expect(resultTable.absent[1]).toEqual([1, 4, 5])
    expect(resultTable.rows[1].slice(0, 4)).toEqual(table(original).rows[1])
    expect(result.result.records[0].sections[0].data.test_items.rows[0]).toEqual(['2026-10-28T09:00:00Z', '2026-10-28 10:00'])
    expect(JSON.stringify(original)).toBe(before)
    expect(withLocalTimeFields(result, 'Europe/Vienna')).toEqual(result)
  })

  it('binds the invitation/calendar time to one ordered range when end columns precede start columns', () => {
    const original = output({items: {columns: ['ref', 'end_at', 'start_at', 'end_at_local', 'start_at_local'],
      rows: [['event:invitation', '2026-10-28T10:00:00Z', '2026-10-28T09:00:00Z', '2026-10-28 11:00', '2026-10-28 10:00']]},
      test_items: {columns: [], rows: []}})
    const result = withLocalTimeFields(original, 'Europe/Vienna')
    expect(table(result).columns.at(-1)).toBe('time_range_local')
    expect(table(result).rows[0].at(-1)).toBe('2026-10-28 10:00–11:00')
    expect(table(result).rows[0].slice(0, 5)).toEqual(table(original).rows[0])
    expect(withLocalTimeFields(result, 'Europe/Vienna')).toEqual(result)
  })

  it('keeps flat calendar/mail results and unzoned/date-only values on their existing path', () => {
    const result = withLocalTimeFields({result: {records: [{start_at: '2026-10-26T08:15:00Z',
      received_at: '2026-10-26T09:00:00+01:00', timestamp: '2026-10-26', end_at: 'not-an-instant'}]}}, 'Europe/Vienna')
    expect(result.result.records[0]).toMatchObject({start_at: '2026-10-26T08:15:00Z',
      start_at_local: '2026-10-26 09:15 (Europe/Vienna)', received_at_local: '2026-10-26 09:00 (Europe/Vienna)'})
    expect(result.result.records[0]).not.toHaveProperty('timestamp_local')
    expect(result.result.records[0]).not.toHaveProperty('end_at_local')
  })

  it('labels chat discovery and transcript dates with their own seasonal offset, retaining original instants', () => {
    const original = {result: {records: [
      {ref: 'chat_thread:source', created_at: '2026-10-16T09:37:00Z',
        updated_at: '2026-10-16T09:56:00Z', matched_message_at: '2026-10-16T09:43:00Z',
        messages: [{ref: 'chat_message:source', created_at: '2026-11-04T06:27:40Z'}]},
      {ref: 'contact:other', created_at: '2026-10-16T09:37:00Z'},
    ]}}
    const before = JSON.stringify(original)
    const result = withLocalTimeFields(original, 'Europe/Vienna') as any
    expect(result.result.records[0]).toMatchObject({
      created_at: '2026-10-16T09:37:00Z', created_at_local: '2026-10-16 11:37 (Europe/Vienna)',
      updated_at_local: '2026-10-16 11:56 (Europe/Vienna)',
      matched_message_at_local: '2026-10-16 11:43 (Europe/Vienna)',
      messages: [{created_at_local: '2026-11-04 07:27 (Europe/Vienna)'}],
    })
    expect(result.result.records[1]).toEqual(original.result.records[1])
    expect(JSON.stringify(original)).toBe(before)
    expect(withLocalTimeFields(result, 'Europe/Vienna')).toEqual(result)
  })

  it.runIf(process.env.SARA_SAVED_CALENDAR_FIXTURE)('replays all calendar rows from the saved Batch-F result without changing their original cells', () => {
    const section = JSON.parse(readFileSync(process.env.SARA_SAVED_CALENDAR_FIXTURE!, 'utf8'))
    const original = output(section.data)
    const result = withLocalTimeFields(original, 'Europe/Vienna')
    const before = table(original), after = table(result)
    expect(after.rows).toHaveLength(before.rows.length)
    after.rows.forEach((row: unknown[], index: number) => expect(row.slice(0, before.columns.length)).toEqual(before.rows[index]))
    const startIndex = before.columns.indexOf('start_at')
    const localIndex = after.columns.indexOf('start_at_local')
    const jourFix = before.rows.findIndex((row: unknown[]) => row[startIndex] === '2026-10-26T08:15:00.000Z' || row[startIndex] === '2026-10-26T08:15:00Z')
    expect(jourFix).toBeGreaterThanOrEqual(0)
    expect(after.rows[jourFix][localIndex]).toBe('2026-10-26 09:15')
    const invitation = before.rows.findIndex((row: unknown[]) => row[startIndex] === '2026-10-28T09:00:00.000Z')
    if (invitation >= 0) expect(after.rows[invitation][after.columns.indexOf('time_range_local')]).toBe('2026-10-28 10:00–11:00')
  })
})
