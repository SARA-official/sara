/**
 * Access token freshness is per product, not per account.
 *
 * `runProviderSync` used to take one access token before the product loop and hand the same string
 * to every product. Provider tokens live about an hour, so after an internal task made calendar run to
 * completion a long calendar phase consumed most of the lifetime and the mail product that followed
 * died with `Lifetime validation failed, the token is expired.`
 *
 * These tests pin the two halves of the fix: every product asks for a token that is still valid for
 * the whole product run, and an auth failure that still slips through mid-product buys exactly one
 * refresh and one retry before it is recorded as an honest product failure.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSyncMicrosoft = vi.fn()
const mockSyncGoogle = vi.fn()
const mockGetActiveAccounts = vi.fn()
const mockGetValidAccessToken = vi.fn()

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

function runSync(provider: 'microsoft' | 'google' = 'microsoft') {
  return integrationSyncService.runProviderSync({
    tenantId: 'tenant-1',
    userId: 'user-1',
    provider,
    request,
    trigger: 'heartbeat',
    connectedAccountId: 'account-1',
  })
}

/** Tokens handed to `syncMicrosoft`, in call order. */
function tokensUsed() {
  return mockSyncMicrosoft.mock.calls.map((call: any[]) => call[3])
}

/** Products passed to `syncMicrosoft`, in call order. */
function productsSynced() {
  return mockSyncMicrosoft.mock.calls.map((call: any[]) => call[4])
}

function forcedRefreshCalls() {
  return mockGetValidAccessToken.mock.calls.filter((call: any[]) => call[1]?.forceRefresh === true)
    .length
}

