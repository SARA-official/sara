import { describe, expect, it, vi } from 'vitest'
import { readGoogleCalendarChanges, readGoogleCalendarPages, readGoogleCalendarSeries, googleCalendarRowInWindow } from './googleCalendarSeries'

const window = { timeMin: '2026-10-01T00:00:00Z', timeMax: '2028-10-01T00:00:00Z' }
const member = (id: string) => ({ id, recurringEventId: 'master' })

describe('Google provider calendar completeness', () => {
  it('reads every page including an empty intermediate page and retains the exact incremental query', async () => {
    const list = vi.fn().mockResolvedValueOnce({ data: { items: [member('one')], nextPageToken: 'two' } })
      .mockResolvedValueOnce({ data: { items: [], nextPageToken: 'three' } })
      .mockResolvedValueOnce({ data: { items: [member('last')], nextSyncToken: 'next' } })
    const result = await readGoogleCalendarChanges({ list, calendarId: 'cal', syncToken: 'old' })
    expect(result).toMatchObject({ full: false, nextSyncToken: 'next', items: [member('one'), member('last')] })
    expect(list.mock.calls.map(([request]) => request)).toEqual([
      { calendarId: 'cal', syncToken: 'old', showDeleted: true, singleEvents: false, maxResults: 2500 },
      { calendarId: 'cal', syncToken: 'old', showDeleted: true, singleEvents: false, maxResults: 2500, pageToken: 'two' },
      { calendarId: 'cal', syncToken: 'old', showDeleted: true, singleEvents: false, maxResults: 2500, pageToken: 'three' },
    ])
  })
  it('restarts410 from page one with the complete full query and discards incremental items', async () => {
    const list = vi.fn().mockResolvedValueOnce({ data: { items: [member('discard')], nextPageToken: 'old-page' } })
      .mockRejectedValueOnce({ code: 410 })
      .mockResolvedValueOnce({ data: { items: [member('full')], nextPageToken: 'full-page' } })
      .mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'new' } })
    expect(await readGoogleCalendarChanges({ list, calendarId: 'cal', syncToken: 'expired' }))
      .toMatchObject({ full: true, reset: 'expired_410', items: [member('full')], nextSyncToken: 'new' })
    expect(list.mock.calls[2][0]).toEqual({ calendarId: 'cal', maxResults: 2500, singleEvents: false, showDeleted: true })
    expect(list.mock.calls[3][0]).toMatchObject({ pageToken: 'full-page' })
    expect(list.mock.calls[3][0]).not.toHaveProperty('syncToken')
  })
  it('restarts structured 400 invalid sync token from page one and discards incremental pages', async () => {
    const list = vi.fn().mockResolvedValueOnce({ data: { items: [member('discard')], nextPageToken: 'old-page' } })
      .mockRejectedValueOnce({ code: 400, response: { status: 400, data: { error: { message: 'Invalid sync token' } } } })
      .mockResolvedValueOnce({ data: { items: [member('full')], nextPageToken: 'full-page' } })
      .mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'new' } })
    expect(await readGoogleCalendarChanges({ list, calendarId: 'cal', syncToken: 'expired' }))
      .toMatchObject({ full: true, reset: 'invalid_400', items: [member('full')], nextSyncToken: 'new' })
    expect(list.mock.calls[2][0]).toEqual({ calendarId: 'cal', maxResults: 2500, singleEvents: false, showDeleted: true })
    expect(list.mock.calls[3][0]).toMatchObject({ pageToken: 'full-page' })
    expect(list.mock.calls[3][0]).not.toHaveProperty('syncToken')
  })
  it('recognizes invalid sync token in a normal 400 error message', async () => {
    const list = vi.fn().mockRejectedValueOnce(Object.assign(new Error('Invalid sync token'), { code: 400 }))
      .mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'recovered' } })
    await expect(readGoogleCalendarChanges({ list, calendarId: 'cal', syncToken: 'expired' }))
      .resolves.toMatchObject({ full: true, items: [], nextSyncToken: 'recovered' })
    expect(list.mock.calls[1][0]).not.toHaveProperty('syncToken')
  })
  it('uses HTTP status when the client supplies a symbolic error code', async () => {
    const list = vi.fn().mockRejectedValueOnce({ code: 'ERR_BAD_REQUEST', response: { status: 400,
      data: { error: { message: 'Invalid sync token' } } } })
      .mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'recovered' } })
    await expect(readGoogleCalendarChanges({ list, calendarId: 'cal', syncToken: 'expired' }))
      .resolves.toMatchObject({ full: true, nextSyncToken: 'recovered' })
  })
  it.each([400, 401, 403, 429, 500])('never treats status%s without invalid-token text as an expired token', async code => {
    const list = vi.fn().mockRejectedValue({ code })
    await expect(readGoogleCalendarChanges({ list, calendarId: 'cal', syncToken: 'old' })).rejects.toEqual({ code })
    expect(list).toHaveBeenCalledTimes(1)
  })
  it.each([400, 410])('does not return a token or snapshot after a failed %s invalid-token full fallback page', async code => {
    const list = vi.fn().mockRejectedValueOnce({ code, response: { data: { error: { message: 'Invalid sync token' } } } })
      .mockResolvedValueOnce({ data: { items: [member('first')], nextPageToken: 'later' } })
      .mockRejectedValueOnce(new Error('timeout'))
    await expect(readGoogleCalendarChanges({ list, calendarId: 'cal', syncToken: 'old' })).rejects.toThrow('timeout')
  })
  it.each([
    { items: null }, { items: [], nextPageToken: 'page', nextSyncToken: 'premature' },
    { items: [] }, { items: [], nextSyncToken: '' },
  ])('rejects incomplete changes instead of returning an absence proof', async data => {
    await expect(readGoogleCalendarChanges({ list: async () => ({ data }), calendarId: 'cal' })).rejects.toThrow()
  })
  it('rejects pagination cycles rather than truncating', async () => {
    await expect(readGoogleCalendarPages({ read: async () => ({ items: [], nextPageToken: 'loop' }) })).rejects.toThrow('repeated')
  })
  it('reads instances from the fixed calendar/master/window through every page', async () => {
    const instances = vi.fn().mockResolvedValueOnce({ data: { items: [member('one')], nextPageToken: 'last' } })
      .mockResolvedValueOnce({ data: { items: [{ ...member('cancelled'), status: 'cancelled' }] } })
    expect(await readGoogleCalendarSeries({ instances, calendarId: 'cal', seriesId: 'master', ...window })).toHaveLength(2)
    for (const [request] of instances.mock.calls) expect(request).toMatchObject({ calendarId: 'cal', eventId: 'master', ...window, showDeleted: true })
    expect(instances.mock.calls[1][0]).toHaveProperty('pageToken', 'last')
  })
  it('rejects failed/foreign/duplicate instances and an unbounded upper range', async () => {
    for (const items of [[{ id: 'foreign', recurringEventId: 'other' }], [member('one'), member('one')]]) {
      await expect(readGoogleCalendarSeries({ instances: async () => ({ data: { items } }), calendarId: 'cal', seriesId: 'master', ...window })).rejects.toThrow('invalid or duplicate')
    }
    const instances = vi.fn()
    await expect(readGoogleCalendarSeries({ instances, calendarId: 'cal', seriesId: 'master', timeMax: '' })).rejects.toThrow('finite upper window')
    expect(instances).not.toHaveBeenCalled()
    instances.mockResolvedValueOnce({ data: { items: [member('one')], nextPageToken: 'next' } }).mockRejectedValueOnce(new Error('429'))
    await expect(readGoogleCalendarSeries({ instances, calendarId: 'cal', seriesId: 'master', ...window })).rejects.toThrow('429')
  })
})


