import type { QueryClient, QueryKey } from '@tanstack/react-query'
import type { ContactsV2ListOverviewRead } from '@/lib/api/contacts'

export interface PersistedQueryScope {
  userId: string
  tenantId: string
  workspaceId: string
  activeWorkspaceId?: string | null
}

export interface PersistedQueryEntry {
  id: string
  userId: string
  tenantId?: string
  workspaceId: string
  build: string
  savedAt: number
  dataUpdatedAt: number
  queryKey: QueryKey
  data: unknown
}

interface PersistedListScroll {
  queryKey: QueryKey
  scrollTop: number
  shownCount: number
  build: string
  savedAt: number
}

export type PersistedCompaniesListScroll = PersistedListScroll

export interface PersistedContactsListScroll extends PersistedListScroll {
  tenantId: string
}

export interface PersistedQueryStore {
  list(): Promise<PersistedQueryEntry[]>
  put(entry: PersistedQueryEntry): Promise<void>
  remove(ids: string[]): Promise<void>
}

const MAX_AGE = 24 * 60 * 60 * 1000
const MAX_ENTRIES = 5
const enabled = () => process.env.NEXT_PUBLIC_QUERY_PERSIST !== '0'

export function getPersistedQueryBuild(): string {
  return process.env.NEXT_PUBLIC_SARA_BUILD_COMMIT || process.env.NEXT_PUBLIC_GIT_COMMIT || 'unknown'
}

export function isCurrentPersistedQueryVersion(entry: Pick<PersistedQueryEntry, 'build' | 'savedAt'>): boolean {
  const now = Date.now()
  return entry.build === getPersistedQueryBuild() && Number.isFinite(entry.savedAt) &&
    entry.savedAt <= now && now - entry.savedAt <= MAX_AGE
}

class IndexedDbQueryStore implements PersistedQueryStore {
  private database: Promise<IDBDatabase> | null = null

  private open(): Promise<IDBDatabase> {
    if (this.database) return this.database
    this.database = new Promise((resolve, reject) => {
      const request = indexedDB.open('sara-query-cache', 1)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('queries')) {
          request.result.createObjectStore('queries', { keyPath: 'id' })
        }
      }
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => { db.close(); this.database = null }
        resolve(db)
      }
      request.onerror = () => { this.database = null; reject(request.error) }
    })
    return this.database
  }

  private async transaction<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
    const db = await this.open()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('queries', mode)
      const request = action(transaction.objectStore('queries'))
      let result: T | undefined
      if (request) request.onsuccess = () => { result = request.result }
      transaction.oncomplete = () => resolve(result)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  }

  async list(): Promise<PersistedQueryEntry[]> {
    return await this.transaction<PersistedQueryEntry[]>('readonly', store => store.getAll()) ?? []
  }

  async put(entry: PersistedQueryEntry): Promise<void> {
    await this.transaction('readwrite', store => store.put(entry))
  }

  async remove(ids: string[]): Promise<void> {
    if (ids.length) await this.transaction('readwrite', store => { for (const id of ids) store.delete(id) })
  }
}

const browserStore = new IndexedDbQueryStore()
function defaultStore(): PersistedQueryStore | null {
  try { return typeof indexedDB === 'undefined' ? null : browserStore } catch { return null }
}

// Keep a delayed write before the logout/removal that follows it, including across provider remounts.
const operations = new WeakMap<PersistedQueryStore, Promise<void>>()
function enqueue(store: PersistedQueryStore, action: () => Promise<void>): Promise<void> {
  const next = (operations.get(store) ?? Promise.resolve()).then(action).catch(() => {
    // Storage is optional: private mode/quota failures must never block rendering or sign-out.
  })
  operations.set(store, next)
  return next
}

export function clearCompaniesListScroll(): void {
  const state = { ...window.history.state }
  delete state.companiesListScroll
  window.history.replaceState(state, '')
}

export function clearCompaniesListScrollOutsideScope(scope: PersistedQueryScope | null): void {
  const saved = window.history.state?.companiesListScroll as PersistedCompaniesListScroll | undefined
  if (saved && (!scope || saved.queryKey?.[0] !== 'companies-list' ||
    !allowedKey(saved.queryKey, scope) || !isCurrentPersistedQueryVersion(saved))) {
    clearCompaniesListScroll()
  }
}

export function clearContactsListScroll(): void {
  const state = { ...window.history.state }
  delete state.contactsListScroll
  window.history.replaceState(state, '')
}

