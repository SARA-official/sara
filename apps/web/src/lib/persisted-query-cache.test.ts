import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachQueryPersistence,
  clearPersistedQueriesOutsideScope,
  contactsV2CacheScope,
  contactsV2ListScopeKey,
  discardPersistedCalendarRanges,
  restorePersistedQueries,
  type PersistedQueryEntry,
  type PersistedQueryStore,
} from './persisted-query-cache'

const scope = { userId: 'user-a', tenantId: 'tenant-a', workspaceId: 'workspace-a' }
const queryKey = ['companies-list', scope, { page: 1 }]
const data = [{ id: 'TEST-company', tenant_id: scope.workspaceId, name: 'TEST company' }]
const entry = (overrides: Partial<PersistedQueryEntry> = {}): PersistedQueryEntry => ({
  id: JSON.stringify(queryKey), userId: scope.userId, workspaceId: scope.workspaceId,
  build: 'TEST-build', savedAt: Date.now(), dataUpdatedAt: Date.now() - 1000,
  queryKey, data, ...overrides,
})

describe('Scoped calendar event persistence', () => {
  const prefix = ['calendar-events', scope, 'range']
  const firstRange = [...prefix, 'month', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z']
  const nextRange = [...prefix, 'month', '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z']
  const rows = [{ id: 'TEST-event', user_id: scope.userId, tenant_id: scope.workspaceId }]
  const saved = (key = firstRange, events = rows) => entry({
    id: JSON.stringify(key), queryKey: key, data: events, tenantId: scope.tenantId,
  })

  it('restores a verified range for the same identity and marks it for background refresh', async () => {
    const store = new MemoryStore()
    const snapshot = saved()
    await store.put(snapshot)
    const target = client()
    await restorePersistedQueries(target, scope, store)
    expect(target.getQueryData(firstRange)).toEqual(rows)
    expect(target.getQueryState(firstRange)).toMatchObject({
      dataUpdatedAt: snapshot.dataUpdatedAt, isInvalidated: true,
    })
    expect(await store.list()).toEqual([snapshot])
  })

  it.each([
    null,
    { ...scope, userId: 'user-b' },
    { ...scope, tenantId: 'tenant-b' },
    { ...scope, workspaceId: 'workspace-b' },
  ])('does not hydrate another scope or retain it after sign-out (%j)', async nextScope => {
    const store = new MemoryStore()
    await store.put(saved())
    const target = client()
    if (nextScope) await restorePersistedQueries(target, nextScope, store)
    await clearPersistedQueriesOutsideScope(nextScope, store)
    expect(target.getQueryCache().getAll()).toEqual([])
    expect(await store.list()).toEqual([])
  })

  it.each([
    { ...rows[0], user_id: 'user-b' },
    { ...rows[0], tenant_id: 'workspace-b' },
  ])('rejects the whole range when a row is outside scope (%j)', async foreignRow => {
    const store = new MemoryStore()
    await store.put(saved(firstRange, [rows[0], foreignRow]))
    const target = client()
    attach(target, store)
    await restorePersistedQueries(target, scope, store)
    expect(target.getQueryData(firstRange)).toBeUndefined()
    await target.fetchQuery({ queryKey: firstRange, queryFn: async () => [rows[0], foreignRow] })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await store.list()).toEqual([])
  })

  it('invalidates written ranges on reload including buffered writes and ranges absent from memory', async () => {
    const store = new MemoryStore()
    await store.put(saved(nextRange))
    await store.put(entry())
    const target = client()
    attach(target, store)
    await target.fetchQuery({ queryKey: firstRange, queryFn: async () => rows })
    await Promise.all([
      discardPersistedCalendarRanges(target),
      target.invalidateQueries({ queryKey: prefix }),
    ])
    await vi.advanceTimersByTimeAsync(1000)
    const reloaded = client()
    await restorePersistedQueries(reloaded, scope, store)
    expect(reloaded.getQueryData(firstRange)).toBeUndefined()
    expect(reloaded.getQueryData(nextRange)).toBeUndefined()
    expect(reloaded.getQueryData(queryKey)).toEqual(data)
  })
})

