import type { EmailFolderRole } from '../../externalSyncChanges'

const REFRESH_INTERVAL_MS = 60 * 60 * 1000
const FOLDER_FIELDS = 'id,displayName,parentFolderId,totalItemCount,unreadItemCount,childFolderCount,isHidden'
const WELL_KNOWN_ROLES = {
  deleteditems: 'trash', inbox: 'inbox', sentitems: 'sent', drafts: 'drafts',
  junkemail: 'spam', archive: 'archive',
} as const satisfies Record<string, EmailFolderRole>
type WellKnownName = keyof typeof WELL_KNOWN_ROLES

/** Structural subset of the existing protected Graph client; this module creates no client. */
interface FolderGraphRequest {
  select(fields: string): FolderGraphRequest
  top(size: number): FolderGraphRequest
  get(): Promise<unknown>
}
interface FolderGraphClient { api(path: string): FolderGraphRequest }

export interface MicrosoftMailFolder {
  id: string
  displayName: string | null
  parentFolderId: string | null
  totalItemCount: number | null
  unreadItemCount: number | null
  childFolderCount: number
  isHidden: boolean
}
interface FolderInventorySnapshot {
  fetched_at: string
  coverage: 'all_folders_including_hidden'
  well_known: Record<WellKnownName, string>
  folders: MicrosoftMailFolder[]
}
export interface MicrosoftFolderInventoryCache {
  version: 1
  last_refresh_attempt_at: string
  snapshot?: FolderInventorySnapshot
  refresh_error?: string
}
export interface MicrosoftFolderInventoryMetrics {
  cache_status: 'hit' | 'refreshed' | 'stale_fallback' | 'refresh_backoff' | 'unavailable'
  /** Graph GET invocations; HTTP retries inside the existing client remain its own telemetry. */
  metadata_calls: number
  fetched_at: string | null
  last_refresh_attempt_at: string | null
  folder_count: number
  reason: string | null
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}
function folder(value: unknown): MicrosoftMailFolder {
  const row = record(value)
  if (typeof row.id !== 'string' || !row.id.trim() || row.id !== row.id.trim() ||
    !Number.isInteger(row.childFolderCount) || Number(row.childFolderCount) < 0) {
    throw new Error('Microsoft folder identity or child coverage is invalid')
  }
  const count = (value: unknown) => Number.isInteger(value) && Number(value) >= 0 ? Number(value) : null
  return {
    id: row.id, displayName: typeof row.displayName === 'string' ? row.displayName : null,
    parentFolderId: typeof row.parentFolderId === 'string' ? row.parentFolderId : null,
    totalItemCount: count(row.totalItemCount), unreadItemCount: count(row.unreadItemCount),
    childFolderCount: Number(row.childFolderCount), isHidden: row.isHidden === true,
  }
}
function readCache(value: unknown): MicrosoftFolderInventoryCache | null {
  const cached = record(value)
  if (cached.version !== 1 || typeof cached.last_refresh_attempt_at !== 'string' ||
    !Number.isFinite(Date.parse(cached.last_refresh_attempt_at))) return null
  const cache: MicrosoftFolderInventoryCache = { version: 1, last_refresh_attempt_at: cached.last_refresh_attempt_at,
    ...(typeof cached.refresh_error === 'string' ? { refresh_error: cached.refresh_error } : {}) }
  const snapshot = record(cached.snapshot), known = record(snapshot.well_known)
  if (typeof snapshot.fetched_at !== 'string' || !Number.isFinite(Date.parse(snapshot.fetched_at)) ||
    snapshot.coverage !== 'all_folders_including_hidden' || !Array.isArray(snapshot.folders)) return cache
  try {
    const folders = snapshot.folders.map(folder)
    const ids = new Set(folders.map(item => item.id))
    const knownIds = Object.keys(WELL_KNOWN_ROLES).map(name => known[name])
    if (ids.size !== folders.length || new Set(knownIds).size !== knownIds.length ||
      !knownIds.every(id => typeof id === 'string' && ids.has(id))) return cache
    cache.snapshot = { fetched_at: snapshot.fetched_at, coverage: 'all_folders_including_hidden',
      well_known: known as Record<WellKnownName, string>, folders }
  } catch {
    // Invalid stored metadata cannot authorize a folder identity; a later refresh must repair it.
  }
  return cache
}