function allowedCompaniesData(data: unknown, scope: PersistedQueryScope, queryKey: QueryKey): boolean {
  const scopedRows = (rows: unknown): boolean =>
    Array.isArray(rows) && rows.every(row => row && typeof row === 'object' && row.tenant_id === scope.workspaceId)

  if (queryKey[3] !== 'pages') return scopedRows(data)
  if (!data || typeof data !== 'object' || !('pages' in data) || !('pageParams' in data)) return false
  const { pages, pageParams } = data
  // Mail-derived membership, ordering and coverage stay in memory like the separate mail read.
  return Array.isArray(pages) && Array.isArray(pageParams) && pages.length > 0 &&
    pages.length === pageParams.length && pages.every((page, index) =>
      page?.page_info?.page === pageParams[index] && Number.isInteger(pageParams[index]) &&
      page.mail_coverage == null && scopedRows(page.items))
}

type ContactsListScope = ContactsV2ListOverviewRead['scope']

export function contactsV2CacheScope(scope: ContactsListScope) {
  return {
    tenantId: scope.tenant_id,
    userId: scope.principal_id,
    workspaceId: scope.workspace_id,
    permissionRevision: scope.permission_revision,
    mailboxScope: [...scope.account_ids].sort(),
  }
}

export const contactsV2ListScopeKey = (identity: { userId: string; activeTenantId: string | null }) =>
  ['contacts-v2-list-scope', identity.userId, identity.activeTenantId] as const

function isContactsListKey(key: QueryKey): boolean {
  return key[0] === 'contacts-v2' && key.length === 4 && key[2] === 'list' &&
    key[3] !== null && typeof key[3] === 'object' && !Array.isArray(key[3])
}

function allowedContactsData(data: unknown, key: QueryKey): boolean {
  const response = data as Partial<ContactsV2ListOverviewRead> | null
  const scope = response?.scope
  return Boolean(scope && Array.isArray(scope.account_ids) &&
    JSON.stringify(contactsV2CacheScope(scope)) === JSON.stringify(key[1]) &&
    Array.isArray(response?.data?.items) && Array.isArray(response?.data?.adjustments))
}

export const notesListQueryPrefix = ['notes-list'] as const

export function notesListMatchesWorkspace(data: unknown, workspaceId: string): boolean {
  return Array.isArray(data) && data.every(row =>
    row && typeof row === 'object' && typeof row.id === 'string' && row.tenant_id === workspaceId
  )
}

interface QueryFamily {
  matches: (key: QueryKey, scope: PersistedQueryScope) => boolean
  accepts: (data: unknown, scope: PersistedQueryScope, key: QueryKey) => boolean
  restore?: (client: QueryClient, entry: PersistedQueryEntry, scope: PersistedQueryScope) => boolean
}

function matchesScope(key: QueryKey, scope: PersistedQueryScope): boolean {
  const identity = key[1] as Partial<PersistedQueryScope> | undefined
  return identity?.userId === scope.userId && identity.tenantId === scope.tenantId &&
    identity.workspaceId === scope.workspaceId
}

export function calendarEventRowsMatchScope(
  data: unknown,
  scope: { userId: string; workspaceId: string },
): boolean {
  return Array.isArray(data) && data.every(row => row?.user_id === scope.userId &&
    row.tenant_id === scope.workspaceId)
}

const queryFamilies: ReadonlyMap<string, QueryFamily> = new Map<string, QueryFamily>([
  ['companies-list', {
    matches: matchesScope,
    accepts: allowedCompaniesData,
  }],
  ['contacts-v2', {
    matches: (key, scope) => {
      const identity = key[1] as Partial<ReturnType<typeof contactsV2CacheScope>> | null
      // Core returns a tenant-wide list with workspace_id=null. The active browser
      // workspace selects that tenant, and the entry also carries the auth tenant.
      return isContactsListKey(key) && identity?.userId === scope.userId &&
        identity.tenantId === scope.workspaceId &&
        (identity.workspaceId === null || identity.workspaceId === scope.workspaceId)
    },
    accepts: (data, _scope, key) => allowedContactsData(data, key),
    restore: (client, entry, scope) => {
      const pointer = contactsV2ListScopeKey({ userId: scope.userId, activeTenantId: scope.activeWorkspaceId ?? null })
      const known = client.getQueryData<ContactsListScope | null>(pointer)
      const response = entry.data as ContactsV2ListOverviewRead
      if (known === null || (known && JSON.stringify(contactsV2CacheScope(known)) !== JSON.stringify(entry.queryKey[1]))) {
        return false
      }
      client.setQueryData(entry.queryKey, entry.data, { updatedAt: entry.dataUpdatedAt })
      if (!known) client.setQueryData(pointer, response.scope)
      return true
    },
  }],
  ['calendar-events', {
    matches: (key, scope) => matchesScope(key, scope) && (
      (key[2] === 'range' && key.length === 6) ||
      ((key[2] === 'settings' || key[2] === 'calendars') && key.length === 3)
    ),
    accepts: (data, scope, key) => {
      if (key[2] === 'range') return calendarEventRowsMatchScope(data, scope)
      if (key[2] === 'calendars') {
        return Array.isArray(data) && data.every(row => typeof row?.id === 'string')
      }
      if (!data || typeof data !== 'object') return false
      return 'default_view' in data && 'week_start_day' in data &&
        'start_hour' in data && 'end_hour' in data && 'time_format' in data &&
        'show_week_numbers' in data
    },
    restore: (client, entry) => {
      client.setQueryData(entry.queryKey, entry.data, { updatedAt: entry.dataUpdatedAt })
      // Revalidate after a reload while retaining the range and its original timestamp for paint.
      client.getQueryCache().find({ queryKey: entry.queryKey, exact: true })
        ?.setState({ isInvalidated: true })
      return true
    },
  }],
  [notesListQueryPrefix[0], {
    matches: (key, scope) => {
      const identity = key[1] as Partial<PersistedQueryScope> | null
      return key.length === 3 && identity?.userId === scope.userId &&
        identity.tenantId === scope.tenantId && identity.workspaceId === scope.workspaceId
    },
    accepts: (data, scope) => notesListMatchesWorkspace(data, scope.workspaceId),
  }],
])

