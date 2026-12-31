import { sql, type Kysely, type Transaction } from 'kysely'

import { findAIBudgetExceededError } from '../../ai-runtime/usage/budget/errors'
import {
  PROVIDER_KEY_ISSUE_NOTIFY_REASONS,
  classifyProviderKeyIssue,
  type ProviderFailureDetail,
  type ProviderKeyIssue,
} from '../../ai-runtime/usage/providerKeyIssue'
import type { Database } from '../../config/database'

/**
 * A refusal by the tenant's enforced AI budget is not an attempt (finding F38, 2026-10-08).
 *
 * The budget is a visible, owner-set limit that paces background work. Before this, a refusal was
 * settled like any failed call: the attempt counted, the retry ladder ran (30 s, 120 s), and the
 * third refusal ended the job in `permanent_error` without one provider call and with nothing to
 * pick it up the next day. A hold instead gives the claim back, refunds the attempt, and parks the
 * job until the refusing budget period ends, with the typed reason below on the row.
 */
export const PREPARED_WORK_BUDGET_WAITING_REASON = 'AI_BUDGET_EXHAUSTED' as const

/**
 * Codes this codebase itself assigns to a budget refusal. A provider never writes these fields:
 * `code` on a prepared-work failure is set by the settling lane, not copied from a response.
 */
const BUDGET_REFUSAL_CODE = /(^|_)AI_BUDGET_(EXHAUSTED|EXCEEDED)$|^EMAIL_EXTRACTION_BUDGET_EXCEEDED$/

export function isPreparedWorkBudgetRefusal(input: {
  error?: Record<string, unknown> | null
  cause?: unknown
}): boolean {
  if (findAIBudgetExceededError(input.cause)) return true
  const code = input.error?.code
  return typeof code === 'string' && BUDGET_REFUSAL_CODE.test(code)
}

/** The period end the refusing boundary reported, when the original error is still at hand. */
export function preparedWorkBudgetResumeHint(cause: unknown): Date | null {
  return findAIBudgetExceededError(cause)?.resumeAt ?? null
}

/**
 * Start of the next UTC day. Last resort only, used when neither the error nor a stored
 * reservation names the refusing period; it is the `day` branch of `app_reserve_ai_budget`
 * (`date_trunc('day', started_at AT TIME ZONE 'UTC') + INTERVAL '1 day'`), the shortest period a
 * policy can have. Waking a job early costs nothing: a further refusal parks it again.
 */
export function nextUtcDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1))
}

/**
 * When a budget-held job may run again: the end of the latest enforced period that refused.
 *
 * Order of sources: (1) the hint carried by the refusal itself; (2) the tenant's own reservation
 * rows of the last minutes -- every refused request leaves one per policy with the decision and
 * the `period_end` the reservation function computed, so the period arithmetic is read, not
 * repeated here; (3) the next UTC day.
 */
export async function resolvePreparedWorkBudgetResumeAt(
  db: Kysely<Database> | Transaction<Database>,
  input: { tenantId: string; now: Date; hint?: Date | null }
): Promise<Date> {
  const hint = input.hint
  if (hint instanceof Date && hint.getTime() > input.now.getTime()) return hint
  try {
    const since = new Date(input.now.getTime() - 15 * 60_000)
    const result = await sql<{ resume_at: Date | string | null }>`
      SELECT max(period_end) AS resume_at
        FROM ai_budget_reservation
       WHERE tenant_id = ${input.tenantId}::uuid
         AND policy_mode = 'enforce'
         AND period_start <= ${input.now}
         AND period_end > ${input.now}
         AND reserved_at >= ${since}
         AND (decision_would_block
              OR decision_known_liability_micros >= decision_limit_micros)
    `.execute(db)
    const value = result.rows[0]?.resume_at
    const stored = value ? new Date(value) : null
    if (stored && Number.isFinite(stored.getTime()) && stored.getTime() > input.now.getTime()) {
      return stored
    }
  } catch {
    // The hold must not fail because the lookup did; fall through to the shortest period.
  }
  return nextUtcDayStart(input.now)
}

/**
 * Why a prepared job waits without having used an attempt. One vocabulary for every hold, so the
 * row, the requirement and the inventory read the same word.
 *
 *  - `AI_BUDGET_EXHAUSTED`       the tenant's enforced AI budget refused the call (F38)
 *  - `EMAIL_SOURCE_NOT_PREPARED` the mail's clean-body segments are not written yet (F50)
 *  - `PROVIDER_KEY_ISSUE`        the provider refused the stored key: quota used up, billing
 *                                required, or the key is rejected (F49)
 */
