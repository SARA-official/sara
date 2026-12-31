import { dayStartInstant } from './contacts/attention/rules/workingDays'
import { calendarDay } from './externalSyncChanges'

/** Google page tokens are opaque; the SDK retains the fixed collection and query on every page. */
export async function readGoogleCalendarPages(input: {
  read: (pageToken?: string) => Promise<any>
  requireSyncToken?: boolean
  kind?: 'calendar#events' | 'calendar#calendarList'
}): Promise<{ items: any[]; nextSyncToken?: string }> {
  const items: any[] = []
  const seen = new Set<string>()
  let pageToken: string | undefined
  while (true) {
    const page = await input.read(pageToken)
    const kind = input.kind || 'calendar#events'
    if (!page || (page.kind !== undefined && page.kind !== kind)) throw new Error('Google calendar response is incomplete')
    // Google may omit an empty repeated field, but an untyped partial object is never empty proof.
    const pageItems = page.items === undefined && page.kind === kind ? [] : page.items
    if (!Array.isArray(pageItems)) throw new Error('Google calendar response is incomplete')
    items.push(...pageItems)
    const next = page.nextPageToken
    if (next != null && next !== '') {
      if (typeof next !== 'string' || !next.trim() || seen.has(next))
        throw new Error('Google calendar pagination is invalid or repeated')
      if (page.nextSyncToken) throw new Error('Google calendar sync token arrived before the final page')
      seen.add(next)
      pageToken = next
      continue
    }
    const token = page.nextSyncToken
    if (input.requireSyncToken && (typeof token !== 'string' || !token.trim()))
      throw new Error('Google calendar final sync token is missing')
    return { items, ...(typeof token === 'string' && token ? { nextSyncToken: token } : {}) }
  }
}

/** An invalid sync token invalidates the entire incremental read, including its page token. */
export async function readGoogleCalendarChanges(input: {
  list: (request: Record<string, any>, ifNoneMatch?: string) => Promise<any>
  calendarId: string
  syncToken?: string
  /** Last complete inventory returned the exact token already rejected for this subscription. */
  reissuedToken?: boolean
  /** Only the ETag of a successful single-page full events.list for this exact query. */
  collectionEtag?: string
}): Promise<{ items: any[]; nextSyncToken: string; full: boolean; reset?: 'expired_410' | 'invalid_400'
  collectionEtag?: string; notModified?: boolean; reissuedToken?: boolean }> {
  const conditional = input.syncToken && typeof input.collectionEtag === 'string' &&
    /^"[^"\x00-\x20\x7f]+"$/.test(input.collectionEtag) ? input.collectionEtag : undefined
  const retryInventory = !!input.syncToken && input.reissuedToken === true
  let conditionalPage = false
  const read = async (syncToken?: string, etag?: string) => {
    let collectionEtag: string | undefined
    const snapshot = await readGoogleCalendarPages({ requireSyncToken: true,
      read: async pageToken => {
        conditionalPage = !!etag && !pageToken
        const request = { calendarId: input.calendarId, maxResults: 2500, showDeleted: true, singleEvents: false,
          ...(pageToken ? { pageToken } : {}), ...(syncToken ? { syncToken } : {}) }
        const response = conditionalPage ? await input.list(request, etag) : await input.list(request)
        if (response.status === 304) throw Object.assign(new Error('Google collection not modified'), { code: 304 })
        const data = response.data
        if (!syncToken && !pageToken && !data?.nextPageToken && typeof data?.etag === 'string')
          collectionEtag = data.etag
        return data
      },
    })
    return { ...snapshot, nextSyncToken: snapshot.nextSyncToken!, ...(collectionEtag ? { collectionEtag } : {}) }
  }
  try {
    const complete = retryInventory || !!conditional || !input.syncToken
    const snapshot = await read(complete ? undefined : input.syncToken, conditional)
    return { ...snapshot, full: complete,
      ...(retryInventory && snapshot.nextSyncToken === input.syncToken ? { reissuedToken: true } : {}) }
  } catch (error: any) {
    const status = Number(error?.response?.status ?? error?.code)
    if (retryInventory || conditional) {
      // A 304 validates the prior complete collection. It is never absence evidence or a new token.
      if (conditionalPage && status === 304)
        return { items: [], nextSyncToken: input.syncToken!, full: false, notModified: true, collectionEtag: conditional,
          ...(retryInventory ? { reissuedToken: true } : {}) }
      throw error
    }
    const providerMessage = error?.response?.data?.error?.message
    const errorMessage = error?.message
    const invalidSyncToken = [providerMessage, errorMessage]
      .some(message => typeof message === 'string' && /invalid sync token/i.test(message))
    if (!input.syncToken || (status !== 410 && !(status === 400 && invalidSyncToken))) throw error
    const snapshot = await read()
    return { ...snapshot, full: true, reset: status === 410 ? 'expired_410' : 'invalid_400',
      ...(status === 410 && snapshot.nextSyncToken === input.syncToken ? { reissuedToken: true } : {}) }
  }
}