function queryFamily(queryKey: QueryKey): QueryFamily | undefined {
  return Array.isArray(queryKey) && typeof queryKey[0] === 'string'
    ? queryFamilies.get(queryKey[0]) : undefined
}

function allowedKey(queryKey: QueryKey, scope: PersistedQueryScope): boolean {
  return queryFamily(queryKey)?.matches(queryKey, scope) === true
}

function allowedData(data: unknown, scope: PersistedQueryScope, key: QueryKey): boolean {
  return queryFamily(key)?.accepts(data, scope, key) === true
}

function valid(entry: PersistedQueryEntry, scope: PersistedQueryScope): boolean {
  return entry.userId === scope.userId && entry.workspaceId === scope.workspaceId &&
    (entry.queryKey?.[0] === 'companies-list' || entry.tenantId === scope.tenantId) &&
    isCurrentPersistedQueryVersion(entry) &&
    Number.isFinite(entry.dataUpdatedAt) && entry.dataUpdatedAt > 0 &&
    allowedKey(entry.queryKey, scope) && entry.id === JSON.stringify(entry.queryKey) && allowedData(entry.data, scope, entry.queryKey)
}

type QueryKeyPredicate = (key: QueryKey) => boolean

interface AttachedPersistence {
  save: (key: QueryKey, data: unknown, dataUpdatedAt: number) => void
  discard: (matches: QueryKeyPredicate) => Promise<void>
  onDiscard?: (matches: QueryKeyPredicate) => void
}

const attached = new WeakMap<QueryClient, AttachedPersistence>()

/** The contacts probe files its verified server answer under the canonical scoped list key. */
export function persistVerifiedQuery(client: QueryClient, queryKey: QueryKey, data: unknown): void {
  attached.get(client)?.save(queryKey, data, Date.now())
}

export function discardPersistedContactsLists(client: QueryClient, keepScope?: ContactsListScope): Promise<void> {
  const kept = keepScope && JSON.stringify(contactsV2CacheScope(keepScope))
  return attached.get(client)?.discard(key => isContactsListKey(key) &&
    (!kept || JSON.stringify(key[1]) !== kept)) ?? Promise.resolve()
}

export function discardPersistedCalendarRanges(client: QueryClient): Promise<void> {
  return attached.get(client)?.discard(key => key[0] === 'calendar-events' && key[2] === 'range') ??
    Promise.resolve()
}

export function discardPersistedNotesLists(client: QueryClient): Promise<void> {
  return attached.get(client)?.discard(key => key[0] === notesListQueryPrefix[0]) ?? Promise.resolve()
}

/** Auth cleanup runs even with the persistence kill switch off. */
export function clearPersistedQueriesOutsideScope(
  scope: PersistedQueryScope | null,
  store: PersistedQueryStore | null = defaultStore(),
): Promise<void> {
  if (typeof window !== 'undefined') {
    const saved = window.history.state?.contactsListScroll as PersistedContactsListScroll | undefined
    if (saved && (!scope || saved.tenantId !== scope.tenantId || saved.queryKey?.[0] !== 'contacts-v2' ||
      !allowedKey(saved.queryKey, scope) || !isCurrentPersistedQueryVersion(saved))) {
      clearContactsListScroll()
    }
  }
  if (!store) return Promise.resolve()
  return enqueue(store, async () => {
    const entries = await store.list()
    await store.remove(entries.filter(entry => !scope || !valid(entry, scope)).map(entry => entry.id))
  })
}

