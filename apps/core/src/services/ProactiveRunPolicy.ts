import * as agentSessionRepository from '../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { DatabaseConnectionScope, withIdleDatabaseConnectionsReleased } from '../config/database-connection-scope'

/** B duration policy (9.15):
 * Preparation 60s and knowledge/asset fallback 300s: removed for B; null creates no timer.
 * runtimeDeadlineAt: executor already supplies null for B; Chat keeps its existing deadline.
 * Queue age 900s: exempt B; waiting behind owner Chat is not a failed wake.
 * No-progress 120s / warning 45s: keep liveness checks, with progress heartbeats during preparation.
 * Provider call 600s: keep one connection's transfer timeout, never a total run deadline.
 * No step limit for B. Lease renewal 20s, user stop and daily limit still apply.
 * Worker concurrency 2: capacity, not a duration limit. B has no separate cost deadline.
 * No module state or cross-request cache; callers must preserve null as no deadline.
 */
export function proactiveMaxIterations(binding: unknown, defaultMaxIterations: number): number {
  return binding ? Infinity : defaultMaxIterations
}

export function proactiveChatPreparationDeadlineAt(
  binding: unknown, startedAtMs: number, runtimeDeadlineAt: number | null, defaultMaxMs: number
): number | null {
  return binding ? null : Math.min(startedAtMs + defaultMaxMs, runtimeDeadlineAt ?? Infinity)
}

export function proactiveFallbackDeadlineAt(
  binding: unknown, startedAtMs: number, jobHardMs: number
): number | null {
  return binding ? null : startedAtMs + jobHardMs
}

/** A malformed setting is not a B exemption; this read never throws binding-validation errors. */
export async function proactiveQueueWaitExempt(
  db: Kysely<Database>, tenantId: string, threadId: string
): Promise<boolean> {
  const row = await agentSessionRepository.readProactiveRunPolicyBinding(agentSessionRepository.agentSessionScope(tenantId, db), threadId)
  const value = row?.value as Record<string, unknown> | null | undefined
  return !!row && !!value &&
    ['sara.proactive.settings.v1', 'sara.proactive.settings.v2'].includes(String(value.schema)) &&
    value.thread_id === threadId &&
    ['agent_id', 'session_id'].every(key => typeof value[key] === 'string' && value[key].length > 0)
}

export function proactiveProviderCallTimeoutMs(): number { return 600_000 }

/** Preparation owns this timer until completion/stop; it stamps liveness, never a duration limit. */
export function startProactivePreparationHeartbeat(
  binding: unknown, emit: () => Promise<unknown>, shouldStop: () => boolean
): ReturnType<typeof setInterval> | null {
  if (!binding) return null
  let pending = false
  const timer = setInterval(() => {
    if (shouldStop()) { clearInterval(timer); return }
    if (pending) return
    pending = true
    void emit().catch(() => undefined).finally(() => { pending = false })
  }, 15_000)
  timer.unref?.()
  return timer
}

/** Historic wake details are freshly checked only in this window, plus the active carrier. */
export const PROACTIVE_REVALIDATED_WAKE_CARRIERS = 3

export interface ProactiveYieldDependencies {
  db: Kysely<Database>
  tenantId: string
  requestedByUserId?: string | null
  threadId: string
  runId: string
  /** The canonical cancellation/lease fence throws its original typed error. */
  throwIfStopped: () => Promise<void>
  stampProgress: (pausedMs: number, resumed: boolean) => Promise<unknown>
}

/** Cooperatively yield at a B step boundary, retaining the run, actions and renewal timer.
 * Polling and progress use short scopes; no pool checkout is parked during the wait.
 * A stale/dead foreground turn cannot hold B forever. There is no pause deadline.
 */
export async function proactiveYieldToInteractive(
  binding: unknown, deps: ProactiveYieldDependencies
): Promise<void> {
  if (!binding || !deps.requestedByUserId) return
  await withIdleDatabaseConnectionsReleased(async () => {
    let pausedAt: number | null = null
    let lastStampAt: number | null = null
    for (;;) {
      const scope = new DatabaseConnectionScope()
      const waiting = await scope.run(async () => {
        try {
          await deps.throwIfStopped()
          const foreground = await deps.db.selectFrom('chat_turn').select('id')
            .where('tenant_id', '=', deps.tenantId)
            .where('requested_by_user_id', '=', deps.requestedByUserId!)
            .where('thread_id', '!=', deps.threadId)
            .where('status', 'in', ['queued', 'dispatching', 'running'])
            .where('updated_at', '>', sql<Date>`clock_timestamp() - interval '5 minutes'`)
            .executeTakeFirst()
          const now = Date.now()
          if (!foreground) {
            if (pausedAt !== null) await deps.stampProgress(now - pausedAt, true).catch(() => undefined)
            return false
          }
          if (pausedAt === null) pausedAt = now
          if (lastStampAt === null || now - lastStampAt >= 15_000) {
            // Match preparation heartbeats: a progress publication failure cannot discard B work.
            await deps.stampProgress(now - pausedAt, false).catch(() => undefined)
            lastStampAt = now
          }
          return true
        } finally { await scope.close() }
      })
      if (!waiting) return
      // Cancellation is checked every poll by the existing run fence, at most one second away.
      await new Promise<void>(resolve => setTimeout(resolve, 1_000))
    }
  }, 'turn.proactive_yield')
}

/** Keep the ordinary Chat boundary callback synchronous with its existing invocation. */
export function proactiveYieldThen<T>(
  binding: unknown, deps: ProactiveYieldDependencies, next: () => Promise<T>
): Promise<T> {
  if (!binding) return next()
  return proactiveYieldToInteractive(binding, deps).then(next)
}
