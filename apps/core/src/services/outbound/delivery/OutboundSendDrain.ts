import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { TickDispatchResult } from '../../../heartbeat/types'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import type { OutboundSendService } from '../../OutboundSendService'
import { OUTBOUND_MAX_TOTAL_ATTEMPTS, resolveOutboundRetryPolicy } from './retryPolicy'

/**
 * Automatic drain of queued outbound sends, registered as the heartbeat lane
 * `outbound.send_drain`.
 *
 * It sends real mail, so it is OFF unless the worker environment sets
 * `HEARTBEAT_OUTBOUND_DRAIN_ENABLED=true` (owner decision D8) AND the lane passes the heartbeat
 * lane gate. Nothing in the repository sets that variable.
 *
 * Double-send guard: discovery only picks senders; every send is claimed inside
 * `OutboundSendService.processQueued` with `FOR UPDATE SKIP LOCKED` plus a conditional
 * `queued|failed → sending` update and an absolute lease, so two workers draining at once claim
 * disjoint rows. A lease that expires mid-dispatch becomes `delivery_unknown` and is never
 * re-selected. There is no exactly-once promise across the provider boundary.
 */
export const OUTBOUND_DRAIN_ACTIVATION_ENV = 'HEARTBEAT_OUTBOUND_DRAIN_ENABLED' as const
export const OUTBOUND_DRAIN_LANE = 'outbound.send_drain' as const

type HeartbeatLaneResult = TickDispatchResult['lanes'][number]

/** Bounded work per tick: senders visited, and sends per sender. */
export const OUTBOUND_DRAIN_MAX_ACTORS = 10
export const OUTBOUND_DRAIN_MAX_SENDS_PER_ACTOR = 10

export function isOutboundDrainActivated(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[OUTBOUND_DRAIN_ACTIVATION_ENV] === 'true'
}

export interface OutboundDrainResult {
  due: number
  actors: number
  processed: number
  failed: number
  stopped: number
  errors: number
}

const PLATFORM_WORKER = {
  tenantId: null,
  userId: null,
  tenantRole: 'platform_worker',
  isPlatformAdmin: true,
} as const

export async function drainOutboundSends(input: {
  db: Kysely<Database>
  service: Pick<OutboundSendService, 'processQueued' | 'expireAbandonedLeases'>
  maxActors?: number
  maxSendsPerActor?: number
}): Promise<OutboundDrainResult> {
  const maxActors = Math.max(1, Math.min(input.maxActors ?? OUTBOUND_DRAIN_MAX_ACTORS, 50))
  const perActor = Math.max(
    1,
    Math.min(input.maxSendsPerActor ?? OUTBOUND_DRAIN_MAX_SENDS_PER_ACTOR, 25)
  )
  // Leases of every tenant expire to delivery_unknown first, so no stale `sending` row lingers.
  await runWithDatabaseTenantContext(PLATFORM_WORKER, () => input.service.expireAbandonedLeases())
  const due = await runWithDatabaseTenantContext(PLATFORM_WORKER, () =>
    sql<{ tenant_id: string; user_id: string; due: string }>`
      SELECT tenant_id, user_id, count(*)::text AS due
      FROM public.outbound_send
      WHERE request_id IS NOT NULL
        AND ((send_status = 'queued' AND retry_count < ${OUTBOUND_MAX_TOTAL_ATTEMPTS}
            AND (next_retry_at IS NULL OR next_retry_at <= clock_timestamp()))
          OR (send_status = 'failed' AND retry_eligible = true
            AND next_retry_at IS NOT NULL AND next_retry_at <= now()
            AND retry_count < ${resolveOutboundRetryPolicy().maxAttempts}))
      GROUP BY tenant_id, user_id
      ORDER BY min(created_at), tenant_id, user_id
      LIMIT ${maxActors}
    `.execute(input.db)
  )
  const result: OutboundDrainResult = {
    due: due.rows.reduce((sum, row) => sum + Number(row.due), 0),
    actors: due.rows.length,
    processed: 0,
    failed: 0,
    stopped: 0,
    errors: 0,
  }
  for (const actor of due.rows) {
    // Each sender's sends run under that tenant and user, as the send route would.
    const context = {
      tenantId: actor.tenant_id,
      userId: actor.user_id,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    }
    try {
      const outcome = await runWithDatabaseTenantContext(context, () =>
        input.service.processQueued({
          tenant_id: actor.tenant_id,
          user_id: actor.user_id,
          limit: perActor,
        })
      )
      result.processed += outcome.processed
      result.failed += outcome.failed
      if (outcome.stopped_reason) result.stopped += 1
    } catch {
      result.errors += 1
    }
  }
  return result
}

/** Heartbeat step for `outbound.send_drain`; mirrors the other scheduled control lanes. */
export async function runOutboundSendDrainHeartbeatStep(input: {
  job: { log: (message: string) => unknown }
  tickNumber: number
  enabled: boolean
  runDrain: () => Promise<OutboundDrainResult>
}): Promise<HeartbeatLaneResult> {
  const lane = OUTBOUND_DRAIN_LANE
  if (!input.enabled) {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Skipped by heartbeat lane gate`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    }
  }
  try {
    const result = await input.runDrain()
    if (result.due > 0 || result.errors > 0) {
      input.job.log(
        `[Heartbeat Tick ${input.tickNumber}] ${lane}: due=${result.due} senders=${result.actors} sent=${result.processed} not_sent=${result.failed} stopped=${result.stopped} errors=${result.errors}`
      )
    }
    return {
      lane,
      discovered: result.due,
      claimed: result.processed + result.failed,
      enqueued: result.processed,
      errors: result.errors,
      status: result.errors > 0 ? 'failed' : 'ran',
      ...(result.errors > 0 ? { error: 'outbound_send_drain_partial_failure' } : {}),
    }
  } catch {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Error - outbound drain failed`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 1,
      status: 'failed',
      error: 'outbound_send_drain_failed',
    }
  }
}