export const PREPARED_WORK_SOURCE_WAITING_REASON = 'EMAIL_SOURCE_NOT_PREPARED' as const
export const PREPARED_WORK_INFRASTRUCTURE_WAITING_REASON = 'EMAIL_SOURCE_INFRASTRUCTURE_WAITING' as const
export const PREPARED_WORK_ROLLOUT_WAITING_REASON = 'EMAIL_MATERIALIZATION_NOT_RELEASED' as const
export const PREPARED_WORK_PROVIDER_KEY_WAITING_REASON = 'PROVIDER_KEY_ISSUE' as const

export type PreparedWorkWaitingReason =
  | typeof PREPARED_WORK_INFRASTRUCTURE_WAITING_REASON
  | typeof PREPARED_WORK_ROLLOUT_WAITING_REASON
  | typeof PREPARED_WORK_BUDGET_WAITING_REASON
  | typeof PREPARED_WORK_SOURCE_WAITING_REASON
  | typeof PREPARED_WORK_PROVIDER_KEY_WAITING_REASON

/**
 * Whether a failed provider call is the KEY's problem, read from what the provider answered: the
 * single classifier of `ai-runtime/usage/providerKeyIssue.ts`, limited to the reasons a person has
 * to act on (quota exhausted, billing required, credential invalid). A short rate limit is not one
 * -- it passes by itself and stays an ordinary retry.
 *
 * Such a failure says nothing about the job, so it must not use one of its attempts: three jobs'
 * worth of attempts were gone in 2.5 minutes while the key was out of quota (finding F49).
 */
export function preparedWorkProviderKeyIssue(cause: unknown): ProviderKeyIssue | null {
  const seen = new Set<unknown>()
  let current: unknown = cause
  for (let depth = 0; current && depth < 8 && !seen.has(current); depth += 1) {
    seen.add(current)
    if (typeof current === 'object') {
      const record = current as Record<string, unknown>
      const status = [record.status, record.statusCode, record.httpStatus].find(
        (value): value is number => typeof value === 'number'
      )
      if (status !== undefined) {
        const attached =
          record.providerDetail && typeof record.providerDetail === 'object'
            ? (record.providerDetail as ProviderFailureDetail)
            : null
        const symbolic = [record.code, record.type].find(
          (value): value is string => typeof value === 'string'
        )
        const issue = classifyProviderKeyIssue({
          httpStatus: status,
          detail: attached ?? {
            errorStatus: symbolic ?? null,
            message:
              `${typeof record.message === 'string' ? record.message : ''} ${symbolic ?? ''}`.trim(),
            retryAfterMs: retryAfterMs(record.headers),
          },
        })
        return issue && PROVIDER_KEY_ISSUE_NOTIFY_REASONS.has(issue.reason) ? issue : null
      }
      current = record.cause
    } else {
      current = null
    }
  }
  return null
}

function retryAfterMs(headers: unknown): number | null {
  let raw: unknown = null
  if (headers && typeof (headers as { get?: unknown }).get === 'function') {
    raw = (headers as { get(name: string): unknown }).get('retry-after')
  } else if (headers && typeof headers === 'object') {
    raw = (headers as Record<string, unknown>)['retry-after']
  }
  const seconds = Number(raw)
  return raw !== null && raw !== '' && Number.isFinite(seconds) && seconds > 0
    ? Math.ceil(seconds * 1000)
    : null
}

/**
 * When a job held for a key problem is looked at again: the usual ladder over the holds so far,
 * or the time the provider itself named if that is later -- never more than a day ahead, because
 * the notification asks a person to fix the key and the job should notice soon after.
 */
export function preparedWorkProviderKeyResumeAt(
  now: Date,
  waitCount: number,
  issue: Pick<ProviderKeyIssue, 'retryAfterMs'> | null
): Date {
  const ladder = preparedWorkHoldBackoff(now, waitCount)
  const named =
    issue?.retryAfterMs && issue.retryAfterMs > 0
      ? new Date(now.getTime() + Math.min(issue.retryAfterMs, 24 * 60 * 60 * 1000))
      : null
  return named && named.getTime() > ladder.getTime() ? named : ladder
}

const HOLD_CLASS: Record<PreparedWorkWaitingReason, string> = {
  EMAIL_SOURCE_INFRASTRUCTURE_WAITING: 'execution',
  EMAIL_MATERIALIZATION_NOT_RELEASED: 'execution',
  AI_BUDGET_EXHAUSTED: 'rate_limit',
  PROVIDER_KEY_ISSUE: 'provider',
  EMAIL_SOURCE_NOT_PREPARED: 'execution',
}