export async function restorePersistedQueries(
  client: QueryClient,
  scope: PersistedQueryScope,
  store: PersistedQueryStore | null = defaultStore(),
  signal?: AbortSignal,
): Promise<void> {
  if (!enabled() || !store || signal?.aborted) return
  // A denial or mutation while IndexedDB is opening must not resurrect an old answer.
  const changed = new Set<string>()
  const discarded: QueryKeyPredicate[] = []
  const persistence = attached.get(client)
  if (persistence) persistence.onDiscard = matches => { discarded.push(matches) }
  const unsubscribe = client.getQueryCache().subscribe(event => {
    if (event.type === 'removed' || (event.type === 'updated' &&
      ['success', 'error', 'failed', 'invalidate'].includes(event.action.type))) {
      changed.add(JSON.stringify(event.query.queryKey))
    }
  })
  try {
    await enqueue(store, async () => {
      const entries = await store.list()
      if (signal?.aborted) return
      const rejected: string[] = []
      for (const entry of entries.sort((a, b) => b.savedAt - a.savedAt)) {
        if (!valid(entry, scope)) { rejected.push(entry.id); continue }
        if (discarded.some(matches => matches(entry.queryKey))) continue
        if (changed.has(entry.id) || client.getQueryState(entry.queryKey)?.isInvalidated ||
          client.getQueryData(entry.queryKey) !== undefined) continue
        const restore = queryFamily(entry.queryKey)?.restore
        if (restore) {
          if (!restore(client, entry, scope)) rejected.push(entry.id)
        } else {
          client.setQueryData(entry.queryKey, entry.data, { updatedAt: entry.dataUpdatedAt })
        }
      }
      await store.remove(rejected)
    })
  } finally {
    if (persistence) persistence.onDiscard = undefined
    unsubscribe()
  }
}

export function attachQueryPersistence(
  client: QueryClient,
  scope: PersistedQueryScope,
  store: PersistedQueryStore | null = defaultStore(),
): () => void {
  if (!enabled() || !store) return () => {}
  const queryStore = store
  const pending = new Map<string, PersistedQueryEntry>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  function flush() {
    timer = undefined
    void enqueue(queryStore, async () => {
      if (disposed) return
      const entries = [...pending.values()]
      pending.clear()
      for (const entry of entries) await queryStore.put(entry)
      const saved = (await queryStore.list()).filter(entry => allowedKey(entry.queryKey, scope))
        .sort((a, b) => b.savedAt - a.savedAt)
      // Evict whole cached views. The APIs still return all results.
      await queryStore.remove(saved.slice(MAX_ENTRIES).map(entry => entry.id))
    })
  }

  function save(queryKey: QueryKey, data: unknown, dataUpdatedAt: number) {
    if (!allowedKey(queryKey, scope) || !allowedData(data, scope, queryKey)) return
    const id = JSON.stringify(queryKey)
    pending.set(id, { id, userId: scope.userId, tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      build: getPersistedQueryBuild(), savedAt: Date.now(), dataUpdatedAt, queryKey, data })
    if (timer !== undefined) return
    timer = setTimeout(flush, 1000)
  }

  const persistence: AttachedPersistence = {
    save,
    discard: matches => {
      persistence.onDiscard?.(matches)
      for (const [id, entry] of pending) {
        if (matches(entry.queryKey)) pending.delete(id)
      }
      return enqueue(store, async () => {
        const entries = await store.list()
        await store.remove(entries.filter(entry => allowedKey(entry.queryKey, scope) &&
          matches(entry.queryKey)).map(entry => entry.id))
      })
    },
  }
  attached.set(client, persistence)
  const unsubscribe = client.getQueryCache().subscribe(event => {
    const query = event.query
    if (!allowedKey(query.queryKey, scope)) return
    const id = JSON.stringify(query.queryKey)
    if (event.type === 'removed' || (event.type === 'updated' && event.action.type === 'invalidate')) {
      pending.delete(id)
      void enqueue(store, () => store.remove([id]))
      return
    }
    // Manual/optimistic writes (including hydration) are not verified server answers.
    if (event.type === 'updated' && event.action.type === 'success' && !event.action.manual &&
      !query.state.isInvalidated) save(query.queryKey, query.state.data, query.state.dataUpdatedAt)
  })
  return () => {
    disposed = true
    if (attached.get(client) === persistence) attached.delete(client)
    unsubscribe()
    if (timer !== undefined) clearTimeout(timer)
    pending.clear()
  }
}
