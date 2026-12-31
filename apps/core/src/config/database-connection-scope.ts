import { beginLogolyticsSpan } from '../observability/logolytics'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { SingleConnectionProvider, type ConnectionProvider, type DatabaseConnection } from 'kysely'
import { recordStepDatabaseScopeHold, recordStepDatabaseScopeQueueWait, recordStepDatabaseScopeLeaseState, currentStepDatabaseScopeProducer, type StepScopeLeaseHolder } from '../ai-employees/canonical/runtime/stepTimings'
import { currentDatabaseCallClass, isDisconnectedReadTransactionConnection, isReadOnlyDatabaseConsumer } from './database-query-access'

interface ConnectionLease {
  provider: Promise<SingleConnectionProvider>
  release: () => void
  released: Promise<void>
  inUse: boolean
  holder?: StepScopeLeaseHolder
  idleReturn?: ReturnType<typeof setImmediate>
}

interface LeaseAssignment { lease: ConnectionLease; assignedAt: number; queued: boolean; blockingHolders?: string }

interface ConnectionLeaseGroup {
  leases: ConnectionLease[]
  waiting: Array<{
    readOnly: boolean
    phase: string
    callClass: string
    traffic: DatabaseTrafficContext
    queued: boolean
    assigned: boolean
    blockingHolders?: string
    resolve: (assignment: LeaseAssignment) => void
  }>
  exclusiveActive: boolean
}

export type DatabaseTrafficClass = 'chat' | 'background'

interface DatabaseTrafficContext {
  readonly trafficClass: DatabaseTrafficClass
  chatTurnId: string | null
}

const backgroundTraffic: Readonly<DatabaseTrafficContext> = { trafficClass: 'background', chatTurnId: null }

// Separate from tenant ALS: authentication replaces the tenant store during a request.
// This context only describes traffic. The physical client applies the same server-owned GUCs.
const connectionScopes = new AsyncLocalStorage<{ scope?: DatabaseConnectionScope; traffic: DatabaseTrafficContext; chatLifecycle?: boolean }>()
const activeConsumers = new AsyncLocalStorage<{ scope: DatabaseConnectionScope; active: boolean }>()

export function getDatabaseTrafficContext(): Readonly<DatabaseTrafficContext> {
  return connectionScopes.getStore()?.traffic ?? backgroundTraffic
}

/**
 * The scope whose single write slot a plain statement started here will use. Undefined inside a
 * transaction or a lifecycle checkout: those own their connection and their statement order.
 */
export function currentDatabaseWriteScope(): DatabaseConnectionScope | undefined {
  const store = connectionScopes.getStore()
  if (!store?.scope?.isOpen || store.chatLifecycle || activeConsumers.getStore()?.active) return undefined
  return store.scope
}

/** Only terminal writes, failure handling and worker liveness use the chat worker reserve. */
export function withChatLifecycleCheckout<T>(work: () => T): T {
  return connectionScopes.run({ ...connectionScopes.getStore(), traffic: getDatabaseTrafficContext(), chatLifecycle: true }, work)
}

/** An authorized route can learn its turn ID after it has already checked out a client. */
export function setDatabaseScopeChatTurnId(chatTurnId: string): void {
  const traffic = connectionScopes.getStore()?.traffic
  if (traffic?.trafficClass === 'chat') traffic.chatTurnId = chatTurnId
}

/** Set traffic identity around work without changing which operation owns its leases. */
export function withDatabaseTrafficContext<T>(traffic: DatabaseTrafficContext, fn: () => T): T {
  return connectionScopes.run({ scope: connectionScopes.getStore()?.scope, traffic }, fn)
}

/** Owns a checkout for a finite HTTP/DB step or interactive chat turn, never durable background work. */
export class DatabaseConnectionScope {
  private closed = false
  private leases = new Map<ConnectionProvider, ConnectionLeaseGroup>()
  private pending = new Set<Promise<unknown>>()
  private retiredLeases: Promise<void>[] = []
  private externalWaits = 0
  private closing?: Promise<void>

  constructor(private readonly maxConnectionsPerProvider: 1 | 2 | 3 | 4 = 1) {
    if (![1, 2, 3, 4].includes(maxConnectionsPerProvider)) {
      throw new RangeError('Database connection scope capacity must be between one and four.')
    }
  }

  get isOpen(): boolean { return !this.closed }

  run<T>(fn: () => T, traffic = connectionScopes.getStore()?.traffic ?? { ...backgroundTraffic }): T {
    return connectionScopes.run({ scope: this, traffic }, fn)
  }

