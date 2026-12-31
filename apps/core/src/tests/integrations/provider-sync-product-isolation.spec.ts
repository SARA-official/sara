/**
 * A failing product must not cancel the remaining products of the same account.
 *
 * `runProviderSync` walks the requested products sequentially. Calendar is requested before
 * email, so a calendar sync that threw meant the mail sync of that account was never attempted:
 * the account produced calendar sync runs every minute and not a single mail run.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSyncMicrosoft = vi.fn()
const mockSyncGoogle = vi.fn()
const mockGetActiveAccounts = vi.fn()
const mockGetValidAccessToken = vi.fn()
const parentQuery = vi.hoisted(() => ({ row: undefined as any, compiled: undefined as any }))
vi.mock('../../config/database', async () => {
  const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } =
    await import('kysely')
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: any) => {
        parentQuery.compiled = query
        return { rows: parentQuery.row ? [parentQuery.row] : [] }
      },
      streamQuery: async function* () {},
    }) as any
  return {
    getDatabase: () =>
      new Kysely({
        dialect: {
          createAdapter: () => new PostgresAdapter(),
          createDriver: () => driver,
          createIntrospector: (db: any) => new PostgresIntrospector(db),
          createQueryCompiler: () => new PostgresQueryCompiler(),
        },
      }),
  }
})

vi.mock('../../services/ExternalSyncService', () => ({
  externalSyncService: {
    syncMicrosoft: (...args: any[]) => mockSyncMicrosoft(...(args as [])),
    syncGoogle: (...args: any[]) => mockSyncGoogle(...(args as [])),
  },
}))

vi.mock('../../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    getActiveAccounts: (...args: any[]) => mockGetActiveAccounts(...(args as [])),
    getSyncAccounts: (...args: any[]) => mockGetActiveAccounts(...(args as [])),
    getValidAccessToken: (...args: any[]) => mockGetValidAccessToken(...(args as [])),
  },
}))

import { integrationSyncService } from '../../services/IntegrationSyncService'

const request: any = {
  account_scope: 'connected_account',
  products: ['calendar', 'email'],
  calendar_preferences: { range_mode: 'months', months_back: 6 },
  contacts_preferences: { limit_mode: 'number', limit: 500 },
  email_preferences: { range_mode: 'months', months_back: 6, max_results: 20000 },
}

function productResult(overrides: Record<string, any> = {}) {
  return {
    success: true,
    synced_count: 3,
    created: 3,
    updated: 0,
    deleted: 0,
    skipped: 0,
    errors: [],
    ...overrides,
  }
}

describe('runProviderSync product isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetActiveAccounts.mockResolvedValue([
      {
        id: 'account-1',
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        provider: 'microsoft',
        account_label: 'fabian@example.com',
        account_email: 'fabian@example.com',
      },
    ])
    mockGetValidAccessToken.mockResolvedValue('access-token')
  })

  it('still syncs mail when the calendar product throws', async () => {
    mockSyncMicrosoft.mockImplementation(async (...args: any[]) => {
      const product = args[4]
      if (product === 'calendar') {
        throw new Error('Graph calendar delta failed')
      }
      return { success: true, errors: [], email: productResult() }
    })

    const result = await integrationSyncService.runProviderSync({
      tenantId: 'tenant-1',
      userId: 'user-1',
      provider: 'microsoft',
      request,
      trigger: 'heartbeat',
      connectedAccountId: 'account-1',
    })

    const syncedProducts = mockSyncMicrosoft.mock.calls.map((call: any[]) => call[4])
    expect(syncedProducts).toEqual(['calendar', 'email'])

    expect(result.results.email?.synced_count).toBe(3)
    expect(result.results.calendar?.success).toBe(false)
    expect(result.results.calendar?.errors).toEqual([
      'microsoft calendar sync failed: Graph calendar delta failed',
    ])
    expect(result.success).toBe(false)
    expect(result.errors).toContain('microsoft calendar sync failed: Graph calendar delta failed')
  })

  it('reports every product when all of them succeed', async () => {
    mockSyncMicrosoft.mockImplementation(async (...args: any[]) => {
      const product = args[4]
      return product === 'calendar'
        ? { success: true, errors: [], calendar: productResult({ synced_count: 2 }) }
        : { success: true, errors: [], email: productResult({ synced_count: 5 }) }
    })

    const result = await integrationSyncService.runProviderSync({
      tenantId: 'tenant-1',
      userId: 'user-1',
      provider: 'microsoft',
      request,
      trigger: 'heartbeat',
      connectedAccountId: 'account-1',
    })

    expect(result.success).toBe(true)
    expect(result.results.calendar?.synced_count).toBe(2)
    expect(result.results.email?.synced_count).toBe(5)
    expect(result.errors).toBeUndefined()
  })
})

describe('exact Microsoft message sync authority', () => {
  const messageId = '00000000-0000-4000-8000-000000000011'
  const messageRef = `email_message:${messageId}`
  const exactRequest: any = {
    ...request,
    products: ['email'],
    account_scope: 'selected',
    selected_account_id: 'account-1',
    message_ref: messageRef,
  }
  const run = (overrides: any = {}, requestOverrides: any = {}) =>
    integrationSyncService.runProviderSync({
      tenantId: 'tenant-1',
      userId: 'user-1',
      provider: 'microsoft',
      trigger: 'manual',
      ...overrides,
      request: { ...exactRequest, ...requestOverrides },
    })
  beforeEach(() => {
    vi.clearAllMocks()
    parentQuery.row = { id: messageId, source_object_id: 'synthetic-provider-message' }
    parentQuery.compiled = undefined
    mockGetActiveAccounts.mockResolvedValue([
      {
        id: 'account-1',
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        provider: 'microsoft',
        status: 'active',
      },
    ])
    mockGetValidAccessToken.mockResolvedValue('synthetic-token')
    mockSyncMicrosoft.mockResolvedValue({ success: true, errors: [], email: productResult() })
  })
  it('resolves current parent authority before token access and preserves the request/profile', async () => {
    const before = JSON.stringify(exactRequest)
    const result = await run()
    expect(parentQuery.compiled.sql).toContain('"em"."tenant_id" =')
    expect(parentQuery.compiled.sql).toContain('"em"."user_id" =')
    expect(parentQuery.compiled.sql).toContain('"em"."source_account_id" =')
    expect(parentQuery.compiled.sql).toContain('"em"."source_provider" =')
    expect(parentQuery.compiled.sql).toContain('"em"."sync_state" =')
    expect(parentQuery.compiled.sql).toContain('"em"."deleted_at" is null')
    expect(parentQuery.compiled.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
    expect(parentQuery.compiled.parameters).toEqual([
      messageId,
      'tenant-1',
      'user-1',
      'account-1',
      'microsoft',
      'active',
    ])
    expect(mockSyncMicrosoft.mock.calls[0][5].exactMessage).toEqual({
      messageId,
      sourceObjectId: 'synthetic-provider-message',
    })
    expect(result.scope).toEqual({
      kind: 'exact_message',
      message_ref: messageRef,
      account_wide_complete: false,
    })
    expect(result.status).toBe('exact_message_completed')
    expect(JSON.stringify(exactRequest)).toBe(before)
  })
  it.each([
    { message_ref: 'forged-provider-id' },
    { account_scope: 'all' },
    { selected_account_id: 'other-account' },
    { products: ['calendar', 'email'] },
    { dry_run: true },
  ])('rejects invalid exact selection before token/provider use: %j', async (patch) => {
    await expect(run({}, patch)).rejects.toThrow()
    expect(mockGetValidAccessToken).not.toHaveBeenCalled()
    expect(mockSyncMicrosoft).not.toHaveBeenCalled()
  })
  it.each([{ provider: 'google' }, { trigger: 'heartbeat' }])(
    'rejects non-Microsoft/manual callers: %j',
    async (patch) => {
      await expect(run(patch)).rejects.toThrow()
      expect(mockGetValidAccessToken).not.toHaveBeenCalled()
    }
  )
  it('denies absent, inaccessible, deleted or no-AI parent before token/provider use', async () => {
    parentQuery.row = undefined
    await expect(run()).rejects.toThrow('unavailable or not authorized')
    expect(mockGetValidAccessToken).not.toHaveBeenCalled()
    expect(mockSyncMicrosoft).not.toHaveBeenCalled()
  })
  it.each([{ tenant_id: 'other-tenant' }, { user_id: 'other-owner' }])(
    'denies cross-tenant and shared-read account ownership before token use: %j',
    async (patch) => {
      mockGetActiveAccounts.mockResolvedValue([
        {
          id: 'account-1',
          tenant_id: 'tenant-1',
          user_id: 'user-1',
          provider: 'microsoft',
          ...patch,
        },
      ])
      await expect(run()).rejects.toThrow('unavailable or not authorized')
      expect(mockGetValidAccessToken).not.toHaveBeenCalled()
    }
  )
  it('returns explicit incomplete scope when canonical acquisition fails', async () => {
    mockSyncMicrosoft.mockResolvedValue({
      success: false,
      errors: ['unavailable'],
      email: productResult({ success: false, errors: ['unavailable'] }),
    })
    expect(await run()).toMatchObject({
      success: false,
      status: 'exact_message_incomplete',
      scope: { account_wide_complete: false },
    })
  })
})
