import { describe, expect, it, vi } from 'vitest'
import { generalMarkdown, shapedMarkdown } from '../ai-employees/canonical/runtime/readPageMarkdown'
import { calendarSyncGapSentences, type CalendarSyncStateRow } from './calendarSyncGaps'
import { type CalendarCanonicalReadGateway, CalendarReadAdapter, type CalendarWorkspaceReadInput } from './read-adapters/CalendarReadAdapter'

const now = new Date('2026-12-25T10:00:00Z')
const week = { start: '2026-12-28T00:00:00Z', end: '2027-01-04T00:00:00Z' }
const row = (calendar: string, extra: Partial<CalendarSyncStateRow> = {}): CalendarSyncStateRow => ({ account_id: 'g', provider: 'google', account: 'me@example.com',
  calendar, owner_settings: {}, synced_at: '2026-12-25T09:58:00Z', window_start: '2026-06-25T00:00:00Z', window_end: '2028-12-25T00:00:00Z', ...extra })

describe('calendarSyncGapSentences', () => {
  it('keeps sync times without mailbox and calendar names in restricted overviews', () => {
    const gaps = calendarSyncGapSentences([
      row('Hidden', { account: 'private@example.com', synced_at: '2026-12-19T14:53:00Z' }),
      row('Other', { account: 'private@example.com' }),
    ], now, week, true)
    expect(gaps.join(' ')).toContain('2026-12-19T14:53:00.000Z')
    expect(gaps.join(' ')).not.toMatch(/Hidden|Other|private@example.com/)
  })

  it('says nothing while every calendar is synced and the asked days are covered', () => {
    expect(calendarSyncGapSentences([row('Work'), row('Home')], now, week)).toEqual([])
    expect(calendarSyncGapSentences([row('Work', { window_start: null, window_end: null })], now, week)).toEqual([])
    expect(calendarSyncGapSentences([], now, week)).toEqual([])
  })

  it('names the account, the last complete sync and what can be missing', () => {
    const old = { synced_at: '2026-12-19T14:53:00Z' }
    expect(calendarSyncGapSentences([row('Work', old), row('Home', old)], now, week)).toEqual([
      'Calendar gap: the Google account me@example.com was last synced completely at 2026-12-19T14:53:00.000Z, so appointments added, moved or cancelled there since then can be missing or outdated here, on any day.'])
  })

  it('names the calendar when only a part of the account is behind, by the name the user gave it', () => {
    const [sentence, ...more] = calendarSyncGapSentences([row('Work'), row('Home', { synced_at: null, owner_settings: { display_name: 'Family' } })], now, week)
    expect(sentence).toBe('Calendar gap: the calendar "Family" of the Google account me@example.com has not been synced completely yet, so any appointment in it can be missing here.')
    expect(more).toEqual([])
  })

  it('names the synced time when the asked days reach beyond it', () => {
    const outlook = row('Calendar', { account_id: 'm', provider: 'microsoft', window_start: '2025-10-23T09:00:00Z', window_end: '2027-01-02T09:00:00Z' })
    expect(calendarSyncGapSentences([outlook, row('Work')], now, week)).toEqual([
      'Calendar gap: the Microsoft account me@example.com is synced only from 2025-10-23 to 2027-01-02, so its appointments outside that time can be missing here.'])
  })
})

describe('the head of a calendar read', () => {
  const input: CalendarWorkspaceReadInput = { domain: 'calendar', tenantId: 't', userId: 'u', answerContract: 'list', question: 'Bin ich nächste Woche frei?', readMode: 'range', count: 20, timeRange: week }
  const event = { ref: 'calendar_event:11111111-1111-4111-8111-111111111111', title: 'Jour fixe', starts_at: '2026-12-28T09:00:00Z', ends_at: '2026-12-28T10:00:00Z', status: 'confirmed' }
  const text = async (records: Record<string, unknown>[], gaps: string[]) => {
    const list = { records, source_refs: records.map(item => String(item.ref)), total_count: records.length, returned_count: records.length }
    const looked = vi.fn(async () => gaps)
    const result = await new CalendarReadAdapter({ search: async () => list } as unknown as CalendarCanonicalReadGateway, undefined, looked).read(input)
    expect(looked).toHaveBeenCalledWith({ tenantId: 't', userId: 'u' }, { range: week, omitAccountNames: true })
    expect(result.meta.answerability.answerability).toBe(gaps.length ? (records.length ? 'USEFUL_PARTIAL' : 'INSUFFICIENT') : 'AUTHORITATIVE')
    expect(result.meta.coverage.complete_for_request).toBe(!gaps.length)
    if (gaps.length) expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    const page = { records: result.records, coverage: result.meta.coverage, read_adapter_meta: result.meta }
    return (shapedMarkdown(page) ?? generalMarkdown(page, page, input as never))!
  }
  const gaps = calendarSyncGapSentences([row('Work', { synced_at: '2026-12-19T14:53:00Z' })], now, week)

  it.each([['with appointments', [event]], ['without any appointment', []]])('carries the gap in the user’s clock, before the entries, %s', async (_name, records) => {
    const page = await text(records, gaps)
    expect(page).toContain('was last synced completely at 2026-12-19 15:53:00 Vienna, so')
    expect(page).toContain('but it has a gap')
    if (records.length) expect(page.indexOf('Calendar gap')).toBeLessThan(page.indexOf('Jour fixe'))
  })

  it.each([['with appointments', [event]], ['without any appointment', []]])('says nothing about it when everything is synced, %s', async (_name, records) => {
    const page = await text(records, [])
    expect(page).toMatch(/the requested (?:window|scope) was read completely/)
    expect(page).not.toMatch(/gap|synced/i)
  })
})