describe('Google absence window scope', () => {
  it('uses provider overlap boundaries and the exclusive upper bound', () => {
    const row = { start_time: '2026-09-30T23:00:00Z', end_time: '2026-10-01T01:00:00Z' }
    expect(googleCalendarRowInWindow(row, window)).toBe(true)
    expect(googleCalendarRowInWindow({ ...row, end_time: window.timeMin }, window)).toBe(false)
    expect(googleCalendarRowInWindow({ start_time: window.timeMax, end_time: window.timeMax }, window)).toBe(false)
  })
  it('interprets all-day exclusive ends in the real calendar timezone, including DST', () => {
    const row = { start_date: '2026-10-25', end_date: '2026-10-25', raw: { start: { date: '2026-10-25' }, end: { date: '2026-10-26' } } }
    expect(googleCalendarRowInWindow(row, { timeMin: '2026-10-25T23:00:00Z', timeMax: '2026-10-27T00:00:00Z', timeZone: 'Europe/Vienna' })).toBe(false)
    expect(googleCalendarRowInWindow(row, { timeMin: '2026-10-25T22:59:59Z', timeMax: '2026-10-27T00:00:00Z', timeZone: 'Europe/Vienna' })).toBe(true)
    expect(() => googleCalendarRowInWindow(row, window)).toThrow('timezone')
  })
})


it('accepts an identified empty provider collection while rejecting an untyped partial object', async () => {
  expect(await readGoogleCalendarChanges({ calendarId: 'cal', list: async () => ({ data: { kind: 'calendar#events', nextSyncToken: 'empty' } }) }))
    .toMatchObject({ full: true, items: [], nextSyncToken: 'empty' })
  await expect(readGoogleCalendarPages({ read: async () => ({}) })).rejects.toThrow('incomplete')
  await expect(readGoogleCalendarPages({ read: async () => ({ kind: 'calendar#calendarList', items: [] }) })).rejects.toThrow('incomplete')
})


