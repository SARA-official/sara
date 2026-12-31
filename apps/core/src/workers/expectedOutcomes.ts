/**
 * Plan 21.5 (R-019, S4-07/S4-08): expected outcomes must not fill the BullMQ failed store, and a PostgreSQL
 * serialization conflict (40001) heals itself instead of becoming a failed job.
 *
 *   no_match               Kysely NoResultError ("no result"): a fenced update/lookup found no row, i.e. the work item
 *                          moved on (lease taken over, row gone). Nothing to retry.
 *   tenant_locked          the tenant is locked/suspended: the job has nothing to do until it is unlocked.
 *   serialization_conflict SQLSTATE 40001: retried in-process at most SERIALIZATION_CONFLICT_MAX_RETRIES times with
 *                          jitter; if it persists the job FAILS with a message that names the reason and the counter.
 *
 * The first two complete the job with a small result object `{ expected_outcome, ... }` (BullMQ keeps it as a
 * completed job's return value, not in `failed`). Every occurrence is counted in a Redis hash per queue
 * (`sara:queue-outcomes:<queue>`) which the process view's queue table reads.
 */

export type ExpectedOutcomeClass = 'no_match' | 'tenant_locked' | 'serialization_conflict'
export type OutcomeCounterField =
  | 'no_match'
  | 'tenant_locked'
  | 'serialization_conflict_retried'
  | 'serialization_conflict_exhausted'

/** Visible limits (shown in the failure message and the queue table). */
export const SERIALIZATION_CONFLICT_MAX_RETRIES = 3
export const SERIALIZATION_CONFLICT_JITTER_MS = Object.freeze({ min: 50, max: 400 })

/** Producers that know an outcome is expected can throw this instead of a plain Error. */
export class ExpectedOutcomeError extends Error {
  constructor(
    readonly outcome: 'no_match' | 'tenant_locked',
    message: string
  ) {
    super(message)
    this.name = 'ExpectedOutcomeError'
  }
}

export class SerializationConflictExhaustedError extends Error {
  readonly code = 'SERIALIZATION_CONFLICT_EXHAUSTED'
  constructor(
    readonly retries: number,
    cause: unknown
  ) {
    super(
      `SERIALIZATION_CONFLICT_EXHAUSTED: PostgreSQL 40001 persisted after ${retries} in-process retries (limit ${SERIALIZATION_CONFLICT_MAX_RETRIES}); last error: ${
        cause instanceof Error ? cause.message.slice(0, 160) : String(cause).slice(0, 160)
      }`
    )
    this.name = 'SerializationConflictExhaustedError'
    this.cause = cause
  }
}

export interface ExpectedOutcomeResult {
  expected_outcome: Exclude<ExpectedOutcomeClass, 'serialization_conflict'>
  message: string
}

function chain(error: unknown): { name?: unknown; code?: unknown; message?: unknown }[] {
  const out: { name?: unknown; code?: unknown; message?: unknown }[] = []
  let current: unknown = error
  for (let i = 0; i < 5 && current && typeof current === 'object'; i++) {
    out.push(current as { name?: unknown; code?: unknown; message?: unknown })
    current = (current as { cause?: unknown }).cause
  }
  return out
}

export function classifyExpectedOutcome(error: unknown): ExpectedOutcomeClass | null {
  if (error instanceof SerializationConflictExhaustedError) return null
  for (const e of chain(error)) {
    if (e instanceof ExpectedOutcomeError) return e.outcome
    const message = typeof e.message === 'string' ? e.message : ''
    if (
      e.code === '40001' ||
      /could not serialize access/iu.test(message) ||
      /\(40001\)/u.test(message)
    )
      return 'serialization_conflict'
    if (e.name === 'NoResultError' || message === 'no result') return 'no_match'
    if (
      e.code === 'TENANT_LOCKED' ||
      e.code === 'TENANT_SUSPENDED' ||
      /\btenant\b[^.]{0,40}\b(locked|suspended)\b/iu.test(message)
    )
      return 'tenant_locked'
  }
  return null
}

export function expectedOutcomeCounterKey(queueName: string): string {
  return `sara:queue-outcomes:${queueName}`
}

export interface ExpectedOutcomeHooks {
  queueName: string
  /** Increment a counter; failures must never break the job. */
  record?: (queueName: string, field: OutcomeCounterField) => Promise<void> | void
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

export function serializationJitterMs(attempt: number, random: () => number = Math.random): number {
  const { min, max } = SERIALIZATION_CONFLICT_JITTER_MS
  const span = Math.min(max, min * 2 ** attempt)
  return Math.round(min + random() * (span - min))
}

export async function runWithExpectedOutcomes<T>(
  fn: () => Promise<T>,
  hooks: ExpectedOutcomeHooks
): Promise<T | ExpectedOutcomeResult> {
  const sleep =
    hooks.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const record = async (field: OutcomeCounterField) => {
    try {
      await hooks.record?.(hooks.queueName, field)
    } catch {
      /* counters are telemetry, never a reason to fail a job */
    }
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      const outcome = classifyExpectedOutcome(error)
      if (outcome === 'serialization_conflict') {
        if (attempt < SERIALIZATION_CONFLICT_MAX_RETRIES) {
          await record('serialization_conflict_retried')
          await sleep(serializationJitterMs(attempt, hooks.random))
          continue
        }
        await record('serialization_conflict_exhausted')
        throw new SerializationConflictExhaustedError(attempt, error)
      }
      if (outcome) {
        await record(outcome)
        return {
          expected_outcome: outcome,
          message:
            error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
        }
      }
      throw error
    }
  }
}

/** Redis-backed counter used by the workers (best effort). */
export async function incrementOutcomeCounter(
  connection: { hincrby(key: string, field: string, increment: number): Promise<unknown> },
  queueName: string,
  field: OutcomeCounterField
): Promise<void> {
  await connection.hincrby(expectedOutcomeCounterKey(queueName), field, 1)
}

export async function readOutcomeCounters(
  connection: { hgetall(key: string): Promise<Record<string, string>> },
  queueName: string
): Promise<Partial<Record<OutcomeCounterField, number>>> {
  const raw = await connection.hgetall(expectedOutcomeCounterKey(queueName))
  const out: Partial<Record<OutcomeCounterField, number>> = {}
  for (const field of [
    'no_match',
    'tenant_locked',
    'serialization_conflict_retried',
    'serialization_conflict_exhausted',
  ] as const) {
    const value = Number(raw?.[field])
    if (Number.isFinite(value) && value > 0) out[field] = value
  }
  return out
}
