import { describe, it, expect } from 'vitest'
import { accountText, eventMeta, overlapIsDeclined, statusTag, strongestStatus } from './event-source'
import { dedupeCalendarEvents } from './format'

describe('10.78 T2 event source and own answer', () => {
  it('strongest answer: accepted > tentative > needsAction > declined', () => {
    expect(strongestStatus('declined', 'needsAction')).toBe('needsAction')
    expect(strongestStatus('needsAction', 'accepted')).toBe('accepted')
    expect(strongestStatus(null, 'declined')).toBe('declined')
    expect(strongestStatus(null, null)).toBeNull()
  })
  it('tags only open, tentative and declined; accepted, unknown and no-self stay untagged', () => {
    expect(statusTag('needsAction')).toBe('open')
    expect(statusTag('declined')).toBe('declined')
    expect(statusTag('tentative')).toBe('tentative')
    expect(statusTag('accepted')).toBeNull()
    expect(statusTag('unknown')).toBeNull()
    expect(statusTag(null)).toBeNull()
  })
  it('account text: label, else address, else calendar; null when unknown', () => {
    const base = { provider: 'google', account_label: null, account_email: null, calendar_name: null }
    expect(accountText({ ...base, account_label: 'Privat', account_email: 'a@b.c' })).toBe('Privat')
    expect(accountText({ ...base, account_email: 'a@b.c' })).toBe('a@b.c')
    expect(accountText({ ...base, calendar_name: 'Arbeit' })).toBe('Arbeit')
    expect(accountText(base)).toBeNull()
    expect(accountText(null)).toBeNull()
  })
  it('events without the T1 fields read as no information', () => {
    expect(eventMeta({ id: 'x' })).toEqual({ source: null, own_response_status: null })
  })
  it('an overlap with a declined event is not a collision', () => {
    const bars = [{ label: 'Solvik', start: 600, end: 660 }, { label: 'Other', start: 630, end: 690 }]
    const events = [
      { label: ' solvik ', start: 600, end: 660, own_response_status: 'declined' as const },
      { label: 'Other', start: 630, end: 690, own_response_status: 'accepted' as const },
    ]
    expect(overlapIsDeclined(bars, events)).toBe(true)
    expect(overlapIsDeclined(bars, events.map((e) => ({ ...e, own_response_status: 'accepted' as const })))).toBe(false)
  })
  it('copies of one event in several calendars show the strongest answer and its source', () => {
    const mk = (id: string, status: any, label: string) => ({
      id, tenant_id: 't', user_id: 'u', provider_id: 'p', provider_event_id: id, title: 'Solvik', all_day: false, status: 'confirmed',
      start_time: '2026-11-11T09:00:00Z', end_time: '2026-11-11T10:00:00Z', calendar_id: id, created_at: '', updated_at: '',
      own_response_status: status, source: { provider: 'google', account_label: label, account_email: null, calendar_name: null },
    })
    const [row] = dedupeCalendarEvents([mk('a', 'declined', 'Gmail'), mk('b', 'needsAction', 'Arbeit')] as any)
    expect(eventMeta(row.event).own_response_status).toBe('needsAction')
    expect(eventMeta(row.event).source?.account_label).toBe('Arbeit')
    expect(row.calendarCount).toBe(2)
  })
})