/**
 * Wait before a held job is looked at again when nothing names a time: the lanes' usual ladder
 * (30 s doubling) over the number of holds so far, capped at 15 minutes.
 */
export function preparedWorkHoldBackoff(now: Date, waitCount: number): Date {
  const seconds = Math.min(30 * 2 ** Math.max(0, Math.min(waitCount, 10)), 15 * 60)
  return new Date(now.getTime() + seconds * 1000)
}

/** Holds already recorded on a job row (`metrics_json.waiting_count`). */
export function preparedWorkWaitCount(metrics: unknown): number {
  const value =
    metrics && typeof metrics === 'object'
      ? Number((metrics as Record<string, unknown>).waiting_count)
      : Number.NaN
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

export function preparedWorkBudgetHoldError(input: {
  resumeAt: Date
  now: Date
  sourceCode?: string | null
  reason?: PreparedWorkWaitingReason
}): Record<string, unknown> {
  const reason = input.reason ?? PREPARED_WORK_BUDGET_WAITING_REASON
  return {
    code: reason,
    class: HOLD_CLASS[reason],
    retryable: true,
    attempt_counted: false,
    waiting_until: input.resumeAt.toISOString(),
    waiting_since: input.now.toISOString(),
    ...(input.sourceCode && input.sourceCode !== reason ? { source_code: input.sourceCode } : {}),
    message: reason,
  }
}

export function preparedWorkBudgetHoldMetrics(input: {
  resumeAt: Date
  now: Date
  reason?: PreparedWorkWaitingReason
  /** Holds so far including this one; drives the backoff of holds without a named time. */
  waitCount?: number
}): Record<string, unknown> {
  return {
    waiting_reason: input.reason ?? PREPARED_WORK_BUDGET_WAITING_REASON,
    waiting_until: input.resumeAt.toISOString(),
    waiting_since: input.now.toISOString(),
    ...(input.waitCount !== undefined ? { waiting_count: input.waitCount } : {}),
  }
}

/**
 * Parks the other waiting jobs of the same kind until the same moment, so the worker does not
 * claim each of them once just to collect the same refusal (one claim, one refused reservation and
 * one failed attempt row per job and tick otherwise).
 *
 * Same kind = same tenant, lane, lane registry and `job_version` (the lane variant): those jobs
 * make the same model call under the same budget. Only `run_after` moves, and only forward;
 * status, attempt and `error_json` of the siblings are untouched, so nothing is recorded as failed
 * that did not run. Raising the budget during the period does not wake them -- they start at
 * `waiting_until`.
 *
 * Requirement-tracked jobs only. The predicate is written to be served by
 * `idx_prepared_job_tenant_lane_admission_v1` (partial on `requirement_id IS NOT NULL`); measured
 * on Demo 2026-10-08: 13 ms for 239 rows, against 18.5 s for the same selection joined on the held
 * row, which reads all of `prepared_job`. An untracked lane (the object wiki) has no such index,
 * so its jobs are parked one at a time, as they are refused.
 */
export async function deferPreparedWorkBudgetSiblings(
  db: Kysely<Database> | Transaction<Database>,
  input: {
    tenantId: string
    preparedJobId: string
    lane: string
    laneRegistryHash: string
    jobVersion: string
    tracked: boolean
    resumeAt: Date
    now: Date
    /** Budget (default) or provider key: both hit every waiting job of the same kind alike. */
    reason?: PreparedWorkWaitingReason
  }
): Promise<number> {
  if (!input.tracked) return 0
  const metrics = JSON.stringify(
    preparedWorkBudgetHoldMetrics({ resumeAt: input.resumeAt, now: input.now, reason: input.reason })
  )
  const result = await sql<{ id: string }>`
    UPDATE prepared_job
       SET run_after = ${input.resumeAt},
           metrics_json = prepared_job.metrics_json || ${metrics}::jsonb
     WHERE tenant_id = ${input.tenantId}::uuid
       AND lane_registry_hash = ${input.laneRegistryHash}
       AND lane = ${input.lane}
       AND status IN ('pending', 'retry_scheduled')
       AND run_after < ${input.resumeAt}
       AND requirement_id IS NOT NULL
       AND job_version = ${input.jobVersion}
       AND id <> ${input.preparedJobId}::uuid
    RETURNING id
  `.execute(db)
  return result.rows.length
}
