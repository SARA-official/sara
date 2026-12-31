/**
 * Contacts imports with a numeric limit must not loop on every heartbeat, and must not persist a
 * provider token that hides the contacts past the limit.
 *
 * Measured on Demo 2026-10-01: the owner's Google account ran a heartbeat contacts `sync_run` with
 * fetched=500 upserted=500 every minute, because a limited run never reached Google's last page
 * (the only one carrying `nextSyncToken`) and therefore stored `syncToken: null`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const fakes = vi.hoisted(() => {
  const people = {
    pages: [] as Array<{ connections: any[]; nextPageToken?: string; nextSyncToken?: string }>,
    calls: [] as any[],
    list: async (req: any) => {
      people.calls.push(req)
      const index = req.pageToken ? Number(String(req.pageToken).replace('page-', '')) : 0
      return { data: people.pages[index] || { connections: [] } }
    },
  }
  const graph = {
    pages: [] as any[],
    fetched: [] as string[],
    api(link: string) {
      const chain: any = {
        get: async () => {
          graph.fetched.push(link)
          const index = link.startsWith('page-') ? Number(link.replace('page-', '')) : 0
          return graph.pages[index] || { value: [] }
        },
      }
      return chain
    },
  }
  return { people, graph }
})

const mockStartSyncRun = vi.fn(async () => 'run-1')
const mockCompleteSyncRun = vi.fn(async () => undefined)
const mockUpdateDeltaCursor = vi.fn(async (..._args: any[]) => undefined)
const mockLogSyncItem = vi.fn(async () => undefined)

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('googleapis', () => ({
  google: {
    people: () => ({ people: { connections: { list: fakes.people.list } } }),
  },
}))
vi.mock('@microsoft/microsoft-graph-client', async importOriginal => ({
  ...(await importOriginal<any>()),
  Client: { initWithMiddleware: () => fakes.graph },
}))
vi.mock('../../services/IntegrationAccountService', () => ({
  integrationAccountService: {
    startSyncRun: (...args: any[]) => mockStartSyncRun(...(args as [])),
    completeSyncRun: (...args: any[]) => mockCompleteSyncRun(...(args as [])),
    updateDeltaCursor: (...args: any[]) => mockUpdateDeltaCursor(...args),
    createSyncItemBatch: (runId: string) => ({
      add: (...args: unknown[]) => mockLogSyncItem(...([runId, ...args] as [])),
      flush: async () => {},
    }),
  },
}))

import { externalSyncService } from '../../services/ExternalSyncService'
import {
  buildContactsCursorAfterRun,
  shouldSkipLimitedContactsHeartbeat,
} from '../../services/contactsSyncLimitCursor'

function googleContacts(from: number, count: number) {
  return Array.from({ length: count }, (_, i) => ({ resourceName: `people/c${from + i}` }))
}

function account(provider: 'google' | 'microsoft', contactsCursor: Record<string, any> = {}): any {
  return {
    id: 'account-1',
    tenant_id: 'tenant-1',
    user_id: 'user-1',
    provider,
    delta_cursor: { contacts: contactsCursor },
  }
}

function lastContactsCursor() {
  const call = mockUpdateDeltaCursor.mock.calls.at(-1)
  expect(call?.[1]).toBe('contacts')
  return call?.[2]
}

describe('contacts limit cursor helpers', () => {
  it('a truncated run keeps the previous token and records the limit marker', () => {
    expect(
      buildContactsCursorAfterRun({
        tokenKey: 'syncToken',
        truncatedByLimit: true,
        limit: 500,
        currentToken: null,
        nextToken: 'token-that-would-hide-the-rest',
      })
    ).toEqual({ syncToken: null, limitReached: true, limit: 500 })
  })

  it('a complete run stores the newest token and no marker', () => {
    expect(
      buildContactsCursorAfterRun({
        tokenKey: 'deltaLink',
        truncatedByLimit: false,
        limit: 500,
        currentToken: 'old',
        nextToken: 'new',
      })
    ).toEqual({ deltaLink: 'new' })
  })

  it('skips only heartbeat runs with the same limit and no token', () => {
    const cursor = { syncToken: null, limitReached: true, limit: 500 }
    expect(
      shouldSkipLimitedContactsHeartbeat({
        trigger: 'heartbeat',
        cursor,
        tokenKey: 'syncToken',
        limit: 500,
      })
    ).toBe(true)
    expect(
      shouldSkipLimitedContactsHeartbeat({
        trigger: 'manual',
        cursor,
        tokenKey: 'syncToken',
        limit: 500,
      })
    ).toBe(false)
    expect(
      shouldSkipLimitedContactsHeartbeat({
        trigger: 'heartbeat',
        cursor,
        tokenKey: 'syncToken',
        limit: 800,
      })
    ).toBe(false)
    expect(
      shouldSkipLimitedContactsHeartbeat({
        trigger: 'heartbeat',
        cursor,
        tokenKey: 'syncToken',
        limit: undefined,
      })
    ).toBe(false)
    expect(
      shouldSkipLimitedContactsHeartbeat({
        trigger: 'heartbeat',
        cursor: { ...cursor, syncToken: 'tok' },
        tokenKey: 'syncToken',
        limit: 500,
      })
    ).toBe(false)
  })
})

describe('Google contacts sync with a limit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStartSyncRun.mockResolvedValue('run-1')
    fakes.people.calls = []
    vi.spyOn(externalSyncService as any, 'upsertExternalContact').mockImplementation(async () => ({
      type: 'created',
      contactId: 'contact-1',
    }))
    vi.spyOn(externalSyncService as any, 'syncContactPoints').mockImplementation(
      async () => undefined
    )
  })

  it('does not store a sync token when the limit cut the listing short', async () => {
    fakes.people.pages = [
      { connections: googleContacts(0, 3), nextPageToken: 'page-1' },
      { connections: googleContacts(3, 3), nextSyncToken: 'final-token' },
    ]
    const result = await externalSyncService.syncGoogle(
      'tenant-1',
      'user-1',
      account('google'),
      'at',
      'contacts',
      {
        contactsLimit: 3,
        syncContext: { trigger: 'manual' },
      }
    )
    expect(result.contacts?.created).toBe(3)
    expect(lastContactsCursor()).toEqual({ syncToken: null, limitReached: true, limit: 3 })
  })

  it('does not store the final token when the limit is hit on the last page', async () => {
    fakes.people.pages = [{ connections: googleContacts(0, 5), nextSyncToken: 'final-token' }]
    await externalSyncService.syncGoogle(
      'tenant-1',
      'user-1',
      account('google'),
      'at',
      'contacts',
      {
        contactsLimit: 3,
        syncContext: { trigger: 'manual' },
      }
    )
    expect(lastContactsCursor()).toEqual({ syncToken: null, limitReached: true, limit: 3 })
  })

  it('stores the final token when every contact fit under the limit', async () => {
    fakes.people.pages = [{ connections: googleContacts(0, 3), nextSyncToken: 'final-token' }]
    await externalSyncService.syncGoogle(
      'tenant-1',
      'user-1',
      account('google'),
      'at',
      'contacts',
      {
        contactsLimit: 3,
        syncContext: { trigger: 'manual' },
      }
    )
    expect(lastContactsCursor()).toEqual({ syncToken: 'final-token' })
  })

  it('a heartbeat after a truncated run does not re-import (the every-minute loop)', async () => {
    fakes.people.pages = [{ connections: googleContacts(0, 5), nextSyncToken: 'final-token' }]
    const result = await externalSyncService.syncGoogle(
      'tenant-1',
      'user-1',
      account('google', { syncToken: null, limitReached: true, limit: 3 }),
      'at',
      'contacts',
      { contactsLimit: 3, syncContext: { trigger: 'heartbeat' } }
    )
    expect(result.contacts?.success).toBe(true)
    expect(mockStartSyncRun).not.toHaveBeenCalled()
    expect(fakes.people.calls).toHaveLength(0)
  })

  it('a heartbeat with limit "all" runs fully and stores the token', async () => {
    fakes.people.pages = [{ connections: googleContacts(0, 5), nextSyncToken: 'final-token' }]
    const result = await externalSyncService.syncGoogle(
      'tenant-1',
      'user-1',
      account('google', { syncToken: null, limitReached: true, limit: 3 }),
      'at',
      'contacts',
      { syncContext: { trigger: 'heartbeat' } }
    )
    expect(result.contacts?.created).toBe(5)
    expect(lastContactsCursor()).toEqual({ syncToken: 'final-token' })
  })
})

describe('Microsoft contacts sync with a limit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockStartSyncRun.mockResolvedValue('run-1')
    fakes.graph.fetched = []
    vi.spyOn(externalSyncService as any, 'upsertExternalContact').mockImplementation(async () => ({
      type: 'created',
      contactId: 'contact-1',
    }))
    vi.spyOn(externalSyncService as any, 'syncContactPoints').mockImplementation(
      async () => undefined
    )
  })

  it('stops paging at the limit and never persists the final deltaLink', async () => {
    fakes.graph.pages = [
      { value: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], '@odata.nextLink': 'page-1' },
      { value: [{ id: 'd' }], '@odata.deltaLink': 'final-delta' },
    ]
    const result = await externalSyncService.syncMicrosoft(
      'tenant-1',
      'user-1',
      account('microsoft'),
      'at',
      'contacts',
      { contactsLimit: 2, syncContext: { trigger: 'manual' } }
    )
    expect(result.contacts?.created).toBe(2)
    expect(fakes.graph.fetched).toHaveLength(1)
    expect(lastContactsCursor()).toEqual({ deltaLink: null, limitReached: true, limit: 2 })
  })
})
