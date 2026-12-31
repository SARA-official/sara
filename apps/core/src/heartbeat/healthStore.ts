import { logMaintenanceJob } from '../jobs/logMaintenanceJob'
import { countStaleHeartbeatEmailLeasesForTenants } from '../db/repositories/emailMessage'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import type { HeartbeatEmailCanaryHealthSummary } from './rollout'
import type {
  HeartbeatLane,
  TickDispatchResult,
  HeartbeatDispatchTask,
  HeartbeatLaneDispatchResult,
} from './types'

export interface HeartbeatTickHealthRecord {
  id: string
  worker_id: string
  tick_number: number
  started_at: Date
  finished_at: Date
  duration_ms: number
  status: TickDispatchResult['status']
  lanes: TickDispatchResult['lanes']
  config: Record<string, unknown>
  created_at: Date
}

export interface StuckLeaseCounts {
  connector_fetch: number
  email_spam_scan: number
  email_gate: number
  email_enrich: number
  feed_materialize: number
  activity_aggregate: number
}

export type SchedulerDispatchResult = {
  task: HeartbeatDispatchTask
  queuedJobId: string
  results: HeartbeatLaneDispatchResult[]
}

function lockTick(db: Kysely<Database>, workerId: string, tickNumber: number) {
  return db
    .selectFrom('heartbeat_tick_health')
    .select(['id', 'lanes', 'config', sql<string>`created_at::text`.as('partition_key')])
    .where('worker_id', '=', workerId)
    .where('tick_number', '=', tickNumber)
    .forUpdate()
    .executeTakeFirstOrThrow()
}

export class HeartbeatHealthStore {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /**
   * Read the newest durable continuation emitted by one Heartbeat lane.
   *
   * Rows from releases predating cursors are deliberately skipped. A present but malformed cursor
   * is refused so the lane can fail closed for one tick and persist a clean restart cursor.
   */
  async getLatestLaneCursor(lane: HeartbeatLane): Promise<string | null> {
    const row = await this.db
      .selectFrom(
        sql<{
          lane: string
          cursor_value: unknown
          tick_created_at: Date
          tick_id: string
        }>`(
          SELECT lane, cursor_value, tick_created_at, tick_id
          FROM public.heartbeat_tick_lane_v1
        )`.as('lane_projection')
      )
      .select('cursor_value')
      .where('lane', '=', lane)
      .where('cursor_value', 'is not', null)
      .orderBy('tick_created_at', 'desc')
      .orderBy('tick_id', 'desc')
      .limit(1)
      .modifyEnd(sql`/* heartbeat_tick_health_reader_v3 */`)
      .executeTakeFirst()
    if (!row) return null

    // The SQL predicate skips missing properties. A selected JSON null is an explicit reset.
    const cursor = row.cursor_value
    if (cursor === null) return null
    const containsControlCharacter =
      typeof cursor === 'string' &&
      Array.from(cursor).some((character) => {
        const codePoint = character.codePointAt(0) ?? 0
        return codePoint <= 31 || codePoint === 127
      })
    if (
      typeof cursor !== 'string' ||
      cursor.length === 0 ||
      cursor.length > 256 ||
      containsControlCharacter
    ) {
      throw new Error('Heartbeat lane cursor is malformed')
    }
    return cursor
  }

  async persistTick(input: {
    tick: TickDispatchResult
    config: {
      schedulerState?: 'dispatching' | 'completed'
      enabled: boolean
      intervalSeconds: number
      leaseSeconds: number
      maxAttempts: number
      enabledLanes?: HeartbeatLane[]
      assetExtractEnabled?: boolean
      activityAggregateEnabled?: boolean
      objectEnrichEnabled?: boolean
      memoryFirewallEnabled?: boolean
      emailCanary: HeartbeatEmailCanaryHealthSummary
      preparedAdvanceWorkLanes?: string[]
      batchSizes: {
        connector: number
        spam: number
        gate: number
        enrich: number
        feed: number
        assetExtract: number
        activityAggregate: number
        objectEnrich: number
        memoryFirewall: number
      }
    }
  }): Promise<void> {
    const startedAt = new Date(input.tick.started_at)
    const finishedAt = new Date(input.tick.finished_at)
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime())
    const createdAt = new Date()
    try {
      await logMaintenanceJob.ensureCurrentLedgerPartitions(['heartbeat_tick_health'], createdAt)
    } catch (error) {
      console.warn('Heartbeat partition maintenance failed; continuing tick insert', error)
    }