/** No member or absence proof escapes until every requested instances page has been read. */
export async function readGoogleCalendarSeries(input: {
  instances: (request: Record<string, any>) => Promise<any>
  calendarId: string
  seriesId: string
  timeMin?: string
  timeMax: string
}): Promise<any[]> {
  const end = Date.parse(input.timeMax), start = input.timeMin ? Date.parse(input.timeMin) : -Infinity
  if (!Number.isFinite(end) || (input.timeMin && !Number.isFinite(start)) || start >= end)
    throw new Error('Google series reconciliation needs a proven finite upper window')
  const snapshot = await readGoogleCalendarPages({ read: async pageToken => (await input.instances({
    calendarId: input.calendarId, eventId: input.seriesId, showDeleted: true, maxResults: 2500,
    ...(input.timeMin ? { timeMin: input.timeMin } : {}), timeMax: input.timeMax,
    ...(pageToken ? { pageToken } : {}),
  })).data })
  const ids = new Set<string>()
  for (const event of snapshot.items) {
    if (typeof event?.id !== 'string' || !event.id || event.recurringEventId !== input.seriesId || ids.has(event.id))
      throw new Error('Google instances response contains an invalid or duplicate series member')
    ids.add(event.id)
  }
  return snapshot.items
}

/** Use the provider calendar's timezone for all-day dates, including its exclusive end. */
export function googleCalendarRowInWindow(row: {
  start_time?: Date | string | null; end_time?: Date | string | null
  start_date?: Date | string | null; end_date?: Date | string | null; raw?: any
}, window: { timeMin?: string; timeMax?: string; timeZone?: string }): boolean {
  const lower = window.timeMin ? Date.parse(window.timeMin) : -Infinity
  const upper = window.timeMax ? Date.parse(window.timeMax) : Infinity
  const startDate = row.raw?.start?.date || calendarDay(row.start_date)
  const lastDay = calendarDay(row.end_date)
  const endDate = row.raw?.end?.date || (lastDay
    ? new Date(Date.parse(`${lastDay}T00:00:00Z`) + 86400000).toISOString().slice(0, 10) : null)
  let start: number, end: number
  if (row.start_time) {
    start = new Date(row.start_time).getTime()
    end = row.end_time ? new Date(row.end_time).getTime() : start
  } else if (startDate && endDate && window.timeZone) {
    start = Date.parse(dayStartInstant(startDate, window.timeZone))
    end = Date.parse(dayStartInstant(endDate, window.timeZone))
  } else {
    throw new Error('Stored Google event has no proven calendar-window timestamps/timezone')
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || (window.timeMax && !Number.isFinite(upper)) || (window.timeMin && !Number.isFinite(lower)))
    throw new Error('Invalid Google absence reconciliation window')
  return end > lower && start < upper
}
