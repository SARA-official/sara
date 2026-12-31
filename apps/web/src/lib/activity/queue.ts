import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthenticatedAuthHeaders } from '@/lib/auth-utils'
import {
  createActivityEventStore,
  type ActivityEventStore,
  type StoredActivityEvent,
} from './storage'

const MAX_BATCH_SIZE = 50
const MAX_QUEUE_SIZE = 500

type AuthHeaders = Awaited<ReturnType<typeof getAuthenticatedAuthHeaders>>

interface QueueDependencies {
  store: ActivityEventStore | null
  getAuthHeaders: (options?: { forceRefresh?: boolean }) => Promise<AuthHeaders>
  send: typeof fetch
  apiBaseUrl: () => string
  online: () => boolean
  warn: (message: string, details?: unknown) => void
}

/** The account in the access token, so the one Core will write the events to. */
function personOf(headers: NonNullable<AuthHeaders>): string | null {
  try {
    const payload = headers.Authorization.split('.')[1].replace(/-/gu, '+').replace(/_/gu, '/')
    const { sub } = JSON.parse(atob(payload)) as { sub?: unknown }
    return typeof sub === 'string' ? sub : null
  } catch {
    return null
  }
}

export class DurableActivityQueue {
  private person: string | null = null
  private discarded = false
  private events = new Map<string, StoredActivityEvent>()
  private writes = new Map<string, Promise<void>>()
  private hydrated = false
  private hydration: Promise<void> | null = null
  private flushing: Promise<void> | null = null
  private blockedAuthorization: string | null = null

  constructor(private readonly dependencies: QueueDependencies) {}

  async restore(): Promise<void> {
    if (this.hydrated) return
    if (!this.hydration) {
      this.hydration = (async () => {
        const stored = (await this.dependencies.store?.list()) ?? []
        // From a page before this one, without a name: nobody can say whose they are.
        const nameless = stored.filter((event) => !event.__person)
        await this.dependencies.store?.remove(nameless.map((event) => event.client_event_id))
        for (const event of stored) {
          if (!event.__person) continue
          if (!this.events.has(event.client_event_id)) this.events.set(event.client_event_id, event)
        }
        this.hydrated = true
      })().catch((error) => {
        this.hydrated = true
        this.dependencies.warn('failed to restore the durable activity queue', error)
      })
    }
    await this.hydration
  }

  setPerson(accountId: string): void {
    this.person = accountId
    this.discarded = false
  }

  /** The session is over. Views that close afterwards add nothing more. */
  async discard(): Promise<void> {
    this.discarded = true
    this.person = null
    const pending = [...this.writes.values()]
    this.events.clear()
    await Promise.all(pending)
    await this.dependencies.store?.clear().catch((error) =>
      this.dependencies.warn('failed to empty the activity store', error))
  }

  enqueue(event: StoredActivityEvent): void {
    if (this.discarded || this.events.has(event.client_event_id)) return
    if (this.person) event.__person = this.person
    this.events.set(event.client_event_id, event)
    const write = (this.dependencies.store?.put(event) ?? Promise.resolve())
      .catch((error) => this.dependencies.warn('failed to persist an activity event', error))
      .finally(() => this.writes.delete(event.client_event_id))
    this.writes.set(event.client_event_id, write)

    if (this.events.size > MAX_QUEUE_SIZE) {
      const overflow = [...this.events.values()].find((candidate) => !candidate.__critical)
      if (overflow) {
        this.events.delete(overflow.client_event_id)
        void this.dependencies.store?.quarantine(overflow, 'queue_capacity')
      }
    }
  }

  private async awaitWrites(events: StoredActivityEvent[]): Promise<void> {
    await Promise.all(events.map((event) => this.writes.get(event.client_event_id)))
  }

  private request(
    events: StoredActivityEvent[],
    headers: NonNullable<AuthHeaders>
  ): Promise<Response> {
    const body = {
      events: events.map(({ __retry_count: _retry, __critical: _critical, __person: _person, ...event }) => event),
    }
    return this.dependencies.send(`${this.dependencies.apiBaseUrl()}/api/activity-events/batch`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      cache: 'no-store',
      keepalive: events.length <= 10,
    })
  }

  private async poisonIndex(response: Response): Promise<number | null> {
    if (response.status !== 400) return null
    try {
      const body = (await response.clone().json()) as {
        error_code?: unknown
        invalid_index?: unknown
      }
      return body.error_code === 'INVALID_BATCH_EVENT' && Number.isInteger(body.invalid_index)
        ? (body.invalid_index as number)
        : null
    } catch {
      return null
    }
  }

  private async flushInternal(): Promise<void> {
    await this.restore()
    if (!this.dependencies.online()) return

    while (this.events.size > 0) {
      let headers = await this.dependencies.getAuthHeaders()
      if (!headers) return
      if (headers.Authorization === this.blockedAuthorization) return
      this.blockedAuthorization = null
      const person = personOf(headers)
      const foreign = [...this.events.values()].filter((event) => event.__person && event.__person !== person)
      if (foreign.length > 0) {
        const ids = foreign.map((event) => event.client_event_id)
        for (const id of ids) this.events.delete(id)
        await this.dependencies.store?.remove(ids)
        continue
      }

      const batch = [...this.events.values()]
        .sort((left, right) => left.occurred_at.localeCompare(right.occurred_at))
        .slice(0, MAX_BATCH_SIZE)
      await this.awaitWrites(batch)

      let response = await this.request(batch, headers)
      if (response.status === 401) {
        headers = await this.dependencies.getAuthHeaders({ forceRefresh: true })
        if (!headers || personOf(headers) !== person) return
        response = await this.request(batch, headers)
        if (response.status === 401) {
          this.blockedAuthorization = headers.Authorization
          return
        }
      }

      // Signed out while this was on its way: nothing may be stored again.
      if (this.discarded) return

      if (response.ok) {
        const ids = batch.map((event) => event.client_event_id)
        for (const id of ids) this.events.delete(id)
        await this.dependencies.store?.remove(ids)
        continue
      }

      const invalidIndex = await this.poisonIndex(response)
      if (invalidIndex !== null && invalidIndex >= 0 && invalidIndex < batch.length) {
        const poison = batch[invalidIndex]
        this.events.delete(poison.client_event_id)
        await this.dependencies.store?.quarantine(poison, 'invalid_batch_event')
        this.dependencies.warn('quarantined an invalid activity event', {
          clientEventId: poison.client_event_id,
          invalidIndex,
        })
        continue
      }

      for (const event of batch) {
        event.__retry_count = (event.__retry_count ?? 0) + 1
        await this.dependencies.store?.put(event)
      }
      throw new Error(`activity batch failed: ${response.status}`)
    }
  }

  flush(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.flushInternal()
        .catch((error) =>
          this.dependencies.warn('activity flush failed; events remain queued', error)
        )
        .finally(() => (this.flushing = null))
    }
    return this.flushing
  }
}

export function createDurableActivityQueue(warn: QueueDependencies['warn']): DurableActivityQueue {
  return new DurableActivityQueue({
    store: createActivityEventStore(),
    getAuthHeaders: (options) => getAuthenticatedAuthHeaders(options),
    send: (...args) => fetch(...args),
    apiBaseUrl: getApiBaseUrl,
    online: () => typeof navigator === 'undefined' || navigator.onLine !== false,
    warn,
  })
}