    await this.db
      .insertInto('heartbeat_tick_health')
      .values({
        id: randomUUID(),
        worker_id: input.tick.worker_id,
        tick_number: input.tick.tick_number,
        started_at: startedAt,
        finished_at: finishedAt,
        duration_ms: durationMs,
        status: input.tick.status,
        lanes: JSON.stringify(input.tick.lanes) as any,
        config: {
          scheduler_state: input.config.schedulerState ?? 'completed',
          enabled: input.config.enabled,
          interval_seconds: input.config.intervalSeconds,
          lease_seconds: input.config.leaseSeconds,
          max_attempts: input.config.maxAttempts,
          enabled_lanes: input.config.enabledLanes ?? null,
          asset_extract_enabled: input.config.assetExtractEnabled ?? null,
          activity_aggregate_enabled: input.config.activityAggregateEnabled ?? null,
          object_enrich_enabled: input.config.objectEnrichEnabled ?? null,
          memory_firewall_enabled: input.config.memoryFirewallEnabled ?? null,
          email_canary: input.config.emailCanary,
          prepared_advance_work_lanes: input.config.preparedAdvanceWorkLanes ?? null,
          batch_sizes: input.config.batchSizes,
        },
        created_at: createdAt,
      })
      .execute()
  }

  /** Lane jobs update only their own task, under a short health-row lock (no work under it). */
  async recordDispatchResult(input: {
    workerId: string
    tickNumber: number
    task: HeartbeatDispatchTask
    results: HeartbeatLaneDispatchResult[]
    status?: TickDispatchResult['status']
    emailCanary?: HeartbeatEmailCanaryHealthSummary
    accumulate?: boolean
  }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const row = await lockTick(trx, input.workerId, input.tickNumber)
      let lanes = (Array.isArray(row.lanes) ? row.lanes : []) as TickDispatchResult['lanes']
      for (const result of input.results)
        lanes = mergeHeartbeatDispatchResult(lanes, input.task, result, input.accumulate)
      await trx
        .updateTable('heartbeat_tick_health')
        .set({
          lanes: JSON.stringify(lanes) as any,
          ...((input.status && input.status !== 'success') || lanes.some((lane) => lane.errors > 0)
            ? { status: 'partial_failure' as const }
            : {}),
          ...(input.emailCanary
            ? {
                config: {
                  ...(row.config as Record<string, unknown>),
                  email_canary: input.emailCanary,
                },
              }
            : {}),
        })
        .where('id', '=', row.id)
        // Keep PostgreSQL's timestamp precision when routing to the locked row's partition.
        .where('created_at', '=', sql<Date>`${row.partition_key}::timestamptz`)
        .modifyEnd(sql`/* heartbeat_tick_health_update_v3 */`)
        .execute()
    })
  }

  /** Finalize the scheduler and persist its skip/failure results in the same update. */
  async finishTick(
    tick: TickDispatchResult,
    dispatchResults: SchedulerDispatchResult[] = []
  ): Promise<void> {
    const finish = (db: Kysely<Database>, status: TickDispatchResult['status']) =>
      db
        .updateTable('heartbeat_tick_health')
        .set({
          config: sql`jsonb_set(config, '{scheduler_state}', '"completed"'::jsonb, true)`,
          finished_at: sql<Date>`clock_timestamp()`,
          duration_ms: sql<number>`GREATEST(0, EXTRACT(EPOCH FROM (clock_timestamp() - started_at)) * 1000)::integer`,
          ...(status !== 'success' ? { status } : {}),
        })
        .modifyEnd(sql`/* heartbeat_tick_health_update_v3 */`)

    if (dispatchResults.length === 0) {
      await finish(this.db, tick.status)
        .where('worker_id', '=', tick.worker_id)
        .where('tick_number', '=', tick.tick_number)
        .execute()
      return
    }

    await this.db.transaction().execute(async (trx) => {
      const row = await lockTick(trx, tick.worker_id, tick.tick_number)
      // Start from the locked row so outcomes already written by dispatch workers survive.
      let lanes = (Array.isArray(row.lanes) ? row.lanes : []) as TickDispatchResult['lanes']
      for (const { task, queuedJobId, results } of dispatchResults) {
        for (const result of results) {
          lanes = mergeHeartbeatDispatchResult(lanes, task, result, false, queuedJobId)
        }
      }
      const status =
        tick.status === 'success' && lanes.some((lane) => lane.errors > 0)
          ? 'partial_failure'
          : tick.status
      await finish(trx, status)
        .set({ lanes: JSON.stringify(lanes) as any })
        .where('id', '=', row.id)
        .where('created_at', '=', sql<Date>`${row.partition_key}::timestamptz`)
        .execute()
    })
  }

  async getLatestTick(): Promise<HeartbeatTickHealthRecord | null> {
    const row = await this.db
      .selectFrom('heartbeat_tick_health')
      .select([
        'id',
        'worker_id',
        'tick_number',
        'started_at',
        'finished_at',
        'duration_ms',
        'status',
        'lanes',
        'config',
        'created_at',
      ])
      .orderBy('created_at', 'desc')
      .limit(1)
      .modifyEnd(sql`/* heartbeat_tick_health_reader_v3 */`)
      .executeTakeFirst()

    if (!row) {
      return null
    }

    return {
      id: row.id,
      worker_id: row.worker_id,
      tick_number: row.tick_number,
      started_at: row.started_at,
      finished_at: row.finished_at,
      duration_ms: row.duration_ms,
      status: row.status,
      lanes: Array.isArray(row.lanes) ? (row.lanes as TickDispatchResult['lanes']) : [],
      config: (row.config ?? {}) as Record<string, unknown>,
      created_at: row.created_at,
    }
  }

  async getStuckLeaseCounts(
    thresholdSeconds = 60,
    options: { sourceCutoff?: Date | null; tenantIds?: string[] } = {}
  ): Promise<StuckLeaseCounts> {
    const tenantScope = options.tenantIds
      ? sql<boolean>`tenant_id = ANY(${options.tenantIds}::uuid[])`
      : sql<boolean>`TRUE`
    const staleBefore = new Date(Date.now() - thresholdSeconds * 1000)

    const [connector, spam, gate, enrich, feed, activityAggregate] = await Promise.all([
      this.db
        .selectFrom('integration_account')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where(tenantScope)
        .where('heartbeat_sync_enabled', '=', true)
        .where('processing_lease_until', 'is not', null)
        .where('processing_lease_until', '<', staleBefore)
        .executeTakeFirst(),
      countStaleHeartbeatEmailLeasesForTenants('spam', staleBefore, options),
      countStaleHeartbeatEmailLeasesForTenants('gate', staleBefore, options),
      countStaleHeartbeatEmailLeasesForTenants('enrich', staleBefore, options),
      countStaleHeartbeatEmailLeasesForTenants('feed', staleBefore, options),
      this.db
        .selectFrom('aggregation_checkpoints')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('state', '=', 'running')
        .where('lease_until', 'is not', null)
        .where('lease_until', '<', staleBefore)
        .executeTakeFirst(),
    ])

    return {
      connector_fetch: Number(connector?.count ?? 0),
      email_spam_scan: Number(spam?.count ?? 0),
      email_gate: Number(gate?.count ?? 0),
      email_enrich: Number(enrich?.count ?? 0),
      feed_materialize: Number(feed?.count ?? 0),
      activity_aggregate: Number(activityAggregate?.count ?? 0),
    }
  }
}