describe('runProviderSync per-product token freshness', () => {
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

  it('asks for a token per product instead of once per account', async () => {
    mockSyncMicrosoft.mockImplementation(async (...args: any[]) =>
      args[4] === 'calendar'
        ? { success: true, errors: [], calendar: productResult() }
        : { success: true, errors: [], email: productResult() }
    )

    await runSync()

    expect(productsSynced()).toEqual(['calendar', 'email'])
    expect(mockGetValidAccessToken).toHaveBeenCalledTimes(2)
    for (const call of mockGetValidAccessToken.mock.calls) {
      expect(call[0]).toMatchObject({ id: 'account-1' })
      expect(call[1]?.expiryMarginMs).toBeGreaterThan(60_000)
    }
  })

  it('gives the second product the token refreshed after the first product ran long', async () => {
    // The account service decides refresh-vs-reuse from the requested expiry margin; a long
    // calendar phase means the mail product is served a newer token than calendar was.
    mockGetValidAccessToken
      .mockResolvedValueOnce('token-before-calendar')
      .mockResolvedValueOnce('token-after-calendar')

    mockSyncMicrosoft.mockImplementation(async (...args: any[]) =>
      args[4] === 'calendar'
        ? { success: true, errors: [], calendar: productResult() }
        : { success: true, errors: [], email: productResult() }
    )

    const result = await runSync()

    expect(tokensUsed()).toEqual(['token-before-calendar', 'token-after-calendar'])
    expect(result.success).toBe(true)
  })

  it('does not force a refresh when every product succeeds on a comfortably valid token', async () => {
    mockSyncMicrosoft.mockImplementation(async (...args: any[]) =>
      args[4] === 'calendar'
        ? { success: true, errors: [], calendar: productResult() }
        : { success: true, errors: [], email: productResult() }
    )

    await runSync()

    expect(forcedRefreshCalls()).toBe(0)
    expect(productsSynced()).toEqual(['calendar', 'email'])
  })

  it('retries a product exactly once after a mid-run expired-token result', async () => {
    mockGetValidAccessToken.mockImplementation(async (_account: any, options: any) =>
      options?.forceRefresh === true ? 'refreshed-token' : 'stale-token'
    )

    let mailAttempts = 0
    mockSyncMicrosoft.mockImplementation(async (...args: any[]) => {
      if (args[4] === 'calendar') {
        return { success: true, errors: [], calendar: productResult() }
      }
      mailAttempts += 1
      if (mailAttempts === 1) {
        return {
          success: false,
          errors: ['Lifetime validation failed, the token is expired.'],
          email: productResult({
            success: false,
            synced_count: 0,
            created: 0,
            errors: ['Lifetime validation failed, the token is expired.'],
          }),
        }
      }
      return { success: true, errors: [], email: productResult({ synced_count: 7 }) }
    })

    const result = await runSync()

    expect(mailAttempts).toBe(2)
    expect(forcedRefreshCalls()).toBe(1)
    expect(tokensUsed()).toEqual(['stale-token', 'stale-token', 'refreshed-token'])
    expect(result.results.email?.synced_count).toBe(7)
    expect(result.success).toBe(true)
  })

  it('retries a thrown 401 once and then records the product failure honestly', async () => {
    mockGetValidAccessToken.mockImplementation(async (_account: any, options: any) =>
      options?.forceRefresh === true ? 'refreshed-token' : 'stale-token'
    )

    let mailAttempts = 0
    mockSyncMicrosoft.mockImplementation(async (...args: any[]) => {
      if (args[4] === 'calendar') {
        return { success: true, errors: [], calendar: productResult() }
      }
      mailAttempts += 1
      const error = new Error('InvalidAuthenticationToken') as Error & { statusCode?: number }
      error.statusCode = 401
      throw error
    })

    const result = await runSync()

    // Exactly one retry: the second failure is contained by the per-product isolation from #124.
    expect(mailAttempts).toBe(2)
    expect(forcedRefreshCalls()).toBe(1)
    expect(result.results.calendar?.success).toBe(true)
    expect(result.results.email?.success).toBe(false)
    expect(result.results.email?.errors).toEqual([
      'microsoft email sync failed: InvalidAuthenticationToken',
    ])
    expect(result.success).toBe(false)
  })

  it('does not retry a non-auth product failure', async () => {
    let calendarAttempts = 0
    mockSyncMicrosoft.mockImplementation(async (...args: any[]) => {
      if (args[4] === 'calendar') {
        calendarAttempts += 1
        throw new Error('Graph calendar delta failed')
      }
      return { success: true, errors: [], email: productResult() }
    })

    const result = await runSync()

    expect(calendarAttempts).toBe(1)
    expect(forcedRefreshCalls()).toBe(0)
    expect(result.results.calendar?.errors).toEqual([
      'microsoft calendar sync failed: Graph calendar delta failed',
    ])
    expect(result.results.email?.synced_count).toBe(3)
  })

  it('records the product failure when the retry also fails on auth', async () => {
    mockGetValidAccessToken.mockImplementation(async (_account: any, options: any) =>
      options?.forceRefresh === true ? 'refreshed-token' : 'stale-token'
    )

    let mailAttempts = 0
    mockSyncMicrosoft.mockImplementation(async (...args: any[]) => {
      if (args[4] === 'calendar') {
        return { success: true, errors: [], calendar: productResult() }
      }
      mailAttempts += 1
      return {
        success: false,
        errors: ['Lifetime validation failed, the token is expired.'],
        email: productResult({
          success: false,
          synced_count: 0,
          created: 0,
          errors: ['Lifetime validation failed, the token is expired.'],
        }),
      }
    })

    const result = await runSync()

    expect(mailAttempts).toBe(2)
    expect(forcedRefreshCalls()).toBe(1)
    expect(result.results.email?.success).toBe(false)
    expect(result.results.email?.errors).toEqual([
      'Lifetime validation failed, the token is expired.',
    ])
    expect(result.success).toBe(false)
  })

  it('applies the same per-product freshness to google', async () => {
    mockGetActiveAccounts.mockResolvedValue([
      {
        id: 'account-1',
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        provider: 'google',
        account_label: 'fabian@example.com',
        account_email: 'fabian@example.com',
      },
    ])
    mockSyncGoogle.mockImplementation(async (...args: any[]) =>
      args[4] === 'calendar'
        ? { success: true, errors: [], calendar: productResult() }
        : { success: true, errors: [], email: productResult() }
    )

    await runSync('google')

    expect(mockSyncGoogle.mock.calls.map((call: any[]) => call[4])).toEqual(['calendar', 'email'])
    expect(mockGetValidAccessToken).toHaveBeenCalledTimes(2)
  })
})
