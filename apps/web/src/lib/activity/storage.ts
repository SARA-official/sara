/**
 * Smoke, reachability-canary and auto-swap browsers load pages as the owner; they are not visits.
 * They set `localStorage['sara-synthetic']='1'` (init script); any WebDriver-automated browser
 * (`navigator.webdriver`) counts as well, so a helper that forgets the flag is still ignored.
 */
export function isSyntheticBrowser(): boolean {
  try {
    if (typeof navigator !== 'undefined' && navigator.webdriver === true) return true
    return typeof localStorage !== 'undefined' && localStorage.getItem('sara-synthetic') === '1'
  } catch {
    return false
  }
}


export interface StoredActivityEvent {
  client_event_id: string
  occurred_at: string
  __retry_count?: number
  __critical?: boolean
  /** The account that was signed in. Never sent, and nothing is sent under another account. */
  __person?: string
  [key: string]: unknown
}

export interface ActivityEventStore {
  list(): Promise<StoredActivityEvent[]>
  put(event: StoredActivityEvent): Promise<void>
  remove(ids: string[]): Promise<void>
  quarantine(event: StoredActivityEvent, reason: string): Promise<void>
  clear(): Promise<void>
}

const DATABASE_NAME = 'sara-activity'
const DATABASE_VERSION = 1
const QUEUE_STORE = 'events'
const QUARANTINE_STORE = 'quarantine'

export class IndexedDbActivityEventStore implements ActivityEventStore {
  private database: Promise<IDBDatabase> | null = null

  private open(): Promise<IDBDatabase> {
    if (this.database) return this.database
    this.database = new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(QUEUE_STORE)) {
          db.createObjectStore(QUEUE_STORE, { keyPath: 'client_event_id' })
        }
        if (!db.objectStoreNames.contains(QUARANTINE_STORE)) {
          db.createObjectStore(QUARANTINE_STORE, { keyPath: 'client_event_id' })
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    return this.database
  }

  private async transaction<T>(
    storeName: string,
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<T> | void
  ): Promise<T | undefined> {
    const db = await this.open()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode)
      const request = action(transaction.objectStore(storeName))
      let result: T | undefined
      if (request) request.onsuccess = () => (result = request.result)
      transaction.oncomplete = () => resolve(result)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  }

  async list(): Promise<StoredActivityEvent[]> {
    return (
      (await this.transaction<StoredActivityEvent[]>(QUEUE_STORE, 'readonly', (store) =>
        store.getAll()
      )) ?? []
    ).sort((left, right) => left.occurred_at.localeCompare(right.occurred_at))
  }

  async put(event: StoredActivityEvent): Promise<void> {
    await this.transaction(QUEUE_STORE, 'readwrite', (store) => store.put(event))
  }

  async remove(ids: string[]): Promise<void> {
    if (ids.length === 0) return
    const db = await this.open()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(QUEUE_STORE, 'readwrite')
      const store = transaction.objectStore(QUEUE_STORE)
      for (const id of ids) store.delete(id)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  }

  async clear(): Promise<void> {
    for (const name of [QUEUE_STORE, QUARANTINE_STORE]) await this.transaction(name, 'readwrite', (store) => void store.clear())
  }

  async quarantine(event: StoredActivityEvent, reason: string): Promise<void> {
    const db = await this.open()
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([QUEUE_STORE, QUARANTINE_STORE], 'readwrite')
      transaction.objectStore(QUEUE_STORE).delete(event.client_event_id)
      transaction.objectStore(QUARANTINE_STORE).put({
        ...event,
        quarantined_at: new Date().toISOString(),
        quarantine_reason: reason,
      })
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  }
}

export function createActivityEventStore(): ActivityEventStore | null {
  return typeof indexedDB === 'undefined' ? null : new IndexedDbActivityEventStore()
}
