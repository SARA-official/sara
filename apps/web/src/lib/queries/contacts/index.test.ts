import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
  ContactsV2HttpError,
  getContactsV2Communication,
  getContactsV2Detail,
  getContactsV2ListMail,
  getContactsV2ListOverview,
  type ContactsV2CommunicationRead,
  type ContactsV2DetailRead,
  type ContactsV2ListMailRead,
  type ContactsV2ListOverviewRead,
  type ContactsV2ListQuery,
  type ContactsV2ListRead,
} from '@/lib/api/contacts'
import { RequestTimeoutError } from '@/lib/api/request-deadline'
import {
  attachQueryPersistence,
  getPersistedQueryBuild,
  restorePersistedQueries,
  type PersistedQueryEntry,
} from '@/lib/persisted-query-cache'
import { dropContactsCaches } from './cache-scope'
import { contactOverviewMessagesQuery } from './read-keys'
import {
  ContactOverviewMessagesContext,
  contactsRetry,
  contactsRetryDelay,
  contactsV2Keys,
  contactsV2ListScopeKey,
  invalidateContactsV2Personal,
  isContactsAuthFailure,
  LIST_SCOPE_REREADS,
  prefetchContactsV2Detail,
  useContactsV2Communication,
  useContactsV2Detail,
  useContactsV2List,
} from './index'

vi.mock('@/lib/api/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/contacts')>()),
  getContactsV2Communication: vi.fn(),
  getContactsV2Detail: vi.fn(),
  getContactsV2ListMail: vi.fn(),
  getContactsV2ListOverview: vi.fn(),
}))

function read(permissionRevision: string, accountIds: string[]): ContactsV2ListRead {
  return {
    scope: {
      tenant_id: 'tenant',
      principal_id: 'user',
      workspace_id: 'workspace',
      permission_revision: permissionRevision,
      account_ids: accountIds,
    },
  } as unknown as ContactsV2ListRead
}

describe('Contacts v2 cache identity', () => {
  it('isolates permission revisions and mailbox scope while normalizing filter order', () => {
    const query = { company_ids: ['b', 'a'], tags: ['z', 'a'], page: 2 }
    const key = contactsV2Keys.list(read('revision-1', ['mail-b', 'mail-a']), query)
    expect(key).toEqual(
      contactsV2Keys.list(read('revision-1', ['mail-a', 'mail-b']), {
        company_ids: ['a', 'b'],
        tags: ['a', 'z'],
        page: 2,
      })
    )
    expect(key).not.toEqual(contactsV2Keys.list(read('revision-2', ['mail-a', 'mail-b']), query))
    expect(key).not.toEqual(contactsV2Keys.list(read('revision-1', ['mail-c']), query))
  })

  it('isolates personal label, preference, favourite, and bulk-job caches by identity', () => {
    const first = { userId: 'user-a', activeTenantId: 'tenant-a' }
    const second = { userId: 'user-b', activeTenantId: 'tenant-a' }
    expect(contactsV2Keys.labels(first)).not.toEqual(contactsV2Keys.labels(second))
    expect(contactsV2Keys.preferences(first)).not.toEqual(contactsV2Keys.preferences(second))
    expect(contactsV2Keys.favourite(first, 'contact')).not.toEqual(
      contactsV2Keys.favourite(second, 'contact')
    )
    expect(contactsV2Keys.bulkJob(first, 'job')).not.toEqual(contactsV2Keys.bulkJob(second, 'job'))
  })

  it('keeps unmatched, duplicate, and import-job review caches separate', () => {
    expect(contactsV2Keys.review('unmatched')).not.toEqual(contactsV2Keys.review('duplicates'))
    expect(contactsV2Keys.review('import', 'job-a')).not.toEqual(
      contactsV2Keys.review('import', 'job-b')
    )
  })
})

