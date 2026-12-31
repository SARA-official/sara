import { createHash } from 'node:crypto'

/** No deletion decision escapes until every requested instances page has been read. */
export async function readMicrosoftCalendarSeries(input: {
  read: (path: string) => Promise<any>
  calendarId: string
  seriesId: string
  start: string
  end: string
}): Promise<{ gone: boolean; events: any[] }> {
  const masterPath = `/me/calendars/${encodeURIComponent(input.calendarId)}/events/${encodeURIComponent(input.seriesId)}`
  let master: any
  try {
    master = await input.read(masterPath)
  } catch (error: any) {
    // Only the exact master GET proves that the series disappeared. An instances-route 404 does not.
    if (Number(error?.statusCode || error?.response?.status) === 404) return { gone: true, events: [] }
    throw error
  }
  if (master?.id !== input.seriesId) throw new Error('Microsoft series master response is incomplete')
  if (master.isCancelled === true) return { gone: true, events: [] }
  // The all-history inventory has no lower bound. The exact master supplies it.
  const start = new Date(input.start || master.start?.dateTime || master.recurrence?.range?.startDate || ''), end = new Date(input.end)
  if (!input.start && Number.isFinite(start.getTime()) && start >= end) return { gone: false, events: [] }
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end)
    throw new Error('Invalid Microsoft series reconciliation window')
  const events: any[] = []
  const seen = new Set<string>()
  let path: string | null = `${masterPath}/instances?startDateTime=${encodeURIComponent(start.toISOString())}&endDateTime=${encodeURIComponent(end.toISOString())}`
  while (path) {
    if (seen.has(path)) throw new Error('Microsoft instances pagination repeated a page')
    seen.add(path)
    const page = await input.read(path)
    if (!Array.isArray(page?.value)) throw new Error('Microsoft instances response is incomplete')
    for (const event of page.value) {
      if (typeof event?.id !== 'string' || !event.id || event.seriesMasterId !== input.seriesId)
        throw new Error('Microsoft instances response contains an invalid series member')
      events.push(event)
    }
    const next = page['@odata.nextLink']
    if (next != null) {
      if (typeof next !== 'string' || !next.trim()) throw new Error('Invalid Microsoft instances next page')
      const url = new URL(next, 'https://graph.microsoft.com/v1.0/')
      const expectedParts = `/v1.0${masterPath}/instances`.split('/').map(decodeURIComponent)
      // Graph emits OData key predicates in nextLink even when the request used slash IDs.
      const odataParts = ['', 'v1.0', 'me',
        `calendars('${input.calendarId.replaceAll("'", "''")}')`,
        `events('${input.seriesId.replaceAll("'", "''")}')`, 'instances']
      const actualParts = url.pathname.split('/').map(decodeURIComponent)
      const sameCollection = [expectedParts, odataParts].some(parts =>
        actualParts.length === parts.length && actualParts.every((part, index) => part === parts[index]))
      if (url.protocol !== 'https:' || url.host !== 'graph.microsoft.com' ||
          url.username || url.password || url.hash || !sameCollection)
        throw new Error('Microsoft instances continuation target changed; coverage incomplete')
      // A continuation may carry an opaque skip token, but may not visibly change the requested window.
      for (const [key, expected] of [['startDateTime', start], ['endDateTime', end]] as const) {
        const values = url.searchParams.getAll(key)
        if (values.length > 1 || (values.length === 1 && new Date(values[0]).getTime() !== expected.getTime()))
          throw new Error('Microsoft instances continuation window changed; coverage incomplete')
      }
      path = url.href
    } else path = null
  }
  return { gone: false, events }
}

/** Graph sends every occurrence again on a non-delta calendar view. Compare
 * provider membership only with the previous complete view of the same scope.
 * A missing row schedules an exact read. It never authorizes deletion. */
export class MicrosoftSeriesInventory {
  private readonly members = new Map<string, Set<string>>()

  constructor(pending?: [string, string[]][]) {
    for (const [seriesId, versions] of pending ?? []) this.members.set(seriesId, new Set(versions))
  }

  observe(event: {
    id: string; type?: string; seriesMasterId?: string; changeKey?: string
    isCancelled?: boolean; originalStart?: string; start?: {dateTime?: string; timeZone?: string}
    end?: {dateTime?: string; timeZone?: string}; isAllDay?: boolean
  }) {
    const seriesId = event.type === 'seriesMaster' ? event.id : event.seriesMasterId
    if (!seriesId) return
    if (!event.id || !event.changeKey) throw new Error('Incomplete Microsoft series version')
    const members = this.members.get(seriesId) ?? new Set<string>()
    members.add(createHash('sha256').update(JSON.stringify([
      event.id, event.type, event.changeKey, event.isCancelled, event.originalStart, event.isAllDay,
      event.start?.dateTime, event.start?.timeZone, event.end?.dateTime, event.end?.timeZone,
    ])).digest('base64url'))
    this.members.set(seriesId, members)
  }

  pending(): [string, string[]][] {
    return Array.from(this.members, ([id, entries]) => [id, [...entries]])
  }

  complete(previous: Record<string,string>) {
    const versions = Object.fromEntries([...this.members].map(([id, entries]) => [
      id, createHash('sha256').update([...entries].sort().join('')).digest('base64url'),
    ]))
    const changed = new Set([...Object.keys(previous),...this.members.keys()])
    for (const id of changed) if (previous[id] === versions[id]) changed.delete(id)
    return { versions, changed }
  }
}