  provideConnection<T>(root: ConnectionProvider, consumer: (connection: DatabaseConnection) => Promise<T>): Promise<T> {
    // A global db call from inside a transaction used to acquire an independent
    // connection. Keep that behavior instead of joining it to the transaction or
    // deadlocking behind the outer consumer's SingleConnectionProvider lock.
    const parent = activeConsumers.getStore()
    if (this.closed) return root.provideConnection(consumer)
    if (parent?.scope === this && parent.active) {
      return root.provideConnection(connection => this.runConsumer(connection, consumer))
    }
    let group = this.leases.get(root)
    if (!group) {
      group = { leases: [], waiting: [], exclusiveActive: false }
      this.leases.set(root, group)
    }
    const operation = this.consume(root, group, consumer)
    this.pending.add(operation)
    void operation.then(() => this.pending.delete(operation), () => this.pending.delete(operation))
    return operation
  }

  private async consume<T>(
    root: ConnectionProvider,
    group: ConnectionLeaseGroup,
    consumer: (connection: DatabaseConnection) => Promise<T>
  ): Promise<T> {
    const readOnly = isReadOnlyDatabaseConsumer()
    const callClass = currentDatabaseCallClass()
    const held = recordStepDatabaseScopeHold(readOnly, callClass)
    const traceWait = beginLogolyticsSpan('sara.db.scope.wait')
    const traffic = getDatabaseTrafficContext()
    const phase = currentStepDatabaseScopeProducer()
    const assignment = this.borrow(root, group, readOnly, callClass, phase, traffic, traceWait !== undefined)
    const admitted = recordStepDatabaseScopeQueueWait(group.leases.length, readOnly, callClass, traffic.trafficClass)
    // Await the assignment in the original caller context. A lease released by
    // another actor/branch must not supply that actor's tenant or timing ALS.
    const { lease, assignedAt, queued, blockingHolders } = await assignment
    admitted({ assignedAt, queued })
    traceWait?.({ 'sara.db.scope.queued': queued, 'sara.db.scope.assigned_ms': assignedAt,
      'sara.db.caller_phase': phase, ...(blockingHolders !== undefined ? {
      'sara.db.call_class': callClass,
      'sara.db.scope.blocking_holders_at_enqueue': blockingHolders,
    } : {}) })
    let connection: DatabaseConnection | undefined
    try {
      const provider = await lease.provider
      return await provider.provideConnection(reserved => {
        connection = reserved
        return this.runConsumer(reserved, consumer)
      })
    } finally {
      // Diagnostics must neither retain a lease nor mask the consumer's error.
      try { held(assignedAt) } catch { /* Timing storage is not execution authority. */ }
      const holder = lease.holder
      lease.holder = undefined
      lease.inUse = false
      if (!readOnly) group.exclusiveActive = false
      // A server-side transaction timeout closes the physical connection. Retire
      // the pinned lease before a queued consumer can inherit it.
      const retired = connection && isDisconnectedReadTransactionConnection(connection)
        ? this.retireLease(group, lease)
        : undefined
      // Provider callbacks still use the same read/write admission gate. During
      // external waits their completed queries return clients instead of parking them.
      this.assignWaiting(root, group)
      // Consecutive DB awaits can reuse the checkout in the current event-loop turn. Return it
      // once that burst is idle, rather than clear/apply between each adjacent statement while
      // an unrelated model/outbox wait is active. The next external boundary still returns all
      // unused clients before its callback starts.
      // Sibling reads, ranking and model calls can outlive this burst by tens of seconds.
      // Keep adjacent statement reuse, but never park an idle chat checkout behind them.
      if (!retired && (this.externalWaits > 0 || traffic.trafficClass === 'chat')) this.returnWhenIdle(group, lease)
      if (holder) holder.releasedAt = performance.now()
      if (retired) await retired
    }
  }

  private runConsumer<T>(connection: DatabaseConnection,
    consumer: (connection: DatabaseConnection) => Promise<T>): Promise<T> {
    const marker = { scope: this, active: true }
    return activeConsumers.run(marker, async () => {
      try { return await consumer(connection) }
      finally { marker.active = false }
    })
  }