describe('Contacts v2 list cache on return', () => {
  it('keys the kept list by user and tenant, and the scope pointer by identity', () => {
    const key = contactsV2Keys.list(read('revision-1', ['mail-a']), { page: 1 })
    expect(key[1]).toMatchObject({ tenantId: 'tenant', userId: 'user', workspaceId: 'workspace' })
    expect(contactsV2ListScopeKey({ userId: 'user-a', activeTenantId: 'tenant-a' })).not.toEqual(
      contactsV2ListScopeKey({ userId: 'user-a', activeTenantId: 'tenant-b' })
    )
    expect(contactsV2ListScopeKey({ userId: 'user-a', activeTenantId: 'tenant-a' })).not.toEqual(
      contactsV2ListScopeKey({ userId: 'user-b', activeTenantId: 'tenant-a' })
    )
  })

  it('drops every kept contacts read on a scope change and nothing else', () => {
    const client = new QueryClient()
    const list = contactsV2Keys.list(read('revision-1', ['mail-a']), { page: 1 })
    const pointer = contactsV2ListScopeKey({ userId: 'user', activeTenantId: 'tenant' })
    client.setQueryData(list, { kept: true })
    client.setQueryData(pointer, { tenant_id: 'tenant' })
    client.setQueryData(['contacts-review', 'unmatched'], { kept: true })
    client.setQueryData(['tasks'], { kept: true })
    dropContactsCaches(client)
    expect(client.getQueryData(list)).toBeUndefined()
    expect(client.getQueryData(pointer)).toBeUndefined()
    expect(client.getQueryData(['contacts-review', 'unmatched'])).toBeUndefined()
    expect(client.getQueryData(['tasks'])).toEqual({ kept: true })
  })

  it('treats 401 and 403 as a refusal that hides the kept list', () => {
    expect(isContactsAuthFailure(new ContactsV2HttpError(401))).toBe(true)
    expect(isContactsAuthFailure(new ContactsV2HttpError(403))).toBe(true)
    expect(isContactsAuthFailure(new ContactsV2HttpError(503))).toBe(false)
    expect(isContactsAuthFailure(new TypeError('Failed to fetch'))).toBe(false)
  })
})

describe('Contacts v2 detail prefetch', () => {
  const identity = { userId: 'user', activeTenantId: 'tenant' }
  const contactId = 'contact'
  const detail = {
    ...read('revision-1', ['mail-a']),
    data: { id: contactId, record_version: 1 },
    server_now: '2026-12-07T15:00:00Z',
  } as unknown as ContactsV2DetailRead
  const getDetail = vi.mocked(getContactsV2Detail)

  it('only warms details with both a signed-in identity and a verified response scope', async () => {
    const client = new QueryClient()
    getDetail.mockReset().mockResolvedValue(detail)
    await prefetchContactsV2Detail(client, null, contactId)
    const defaultIdentity = { ...identity, activeTenantId: null }
    await prefetchContactsV2Detail(client, defaultIdentity, contactId)
    expect(getDetail).not.toHaveBeenCalled()

    await prefetchContactsV2Detail(client, { ...identity, activeTenantId: 'other' }, contactId)
    expect(client.getQueriesData({}).map(([, data]) => data)).toEqual([undefined])

    client.setQueryData(contactsV2ListScopeKey(defaultIdentity), detail.scope)
    await prefetchContactsV2Detail(client, defaultIdentity, contactId)
    await prefetchContactsV2Detail(client, identity, contactId)
    expect(getDetail).toHaveBeenCalledTimes(2)
    expect(client.getQueriesData({}).map(([, data]) => data)).toContain(detail)
    dropContactsCaches(client)
    expect(client.getQueriesData({})).toEqual([])
  })

  it('does not expose a warm detail when navigation receives 403', async () => {
    const client = new QueryClient()
    const forbidden = new ContactsV2HttpError(403)
    getDetail.mockReset().mockResolvedValueOnce(detail).mockRejectedValueOnce(forbidden)
    await prefetchContactsV2Detail(client, identity, contactId)
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useContactsV2Detail(identity, contactId), { wrapper })

    expect(result.current.read.data).toBeUndefined()
    await waitFor(() => expect(result.current.probe.error).toBe(forbidden))
    expect(result.current.probe.data).toBeUndefined()
    expect(result.current.read.data).toBeUndefined()
  })

  it('uses the verified route message page and clears it when a later visit is denied', async () => {
    const client = new QueryClient()
    const communication = {
      scope: { ...detail.scope, perspective: 'personal' },
      data: { page_info: { dataset_revision: 'messages-1', has_more: false } },
    } as ContactsV2CommunicationRead
    const getCommunication = vi.mocked(getContactsV2Communication).mockReset()
    const key = contactsV2Keys.communication(detail, contactId, contactOverviewMessagesQuery)
    const visit = (navigationId: string, result: { read: ContactsV2CommunicationRead } | { status: number }) => {
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client },
          createElement(ContactOverviewMessagesContext.Provider, {
            value: { contactId, navigationId, result: Promise.resolve(result) },
          }, children)
        )
      return renderHook(
        () => useContactsV2Communication(identity, contactId, contactOverviewMessagesQuery),
        { wrapper }
      )
    }

    const allowed = visit('allowed', { read: communication })
    await waitFor(() => expect(allowed.result.current.read.data?.pages[0]).toEqual(communication))
    expect(client.getQueryData(key)).toBeDefined()
    allowed.unmount()

    const denied = visit('denied', { status: 403 })
    expect(denied.result.current.read.data).toBeUndefined()
    await waitFor(() => expect(denied.result.current.probe.error).toMatchObject({ status: 403 }))
    expect(denied.result.current.read.data).toBeUndefined()
    expect(client.getQueryData(key)).toBeUndefined()
    expect(getCommunication).not.toHaveBeenCalled()
  })
})