describe('Scoped contacts list persistence', () => {
  const responseScope = {
    principal_id: scope.userId, tenant_id: scope.workspaceId, workspace_id: null,
    account_ids: ['mail-a'], permission_revision: 'revision-a', perspective: 'personal', applied_filters: {},
  } as const
  const contactScope = { ...responseScope, account_ids: [...responseScope.account_ids] }
  const key = ['contacts-v2', contactsV2CacheScope(contactScope), 'list', { page: 1 }]
  const response = { scope: contactScope, data: { items: [{ id: 'TEST-contact' }], adjustments: [] } }
  const saved = () => entry({ id: JSON.stringify(key), queryKey: key, data: response, tenantId: scope.tenantId })

  it('restores the list and the existing scope pointer while preserving the company list', async () => {
    const store = new MemoryStore()
    await store.put(saved())
    await store.put(entry())
    const target = client()
    const currentScope = { ...scope, activeWorkspaceId: scope.workspaceId }
    await restorePersistedQueries(target, currentScope, store)
    expect(target.getQueryData(key)).toEqual(response)
    expect(target.getQueryData(contactsV2ListScopeKey({
      userId: scope.userId, activeTenantId: scope.workspaceId,
    }))).toEqual(contactScope)
    expect(target.getQueryData(queryKey)).toEqual(data)
  })

  it.each([
    null,
    { ...scope, userId: 'user-b' },
    { ...scope, tenantId: 'tenant-b' },
    { ...scope, workspaceId: 'workspace-b' },
  ])('clears rows on sign-out or identity change to %j', async nextScope => {
    const store = new MemoryStore()
    await store.put(saved())
    const target = client()
    if (nextScope) await restorePersistedQueries(target, nextScope, store)
    await clearPersistedQueriesOutsideScope(nextScope, store)
    expect(target.getQueryCache().getAll()).toEqual([])
    expect(await store.list()).toEqual([])
  })

  it.each([
    { build: 'old-build' },
    { data: { ...response, scope: { ...contactScope, tenant_id: 'workspace-b' } } },
    { data: { ...response, scope: { ...contactScope, principal_id: 'user-b' } } },
    { data: { ...response, scope: { ...contactScope, workspace_id: 'workspace-b' } } },
    { data: { ...response, scope: { ...contactScope, permission_revision: 'revision-b' } } },
  ])('refuses to restore an entry with altered build or response scope', async overrides => {
    const store = new MemoryStore()
    await store.put({ ...saved(), ...overrides })
    const target = client()
    await restorePersistedQueries(target, scope, store)
    expect(target.getQueryCache().getAll()).toEqual([])
    expect(await store.list()).toEqual([])
  })

  it('removes verified disk and buffered rows when the contacts prefix is invalidated', async () => {
    const store = new MemoryStore()
    await store.put(saved())
    const target = client()
    attach(target, store)
    await restorePersistedQueries(target, scope, store)
    await target.fetchQuery({ queryKey: key, queryFn: async () => response })
    await target.invalidateQueries({ queryKey: ['contacts-v2'] })
    await vi.advanceTimersByTimeAsync(1000)
    await restorePersistedQueries(client(), scope, store)
    expect(await store.list()).toEqual([])
  })
})
class MemoryStore implements PersistedQueryStore {
  rows = new Map<string, PersistedQueryEntry>()
  async list() { return [...this.rows.values()] }
  async put(value: PersistedQueryEntry) { this.rows.set(value.id, structuredClone(value)) }
  async remove(ids: string[]) { for (const id of ids) this.rows.delete(id) }
}
const clients: QueryClient[] = []
const detachments: Array<() => void> = []
function client() {
  const value = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  clients.push(value)
  return value
}
function attach(value: QueryClient, store: PersistedQueryStore) {
  const detach = attachQueryPersistence(value, scope, store)
  detachments.push(detach)
  return detach
}
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-17T14:00:00Z'))
  vi.stubEnv('NEXT_PUBLIC_SARA_BUILD_COMMIT', 'TEST-build')
  vi.stubEnv('NEXT_PUBLIC_QUERY_PERSIST', '1')
})
afterEach(() => {
  detachments.splice(0).forEach(detach => detach())
  clients.splice(0).forEach(value => value.clear())
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('Scoped companies list persistence', () => {
  it('restores the complete verified list and its original freshness while a background request runs', async () => {
    const store = new MemoryStore()
    const saved = entry()
    await store.put(saved)
    const target = client()
    let finish!: (rows: typeof data) => void
    const restore = restorePersistedQueries(target, scope, store)
    const fetch = target.fetchQuery({ queryKey, queryFn: () => new Promise<typeof data>(resolve => { finish = resolve }) })
    await restore
    expect(target.getQueryData(queryKey)).toEqual(data)
    expect(target.getQueryState(queryKey)?.dataUpdatedAt).toBe(saved.dataUpdatedAt)
    const fresh = [{ ...data[0], name: 'TEST fresh company' }]
    finish(fresh)
    await fetch
    expect(target.getQueryData(queryKey)).toEqual(fresh)
  })

  it.each(['user', 'workspace', 'tenant', 'build', 'age', 'row tenant', 'family'])('deletes and refuses a mismatching %s', async kind => {
    const store = new MemoryStore()
    const overrides: Partial<PersistedQueryEntry> = {}
    if (kind === 'user') overrides.userId = 'user-b'
    if (kind === 'workspace') overrides.workspaceId = 'workspace-b'
    if (kind === 'tenant') overrides.queryKey = ['companies-list', { ...scope, tenantId: 'tenant-b' }]
    if (kind === 'build') overrides.build = 'old-build'
    if (kind === 'age') overrides.savedAt = Date.now() - 24 * 60 * 60 * 1000 - 1
    if (kind === 'row tenant') overrides.data = [{ ...data[0], tenant_id: 'workspace-b' }]
    if (kind === 'family') overrides.queryKey = ['contacts-list', scope]
    if (overrides.queryKey) overrides.id = JSON.stringify(overrides.queryKey)
    await store.put(entry(overrides))
    const target = client()
    await restorePersistedQueries(target, scope, store)
    expect(target.getQueryCache().getAll()).toHaveLength(0)
    expect(await store.list()).toEqual([])
  })

  it('never overwrites a fresh answer', async () => {
    const store = new MemoryStore()
    await store.put(entry())
    const target = client()
    const fresh = [{ ...data[0], name: 'TEST fresh' }]
    target.setQueryData(queryKey, fresh)
    await restorePersistedQueries(target, scope, store)
    expect(target.getQueryData(queryKey)).toEqual(fresh)
  })

  it.each(['remove', 'invalidate', 'abort'])('does not resurrect rows after %s while storage is opening', async action => {
    const store = new MemoryStore()
    await store.put(entry())
    let release!: (rows: PersistedQueryEntry[]) => void
    store.list = () => new Promise(resolve => { release = resolve })
    const target = client()
    target.getQueryCache().build(target, { queryKey })
    const controller = new AbortController()
    const restoring = restorePersistedQueries(target, scope, store, controller.signal)
    await Promise.resolve()
    if (action === 'remove') target.removeQueries({ queryKey })
    if (action === 'invalidate') await target.invalidateQueries({ queryKey })
    if (action === 'abort') controller.abort()
    release([entry()])
    await restoring
    expect(target.getQueryData(queryKey)).toBeUndefined()
  })

  it('coalesces verified successes, ignores manual writes, and preserves the new favourite on reload', async () => {
    const store = new MemoryStore()
    const target = client()
    attach(target, store)
    target.setQueryData(queryKey, data)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await store.list()).toEqual([])
    const favourite = [{ ...data[0], is_favourite: true }]
    await target.fetchQuery({ queryKey, queryFn: async () => favourite })
    await vi.advanceTimersByTimeAsync(999)
    expect(await store.list()).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    const reloaded = client()
    await restorePersistedQueries(reloaded, scope, store)
    expect(reloaded.getQueryData(queryKey)).toEqual(favourite)
  })

  it.each(['remove', 'invalidate'])('%s deletes saved rows and cancels buffered writes', async action => {
    const store = new MemoryStore()
    await store.put(entry())
    const target = client()
    attach(target, store)
    await target.fetchQuery({ queryKey, queryFn: async () => data })
    if (action === 'remove') target.removeQueries({ queryKey })
    else await target.invalidateQueries({ queryKey })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await store.list()).toEqual([])
  })

  it('retains five whole views and evicts the oldest, without trimming any company rows', async () => {
    const store = new MemoryStore()
    const target = client()
    attach(target, store)
    for (let page = 1; page <= 6; page += 1) {
      await target.fetchQuery({ queryKey: ['companies-list', scope, { page }], queryFn: async () => data })
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(await store.list()).toHaveLength(5)
    expect(store.rows.has(JSON.stringify(queryKey))).toBe(false)
    expect((await store.list()).every(row => JSON.stringify(row.data) === JSON.stringify(data))).toBe(true)
  })

  it('cleans all rows on logout and cancels writes from the previous mounted scope', async () => {
    const store = new MemoryStore()
    await store.put(entry())
    const target = client()
    const detach = attach(target, store)
    await target.fetchQuery({ queryKey, queryFn: async () => data })
    detach()
    await clearPersistedQueriesOutsideScope(null, store)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await store.list()).toEqual([])
  })

  it('keeps only the new scope on a switch and still clears storage when disabled', async () => {
    const store = new MemoryStore()
    await store.put(entry())
    await clearPersistedQueriesOutsideScope({ ...scope, userId: 'user-b' }, store)
    expect(await store.list()).toEqual([])
    await store.put(entry())
    vi.stubEnv('NEXT_PUBLIC_QUERY_PERSIST', '0')
    const target = client()
    attach(target, store)
    await restorePersistedQueries(target, scope, store)
    expect(target.getQueryData(queryKey)).toBeUndefined()
    await clearPersistedQueriesOutsideScope(null, store)
    await target.fetchQuery({ queryKey, queryFn: async () => data })
    await vi.advanceTimersByTimeAsync(1000)
    expect(await store.list()).toEqual([])
  })

  it('treats unavailable storage as optional', async () => {
    const store: PersistedQueryStore = {
      list: async () => { throw new Error('Storage unavailable') },
      put: async () => { throw new Error('Quota exceeded') },
      remove: async () => { throw new Error('Storage unavailable') },
    }
    const target = client()
    attach(target, store)
    await restorePersistedQueries(target, scope, store)
    await target.fetchQuery({ queryKey, queryFn: async () => data })
    await vi.advanceTimersByTimeAsync(1000)
    await clearPersistedQueriesOutsideScope(null, store)
    expect(target.getQueryData(queryKey)).toEqual(data)
  })
})
