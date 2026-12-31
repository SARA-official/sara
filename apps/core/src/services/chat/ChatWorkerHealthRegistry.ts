/**
 * The worker-health rows, read from the database but not on every message.
 *
 * Admission asked `runtime_instance_heartbeat` whether an AI-employee worker was alive once per
 * posted message, synchronously, before the message row even existed. That is one round trip on the
 * path whose latency the user feels directly, spent re-reading a value that changes on a 30-second
 * heartbeat interval.
 *
 * **This is a cache of that table, not a second source of truth.** The rows here are the rows the
 * writer wrote; nothing in this process forms its own opinion about whether a worker is alive. That
 * distinction is not stylistic: the API and the worker are separate processes (`core_api` is
 * stamped in `server.ts`, `core_worker` in `workers/index.ts`), so an in-process registry fed by
 * the heartbeat writer would, in the API process, be fed by nothing at all and would refuse every
 * message. The table is how the two processes speak; this only stops asking it so often.
 *
 * The freshness decision is deliberately NOT cached — only the rows are. Callers re-evaluate the
 * 45-second window against `last_seen_at` and the current clock every time, so a worker that dies
 * falls out of the window at exactly the same instant it does today, no matter how old the cached
 * rows are. Cache age can therefore delay noticing a worker that came *back*, which is a liveness
 * question, and never extend the window for one that went *away*, which is the safety question.
 *
 * And even the liveness case is handled rather than tolerated: when the cached rows no longer pass
 * the caller's own check, this re-reads before answering. So a healthy steady state costs no round
 * trip, and an unhealthy one costs exactly the round trip it costs today before it refuses.
 */
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { resolveCapturedInteractiveObserverQueueNames } from '../../queues/runtimeQueueNames'

const AI_EMPLOYEE_WORKER_FRESHNESS_MS = 45_000

/** Read the heartbeat table directly for the Stream and Health probes. */
export async function hasFreshAiEmployeeWorkerOwner(params: {
  db: Kysely<Database>
  now?: Date
}): Promise<boolean> {
  const now = params.now ?? new Date()
  const seenAfter = new Date(now.getTime() - AI_EMPLOYEE_WORKER_FRESHNESS_MS)
  const observedQueues = resolveCapturedInteractiveObserverQueueNames('ai_employee_chat')
  const result = await sql<{ available: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM runtime_instance_heartbeat
      WHERE runtime_role = 'core_worker'
        AND status = 'running'
        AND last_seen_at >= ${seenAfter}
        AND queues && ${sql.val(observedQueues)}::text[]
    ) AS available
  `.execute(params.db)

  return result.rows[0]?.available === true
}

export interface ChatWorkerHeartbeatRow {
  status: string
  last_seen_at: Date
  queues: string[]
}

/**
 * How long a cached read is served without a background re-read.
 *
 * An order of magnitude below the 30-second heartbeat refresh interval, so the rows a caller sees
 * are effectively the rows in the table, and far below the 45-second freshness window so cache age
 * is never the thing that decides an admission.
 */
export const CHAT_WORKER_HEALTH_CACHE_MS = 5_000

export class ChatWorkerHealthRegistry {
  private rows: ChatWorkerHeartbeatRow[] | null = null
  private readAtMs = 0
  private inFlight: Promise<ChatWorkerHeartbeatRow[]> | null = null

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly nowMs: () => number = () => Date.now()
  ) {}

  /**
   * The heartbeat rows, re-reading only when the answer would otherwise be wrong or stale.
   *
   * `isUsable` is the caller's own freshness check, passed in rather than reimplemented here so
   * there is exactly one definition of what a healthy worker is, and it stays in the service that
   * has to justify it.
   *
   * Throws only when there is nothing to answer with — no cached rows and a failed read. A failure
   * while rows are already cached is left to age out through the window instead of turning a
   * transient database blip into a refused message.
   */
  async read(
    isUsable: (rows: ChatWorkerHeartbeatRow[]) => boolean
  ): Promise<ChatWorkerHeartbeatRow[]> {
    const cached = this.rows
    if (!cached) return this.refresh()

    if (!isUsable(cached)) {
      // Never refuse a turn on the strength of rows that are merely old. Re-read first: if the
      // worker really is gone the caller refuses anyway, having spent what it spends today.
      try {
        return await this.refresh()
      } catch {
        return cached
      }
    }

    if (this.nowMs() - this.readAtMs >= CHAT_WORKER_HEALTH_CACHE_MS) {
      // Serve now, re-read behind the request. The rows are usable by the caller's own check, so
      // waiting for a fresher copy of the same answer would be latency spent on nothing.
      void this.refresh().catch(() => undefined)
    }
    return cached
  }

  /** Drop the cache. For tests and for a process that wants its next read to hit the table. */
  reset(): void {
    this.rows = null
    this.readAtMs = 0
    this.inFlight = null
  }

  private refresh(): Promise<ChatWorkerHeartbeatRow[]> {
    // Single-flight: a burst of messages arriving on a cold or stale cache is one read, not one
    // read each. Without this the fix would remove a round trip per message and add them back
    // under exactly the concurrency it was built for.
    this.inFlight ??= this.load().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  private async load(): Promise<ChatWorkerHeartbeatRow[]> {
    const rows = await this.db
      .selectFrom('runtime_instance_heartbeat')
      .select(['status', 'last_seen_at', 'queues'])
      .where('runtime_role', '=', 'core_worker')
      .orderBy('last_seen_at', 'desc')
      .limit(20)
      .execute()
    this.rows = rows as ChatWorkerHeartbeatRow[]
    this.readAtMs = this.nowMs()
    return this.rows
  }
}