describe('Contacts v2 retry follows the shared read policy', () => {
  it('leaves 502, 503, 504 and a network failure to the transport, which already asked again', () => {
    for (const status of [502, 503, 504]) {
      expect(contactsRetry(0, new ContactsV2HttpError(status))).toBe(false)
    }
    expect(contactsRetry(0, new TypeError('Failed to fetch'))).toBe(false)
  })

  it('asks once more when the read hung until its own deadline', () => {
    const timeout = new RequestTimeoutError('Loading contacts timed out. Try again.')
    expect(contactsRetry(0, timeout)).toBe(true)
    expect(contactsRetry(1, timeout)).toBe(false)
  })

  it('never asks again on a 4xx, a 500 or a cancellation', () => {
    for (const status of [400, 401, 403, 404, 409, 500]) {
      expect(contactsRetry(0, new ContactsV2HttpError(status))).toBe(false)
    }
    expect(contactsRetry(0, new DOMException('The request was cancelled.', 'AbortError'))).toBe(
      false
    )
  })

  it('waits 1 s, 2 s, 4 s and then 8 s', () => {
    expect([0, 1, 2, 3, 4].map(contactsRetryDelay)).toEqual([1_000, 2_000, 4_000, 8_000, 8_000])
  })
})

describe('Contacts v2 list before mail metrics', () => {
  const identity = { userId: 'user', activeTenantId: 'tenant' }
  const query = { record_domain: 'active', sort: 'name', group: 'none' } satisfies ContactsV2ListQuery
  const first = {
    ...read('revision-1', ['mail-a']),
    scope: { ...read('revision-1', ['mail-a']).scope, workspace_id: null },
    coverage: { reason_codes: ['communication_metrics_pending'], sources: [] },
    freshness: {},
    facets: { rail: [], groups: [] },
    data: {
      items: [{ id: 'a', display_name: 'Ada' }, { id: 'b', display_name: 'Bob' }],
      adjustments: ['communication_metrics_pending'],
      applied_filters: query,
      page_info: { dataset_revision: 'overview', has_more: true, next_cursor: null },
    },
  } as unknown as ContactsV2ListOverviewRead
  const mail = {
    scope: first.scope,
    coverage: { quality: 'partial' },
    freshness: { state: 'current' },
    adjustments: [],
    max_total_count: 20,
    rail: [{ key: 'frequent', count: { value: 3, relation: 'exact' } }],
    page_info: { ...first.data!.page_info, dataset_revision: 'full', next_cursor: 'cursor' },
    items: ['b', 'a'].map((id) => ({
      id,
      last_contact_at: '2026-12-01T00:00:00Z',
      traffic: { total: { value: 10, relation: 'exact' } },
      relationship: { phrase: 'even', tone: 'plain' },
    })),
  } as unknown as ContactsV2ListMailRead

  function startList(client: QueryClient) {
    let finishMail!: (value: ContactsV2ListMailRead) => void
    let rejectMail!: (error: Error) => void
    const response = new Promise<ContactsV2ListMailRead>((resolve, reject) => {
      finishMail = resolve
      rejectMail = reject
    })
    const fetchList = vi.mocked(getContactsV2ListOverview)
    const fetchMail = vi.mocked(getContactsV2ListMail)
    fetchList.mockReset().mockResolvedValue(first)
    fetchMail.mockReset().mockReturnValue(response)
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useContactsV2List(identity, query), { wrapper })
    return { result, fetchList, fetchMail, finishMail, rejectMail }
  }

  const persistenceScope = { userId: 'user', tenantId: 'tenant', workspaceId: 'tenant', activeWorkspaceId: 'tenant' }
  const listKey = contactsV2Keys.list(first, query)

  function diskList(seed: boolean) {
    const id = JSON.stringify(listKey)
    const current: PersistedQueryEntry = {
      id, queryKey: listKey, data: first, userId: persistenceScope.userId,
      tenantId: persistenceScope.tenantId, workspaceId: persistenceScope.workspaceId,
      build: getPersistedQueryBuild(), savedAt: Date.now(), dataUpdatedAt: Date.now(),
    }
    const rows = new Map<string, PersistedQueryEntry>(seed ? [[id, current]] : [])
    return {
      list: async () => [...rows.values()],
      put: async (value: PersistedQueryEntry) => { rows.set(value.id, value) },
      remove: async (ids: string[]) => { for (const id of ids) rows.delete(id) },
    }
  }

  it('saves the first verified probe for the next document under the scoped list key', async () => {
    const client = new QueryClient()
    const store = diskList(false)
    const detach = attachQueryPersistence(client, persistenceScope, store)
    const { result } = startList(client)
    try {
      await waitFor(() => expect(result.current.data).toEqual(first))
      await waitFor(async () => expect(await store.list()).toHaveLength(1), { timeout: 3000 })
      const reloaded = new QueryClient()
      await restorePersistedQueries(reloaded, persistenceScope, store)
      expect(reloaded.getQueryData(listKey)).toEqual(first)
      expect(reloaded.getQueryData(contactsV2ListScopeKey(identity))).toEqual(first.scope)
    } finally { detach() }
  })

  it.each(['403', 'wrong tenant'])('hides and deletes restored rows after %s', async refusal => {
    const client = new QueryClient()
    const store = diskList(true)
    const detach = attachQueryPersistence(client, persistenceScope, store)
    try {
      await restorePersistedQueries(client, persistenceScope, store)
      const fetchList = vi.mocked(getContactsV2ListOverview).mockReset()
      let finish!: () => void
      fetchList.mockImplementation(() => new Promise((resolve, reject) => {
        finish = () => refusal === '403'
          ? reject(new ContactsV2HttpError(403))
          : resolve({ ...first, scope: { ...first.scope, tenant_id: 'other' } })
      }))
      vi.mocked(getContactsV2ListMail).mockReset().mockImplementation(() => new Promise(() => {}))
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client }, children)
      const { result } = renderHook(() => useContactsV2List(identity, query), { wrapper })
      expect(result.current.data).toEqual(first)
      await act(async () => finish())
      await waitFor(() => expect(refusal === '403' ? result.current.denied : result.current.scopeChanged).toBe(true))
      expect(result.current.data).toBeUndefined()
      await waitFor(async () => expect(await store.list()).toEqual([]))
    } finally { detach() }
  })

  it.each(['favourite', 'labels', 'bulk'] as const)('does not reload an old list after a %s write', async kind => {
    const client = new QueryClient()
    const store = diskList(true)
    const detach = attachQueryPersistence(client, persistenceScope, store)
    try {
      await invalidateContactsV2Personal(client, identity, kind, 'a')
      const reloaded = new QueryClient()
      await restorePersistedQueries(reloaded, persistenceScope, store)
      expect(reloaded.getQueryData(listKey)).toBeUndefined()
      expect(await store.list()).toEqual([])
    } finally { detach() }
  })

  it('shows the deferred rows first, then hydrates them in order using the server scale and cursor', async () => {
    const client = new QueryClient()
    const { result, fetchList, fetchMail, finishMail } = startList(client)

    await waitFor(() => expect(result.current.data).toEqual(first))
    await waitFor(() => expect(fetchMail).toHaveBeenCalledTimes(1))
    expect(fetchList.mock.calls.map(([request]) => request)).toEqual([
      { ...query, mail_metrics: 'deferred' },
    ])
    expect(fetchMail).toHaveBeenCalledWith(query, ['a', 'b'], { signal: expect.any(AbortSignal) })

    await act(async () => finishMail(mail))
    await waitFor(() =>
      expect(result.current.data?.data?.items).toMatchObject([
        { id: 'a', last_contact_at: mail.items[0]?.last_contact_at, relationship: { volume_bps: 5000 } },
        { id: 'b', last_contact_at: mail.items[0]?.last_contact_at, relationship: { volume_bps: 5000 } },
      ])
    )
    expect(result.current.data?.data?.adjustments).toEqual([])
    expect(result.current.data?.data?.page_info).toEqual(mail.page_info)
    expect(result.current.data?.facets.rail).toEqual(mail.rail)
    expect(client.getQueryData(contactsV2ListScopeKey(identity))).toEqual(first.scope)
  })

  it('discards the scoped list if the mail reply comes from a different mailbox scope', async () => {
    vi.useFakeTimers()
    const client = new QueryClient()
    const { result, fetchMail, finishMail } = startList(client)
    for (let t = 0; t < 300; t += 100) await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(fetchMail).toHaveBeenCalledTimes(1)
    await act(async () => finishMail({ ...mail, scope: { ...mail.scope, account_ids: ['mail-b'] } }))

    for (let t = 0; t < 20_000; t += 100) await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    vi.useRealTimers()
    expect(result.current.scopeChanged).toBe(true)
    expect(result.current.data).toBeUndefined()
    expect(client.getQueryData(contactsV2ListScopeKey(identity))).toBeNull()
  })

  it('reads both again, without an error, when the scope moves between the two reads', async () => {
    const client = new QueryClient()
    const { result, fetchList, fetchMail, finishMail } = startList(client)
    await waitFor(() => expect(fetchMail).toHaveBeenCalledTimes(1))
    const scope = { ...first.scope, permission_revision: 'revision-2' }
    let finishList!: (value: ContactsV2ListOverviewRead) => void
    fetchList.mockReturnValue(new Promise((resolve) => { finishList = resolve }))
    fetchMail.mockResolvedValue({ ...mail, scope })
    await act(async () => finishMail({ ...mail, scope }))

    await waitFor(() => expect(fetchList).toHaveBeenCalledTimes(2))
    expect(result.current.data).toBeUndefined()
    expect(result.current.scopeChanged).toBe(false)
    expect(result.current.mailError).toBeNull()

    await act(async () => finishList({ ...first, scope }))
    await waitFor(() => expect(result.current.data?.data?.adjustments).toEqual([]))
    expect(result.current.data?.scope).toEqual(scope)
  })

  it('spaces the silent rereads and reports a scope that still moves after the last one', async () => {
    vi.useFakeTimers()
    try {
      const client = new QueryClient()
      const { result, fetchList, fetchMail, finishMail } = startList(client)
      // One act per step, so each render and its effects run before the next timer.
      const pass = async (ms: number) => {
        for (let t = 0; t < ms; t += 100) await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      }
      await pass(300)
      expect(fetchMail).toHaveBeenCalledTimes(1)
      await act(async () => finishMail({ ...mail, scope: { ...mail.scope, permission_revision: 'other' } }))

      await pass(500)
      expect(fetchList).toHaveBeenCalledTimes(2)
      expect(result.current.scopeChanged).toBe(false)
      expect(result.current.data).toBeUndefined()

      await pass(20_000)
      expect(fetchList).toHaveBeenCalledTimes(1 + LIST_SCOPE_REREADS)
      expect(result.current.scopeChanged).toBe(true)
      expect(result.current.data).toBeUndefined()
    } finally { vi.useRealTimers() }
  })

  it('hides the first answer when the mail request is denied', async () => {
    const client = new QueryClient()
    const { result, fetchMail, rejectMail } = startList(client)
    await waitFor(() => expect(fetchMail).toHaveBeenCalledTimes(1))
    await act(async () => rejectMail(new ContactsV2HttpError(403)))

    await waitFor(() => expect(result.current.denied).toBe(true))
    expect(result.current.data).toBeUndefined()
  })
})