/** Refusals are per dispatch: repeated callbacks take max; distinct refill batches sum. */
function mergeClaimRefusals(
  values: Array<HeartbeatLaneDispatchResult['claims_refused']>,
  combine: (left: number, right: number) => number
): NonNullable<HeartbeatLaneDispatchResult['claims_refused']> {
  const merged: NonNullable<HeartbeatLaneDispatchResult['claims_refused']> = {}
  for (const value of values) for (const [lane, reasons] of Object.entries(value ?? {})) {
    const target = merged[lane] ??= {}
    for (const [reason, count] of Object.entries(reasons)) target[reason] = combine(target[reason] ?? 0, count)
  }
  return merged
}

/** Preserve cursor-bearing results and aggregate the gate's ordinary and recovery jobs honestly. */
export function mergeHeartbeatDispatchResult(
  lanes: TickDispatchResult['lanes'],
  task: HeartbeatDispatchTask,
  result: HeartbeatLaneDispatchResult,
  accumulate = false,
  queuedJobId?: string
): TickDispatchResult['lanes'] {
  return lanes.map((lane) => {
    if (lane.lane !== result.lane) return lane
    const previous = lane.dispatches?.[task]
    // A scheduler receipt can only replace the placeholder it originally scheduled.
    if (
      queuedJobId !== undefined &&
      (previous?.dispatch_job_id !== queuedJobId || previous?.status !== 'queued')
    ) {
      return lane
    }
    let next = { ...previous, ...result }
    if (accumulate && result.dispatch_job_id) {
      // Processor catch and the Worker failed event can report the same dispatch with a
      // later refill between them. Keep per-dispatch counters, not just the last ID.
      const counters = (value: HeartbeatLaneDispatchResult) => ({
        discovered: value.discovered, claimed: value.claimed, enqueued: value.enqueued,
        errors: value.errors, status: value.status, claims_refused: value.claims_refused,
      })
      const batches = { ...(previous?.refill_batches ??
        (previous?.dispatch_job_id ? { [previous.dispatch_job_id]: counters(previous) } : {})) }
      const prior = batches[result.dispatch_job_id]
      const current = counters(result)
      if (prior) {
        for (const key of ['discovered', 'claimed', 'enqueued', 'errors'] as const)
          current[key] = Math.max(prior[key], current[key])
        current.claims_refused = mergeClaimRefusals([prior.claims_refused, current.claims_refused], Math.max)
        if (prior.status === 'failed') current.status = 'failed'
      }
      batches[result.dispatch_job_id] = current
      const all = Object.values(batches)
      next = {
        ...next, refill_batches: batches,
        discovered: all.reduce((sum, value) => sum + value.discovered, 0),
        claimed: all.reduce((sum, value) => sum + value.claimed, 0),
        enqueued: all.reduce((sum, value) => sum + value.enqueued, 0),
        errors: all.reduce((sum, value) => sum + value.errors, 0),
        claims_refused: mergeClaimRefusals(all.map(value => value.claims_refused), (a, b) => a + b),
        ...(all.some((value) => value.status === 'failed') ? { status: 'failed' as const } : {}),
      }
    }
    const dispatches = { ...lane.dispatches, [task]: next }
    const results = Object.values(dispatches).filter(
      (value): value is HeartbeatLaneDispatchResult => value !== undefined
    )
    const primary = dispatches[lane.lane as HeartbeatDispatchTask] ?? result
    const status = results.some((value) => value.status === 'failed')
      ? 'failed'
      : results.some((value) => value.status === 'queued')
        ? 'queued'
        : results.every((value) => value.status === 'skipped')
          ? 'skipped'
          : 'ran'
    return {
      ...primary,
      lane: lane.lane,
      dispatches,
      discovered: results.reduce((sum, value) => sum + value.discovered, 0),
      claimed: results.reduce((sum, value) => sum + value.claimed, 0),
      enqueued: results.reduce((sum, value) => sum + value.enqueued, 0),
      errors: results.reduce((sum, value) => sum + value.errors, 0),
      claims_refused: mergeClaimRefusals(results.map(value => value.claims_refused), (a, b) => a + b),
      status,
      skip_reason: status === 'skipped' ? primary.skip_reason : undefined,
      ...(results.find((value) => value.error)
        ? { error: results.find((value) => value.error)!.error }
        : {}),
    }
  })
}

export function createHeartbeatHealthStore(db?: Kysely<Database>): HeartbeatHealthStore {
  return new HeartbeatHealthStore(db)
}
