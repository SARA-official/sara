import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

let mockDb: any
let mockStore: any
let mockAccount: any
let accountUpdates: Array<{ table: string; values: Record<string, unknown>; predicates: unknown[][]; applied: boolean }>
let lockAnswers: boolean[]
let lockQueries: Array<{ sql: string; parameters: unknown[] }>
const mockReleaseIntegrationLease = vi.fn()
const mockGetProfile = vi.fn()
const mockBuildRequestFromProfile = vi.fn()
const mockRunProviderSync = vi.fn()
const mockGetAccountAutoSyncProducts = vi.fn()
const mockGetValidAccessToken = vi.fn(async () => 'scoped-token')
const mockReconcileSeries = vi.fn(async () => 2)
const mockUpsertIntegrationIssue = vi.fn()

vi.mock('../../config/database', () => ({
  getDatabase: () => mockDb,
}))

vi.mock('../../heartbeat/config', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    createHeartbeatConfig: () => ({
      intervalSeconds: 60,
      retryScheduleSeconds: [0, 30, 120],
      maxAttempts: 5,
    }),
  }
})

vi.mock('../../heartbeat/pipelineRunStore', () => ({
  createPipelineRunStore: () => mockStore,
}))

vi.mock('../../heartbeat/lease', () => ({
  releaseIntegrationLease: (...args: any[]) => mockReleaseIntegrationLease(...args),
}))

vi.mock('../../services/IntegrationSyncProfileService', () => ({
  integrationSyncProfileService: {
    getProfile: (...args: any[]) => mockGetProfile(...args),
  },
}))

vi.mock('../../services/IntegrationSyncService', () => ({
  integrationSyncService: {
    buildRequestFromProfile: (...args: any[]) => mockBuildRequestFromProfile(...args),
    runProviderSync: (...args: any[]) => mockRunProviderSync(...args),
  },
}))

vi.mock('../../services/ExternalSyncService', () => ({ externalSyncService: { reconcileMicrosoftCalendarSeries: (...args: any[]) => mockReconcileSeries(...args) } }))

vi.mock('../../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    getValidAccessToken: (...args: any[]) => mockGetValidAccessToken(...args),
    getAccountAutoSyncProducts: (...args: any[]) => mockGetAccountAutoSyncProducts(...args),
  },
}))

vi.mock('../../services/NotificationService', () => ({
  notificationService: { upsertIntegrationIssue: (...args: any[]) => mockUpsertIntegrationIssue(...args) },
}))

vi.mock('../../services/EmailTriageService', () => ({
  emailTriageService: {
    getEffectiveSettings: vi.fn(async () => ({
      sender_suggestion_enabled: false,
      sender_suggestion_min_confidence: 0.8,
      sender_suggestion_blacklist_keywords: [],
      sender_suggestion_keywords: [],
      sender_suggestion_whitelist_keywords: [],
      sender_suggestion_match_fields: [],
      sender_suggestion_match_mode: 'any',
    })),
  },
}))

vi.mock('../../services/EmailSenderPolicyService', () => ({
  emailSenderPolicyService: {
    backfillSuggestionsFromInbox: vi.fn(),
  },
}))

import { executeConnectorFetch } from '../../heartbeat/executors/connectorFetchExecutor'
import { getConnectorFetchLane } from '../../heartbeat/lanes/connectorFetchLane'

