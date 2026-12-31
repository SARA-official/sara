/**
 * Microsoft calendar delta sync must always terminate.
 *
 * `calendarView/delta` expands recurring series into occurrences, so a single attempt can page
 * far past the 120 s heartbeat connector lease. Before the budget guard such an attempt never
 * returned: its `sync_run` row stayed open with a NULL status forever, the delta cursor (written
 * only after the very last page) never advanced, and the products queued behind calendar - mail
 * above all - were never reached.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const fakes = vi.hoisted(() => {
  const containerBuilder: any = {
    values: () => containerBuilder,
    onConflict: () => containerBuilder,
    returning: () => containerBuilder,
    executeTakeFirstOrThrow: async () => ({ id: 'container-1' }),
  }

  const db = {
    insertInto: (table: string) => {
      if (table === 'external_container') return containerBuilder
      throw new Error(`Unexpected insertInto(${table}) in Microsoft calendar budget test`)
    },
    selectFrom: (table: string) => {
      throw new Error(`Unexpected selectFrom(${table}) in Microsoft calendar budget test`)
    },
  }

  const graph = {
    pageMs: 40_000,
    fetchedLinks: [] as string[],
    api(link: string) {
      const chain: any = {
        select: () => chain,
        top: () => chain,
        header: () => chain,
        get: async () => {
          graph.fetchedLinks.push(link)
          if (link === '/me/calendars') {
            return { value: [{ id: 'cal-1', name: 'Calendar', isDefaultCalendar: true }] }
          }
          // Every delta page costs wall-clock time and always announces another page.
          vi.setSystemTime(new Date(Date.now() + graph.pageMs))
          return {
            value: [],
            '@odata.nextLink': `https://graph.microsoft.com/v1.0/delta-page-${graph.fetchedLinks.length}`,
          }
        },
      }
      return chain
    },
  }

  return { db, graph }
})

const mockStartSyncRun = vi.fn(async () => 'run-1')
const mockCompleteSyncRun = vi.fn(async () => undefined)
const mockUpdateDeltaCursor = vi.fn(async () => undefined)
const mockLogSyncItem = vi.fn(async () => undefined)

vi.mock('../../config/database', () => ({
  getDatabase: () => fakes.db,
}))

vi.mock('@microsoft/microsoft-graph-client', async importOriginal => ({
  ...(await importOriginal<any>()),
  Client: {
    initWithMiddleware: () => fakes.graph,
  },
}))

vi.mock('../../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    startSyncRun: (...args: any[]) => mockStartSyncRun(...(args as [])),
    completeSyncRun: (...args: any[]) => mockCompleteSyncRun(...(args as [])),
    updateDeltaCursor: (...args: any[]) => mockUpdateDeltaCursor(...(args as [])),
    createSyncItemBatch: (runId: string) => ({
      add: (...args: unknown[]) => mockLogSyncItem(...([runId, ...args] as [])),
      flush: async () => {},
    }),
  },
}))

import { externalSyncService } from '../../services/ExternalSyncService'

const account: any = {
  id: 'account-1',
  tenant_id: 'tenant-1',
  user_id: 'user-1',
  provider: 'microsoft',
  account_label: 'fabian@example.com',
  account_email: 'fabian@example.com',
  delta_cursor: {},
}

describe('Microsoft calendar delta sync budget', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStartSyncRun.mockResolvedValue('run-1')
    fakes.graph.fetchedLinks = []
    fakes.graph.pageMs = 40_000
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-12T10:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stops an endless delta stream at the budget and finishes the run as resumable partial', async () => {
    const response = await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      account,
      'access-token',
      'calendar',
      { rangeMode: 'months', monthsBack: 6, syncContext: { trigger: 'heartbeat' } }
    )

    // The attempt terminates instead of paging forever.
    expect(fakes.graph.fetchedLinks.length).toBeGreaterThan(1)
    expect(fakes.graph.fetchedLinks.length).toBeLessThan(10)

    expect(mockCompleteSyncRun).toHaveBeenCalledTimes(1)
    const [runId, status, counters] = mockCompleteSyncRun.mock.calls[0] as unknown as [
      string,
      string,
      Record<string, any>,
    ]
    expect(runId).toBe('run-1')
    expect(status).toBe('partial')
    expect(counters.phase).toBe('budget_exhausted')
    expect(counters.resumable).toBe(true)

    // A budget stop is normal progress, not a provider failure, so the heartbeat must not
    // push the account into retry/backoff.
    expect(response.success).toBe(true)
    expect(response.calendar?.errors).toEqual([])
  })

  it('persists the pending page link so the next attempt resumes instead of restarting', async () => {
    await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      account,
      'access-token',
      'calendar',
      { rangeMode: 'months', monthsBack: 6, syncContext: { trigger: 'heartbeat' } }
    )

    expect(mockUpdateDeltaCursor).toHaveBeenCalledTimes(1)
    const [cursorAccount, product, cursor] = mockUpdateDeltaCursor.mock.calls[0] as unknown as [
      { id: string; tenant_id: string },
      string,
      Record<string, any>,
    ]
    expect(cursorAccount).toMatchObject({ id: 'account-1', tenant_id: 'tenant-1' })
    expect(product).toBe('calendar')

    const lastFetched = fakes.graph.fetchedLinks[fakes.graph.fetchedLinks.length - 1]
    expect(cursor['cal-1'].deltaLink).toMatch(/delta-page-/)
    expect(cursor['cal-1'].deltaLink).not.toEqual(lastFetched)
  })

  /**
   * The budget stop above and this case are the two halves of the same rule. A truncated
   * attempt is `partial` even with zero progress, because the range was never fully attempted.
   * A run that *did* attempt its whole range, recorded errors and moved nothing is an `error`
   * — the honesty rule introduced for google mail in #133, which this lane now shares.
   */
  it('finalizes a run that attempted its whole range and moved nothing as error', async () => {
    fakes.graph.pageMs = 0
    const realApi = fakes.graph.api
    fakes.graph.api = (link: string) => {
      const chain: any = {
        select: () => chain,
        top: () => chain,
        header: () => chain,
        get: async () => {
          fakes.graph.fetchedLinks.push(link)
          if (link === '/me/calendars') {
            return { value: [{ id: 'cal-1', name: 'Calendar' }] }
          }
          // Every event upsert reaches the database fake and fails there, so the attempt
          // covers its whole range, records an error per event, and moves nothing.
          return {
            value: [
              { id: 'evt-1', subject: 'One', start: {}, end: {} },
              { id: 'evt-2', subject: 'Two', start: {}, end: {} },
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/final-delta',
          }
        },
      }
      return chain
    }

    try {
      const response = await externalSyncService.syncMicrosoft(
        'tenant-1',
        'user-1',
        account,
        'access-token',
        'calendar',
        { rangeMode: 'months', monthsBack: 6, syncContext: { trigger: 'heartbeat' } }
      )

      expect(response.calendar?.errors).toHaveLength(2)

      const [, status, counters] = mockCompleteSyncRun.mock.calls[0] as unknown as [
        string,
        string,
        Record<string, any>,
      ]
      // Before the status-helper sweep this reported `partial`, which made a lane that
      // imported nothing at all indistinguishable from one that imported most of its range.
      expect(status).toBe('error')
      expect(counters.phase).toBe('completed')
      expect(counters.upserted).toBe(0)
      expect(counters.errors).toBe(2)
    } finally {
      fakes.graph.api = realApi
    }
  })

  it('completes normally when the provider finishes inside the budget', async () => {
    fakes.graph.pageMs = 0
    const realApi = fakes.graph.api
    fakes.graph.api = (link: string) => {
      const chain: any = {
        select: () => chain,
        top: () => chain,
        header: () => chain,
        get: async () => {
          fakes.graph.fetchedLinks.push(link)
          if (link === '/me/calendars') {
            return { value: [{ id: 'cal-1', name: 'Calendar' }] }
          }
          return { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/final-delta' }
        },
      }
      return chain
    }

    try {
      const response = await externalSyncService.syncMicrosoft(
        'tenant-1',
        'user-1',
        account,
        'access-token',
        'calendar',
        { rangeMode: 'months', monthsBack: 6, syncContext: { trigger: 'heartbeat' } }
      )

      expect(response.success).toBe(true)
      const [, status, counters] = mockCompleteSyncRun.mock.calls[0] as unknown as [
        string,
        string,
        Record<string, any>,
      ]
      expect(status).toBe('success')
      expect(counters.phase).toBe('completed')
      expect(counters.calendars_completed).toBe(1)

      const [, , cursor] = mockUpdateDeltaCursor.mock.calls[0] as unknown as [
        string,
        string,
        Record<string, any>,
      ]
      expect(cursor['cal-1'].deltaLink).toBe('https://graph.microsoft.com/v1.0/final-delta')
    } finally {
      fakes.graph.api = realApi
    }
  })
})