  private borrow(
    root: ConnectionProvider, group: ConnectionLeaseGroup, readOnly: boolean, callClass: string,
    phase: string, traffic: DatabaseTrafficContext, traceWait: boolean,
  ): Promise<LeaseAssignment> {
    return new Promise<LeaseAssignment>(resolve => {
      const waiter: ConnectionLeaseGroup['waiting'][number] = {
        readOnly, phase, callClass, traffic, queued: false, assigned: false, resolve,
      }
      group.waiting.push(waiter)
      this.assignWaiting(root, group)
      // Still waiting after synchronous scheduling means admission really had
      // no eligible client; Promise continuation delay alone is not slot wait.
      if (waiter.assigned) return
      waiter.queued = true
      if (traceWait) {
        // An exclusive waiter needs the active exclusive holder to finish even
        // if a client is free. Otherwise every occupied slot blocks admission.
        const needsExclusiveHolder = !readOnly && group.exclusiveActive
        waiter.blockingHolders = JSON.stringify(group.leases.flatMap(({ holder }) =>
          holder && (!needsExclusiveHolder || !holder.readOnly)
            ? [{ phase: holder.phase, call_class: holder.callClass }] : []))
      }
    })
  }

  private assignWaiting(root: ConnectionProvider, group: ConnectionLeaseGroup): void {
    while (group.waiting.length) {
      // One logical write/unknown/transaction consumer at a time, on whichever
      // client is free. Pinning it to client 0 would make a free fourth client
      // useless while a long SELECT happens to occupy client 0.
      const index = group.waiting.findIndex(waiter => waiter.readOnly || !group.exclusiveActive)
      if (index < 0) return
      const next = group.waiting[index]!
      let lease = group.leases.find(candidate => !candidate.inUse)
      if (!lease && group.leases.length < this.maxConnectionsPerProvider) {
        // A releaser can admit another caller. The physical checkout belongs to the waiter.
        lease = withDatabaseTrafficContext(next.traffic, () => this.createLease(root))
        group.leases.push(lease)
      }
      if (!lease) return
      if (lease.idleReturn) {
        clearImmediate(lease.idleReturn)
        lease.idleReturn = undefined
      }
      group.waiting.splice(index, 1)
      lease.inUse = true
      if (!next.readOnly) group.exclusiveActive = true
      next.assigned = true
      const assignedAt = performance.now()
      lease.holder = { phase: next.phase, callClass: next.callClass, readOnly: next.readOnly, assignedAt }
      next.resolve({ lease, assignedAt, queued: next.queued, blockingHolders: next.blockingHolders })
    }
  }

  private createLease(root: ConnectionProvider): ConnectionLease {
    let ready!: (provider: SingleConnectionProvider) => void
    let failed!: (error: unknown) => void
    let release!: () => void
    const provider = new Promise<SingleConnectionProvider>((resolve, reject) => { ready = resolve; failed = reject })
    const untilClosed = new Promise<void>(resolve => { release = resolve })
    const released = root.provideConnection(async connection => {
      ready(new SingleConnectionProvider(connection))
      await untilClosed
    })
    // Acquisition can fail before close(); both promises must already have handlers.
    void released.catch(failed)
    void provider.catch(() => {})
    return { provider, release, released, inUse: false }
  }

  private retireLease(group: ConnectionLeaseGroup, lease: ConnectionLease): Promise<void> {
    if (lease.idleReturn) {
      clearImmediate(lease.idleReturn)
      lease.idleReturn = undefined
    }
    const index = group.leases.indexOf(lease)
    if (index >= 0) {
      group.leases.splice(index, 1)
      lease.release()
      this.retiredLeases.push(lease.released)
    }
    return lease.released
  }

  private returnWhenIdle(group: ConnectionLeaseGroup, lease: ConnectionLease): void {
    if (lease.idleReturn || lease.inUse || this.closed) return
    lease.idleReturn = setImmediate(() => {
      lease.idleReturn = undefined
      if (!this.closed && !lease.inUse) {
        // retireLease retains the rejection for drain(); no detached unhandled rejection.
        void this.retireLease(group, lease).catch(() => undefined)
      }
    })
    lease.idleReturn.unref()
  }

  async duringExternalWait<T>(work: () => Promise<T>, timingPrefix: string): Promise<T> {
    this.externalWaits += 1
    try {
      let released = 0
      for (;;) {
        const releases: Promise<void>[] = []
        for (const group of this.leases.values()) {
          for (const lease of [...group.leases]) {
            // A live transaction/connection callback owns this lease until it returns.
            if (!lease.inUse) releases.push(this.retireLease(group, lease))
          }
        }
        if (!releases.length) break
        released += releases.length
        await Promise.all(releases)
        // Another active callback may have finished during the return. Sweep again before the
        // external callback starts, so only still-active consumers can remain at this boundary.
      }
      const held = [...this.leases.values()].reduce((sum, group) => sum + group.leases.length, 0)
      const holders = [...this.leases.values()].flatMap(group =>
        group.leases.flatMap(lease => lease.holder ? [lease.holder] : []))
      const finish = recordStepDatabaseScopeLeaseState(timingPrefix, held, released, holders)
      try { return await work() }
      finally { finish() }
    } finally {
      this.externalWaits -= 1
    }
  }