async function fetchInventory(client: FolderGraphClient, get: (request: FolderGraphRequest) => Promise<unknown>): Promise<FolderInventorySnapshot> {
  const folders = new Map<string, MicrosoftMailFolder>()
  const wellKnown = {} as Record<WellKnownName, string>
  for (const name of Object.keys(WELL_KNOWN_ROLES) as WellKnownName[]) {
    const item = folder(await get(client.api(`/me/mailFolders/${name}`).select(FOLDER_FIELDS)))
    wellKnown[name] = item.id
    folders.set(item.id, item)
  }
  if (new Set(Object.values(wellKnown)).size !== Object.keys(WELL_KNOWN_ROLES).length) {
    throw new Error('Microsoft well-known mail folder identities are not distinct')
  }
  const readPages = async (path: string) => {
    let next: string | null = path
    const visited = new Set<string>()
    while (next) {
      if (visited.has(next)) throw new Error('Microsoft folder pagination repeated a page')
      visited.add(next)
      const request = client.api(next)
      const response = record(await get(visited.size === 1 ? request.select(FOLDER_FIELDS).top(200) : request))
      if (!Array.isArray(response.value)) throw new Error('Microsoft folder page is incomplete')
      for (const value of response.value) {
        const item = folder(value)
        folders.set(item.id, item)
      }
      const link = response['@odata.nextLink']
      if (link !== undefined && link !== null && typeof link !== 'string') {
        throw new Error('Microsoft folder continuation is invalid')
      }
      next = typeof link === 'string' && link ? link : null
    }
  }
  await readPages('/me/mailFolders?includeHiddenFolders=true')
  // Top-level enumeration is not the complete tree. Traverse every reported child collection,
  // including hidden folders and every continuation page; no folder/result cap is applied.
  const expanded = new Set<string>()
  while (true) {
    const pending = Array.from(folders.values()).find(item => item.childFolderCount > 0 && !expanded.has(item.id))
    if (!pending) break
    expanded.add(pending.id)
    await readPages(`/me/mailFolders/${encodeURIComponent(pending.id)}/childFolders?includeHiddenFolders=true`)
  }
  return { fetched_at: new Date().toISOString(), coverage: 'all_folders_including_hidden',
    well_known: wellKnown, folders: Array.from(folders.values()) }
}

/** Resolve and checkpoint folder metadata before message/deletion reads can fail. */
export async function prepareMicrosoftFolderInventory(input: {
  client: FolderGraphClient
  stored: unknown
  roles: Map<string, EmailFolderRole>
  persist: (cache: MicrosoftFolderInventoryCache) => Promise<void>
  observe: (metrics: MicrosoftFolderInventoryMetrics) => Promise<void>
  ensureContainer: (folder: MicrosoftMailFolder) => Promise<string>
}) {
  const now = Date.now()
  let cache = readCache(input.stored)
  const fresh = (timestamp: string) => now >= Date.parse(timestamp) && now - Date.parse(timestamp) < REFRESH_INTERVAL_MS
  let metadataCalls = 0
  let status: MicrosoftFolderInventoryMetrics['cache_status'] = 'hit'
  let reason: string | null = null
  if (!cache?.snapshot || !fresh(cache.snapshot.fetched_at)) {
    if (cache?.snapshot && fresh(cache.last_refresh_attempt_at)) {
      status = cache.snapshot ? 'refresh_backoff' : 'unavailable'
      reason = cache.refresh_error ?? 'Microsoft folder inventory has no usable snapshot; refresh is not due'
    } else {
      cache = { version: 1, last_refresh_attempt_at: new Date(now).toISOString(),
        ...(cache?.snapshot ? { snapshot: cache.snapshot } : {}) }
      // Checkpoint refresh attempts without advancing any message/deletion cursor. A cold
      // cache still uses the existing provider retry cadence; it must not add an hour-long
      // outage brake or prevent an explicit manual retry before identities are known.
      await input.persist(cache)
      let refreshed: FolderInventorySnapshot | undefined
      try {
        refreshed = await fetchInventory(input.client, async request => { metadataCalls++; return request.get() })
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error)
        cache = { ...cache, refresh_error: reason }
        await input.persist(cache)
        status = cache.snapshot ? 'stale_fallback' : 'unavailable'
      }
      if (refreshed) {
        cache = { version: 1, last_refresh_attempt_at: cache.last_refresh_attempt_at, snapshot: refreshed }
        await input.persist(cache)
        status = 'refreshed'
      }
    }
  }
  const snapshot = cache?.snapshot
  await input.observe({ cache_status: status, metadata_calls: metadataCalls,
    fetched_at: snapshot?.fetched_at ?? null, last_refresh_attempt_at: cache?.last_refresh_attempt_at ?? null,
    folder_count: snapshot?.folders.length ?? 0, reason })
  if (!snapshot) throw new Error(`Microsoft folder inventory unavailable: ${reason ?? 'no valid snapshot'}`)
  for (const [name, role] of Object.entries(WELL_KNOWN_ROLES)) {
    input.roles.set(snapshot.well_known[name as WellKnownName], role)
  }
  const folderContainers = new Map<string, string>()
  for (const item of snapshot.folders) folderContainers.set(item.id, await input.ensureContainer(item))
  return { deletedItemsFolderId: snapshot.well_known.deleteditems,
    inboxSentFolders: { inbox: snapshot.well_known.inbox, sent: snapshot.well_known.sentitems }, folderContainers }
}