it('never passes time bounds to the heads stream, including initial and410 full reads', async () => {
  const list = vi.fn().mockResolvedValue({ data: { items: [], nextSyncToken: 'token' } })
  await readGoogleCalendarChanges({ list, calendarId: 'cal', ...window })
  list.mockRejectedValueOnce({ code: 410 }).mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'recovered' } })
  await readGoogleCalendarChanges({ list, calendarId: 'cal', syncToken: 'expired', ...window })
  for (const [request] of list.mock.calls) {
    expect(request).not.toHaveProperty('timeMin')
    expect(request).not.toHaveProperty('timeMax')
  }
})

describe('Google events collection validators', () => {
  const versions = { calendarId: 'feed', syncToken: 'checkpoint', collectionEtag: '"collection"' }
  it('uses the single-page full query validator after a genuine token rejection', async () => {
    const list = vi.fn().mockRejectedValueOnce({ response: { status: 410 } })
      .mockResolvedValueOnce({ data: { items: [member('all')], etag: '"collection"', nextSyncToken: 'checkpoint' } })
      .mockRejectedValueOnce({ response: { status: 304 } })
    const refresh = await readGoogleCalendarChanges({ calendarId: 'feed', syncToken: 'old', list })
    expect(refresh).toMatchObject({ reset: 'expired_410', full: true, collectionEtag: '"collection"' })
    expect(await readGoogleCalendarChanges({ ...versions, list }))
      .toEqual({ full: false, items: [], notModified: true, nextSyncToken: 'checkpoint', collectionEtag: '"collection"' })
    expect(list.mock.calls[2]).toEqual([list.mock.calls[1][0], '"collection"'])
  })
  it('consumes every page on change, without reusing the validator or a page ETag', async () => {
    const list = vi.fn().mockResolvedValueOnce({ data: { items: [member('a')], nextPageToken: 'b', etag: '"a"' } })
      .mockResolvedValueOnce({ data: { items: [member('b')], nextSyncToken: 'new', etag: '"b"' } })
    expect(await readGoogleCalendarChanges({ ...versions, list }))
      .toEqual({ full: true, items: [member('a'), member('b')], nextSyncToken: 'new' })
    expect(list.mock.calls[1]).toEqual([{ calendarId: 'feed', pageToken: 'b', maxResults: 2500, showDeleted: true, singleEvents: false }])
  })
  it('rejects unsolicited or later-page 304 and lost access without producing a checkpoint', async () => {
    const list = vi.fn().mockRejectedValueOnce({ code: 304 })
      .mockResolvedValueOnce({ data: { items: [], nextPageToken: 'later' } })
      .mockRejectedValueOnce({ code: 304 }).mockRejectedValueOnce({ code: 403 })
    await expect(readGoogleCalendarChanges({ calendarId: 'feed', list })).rejects.toEqual({ code: 304 })
    await expect(readGoogleCalendarChanges({ ...versions, list })).rejects.toEqual({ code: 304 })
    await expect(readGoogleCalendarChanges({ ...versions, list })).rejects.toEqual({ code: 403 })
  })
})

it('stays on complete subscription reads after a reissued 410 token, then resumes incremental on rotation', async () => {
  const list = vi.fn().mockRejectedValueOnce({ response: { status: 410 } })
    .mockResolvedValueOnce({ data: { items: [member('old')], etag: '"a"', nextSyncToken: 'rejected' } })
    .mockResolvedValueOnce({ data: { items: [member('moved')], etag: '"b"', nextSyncToken: 'rejected' } })
    .mockResolvedValueOnce({ data: { items: [], nextPageToken: 'later' } })
    .mockResolvedValueOnce({ data: { items: [member('new')], nextSyncToken: 'fresh' } })
    .mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'fresh' } })
  const read = (syncToken: string, reissuedToken?: boolean, collectionEtag?: string) =>
    readGoogleCalendarChanges({ calendarId: 'feed', list, syncToken, reissuedToken, collectionEtag })
  const first = await read('rejected')
  expect(first).toMatchObject({ reset: 'expired_410', full: true, reissuedToken: true })
  const second = await read(first.nextSyncToken, first.reissuedToken, first.collectionEtag)
  expect(second).toMatchObject({ full: true, reissuedToken: true, items: [member('moved')] })
  const changed = await read(second.nextSyncToken, second.reissuedToken, second.collectionEtag)
  expect(changed).toEqual({ full: true, items: [member('new')], nextSyncToken: 'fresh' })
  const delta = await read(changed.nextSyncToken, changed.reissuedToken, changed.collectionEtag)
  expect(delta).toEqual({ full: false, items: [], nextSyncToken: 'fresh' })
  expect(list.mock.calls.map(([r, etag]) => [r.syncToken, etag, r.pageToken])).toEqual([
    ['rejected', undefined, undefined], [undefined, undefined, undefined],
    [undefined, '"a"', undefined], [undefined, '"b"', undefined],
    [undefined, undefined, 'later'], ['fresh', undefined, undefined],
  ])
})