  close(): Promise<void> {
    // Synchronous: detached work cannot reuse/revive a scope while cleanup awaits IO.
    this.closed = true
    return this.closing ??= this.drain()
  }

  private async drain(): Promise<void> {
    // Consumers admitted before close retain their own transaction/lease fence.
    await Promise.allSettled([...this.pending])
    const leases = [...this.leases.values()].flatMap(group => group.leases)
    for (const lease of leases) {
      if (lease.idleReturn) clearImmediate(lease.idleReturn)
      lease.release()
    }
    const released = await Promise.allSettled([...this.retiredLeases, ...leases.map(lease => lease.released)])
    this.leases.clear()
    this.retiredLeases = []
    const failed = released.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
  }
}

/** Select authority at checkout, before a scope borrows its per-pool lease. Transactions stay pinned. */
export class RequestConnectionProvider implements ConnectionProvider {
  constructor(
    private readonly root: ConnectionProvider,
    private readonly platformAdminProvider?: () => ConnectionProvider,
    private readonly lifecycleProvider?: ConnectionProvider
  ) {}

  provideConnection<T>(consumer: (connection: DatabaseConnection) => Promise<T>): Promise<T> {
    const root = getDatabaseTenantContext()?.isPlatformAdmin && this.platformAdminProvider
      ? this.platformAdminProvider()
      : this.root
    const context = connectionScopes.getStore()
    if (context?.chatLifecycle && root === this.root && this.lifecycleProvider) {
      // A pinned transaction already has this checkout. Independent nested work must
      // never wait for the very same reserved client or inherit its transaction.
      return connectionScopes.run({ ...context, chatLifecycle: false }, () =>
        this.lifecycleProvider!.provideConnection(consumer))
    }
    const scope = context?.scope
    return scope ? scope.provideConnection(root, consumer) : root.provideConnection(consumer)
  }
}

/** One-client HTTP/SSE steps by default; an explicit bounded set for interactive turns. */
export async function withDatabaseConnectionScope<T>(
  fn: () => Promise<T>,
  options: { maxConnectionsPerProvider?: 1 | 2 | 3 | 4; trafficClass?: DatabaseTrafficClass; chatTurnId?: string | null } = {}
): Promise<T> {
  const current = connectionScopes.getStore()
  const inherited = current?.traffic ?? backgroundTraffic
  const trafficClass = options.trafficClass ?? inherited.trafficClass
  const traffic = options.trafficClass === undefined && options.chatTurnId === undefined
    ? undefined
    : {
        trafficClass,
        chatTurnId: options.chatTurnId === undefined && trafficClass === inherited.trafficClass
          ? inherited.chatTurnId : options.chatTurnId ?? null,
      }
  if (current?.scope?.isOpen) return traffic ? withDatabaseTrafficContext(traffic, fn) : fn()
  const scope = new DatabaseConnectionScope(options.maxConnectionsPerProvider ?? 1)
  try { return await scope.run(fn, traffic) }
  finally { await scope.close() }
}

/** Already-detached background work keeps tenant authority, but owns its own leases. */
export function withoutDatabaseConnectionScope<T>(fn: () => T): T {
  return connectionScopes.exit(() => activeConsumers.exit(fn))
}

/** Release only unused clients; preserve transactions, tenant binding and the write gate. */
export function withIdleDatabaseConnectionsReleased<T>(
  work: () => Promise<T>, timingPrefix: string
): Promise<T> {
  const scope = connectionScopes.getStore()?.scope
  if (scope?.isOpen) return scope.duringExternalWait(work, timingPrefix)
  recordStepDatabaseScopeLeaseState(timingPrefix, 0, 0)
  return work()
}


/** A finite operation may use global reads while its caller holds a different transaction.
 * Reuse an ordinary one-client scope without joining that transaction or changing any GUC checks.
 */
export async function withIndependentDatabaseConnectionScope<T>(work: () => Promise<T>): Promise<T> {
  const scope = new DatabaseConnectionScope()
  try { return await scope.run(work) }
  finally { await scope.close() }
}
