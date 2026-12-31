import { describe, expect, it, vi } from 'vitest'
import { MicrosoftSeriesInventory, readMicrosoftCalendarSeries } from './microsoftCalendarSeries'

const input = { calendarId: 'calendar', seriesId: 'series', start: '2026-10-01T00:00:00Z', end: '2028-10-01T00:00:00Z' }
const instancesUrl = 'https://graph.microsoft.com/v1.0/me/calendars/calendar/events/series/instances'
const nextPage = `${instancesUrl}?$skiptoken=next`
const member = (id: string) => ({ id, seriesMasterId: 'series' })

describe('Microsoft series complete read proof', () => {
  it('accepts equivalent escaped opaque provider IDs without changing collection scope', async () => {
    const seriesId = 'master/=+'
    const read = vi.fn().mockResolvedValueOnce({ id: seriesId })
      .mockResolvedValueOnce({ value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal%2f=+/events/master%2f=+/instances?$skiptoken=page2' })
      .mockResolvedValueOnce({ value: [{ id: 'occurrence', seriesMasterId: seriesId }] })
    expect(await readMicrosoftCalendarSeries({ ...input, calendarId: 'cal/=+', seriesId, read }))
      .toEqual({ gone: false, events: [{ id: 'occurrence', seriesMasterId: seriesId }] })
  })

  it('returns every page before providing an absence proof', async () => {
    const read = vi.fn().mockResolvedValueOnce({ id: 'series' })
      .mockResolvedValueOnce({ value: [member('a')], '@odata.nextLink': nextPage })
      .mockResolvedValueOnce({ value: [member('b')] })
    expect(await readMicrosoftCalendarSeries({ ...input, read })).toEqual({ gone: false, events: [member('a'), member('b')] })
    expect(read.mock.calls[1][0]).toContain('/events/series/instances?startDateTime=')
    expect(read.mock.calls[2][0]).toBe(nextPage)
  })
  it('accepts measured Graph OData-key continuation with opaque IDs and preserves all pages', async () => {
    const calendarId = 'cal/=+', seriesId = 'master/=+'
    const continuation = "https://graph.microsoft.com/v1.0/me/calendars('cal%2F%3D%2B')/events('master%2F%3D%2B')/instances?startDateTime=2026-10-01T00%3A00%3A00Z&endDateTime=2028-10-01T00%3A00%3A00Z&$top=10&$skip=10"
    const read = vi.fn().mockResolvedValueOnce({ id: seriesId })
      .mockResolvedValueOnce({ value: [{ id: 'a', seriesMasterId: seriesId }], '@odata.nextLink': continuation })
      .mockResolvedValueOnce({ value: [{ id: 'b', seriesMasterId: seriesId }] })
    expect((await readMicrosoftCalendarSeries({ ...input, calendarId, seriesId, read })).events.map(event => event.id)).toEqual(['a', 'b'])
    expect(read.mock.calls[2][0]).toBe(continuation)
  })
  it('accepts only exact-master 404 as proof the whole series disappeared', async () => {
    const read = vi.fn().mockRejectedValue({ statusCode: 404 })
    expect(await readMicrosoftCalendarSeries({ ...input, read })).toEqual({ gone: true, events: [] })
    expect(read).toHaveBeenCalledWith('/me/calendars/calendar/events/series')
  })
  it.each([401, 403, 429, 500, 503, 0])('rejects master failure %s without a deletion proof', async statusCode => {
    await expect(readMicrosoftCalendarSeries({ ...input, read: vi.fn().mockRejectedValue({ statusCode }) })).rejects.toEqual({ statusCode })
  })
  it.each([404, 429, 500, 0])('rejects an instances page failure %s after partial progress', async statusCode => {
    const read = vi.fn().mockResolvedValueOnce({ id: 'series' })
      .mockResolvedValueOnce({ value: [member('a')], '@odata.nextLink': nextPage })
      .mockRejectedValueOnce({ statusCode })
    await expect(readMicrosoftCalendarSeries({ ...input, read })).rejects.toEqual({ statusCode })
  })
  it('rejects malformed or cross-series pages', async () => {
    for (const page of [{}, { value: [{ id: 'x', seriesMasterId: 'other' }] }, { value: [], '@odata.nextLink': 1 }]) {
      const read = vi.fn().mockResolvedValueOnce({ id: 'series' }).mockResolvedValueOnce(page)
      await expect(readMicrosoftCalendarSeries({ ...input, read })).rejects.toThrow()
    }
  })
  it('rejects repeated page links rather than falsely completing', async () => {
    const read = vi.fn().mockResolvedValueOnce({ id: 'series' }).mockResolvedValue({ value: [], '@odata.nextLink': nextPage })
    await expect(readMicrosoftCalendarSeries({ ...input, read })).rejects.toThrow('repeated')
  })
  it('treats provider cancellation on the master as whole-series proof', async () => {
    expect(await readMicrosoftCalendarSeries({ ...input, read: vi.fn().mockResolvedValue({ id: 'series', isCancelled: true }) }))
      .toEqual({ gone: true, events: [] })
  })
  it('still recognizes exact-master removal when the legacy all-history cursor has no finite window', async () => {
    expect(await readMicrosoftCalendarSeries({ ...input, start: '', end: '', read: vi.fn().mockRejectedValue({ statusCode: 404 }) }))
      .toEqual({ gone: true, events: [] })
  })
  it('reports missing all-history instance coverage without calling the instances endpoint', async () => {
    const read = vi.fn().mockResolvedValue({ id: 'series' })
    await expect(readMicrosoftCalendarSeries({ ...input, start: '', end: '', read })).rejects.toThrow('window')
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([
    `${instancesUrl}?$skiptoken=next`,
    '/v1.0/me/calendars/calendar/events/series/instances?$skiptoken=relative',
    `${instancesUrl}?startDateTime=2026-10-01T00:00:00Z&endDateTime=2028-10-01T00:00:00Z&$skiptoken=window`,
  ])('allows same-series Graph continuation %s', async continuation => {
    const read = vi.fn().mockResolvedValueOnce({ id: 'series' })
      .mockResolvedValueOnce({ value: [member('a')], '@odata.nextLink': continuation })
      .mockResolvedValueOnce({ value: [member('b')] })
    expect((await readMicrosoftCalendarSeries({ ...input, read })).events).toEqual([member('a'), member('b')])
    expect(read.mock.calls[2][0]).toBe(new URL(continuation, 'https://graph.microsoft.com/v1.0/').href)
  })
  it.each([
    "https://graph.microsoft.com/v1.0/me/calendars('other')/events('series')/instances?$skip=10",
    "https://graph.microsoft.com/v1.0/me/calendars('calendar')/events('other')/instances?$skip=10",
    "https://graph.microsoft.com/v1.0/me/calendars('calendar')/events('series')/instances?startDateTime=2026-10-02T00:00:00Z&$skip=10",
    'http://graph.microsoft.com/v1.0/me/calendars/calendar/events/series/instances?$skiptoken=x',
    'https://graph.microsoft.com:444/v1.0/me/calendars/calendar/events/series/instances?$skiptoken=x',
    'https://user' + '@graph.microsoft.com/v1.0/me/calendars/calendar/events/series/instances?$skiptoken=x',
    'https://user:password' + '@graph.microsoft.com/v1.0/me/calendars/calendar/events/series/instances?$skiptoken=x',
    'https://127.0.0.1/v1.0/me/calendars/calendar/events/series/instances?$skiptoken=x',
    'https://169.254.169.254/latest/meta-data',
    'https://graph.microsoft.com.attacker.invalid/v1.0/me/calendars/calendar/events/series/instances',
    'https://attacker.invalid/v1.0/me/calendars/calendar/events/series/instances',
    'https://graph.microsoft.com/v1.0/me/calendars/other/events/series/instances?$skiptoken=x',
    'https://graph.microsoft.com/v1.0/me/calendars/calendar/events/other/instances?$skiptoken=x',
    'https://graph.microsoft.com/v1.0/me/calendars/calendar/events/series?$skiptoken=x',
    'https://graph.microsoft.com/beta/me/calendars/calendar/events/series/instances?$skiptoken=x',
    `${instancesUrl}?$skiptoken=x#fragment`,
    `${instancesUrl}?startDateTime=2026-10-02T00:00:00Z&$skiptoken=x`,
    `${instancesUrl}?endDateTime=invalid&$skiptoken=x`,
    `${instancesUrl}?startDateTime=2026-10-01T00:00:00Z&startDateTime=2026-10-01T00:00:00Z&$skiptoken=x`,
    'file:///etc/passwd',
  ])('rejects continuation before callback and returns no absence proof: %s', async continuation => {
    const read = vi.fn().mockResolvedValueOnce({ id: 'series' })
      .mockResolvedValueOnce({ value: [member('a')], '@odata.nextLink': continuation })
    await expect(readMicrosoftCalendarSeries({ ...input, read })).rejects.toThrow('continuation')
    expect(read).toHaveBeenCalledTimes(2)
  })

})

describe('Microsoft whole calendar inventory', () => {
  const occurrence = (id: string, seriesMasterId = 'head') =>
    ({ id, seriesMasterId, type: 'occurrence', changeKey: 'key', isCancelled: false })
  const a = occurrence('a'), b = occurrence('b'), c = occurrence('c','other')
  const baseline = new MicrosoftSeriesInventory()
  for (const event of [a,b,c]) baseline.observe(event)
  const {versions} = baseline.complete({})

  it('resumes incomplete pages without promoting a prefix, regardless of order or duplicate delivery', () => {
    const prefix = new MicrosoftSeriesInventory()
    prefix.observe(c)
    const full = new MicrosoftSeriesInventory(JSON.parse(JSON.stringify(prefix.pending())))
    for (const event of [b,c,a]) full.observe(event)
    expect(full.complete(versions).changed.size).toBe(0)
    expect(() => full.observe({...a,changeKey:undefined})).toThrow('Incomplete')
  })

  it.each([
    [[a,c],['head']], [[a,b],['other']], [[a,b,c,occurrence('d')],['head']],
    [[a,{...b,isCancelled:true},c],['head']], [[a,{...b,changeKey:'new'},c],['head']],
    [[a,{...b,type:'exception'},c],['head']], [[a,{...b,seriesMasterId:'other'},c],['head','other']],
  ] as const)('compares the complete membership of each affected series', (events,expected) => {
    const full = new MicrosoftSeriesInventory()
    for (const event of events) full.observe(event)
    expect([...full.complete(versions).changed].sort()).toEqual(expected)
  })
})
