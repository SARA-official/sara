/**
 * The background processing cutoff must not hide current calendar state.
 *
 * Measured on Demo 2026-10-01: after a reconnect the Microsoft calendar delta returned 18 changes,
 * 17 were skipped because the events had been *created* before the cutoff (one of them an
 * appointment for that same day), and the delta link advanced past them. Every later "Sync Now"
 * fetched 0 changes, so the calendar stayed frozen at its August state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const CUTOFF = '2026-09-29T08:20:00Z'
const OLD_DELTA_LINK = 'https://graph.microsoft.com/v1.0/old-delta-from-august'
const FRESH_DELTA_LINK = 'https://graph.microsoft.com/v1.0/fresh-delta'

const fakes = vi.hoisted(() => {
  const containerBuilder: any = {
    values: () => containerBuilder,
    onConflict: () => containerBuilder,
    returning: () => containerBuilder,
    executeTakeFirstOrThrow: async () => ({ id: 'container-1' }),
  }
  const existingLookup: any = {
    selectAll: () => existingLookup,
    select: () => existingLookup,
    execute: async () => fakes.calendarRows,
    where: () => existingLookup,
    executeTakeFirst: async () => undefined,
  }
  const db = {
    insertInto: (table: string) => {
      if (table === 'external_container') return containerBuilder
      throw new Error(`Unexpected insertInto(${table})`)
    },
    selectFrom: (table: string) => {
      if (table === 'calendar_event') return existingLookup
      throw new Error(`Unexpected selectFrom(${table})`)
    },
  }

  const graph = {
    fetchedLinks: [] as string[],
    headers: [] as any[],
    events: [] as any[],
    responses: new Map<string, any>(),
    api(link: string) {
      const chain: any = {
        select: () => chain,
        top: () => chain,
        header: (...args: any[]) => { graph.headers.push([link, ...args]); return chain },
        get: async () => {
          graph.fetchedLinks.push(link)
          if (graph.responses.has(link)) {
            const response = graph.responses.get(link)
            if (response instanceof Error) throw response
            return response
          }
          if (link === '/me/calendars') {
            return { value: [{ id: 'cal-1', name: 'Calendar', isDefaultCalendar: true }] }
          }
          return {
            value: graph.events,
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/fresh-delta',
          }
        },
      }
      return chain
    },
  }
  return { db, graph, calendarRows: [] as any[] }
})

const mockUpdateDeltaCursor = vi.fn(async () => undefined)
const mockLogSyncItem = vi.fn(async () => undefined)

vi.mock('../../services/AssetService', () => ({ assetService: {} }))
vi.mock('../../config/database', () => ({ getDatabase: () => fakes.db }))
vi.mock('@microsoft/microsoft-graph-client', async importOriginal => ({
  ...(await importOriginal<any>()),
  Client: { initWithMiddleware: () => fakes.graph },
}))
vi.mock('../../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    startSyncRun: async () => 'run-1',
    completeSyncRun: async () => undefined,
    updateDeltaCursor: (...args: any[]) => mockUpdateDeltaCursor(...(args as [])),
    createSyncItemBatch: (runId: string) => ({
      add: (...args: unknown[]) => mockLogSyncItem(...([runId, ...args] as [])),
      flush: async () => {},
    }),
  },
}))
vi.mock('../../services/prepared-metadata', () => ({
  preparedObjectRegistrationService: { registerCalendarEventById: async () => undefined },
}))

import { env } from '../../config/env'
import { externalSyncService } from '../../services/ExternalSyncService'
import { CALENDAR_PROCESSING_CUTOFF_POLICY } from '../../workers/processingCutoff'

const service = externalSyncService as any

function event(id: string, fields: Record<string, any>) {
  return {
    id,
    createdDateTime: '2026-09-20T10:00:00Z',
    lastModifiedDateTime: '2026-09-20T10:00:00Z',
    start: { dateTime: '2026-09-01T10:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-09-01T11:00:00.0000000', timeZone: 'UTC' },
    ...fields,
  }
}

function accountWithCursor(cursor: Record<string, any>): any {
  return {
    id: 'account-1',
    tenant_id: 'tenant-1',
    user_id: 'user-1',
    provider: 'microsoft',
    account_label: 'owner@example.com',
    account_email: 'owner@example.com',
    delta_cursor: { calendar: cursor },
  }
}

const augustCursor = {
  'cal-1': {
    strategy: 'calendar_view_delta',
    deltaLink: OLD_DELTA_LINK,
    window_start: '2025-10-23T22:43:48.333Z',
    window_end: '2028-04-23T22:43:48.324Z',
    range_mode: 'months',
    months_back: 6,
  },
}

async function syncCalendar(account: any) {
  return externalSyncService.syncMicrosoft('tenant-1', 'user-1', account, 'token', 'calendar', {
    rangeMode: 'months',
    monthsBack: 6,
    syncContext: { trigger: 'manual' },
  })
}

function upsertedIds(upsert: ReturnType<typeof vi.spyOn>) {
  return upsert.mock.calls.map((call: any[]) => call[0].sourceObjectId).sort()
}

describe('Microsoft calendar sync under the background processing cutoff', () => {
  const previousCutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  let upsert: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    ;(env as any).SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = CUTOFF
    fakes.graph.fetchedLinks = []
    fakes.graph.headers = []
    fakes.graph.events = []
    fakes.graph.responses.clear()
    fakes.calendarRows = []
    upsert = vi
      .spyOn(service, 'upsertCalendarEvent')
      .mockResolvedValue({ eventId: 'event-row-1' } as any)
    vi.spyOn(service, 'replaceCalendarAttendees').mockResolvedValue(undefined as any)
    vi.spyOn(service, 'enqueueMicrosoftCalendarSeries').mockResolvedValue(undefined)
    vi.spyOn(service, 'withMicrosoftCalendarSeriesLock').mockImplementation(async (_input: any, work: any) => work())
  })

  afterEach(() => {
    ;(env as any).SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = previousCutoff
    vi.restoreAllMocks()
  })

  it('ingests current, upcoming, recently changed and still-running recurring events created before the cutoff', async () => {
    fakes.graph.events = [
      event('today', {
        start: { dateTime: '2026-10-01T09:00:00.0000000', timeZone: 'UTC' },
        end: { dateTime: '2026-10-01T10:00:00.0000000', timeZone: 'UTC' },
      }),
      event('changed-after-cutoff', { lastModifiedDateTime: '2026-09-30T12:00:00Z' }),
      event('open-series', { recurrence: { range: { type: 'noEnd' } } }),
      event('created-after-cutoff', { createdDateTime: '2026-09-30T07:00:00Z' }),
      event('past', {}),
      event('ended-series', {
        recurrence: { range: { type: 'endDate', endDate: '2026-09-15' } },
      }),
    ]

    const response = await syncCalendar(accountWithCursor({}))

    expect(upsertedIds(upsert)).toEqual([
      'changed-after-cutoff',
      'created-after-cutoff',
      'open-series',
      'today',
    ])
    expect(response.calendar?.created).toBe(4)
    expect(response.calendar?.skipped).toBe(2)
  })

  it('re-baselines a delta link stored under the old cutoff rule once, then resumes normally', async () => {
    fakes.graph.events = [
      event('today', {
        end: { dateTime: '2026-10-01T10:00:00.0000000', timeZone: 'UTC' },
      }),
    ]

    await syncCalendar(accountWithCursor(augustCursor))

    const deltaFetches = fakes.graph.fetchedLinks.filter((link) => link !== '/me/calendars')
    expect(deltaFetches).toHaveLength(1)
    expect(deltaFetches[0]).not.toBe(OLD_DELTA_LINK)
    expect(deltaFetches[0]).toContain('/me/calendars/cal-1/calendarView/delta?startDateTime=')
    // The stored window is kept, only the stale link is dropped.
    expect(deltaFetches[0]).toContain(encodeURIComponent('2025-10-23T22:43:48.333Z'))
    expect(upsertedIds(upsert)).toEqual(['today'])

    const savedCursor = (mockUpdateDeltaCursor.mock.calls[0] as any[])[2]
    expect(savedCursor['cal-1'].deltaLink).toBe(FRESH_DELTA_LINK)
    expect(savedCursor['cal-1'].cutoff_policy).toBe(CALENDAR_PROCESSING_CUTOFF_POLICY)

    fakes.graph.fetchedLinks = []
    fakes.graph.headers = []
    await syncCalendar(accountWithCursor(savedCursor))
    expect(fakes.graph.fetchedLinks.filter((link) => link !== '/me/calendars')).toEqual([
      FRESH_DELTA_LINK,
    ])
  })

  it('keeps resuming the stored delta link when no cutoff is configured', async () => {
    ;(env as any).SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = undefined

    await syncCalendar(accountWithCursor(augustCursor))

    expect(fakes.graph.fetchedLinks.filter((link) => link !== '/me/calendars')).toEqual([
      OLD_DELTA_LINK,
    ])
  })
  it.each([
    [{ id: 'master', '@removed': { reason: 'deleted' } }, true],
    [{ id: 'master', type: 'seriesMaster', isCancelled: true }, true],
    [{ id: 'instance', type: 'occurrence', seriesMasterId: 'master', isCancelled: true }, false],
  ])('routes provider deletion through scoped tombstones before no-op upsert: %j', async (event, series) => {
    const tombstone = vi.spyOn(service, 'tombstoneMicrosoftCalendarEvent').mockResolvedValue(3)
    fakes.graph.events = [event]
    const response = await syncCalendar(accountWithCursor(augustCursor))
    expect(upsert).not.toHaveBeenCalled()
    expect(tombstone).toHaveBeenCalledWith({ tenantId: 'tenant-1', userId: 'user-1',
      sourceAccountId: 'account-1', calendarContainerId: 'container-1', sourceObjectId: event.id,
      series, syncItems: expect.objectContaining({ add: expect.any(Function) }), providerEvent: event })
    expect(response.calendar?.deleted).toBe(3)
  })

  it('queues changed series even when the event itself is an unchanged no-op', async () => {
    upsert.mockResolvedValue({ eventId: 'unchanged', type: 'unchanged' })
    fakes.graph.events = [event('occurrence', { type: 'occurrence', seriesMasterId: 'master',
      start: { dateTime: '2026-10-28T10:00:00Z', timeZone: 'UTC' } })]
    await syncCalendar(accountWithCursor(augustCursor))
    expect(service.enqueueMicrosoftCalendarSeries).toHaveBeenCalledWith(expect.objectContaining({
      seriesIds: new Set(['master']), scanStored: true,
      windowStart: augustCursor['cal-1'].window_start, windowEnd: augustCursor['cal-1'].window_end,
    }))
  })

  it('applies the complete provider snapshot and cancels only missing stored instances inside the canonical window', async () => {
    const start = '2026-10-01T00:00:00.000Z', end = '2026-11-01T00:00:00.000Z'
    const path = `/me/calendars/cal-1/events/master/instances?startDateTime=${encodeURIComponent(start)}&endDateTime=${encodeURIComponent(end)}`
    fakes.graph.responses.set('/me/calendars/cal-1/events/master', { id: 'master' })
    fakes.graph.responses.set(path, { value: [{ id: 'present', seriesMasterId: 'master' }] })
    fakes.calendarRows = [
      { source_object_id: 'present', start_time: new Date('2026-10-10T10:00:00Z') },
      { source_object_id: 'missing', start_time: new Date('2026-10-11T10:00:00Z') },
      { source_object_id: 'before', start_time: new Date('2026-09-01T10:00:00Z') },
      { source_object_id: 'after', start_time: new Date(end) },
    ]
    const apply = vi.spyOn(service, 'applyMicrosoftCalendarEvent').mockResolvedValue(undefined)
    const tombstone = vi.spyOn(service, 'tombstoneMicrosoftCalendarEvent').mockResolvedValue(1)
    expect(await service.reconcileMicrosoftCalendarSeriesUnlocked({ tenantId: 'tenant-1', userId: 'user-1', account: accountWithCursor(augustCursor), accessToken: 'token', calendarId: 'cal-1', containerId: 'container-1', seriesId: 'master', windowStart: start, windowEnd: end })).toBe(1)
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ event: { id: 'present', seriesMasterId: 'master' }, seriesLockHeld: true }))
    expect(tombstone).toHaveBeenCalledTimes(1)
    expect(tombstone).toHaveBeenCalledWith(expect.objectContaining({ sourceObjectId: 'missing', series: false }))
  })

  it('never writes events or tombstones when a later instances page fails', async () => {
    const start = '2026-10-01T00:00:00.000Z', end = '2026-11-01T00:00:00.000Z'
    fakes.graph.responses.set('/me/calendars/cal-1/events/master', { id: 'master' })
    fakes.graph.responses.set(`/me/calendars/cal-1/events/master/instances?startDateTime=${encodeURIComponent(start)}&endDateTime=${encodeURIComponent(end)}`, { value: [{ id: 'present', seriesMasterId: 'master' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendars/cal-1/events/master/instances?$skiptoken=failed-next' })
    fakes.graph.responses.set('https://graph.microsoft.com/v1.0/me/calendars/cal-1/events/master/instances?$skiptoken=failed-next', new Error('429 provider read failed'))
    const apply = vi.spyOn(service, 'applyMicrosoftCalendarEvent')
    const tombstone = vi.spyOn(service, 'tombstoneMicrosoftCalendarEvent')
    await expect(service.reconcileMicrosoftCalendarSeriesUnlocked({ tenantId: 'tenant-1', userId: 'user-1', account: accountWithCursor(augustCursor), accessToken: 'token', calendarId: 'cal-1', containerId: 'container-1', seriesId: 'master', windowStart: start, windowEnd: end })).rejects.toThrow('429')
    expect(apply).not.toHaveBeenCalled()
    expect(tombstone).not.toHaveBeenCalled()
  })

  it('queues a removed master without type even when the immediate tombstone fails', async () => {
    fakes.graph.events = [{ id: 'removed-master', '@removed': { reason: 'deleted' } }]
    vi.spyOn(service, 'tombstoneMicrosoftCalendarEvent').mockRejectedValue(new Error('transient audit failure'))
    const response = await syncCalendar(accountWithCursor(augustCursor))
    expect(response.calendar?.success).toBe(false)
    expect(service.enqueueMicrosoftCalendarSeries).toHaveBeenCalledWith(expect.objectContaining({ seriesIds: new Set(['removed-master']) }))
    expect(upsert).not.toHaveBeenCalled()
  })

  it('recognizes a cancelled master from stored member references when Graph omits type', async () => {
    vi.spyOn(fakes.db.selectFrom('calendar_event'), 'executeTakeFirst').mockResolvedValue({ id: 'stored-member' })
    const tombstone = vi.spyOn(service, 'tombstoneMicrosoftCalendarEvent').mockResolvedValue(2)
    fakes.graph.events = [{ id: 'partial-master', isCancelled: true }]
    await syncCalendar(accountWithCursor(augustCursor))
    expect(tombstone).toHaveBeenCalledWith(expect.objectContaining({ sourceObjectId: 'partial-master', series: true }))
    expect(upsert).not.toHaveBeenCalled()
  })

  it('uses the converted account preference for calendar enumeration and every delta page', async () => {
    const account = accountWithCursor({ ...augustCursor, _sara_microsoft_id_type: 'restImmutableEntryId' })
    await syncCalendar(account)
    expect(fakes.graph.headers.length).toBeGreaterThanOrEqual(2)
    for (const [, name, value] of fakes.graph.headers) expect([name, value]).toEqual(['Prefer', 'outlook.timezone="UTC", IdType="ImmutableId"'])
  })
  it('denies direct stale series reconciliation before provider access after account conversion', async () => {
    const account = accountWithCursor({ ...augustCursor, _sara_microsoft_id_type: 'restImmutableEntryId' })
    await expect(service.reconcileMicrosoftCalendarSeries({ tenantId: 'tenant-1', userId: 'user-1', account, accessToken: 'token',
      calendarId: 'cal-1', containerId: 'container-1', seriesId: 'old-master', windowStart: augustCursor['cal-1'].window_start, windowEnd: augustCursor['cal-1'].window_end })).rejects.toThrow('Stale')
    expect(fakes.graph.fetchedLinks).toEqual([])
  })

})