describe('Connector executor', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockReleaseIntegrationLease.mockReset()
    mockUpsertIntegrationIssue.mockResolvedValue(undefined)
    accountUpdates = []

    mockAccount = {
      id: 'acc-1',
      tenant_id: 'tenant-1',
      provider: 'google',
      user_id: 'user-1',
      account_label: 'Main inbox',
      processing_attempts: 0,
      processing_lease_owner: 'worker-1',
    }

    const selectBuilder: any = {
      selectAll: vi.fn(() => selectBuilder),
      select: vi.fn(() => selectBuilder),
      innerJoin: vi.fn(() => selectBuilder),
      execute: vi.fn(async () => []),
      where: vi.fn(() => selectBuilder),
      executeTakeFirst: vi.fn(async () => mockAccount),
    }

    mockDb = {
      selectFrom: vi.fn(() => selectBuilder),
      updateTable: vi.fn((table: string) => {
        const record = { table, values: {} as Record<string, unknown>, predicates: [] as unknown[][], applied: false }
        accountUpdates.push(record)
        const update: any = {
          set: vi.fn((values: Record<string, unknown>) => { record.values = values; return update }),
          where: vi.fn((...predicate: unknown[]) => { record.predicates.push(predicate); return update }),
          returning: vi.fn(() => update),
          executeTakeFirst: vi.fn(async () => {
            record.applied = table === 'integration_account' && record.predicates.every(([key, operator, value]) =>
              operator === '=' && mockAccount[key as string] === value)
            if (!record.applied) return undefined
            Object.assign(mockAccount, record.values)
            return { id: mockAccount.id }
          }),
        }
        return update
      }),
    }
    lockAnswers = []
    lockQueries = []
    const executor: any = {
      transformQuery: (node: unknown) => node,
      compileQuery: (node: any) => ({
        sql: node.sqlFragments.join(' ? '),
        parameters: node.parameters.map((parameter: any) => parameter.value),
        query: node,
      }),
      executeQuery: async (query: any) => {
        lockQueries.push(query)
        return { rows: [{ acquired: query.sql.includes('pg_try_advisory_lock') ? (lockAnswers.shift() ?? true) : true }] }
      },
      withPlugins: () => executor,
    }
    mockDb.connection = () => ({ execute: (work: any) => work({ getExecutor: () => executor }) })

    mockStore = {
      claimConnector: vi.fn(async () => ({
        claimed: true,
        reason: 'new',
        run_id: 'run-1',
        attempt: 1,
      })),
      markSuccess: vi.fn(async () => true),
      markError: vi.fn(async () => true),
    }

    mockGetProfile.mockResolvedValue({
      periodic_sync_products: ['calendar'],
    })
    mockGetAccountAutoSyncProducts.mockReturnValue(['calendar'])
    mockBuildRequestFromProfile.mockReturnValue({
      account_scope: 'connected_account',
      products: ['calendar'],
      calendar_preferences: {},
      contacts_preferences: {},
      email_preferences: {},
    })
    mockRunProviderSync.mockResolvedValue({
      success: true,
      results: {
        calendar: { synced_count: 2 },
      },
    })
  })

  afterEach(() => vi.useRealTimers())

  function seriesJob(trigger = 'heartbeat'): any {
    return { data: { tenant_id: 'tenant-1', user_id: 'user-1', item_id: 'acc-1', worker_id: 'calendar-series',
      calendar_series_reconcile: { calendarId: 'provider-calendar', containerId: 'container', seriesId: 'master',
        windowStart: '2026-10-01T00:00:00Z', windowEnd: '2028-10-01T00:00:00Z', trigger } }, log: vi.fn() }
  }

  it('runs a series job with scoped credentials without touching account retry/lease bookkeeping', async () => {
    Object.assign(mockAccount, { provider: 'microsoft', enabled_products: { calendar: true }, heartbeat_sync_enabled: true })
    expect(await executeConnectorFetch(seriesJob())).toMatchObject({ success: true, messages_processed: 2 })
    expect(mockGetValidAccessToken).toHaveBeenCalledWith(mockAccount)
    expect(mockReconcileSeries).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1', userId: 'user-1', account: mockAccount, accessToken: 'scoped-token' }))
    expect(mockStore.claimConnector).not.toHaveBeenCalled()
    expect(mockReleaseIntegrationLease).not.toHaveBeenCalled()
  })

  it.each(['product', 'heartbeat', 'automatic-products'])('denies queued series egress after %s opt-out', async optOut => {
    Object.assign(mockAccount, { provider: 'microsoft', enabled_products: { calendar: optOut !== 'product' }, heartbeat_sync_enabled: optOut !== 'heartbeat' })
    if (optOut === 'automatic-products') mockGetAccountAutoSyncProducts.mockReturnValue(['email'])
    expect(await executeConnectorFetch(seriesJob())).toMatchObject({ success: true, messages_processed: 0 })
    expect(mockGetValidAccessToken).not.toHaveBeenCalled()
    expect(mockReconcileSeries).not.toHaveBeenCalled()
    expect(mockReleaseIntegrationLease).not.toHaveBeenCalled()
  })

  it('denies a series job when the scoped account lookup finds no active owner account', async () => {
    mockDb.selectFrom().executeTakeFirst.mockResolvedValue(undefined)
    await expect(executeConnectorFetch(seriesJob())).rejects.toThrow('no longer available')
    expect(mockDb.selectFrom().where).toHaveBeenCalledWith('tenant_id', '=', 'tenant-1')
    expect(mockDb.selectFrom().where).toHaveBeenCalledWith('user_id', '=', 'user-1')
    expect(mockDb.selectFrom().where).toHaveBeenCalledWith('id', '=', 'acc-1')
    expect(mockGetValidAccessToken).not.toHaveBeenCalled()
  })

  it('rejects a queued movable-ID job after account conversion before resolving credentials', async () => {
    Object.assign(mockAccount, { provider: 'microsoft', enabled_products: { calendar: true }, heartbeat_sync_enabled: true,
      delta_cursor: { calendar: { _sara_microsoft_id_type: 'restImmutableEntryId' } } })
    await expect(executeConnectorFetch(seriesJob())).rejects.toThrow('Stale Microsoft calendar series job identity format')
    expect(mockGetValidAccessToken).not.toHaveBeenCalled()
    expect(mockReconcileSeries).not.toHaveBeenCalled()
    expect(mockReleaseIntegrationLease).not.toHaveBeenCalled()
  })

  it('leaves a contending account job without a provider call, pipeline attempt or lease release', async () => {
    lockAnswers.push(true, false)
    let finish!: (value: unknown) => void
    mockRunProviderSync.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const job = () => ({ data: { tenant_id: 'tenant-1', item_id: 'acc-1', worker_id: 'worker-1' }, log: vi.fn() }) as any
    const first = executeConnectorFetch(job())
    await vi.waitFor(() => expect(mockRunProviderSync).toHaveBeenCalledTimes(1))
    const overlap = await executeConnectorFetch(job())
    expect(overlap).toMatchObject({ success: true, sync_status: 'partial', continuation_required: true, messages_processed: 0 })
    expect(mockStore.claimConnector).toHaveBeenCalledTimes(1)
    expect(mockRunProviderSync).toHaveBeenCalledTimes(1)
    expect(mockReleaseIntegrationLease).not.toHaveBeenCalled()
    expect(lockQueries.filter(q => q.sql.includes('pg_advisory_unlock'))).toHaveLength(0)
    expect(lockQueries.map(q => q.parameters)).toEqual([
      ['connector-fetch:tenant-1:acc-1'], ['connector-fetch:tenant-1:acc-1'],
    ])
    finish({ success: true, results: {} })
    await first
    expect(lockQueries.filter(q => q.sql.includes('pg_advisory_unlock'))).toHaveLength(1)
    expect(mockReleaseIntegrationLease).toHaveBeenCalledTimes(1)
  })

  it('releases only its tenant/account lock when the owned fetch fails', async () => {
    mockRunProviderSync.mockRejectedValueOnce(new Error('provider unavailable'))
    const result = await executeConnectorFetch({
      data: { tenant_id: 'tenant-1', item_id: 'acc-1', worker_id: 'worker-1' }, log: vi.fn(),
    } as any)
    expect(result.success).toBe(false)
    expect(lockQueries.map(q => q.parameters)).toEqual([
      ['connector-fetch:tenant-1:acc-1'], ['connector-fetch:tenant-1:acc-1'],
    ])
    expect(lockQueries[1].sql).toContain('pg_advisory_unlock')
    expect(mockStore.markError).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('anchors the next fetch to its start even after a 90s slice (partial=%s)', async (partial) => {
    vi.useFakeTimers()
    const started = new Date('2026-10-22T10:00:00Z')
    vi.setSystemTime(started)
    mockRunProviderSync.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(started.getTime() + 90_000))
      return { success: true, results: { calendar: { synced_count: 1 } } }
    })
    if (partial) {
      mockDb.selectFrom().execute.mockResolvedValue([{ id: 'partial-run', product: 'calendar' }])
      const update: any = {}
      for (const method of ['set', 'where', 'returning']) update[method] = () => update
      update.executeTakeFirstOrThrow = async () => ({ id: 'run-1' })
      mockDb.updateTable = () => update
    }
    const result = await executeConnectorFetch({
      data: { tenant_id: 'tenant-1', item_id: 'acc-1', worker_id: 'worker-1' }, log: vi.fn(),
    } as any)
    expect(result.success).toBe(true)
    expect(result.continuation_required).toBe(partial ? true : undefined)
    expect(mockReleaseIntegrationLease.mock.calls.at(-1)?.[5].next_sync_at).toEqual(
      new Date(started.getTime() + 60_000)
    )
  })

  it.each([
    [false, 3_500], [true, 3_500],
    [false, 6_771], [true, 6_771],
    [false, 59_000], [true, 59_000],
  ])('makes Microsoft due exactly on the next tick (partial=%s, dispatch delay=%s ms)', async (partial, delayMs) => {
    vi.useFakeTimers()
    const tick = new Date('2026-10-22T19:15:00Z')
    const executorStart = new Date(tick.getTime() + Number(delayMs))
    vi.setSystemTime(executorStart)
    mockAccount.provider = 'microsoft'
    mockRunProviderSync.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(executorStart.getTime() + 41_000))
      return { success: true, results: { calendar: { synced_count: 1 } } }
    })
    if (partial) {
      mockDb.selectFrom().execute.mockResolvedValue([{ id: 'partial-run', product: 'email' }])
      const update: any = {}
      for (const method of ['set', 'where', 'returning']) update[method] = () => update
      update.executeTakeFirstOrThrow = async () => ({ id: 'run-1' })
      mockDb.updateTable = () => update
    }
    await executeConnectorFetch({
      data: { tenant_id: 'tenant-1', item_id: 'acc-1', worker_id: 'worker-1' }, log: vi.fn(),
    } as any)
    const due = mockReleaseIntegrationLease.mock.calls.at(-1)?.[5].next_sync_at.getTime()
    // Both observed >5s dispatches and late dispatch must remain due at the next tick.
    expect(due).toBe(tick.getTime() + 60_000)
  })

  it('preserves a fresh pending pipeline claim as healthy resumable progress', async () => {
    const pipelineRow: Record<string, string> = {
      tenant_id: 'tenant-1', id: 'run-1', worker_id: 'worker-1', status: 'pending',
    }
    mockDb.selectFrom().execute.mockResolvedValue([{ id: 'partial-run', product: 'email' }])
    const predicates: Array<[string, string, unknown]> = []
    const update: any = {
      set: vi.fn(() => update),
      where: vi.fn((column: string, operator: string, value: unknown) => {
        predicates.push([column, operator, value])
        return update
      }),
      returning: vi.fn(() => update),
      executeTakeFirstOrThrow: vi.fn(async () => {
        if (predicates.some(([column, , value]) => pipelineRow[column] !== value)) {
          throw new Error('no result')
        }
        return { id: pipelineRow.id }
      }),
    }
    mockDb.updateTable = vi.fn(() => update)

    const result = await executeConnectorFetch({
      data: { tenant_id: 'tenant-1', account_id: 'acc-1', worker_id: 'worker-1' },
      log: vi.fn(),
    } as any)

    expect(result).toMatchObject({ success: true, sync_status: 'partial', continuation_required: true })
    expect(predicates).toEqual([
      ['tenant_id', '=', 'tenant-1'], ['id', '=', 'run-1'], ['worker_id', '=', 'worker-1'],
    ])
    expect(mockStore.markSuccess).toHaveBeenCalledWith('run-1', expect.any(Number))
    expect(mockStore.markError).not.toHaveBeenCalled()
    // Null preserves the account retry counter while the confirmed sync cursor continues.
    expect(mockReleaseIntegrationLease).toHaveBeenCalledWith(
      mockDb, 'tenant-1', 'acc-1', 'worker-1', null,
      expect.objectContaining({ next_sync_at: expect.any(Date) })
    )
  })

  it('processes connector fetch success path', async () => {
    const result = await executeConnectorFetch({
      data: {
        tenant_id: 'tenant-1',
        item_id: 'acc-1',
        worker_id: 'worker-1',
        claimed_at: '2026-05-04T01:41:00.123Z',
      },
      log: vi.fn(),
    } as any)

    expect(result.success).toBe(true)
    expect(result.messages_processed).toBe(2)
    expect(mockStore.claimConnector).toHaveBeenCalledTimes(1)
    expect(mockStore.claimConnector).toHaveBeenCalledWith(
      expect.objectContaining({
        step_version: 'v3_20260504014100123',
      })
    )
    expect(mockRunProviderSync).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'heartbeat',
        connectedAccountId: 'acc-1',
      })
    )
    expect(mockGetAccountAutoSyncProducts).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'acc-1' }),
      ['calendar']
    )
    expect(mockBuildRequestFromProfile).toHaveBeenCalledWith(
      expect.objectContaining({ periodic_sync_products: ['calendar'] }),
      expect.objectContaining({
        account_scope: 'connected_account',
        products: ['calendar'],
      })
    )
    expect(mockStore.markSuccess).toHaveBeenCalledTimes(1)
    expect(mockReleaseIntegrationLease).toHaveBeenCalledTimes(1)
  })

  function calendarFailureJob(): any {
    return { data: { tenant_id: 'tenant-1', account_id: 'acc-1', worker_id: 'worker-1' }, log: vi.fn() }
  }

  function failCalendar(siblings: Record<string, unknown> = {}, message = 'Invalid sync token') {
    mockRunProviderSync.mockResolvedValue({ success: false, errors: [message], results: {
      calendar: { success: false, synced_count: 0, errors: [message] }, ...siblings,
    } })
  }

  it('keeps healthy email and contacts running through six calendar failures without spending shared retries', async () => {
    mockGetAccountAutoSyncProducts.mockReturnValue(['email', 'contacts', 'calendar'])
    mockAccount.processing_attempts = 2
    mockAccount.heartbeat_sync_enabled = true
    failCalendar({ email: { success: true, synced_count: 3 }, contacts: { success: true, synced_count: 2 } })
    // Model only the existing lease result contract: false consumes an attempt, true clears it,
    // and neutral leaves it untouched. The executor must choose neutral on every partial failure.
    mockReleaseIntegrationLease.mockImplementation(async (_db, _tenant, _account, _worker, success) => {
      if (success === false) mockAccount.processing_attempts++
      if (success === true) mockAccount.processing_attempts = 0
    })
    for (let tick = 0; tick < 6; tick++) {
      const result = await executeConnectorFetch(calendarFailureJob())
      expect(result).toMatchObject({ success: false, sync_status: 'partial', continuation_required: true, messages_processed: 5 })
      expect(mockAccount.processing_attempts).toBe(2)
      expect(mockAccount.heartbeat_sync_enabled).toBe(true)
      expect(mockAccount.last_heartbeat_error).toMatchObject({ code: 'GOOGLE_CALENDAR_SYNC_FAILED' })
    }
    expect(mockRunProviderSync).toHaveBeenCalledTimes(6)
    expect(mockBuildRequestFromProfile).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ products: ['email', 'contacts', 'calendar'] }))
    expect(mockReleaseIntegrationLease).toHaveBeenCalledTimes(6)
    for (const call of mockReleaseIntegrationLease.mock.calls) {
      expect(call.slice(1, 5)).toEqual(['tenant-1', 'acc-1', 'worker-1', null])
      expect(call[5]).toEqual({ next_sync_at: expect.any(Date) })
    }
    expect(mockStore.markSuccess).not.toHaveBeenCalled()
    expect(mockStore.markError).toHaveBeenCalledTimes(6)
    expect(mockUpsertIntegrationIssue).toHaveBeenCalledTimes(6)
    expect(accountUpdates).toHaveLength(6)
    for (const update of accountUpdates) {
      expect(update.applied).toBe(true)
      expect(Object.keys(update.values).sort()).toEqual(['last_heartbeat_error', 'updated_at'])
      expect(update.predicates).toEqual([
        ['tenant_id', '=', 'tenant-1'], ['id', '=', 'acc-1'], ['user_id', '=', 'user-1'],
        ['provider', '=', 'google'], ['processing_lease_owner', '=', 'worker-1'],
      ])
    }
    expect(mockUpsertIntegrationIssue).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant-1', accountId: 'acc-1', error: expect.objectContaining({ code: 'GOOGLE_CALENDAR_SYNC_FAILED' }),
    }))
  })

  it('keeps a calendar-only noncredential failure visible on neutral cadence', async () => {
    failCalendar()
    expect(await executeConnectorFetch(calendarFailureJob())).toMatchObject({ success: false, sync_status: 'partial' })
    expect(mockReleaseIntegrationLease).toHaveBeenCalledWith(mockDb, 'tenant-1', 'acc-1', 'worker-1', null,
      { next_sync_at: expect.any(Date) })
    expect(mockUpsertIntegrationIssue).toHaveBeenCalledTimes(1)
  })

  it('sends a calendar-only invalid_grant through normal retry and credential-alert handling', async () => {
    failCalendar({}, 'invalid_grant: refresh token expired')
    expect(await executeConnectorFetch(calendarFailureJob())).toMatchObject({ success: false })
    expect(mockReleaseIntegrationLease).toHaveBeenCalledWith(mockDb, 'tenant-1', 'acc-1', 'worker-1', false,
      expect.objectContaining({ error: expect.objectContaining({ code: 'SYNC_ERROR', message: expect.stringContaining('invalid_grant') }) }))
    expect(mockStore.markError).toHaveBeenCalledWith('run-1', expect.objectContaining({ code: 'SYNC_ERROR' }), expect.anything())
    expect(accountUpdates).toHaveLength(0)
    expect(mockUpsertIntegrationIssue).not.toHaveBeenCalled()
  })

  it('retains normal account failure handling when a sibling product also fails', async () => {
    failCalendar({ email: { success: false, errors: ['mail failed'] }, contacts: { success: true } })
    expect(await executeConnectorFetch(calendarFailureJob())).toMatchObject({ success: false })
    expect(mockReleaseIntegrationLease).toHaveBeenCalledWith(mockDb, 'tenant-1', 'acc-1', 'worker-1', false,
      expect.objectContaining({ error: expect.objectContaining({ code: 'SYNC_ERROR' }) }))
    expect(accountUpdates).toHaveLength(0)
    expect(mockUpsertIntegrationIssue).not.toHaveBeenCalled()
  })

  it('leaves account state and alerts untouched when its account lease owner has changed', async () => {
    mockAccount.processing_lease_owner = 'other-worker'
    const before = { ...mockAccount }
    failCalendar({ email: { success: true } })
    expect(await executeConnectorFetch(calendarFailureJob())).toMatchObject({ success: false, sync_status: 'partial' })
    expect(accountUpdates).toHaveLength(1)
    expect(accountUpdates[0].applied).toBe(false)
    expect(mockAccount).toEqual(before)
    expect(mockReleaseIntegrationLease).not.toHaveBeenCalled()
    expect(mockUpsertIntegrationIssue).not.toHaveBeenCalled()
    expect(mockStore.markError).toHaveBeenCalledWith('run-1', expect.objectContaining({ code: 'GOOGLE_CALENDAR_SYNC_FAILED' }))
  })

  it('uses the persisted account failure count for retry backoff across fresh pipeline steps', async () => {
    mockAccount.processing_attempts = 2
    mockRunProviderSync.mockResolvedValue({
      success: false,
      errors: ['invalid_grant'],
      results: {},
    })

    const result = await executeConnectorFetch({
      data: {
        tenant_id: 'tenant-1',
        account_id: 'acc-1',
        worker_id: 'worker-1',
        claimed_at: '2026-05-04T01:41:00.123Z',
      },
      log: vi.fn(),
    } as any)

    expect(result.success).toBe(false)
    expect(mockStore.markError).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        json: expect.objectContaining({ attempt: 3 }),
      }),
      expect.objectContaining({ next_retry_at: expect.any(Date) })
    )
  })

  it.each([
    { mailSuccess: false, imported: 0, outage: true },
    { mailSuccess: true, imported: 0, outage: false },
    { mailSuccess: false, imported: 3, outage: false },
  ])('marks only a failed mailbox without import progress as an outage: $mailSuccess / $imported', async ({ mailSuccess, imported, outage }) => {
    mockGetAccountAutoSyncProducts.mockReturnValue(['email', 'contacts'])
    mockRunProviderSync.mockResolvedValue({ success: false, errors: ['TEST provider unavailable'],
      results: { email: { success: mailSuccess, synced_count: imported }, contacts: { success: false } } })
    await executeConnectorFetch({ data: { tenant_id: 'tenant-1', account_id: 'acc-1', worker_id: 'worker-1' }, log: vi.fn() } as any)
    expect(mockReleaseIntegrationLease).toHaveBeenCalledWith(mockDb, 'tenant-1', 'acc-1', 'worker-1', false,
      expect.objectContaining({ error: expect.objectContaining({ mail_sync_failed: outage }) }))
  })

  it.each([5, 6, 100])('keeps fetching after %s failures with hourly backoff instead of disabling sync', async failures => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'))
    mockAccount.processing_attempts = failures
    mockAccount.last_heartbeat_error = {
      code: 'SYNC_ERROR',
      message: 'google calendar sync failed: invalid_grant; token expired or revoked',
    }

    mockRunProviderSync.mockResolvedValue({ success: false, errors: ['invalid_grant'], results: {} })
    expect(await executeConnectorFetch({
        data: {
          tenant_id: 'tenant-1',
          account_id: 'acc-1',
          worker_id: 'worker-1',
          claimed_at: '2026-05-04T01:41:00.123Z',
        },
        log: vi.fn(),
      } as any)).toMatchObject({ success: false, error: 'invalid_grant' })

    expect(mockRunProviderSync).toHaveBeenCalledOnce()
    expect(mockStore.markError).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        code: 'SYNC_ERROR',
        message: 'invalid_grant',
        json: expect.objectContaining({ attempt: failures + 1 }),
      }),
      { next_retry_at: new Date('2026-11-05T13:00:00Z') }
    )
    expect(mockReleaseIntegrationLease).toHaveBeenCalledWith(
      mockDb, 'tenant-1', 'acc-1', 'worker-1', false,
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'SYNC_ERROR', message: 'invalid_grant',
        }),
        next_sync_at: new Date('2026-11-05T13:00:00Z'),
        next_retry_at: new Date('2026-11-05T13:00:00Z'),
      })
    )
  })

  it('recovers through the successful lease release after exhausting fast retries', async () => {
    mockAccount.processing_attempts = 100
    const result = await executeConnectorFetch({ data: {
      tenant_id: 'tenant-1', account_id: 'acc-1', worker_id: 'worker-1',
    }, log: vi.fn() } as any)
    expect(result).toMatchObject({ success: true, messages_processed: 2 })
    expect(mockRunProviderSync).toHaveBeenCalledOnce()
    expect(mockReleaseIntegrationLease).toHaveBeenCalledWith(mockDb, 'tenant-1', 'acc-1', 'worker-1', true,
      expect.objectContaining({ next_sync_at: expect.any(Date) }))
    expect(mockStore.markError).not.toHaveBeenCalled()
  })

  it('uses per-dispatch connector job ids so completed account jobs do not block future syncs', async () => {
    const lane = getConnectorFetchLane()
    const queue = {
      add: vi.fn(async (_name: string, _data: unknown, _options: { jobId: string }) => ({
        id: 'job',
      })),
    }
    const item = {
      tenant_id: 'tenant-1',
      id: 'acc-1',
      account_id: 'acc-1',
      provider: 'microsoft',
      lane: 'connector.fetch',
    }

    await lane.dispatch(
      [item] as any,
      {
        queue,
        worker_id: 'worker-1',
        lease_duration_seconds: 120,
      } as any
    )
    await new Promise((resolve) => setTimeout(resolve, 2))
    await lane.dispatch(
      [item] as any,
      {
        queue,
        worker_id: 'worker-1',
        lease_duration_seconds: 120,
      } as any
    )

    const firstJobId = queue.add.mock.calls[0]?.[2].jobId
    const secondJobId = queue.add.mock.calls[1]?.[2].jobId
    expect(firstJobId).toContain('connector.fetch-acc-1-')
    expect(secondJobId).toContain('connector.fetch-acc-1-')
    expect(firstJobId).not.toEqual(secondJobId)
  })
})
