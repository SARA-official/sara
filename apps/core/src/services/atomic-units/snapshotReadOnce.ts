import { sql, type Kysely } from 'kysely'
import { currentStepTimingsSnapshot, recordStepTiming } from '../../ai-employees/canonical/runtime/stepTimings'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'

/**
 * Identical reads inside one registered REPEATABLE READ, READ ONLY transaction run once.
 *
 * Without writes, the same statement with the same parameters returns the same rows for the
 * whole transaction, so every caller of the same key gets the answer its own read would have
 * returned. The table lives exactly as long as the registration; an unregistered connection
 * (pool, another transaction, a derived Kysely instance) always reads fresh.
 */
type RegisteredReadSnapshot = { reads: Map<string, Promise<unknown>>; parts: Promise<void> }
const snapshots = new WeakMap<object, RegisteredReadSnapshot>()
const REUSE_METRIC = 'context.memory.snapshot_reuse_calls'

/** Only the opener of a repeatable-read, read-only transaction may register it. */
export async function withRegisteredReadSnapshot<T>(trx: object, work: () => Promise<T>): Promise<T> {
  if (snapshots.has(trx)) return work()
  snapshots.set(trx, { reads: new Map(), parts: Promise.resolve() })
  try {
    return await work()
  } finally {
    snapshots.delete(trx)
  }
}

/**
 * Read on a second connection that sees exactly the caller's snapshot. PostgreSQL hands the snapshot
 * over, so both connections return the same rows and share one table of answers. Savepoints stay
 * with their own connection. The outer promise ends with the export, which a savepoint would refuse.
 *
 * The caller already holds one connection. Waiting for a second one while others do the same could
 * leave every connection held and none free. So a second one is used only when it is free now. No
 * answer means that nothing was read: the caller then reads on its own connection, in its own order.
 * `take` asks for the answer when the caller needs it. A second connection that is still not there by
 * then is given up at once, not after the pool's time limit.
 */
export async function readBesideSnapshot<DB, T>(root: Kysely<DB>, trx: Kysely<DB>, read: (db: Kysely<DB>) => Promise<T>,
  hasFreeConnection: () => boolean): Promise<{ result: Promise<{ value: T } | undefined>; take: () => Promise<{ value: T } | undefined> } | undefined> {
  const shared = snapshots.get(trx)
  if (!shared || !trx.isTransaction || root.isTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
  if (!hasFreeConnection()) return undefined
  const { rows: [exported] } = await readOncePerSnapshot(trx, 'pg_export_snapshot',
    () => sql<{ id: string }>`SELECT pg_export_snapshot() AS id`.execute(trx))
  if (!exported || !/^[0-9A-F]+(?:-[0-9A-F]+)+$/i.test(exported.id)) throw new Error('READ_SNAPSHOT_EXPORT_FAILED')
  if (!hasFreeConnection()) return undefined
  let started = false, givenUp = false
  const result: Promise<{ value: T } | undefined> = executeReadOnlyDatabaseTransaction(root, async sibling => {
    if (givenUp) return undefined
    // Must be the first statement. SET takes no bind value, and the ID was checked above.
    await sql.raw(`SET TRANSACTION SNAPSHOT '${exported.id}'`).execute(sibling)
    if (givenUp) return undefined
    started = true
    snapshots.set(sibling, { reads: shared.reads, parts: Promise.resolve() })
    try { return { value: await read(sibling) } } finally { snapshots.delete(sibling) }
  }, 'repeatable read').catch(error => {
    if (started) throw error
    return undefined
  })
  void result.catch(() => undefined)
  return { result, take: async () => {
    if (!started) givenUp = true
    return givenUp ? undefined : result
  } }
}

export function isRegisteredReadSnapshot(db: unknown): boolean {
  return typeof db === 'object' && db !== null && snapshots.has(db)
}

/** Function name plus every input of the read; object keys are sorted, array order is kept. */
export function snapshotReadKey(name: string, inputs: unknown): string {
  return `${name}:${JSON.stringify(inputs, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value)}`
}

export function readOncePerSnapshot<T>(db: unknown, readKey: string, read: () => Promise<T>): Promise<T> {
  const snapshot = typeof db === 'object' && db !== null ? snapshots.get(db) : undefined
  if (!snapshot) return read()
  // The database authority (the four tenant-context GUCs) is part of every key.
  const actor = getDatabaseTenantContext()
  const key = snapshotReadKey('authority', [actor?.tenantId ?? null, actor?.userId ?? null,
    actor?.tenantRole ?? null, actor?.isPlatformAdmin ?? null, actor?.accessFacts, actor?.canonicalAgentOperation]) + `|${readKey}`
  const existing = snapshot.reads.get(key)
  if (existing) {
    recordStepTiming(REUSE_METRIC, (currentStepTimingsSnapshot()[REUSE_METRIC] ?? 0) + 1)
    return existing as Promise<T>
  }
  let pending: Promise<T>
  try { pending = read() } catch (error) { return Promise.reject(error) }
  // Every caller already waiting gets the same rejection. A later caller reads itself, so one
  // part's failed statement never becomes another part's answer.
  const promise = pending.catch((error: unknown) => {
    if (snapshot.reads.get(key) === promise) snapshot.reads.delete(key)
    throw error
  })
  snapshot.reads.set(key, promise)
  return promise
}

/**
 * One memory part of a registered snapshot inside its own SAVEPOINT. An SQL error rolls back to
 * that savepoint only, so the other parts still read and each failed part keeps its own reason.
 * Savepoints of one connection nest, so the parts of one snapshot take turns on it; their
 * statements share that one connection either way. An unregistered connection runs as before.
 */
export function readSnapshotPart<DB, T>(db: Kysely<DB>, read: (db: Kysely<DB>) => Promise<T>): Promise<T> {
  const snapshot = snapshots.get(db)
  if (!snapshot) return read(db)
  const run = snapshot.parts.then(async () => {
    await sql`savepoint chat_memory_part`.execute(db)
    let value: T
    try {
      value = await read(db)
    } catch (error) {
      await sql`rollback to savepoint chat_memory_part; release savepoint chat_memory_part`.execute(db)
      throw error
    }
    try {
      await sql`release savepoint chat_memory_part`.execute(db)
    } catch {
      // The part answered from its own failure handling, but a statement left the transaction aborted.
      await sql`rollback to savepoint chat_memory_part; release savepoint chat_memory_part`.execute(db)
    }
    return value
  })
  snapshot.parts = run.then(() => undefined, () => undefined)
  return run
}
