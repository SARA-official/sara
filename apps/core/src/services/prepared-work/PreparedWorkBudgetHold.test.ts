import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import { AIBudgetExceededError, aiBudgetResumeAt } from '../../ai-runtime/usage/budget/errors'
import type { Database } from '../../config/database'
import { providerFailure } from './EmailAtomicUnitSemanticExtractor'
import { normalizeEmailSettlement } from './PreparedAtomicUnitEmailExecutionMapping'
import {
  PREPARED_WORK_BUDGET_WAITING_REASON,
  deferPreparedWorkBudgetSiblings,
  isPreparedWorkBudgetRefusal,
  preparedWorkBudgetHoldError,
  preparedWorkBudgetHoldMetrics,
  preparedWorkHoldBackoff,
  preparedWorkProviderKeyIssue,
  preparedWorkProviderKeyResumeAt,
  preparedWorkWaitCount,
  nextUtcDayStart,
  resolvePreparedWorkBudgetResumeAt,
} from './PreparedWorkBudgetHold'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const JOB = '22222222-2222-4222-8222-222222222222'
const HASH = 'a'.repeat(64)

/** Records every statement and answers from a script; no database is involved. */
function recordingDb(respond: (sqlText: string) => unknown[]) {
  const statements: { sql: string; parameters: readonly unknown[] }[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push({ sql: query.sql, parameters: query.parameters })
      return { rows: respond(query.sql) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not used')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

function ledgerScript(sqlText: string): unknown[] {
  if (/^select .*from "prepared_job"/i.test(sqlText) && /"max_attempts"/.test(sqlText)) {
    return [
      {
        attempt: 3,
        max_attempts: 3,
        lane: 'prepared.atomic_unit',
        job_version: 'chat-explicit-materialization.v1',
        lane_registry_hash: HASH,
        requirement_id: '33333333-3333-4333-8333-333333333333',
      },
    ]
  }
  if (/^update "prepared_job"/i.test(sqlText)) return [{ id: JOB }]
  return []
}

describe('AI budget refusal of prepared work (finding F38)', () => {
  it('reads the resume time from the refusing reservation rows, latest period wins', () => {
    const dayEnd = new Date('2026-10-09T00:00:00Z')
    const monthEnd = new Date('2026-11-01T00:00:00Z')
    const row = { policyMode: 'enforce', wouldBlock: false, limitMicros: 5_000_000n }
    // Only the day is spent: tomorrow.
    expect(
      aiBudgetResumeAt([
        { ...row, wouldBlock: true, currentKnownLiabilityMicros: 4_990_000n, periodEnd: dayEnd },
        {
          ...row,
          limitMicros: 250_000_000n,
          currentKnownLiabilityMicros: 13_000_000n,
          periodEnd: monthEnd,
        },
      ])
    ).toEqual(dayEnd)
    // Known spend at the cap refuses even when this request's price is unknown.
    expect(
      aiBudgetResumeAt([{ ...row, currentKnownLiabilityMicros: 5_000_000n, periodEnd: dayEnd }])
    ).toEqual(dayEnd)
    // Day and month both spent: the month decides.
    expect(
      aiBudgetResumeAt([
        { ...row, wouldBlock: true, currentKnownLiabilityMicros: 0n, periodEnd: dayEnd },
        { ...row, wouldBlock: true, currentKnownLiabilityMicros: 0n, periodEnd: monthEnd },
      ])
    ).toEqual(monthEnd)
    // An observed-only policy never parks work.
    expect(
      aiBudgetResumeAt([
        {
          ...row,
          policyMode: 'warn',
          wouldBlock: true,
          currentKnownLiabilityMicros: 0n,
          periodEnd: dayEnd,
        },
      ])
    ).toBeNull()
  })

  it('recognises a refusal by the thrown error or by a code this codebase assigns', () => {
    expect(isPreparedWorkBudgetRefusal({ cause: new AIBudgetExceededError() })).toBe(true)
    expect(
      isPreparedWorkBudgetRefusal({
        cause: Object.assign(new Error('Connection error.'), { cause: new AIBudgetExceededError() }),
      })
    ).toBe(true)
    for (const code of [
      'AI_BUDGET_EXHAUSTED',
      'EMAIL_EXTRACTION_BUDGET_EXCEEDED',
      'OBJECT_WIKI_REGENERATION_AI_BUDGET_EXHAUSTED',
    ]) {
      expect(isPreparedWorkBudgetRefusal({ error: { code } })).toBe(true)
    }
    // A provider-shaped object is not promoted, and neither is an ordinary failure.
    expect(isPreparedWorkBudgetRefusal({ cause: { code: 'AI_BUDGET_EXCEEDED' } })).toBe(false)
    expect(isPreparedWorkBudgetRefusal({ error: { code: 'EMAIL_EXTRACTION_RATE_LIMITED' } })).toBe(
      false
    )
    expect(
      isPreparedWorkBudgetRefusal({
        error: { code: 'OBJECT_WIKI_REGENERATION_MODEL_FAILED', message: 'AI_BUDGET_EXHAUSTED' },
      })
    ).toBe(false)
  })

  it('resolves the resume time: hint, then the stored reservation, then the next UTC day', async () => {
    const now = new Date('2026-10-08T21:30:00Z')
    const hint = new Date('2026-11-01T00:00:00Z')
    const unused = recordingDb(() => [])
    expect(
      await resolvePreparedWorkBudgetResumeAt(unused.db, { tenantId: TENANT, now, hint })
    ).toEqual(hint)
    expect(unused.statements).toHaveLength(0)

    const stored = recordingDb(() => [{ resume_at: '2026-10-09T00:00:00.000Z' }])
    expect(await resolvePreparedWorkBudgetResumeAt(stored.db, { tenantId: TENANT, now })).toEqual(
      new Date('2026-10-09T00:00:00Z')
    )
    expect(stored.statements[0]!.sql).toContain('ai_budget_reservation')
    expect(stored.statements[0]!.sql).toContain("policy_mode = 'enforce'")

    const empty = recordingDb(() => [{ resume_at: null }])
    expect(
      await resolvePreparedWorkBudgetResumeAt(empty.db, {
        tenantId: TENANT,
        now,
        hint: new Date('2026-10-08T00:00:00Z'), // a period that already ended is not a hint
      })
    ).toEqual(nextUtcDayStart(now))
    expect(nextUtcDayStart(new Date('2026-12-31T23:59:59Z'))).toEqual(
      new Date('2027-01-01T00:00:00Z')
    )
  })

  it('email: a refusal is a hold even on the last attempt, never a permanent error', () => {
    const resumeAt = new Date('2026-10-09T00:00:00Z')
    const failure = providerFailure(new AIBudgetExceededError({ resumeAt }))
    expect(failure).toMatchObject({
      status: 'failed_retryable',
      code: 'EMAIL_EXTRACTION_BUDGET_EXCEEDED',
      budgetHold: { resumeAt },
    })
    const completion = {
      tenantId: TENANT,
      preparedJobId: JOB,
      workerId: 'worker',
      leaseGeneration: 4,
      metrics: {},
      outcome: 'failed_retryable' as const,
      failure: { code: 'EMAIL_EXTRACTION_BUDGET_EXCEEDED', class: 'provider' as const },
    }
    expect(normalizeEmailSettlement({ ...completion, budgetHold: { resumeAt } }, 3, 3)).toEqual({
      outcome: 'failed_retryable',
      failure: { code: PREPARED_WORK_BUDGET_WAITING_REASON, class: 'rate_limit' },
      jobStatus: 'retry_scheduled',
      retryScheduled: true,
      budgetHold: true,
    })
    // Unchanged for every other retryable failure: the third one ends the job.
    expect(normalizeEmailSettlement(completion, 3, 3).jobStatus).toBe('permanent_error')
    expect(providerFailure({ status: 429 })).not.toHaveProperty('budgetHold')
  })

  it('ledger.fail: refunds the attempt, waits until the period ends, parks the siblings', async () => {
    const resumeAt = new Date('2026-10-09T00:00:00Z')
    const { db, statements } = recordingDb(ledgerScript)
    const status = await new PreparedWorkLedgerService(db).fail({
      tenantId: TENANT,
      preparedJobId: JOB,
      workerId: 'worker',
      leaseGeneration: 7,
      error: { code: 'PREPARED_ATOMIC_UNIT_CHAT_MATERIALIZATION_FAILED', message: 'Connection error.' },
      cause: Object.assign(new Error('Connection error.'), {
        cause: new AIBudgetExceededError({ resumeAt }),
      }),
    })
    // attempt 3 of 3 would have been `permanent_error`.
    expect(status).toBe('retry_scheduled')
    const updates = statements.filter((statement) => /^update "prepared_job"/i.test(statement.sql))
    expect(updates).toHaveLength(1)
    expect(updates[0]!.sql).toContain('GREATEST(attempt - 1, 0)')
    expect(updates[0]!.parameters).toContain('retry_scheduled')
    expect(updates[0]!.parameters.some((value) => value instanceof Date && +value === +resumeAt)).toBe(
      true
    )
    const stored = updates[0]!.parameters.filter((value) => typeof value === 'string').join(' ')
    expect(stored).toContain('"code":"AI_BUDGET_EXHAUSTED"')
    expect(stored).toContain('"waiting_until":"2026-10-09T00:00:00.000Z"')
    expect(stored).toContain('"attempt_counted":false')
    expect(stored).toContain('"waiting_reason":"AI_BUDGET_EXHAUSTED"')

    const siblings = statements.filter((statement) => /UPDATE prepared_job\s+SET run_after/.test(statement.sql))
    expect(siblings).toHaveLength(1)
    expect(siblings[0]!.sql).toContain('requirement_id IS NOT NULL')
    expect(siblings[0]!.sql).not.toMatch(/SET[^W]*\bstatus\b/)
    expect(siblings[0]!.parameters).toEqual(
      expect.arrayContaining([TENANT, HASH, 'prepared.atomic_unit', 'chat-explicit-materialization.v1', JOB])
    )
  })

  it('ledger.fail: every other failure still counts and still ends at max attempts', async () => {
    const { db, statements } = recordingDb(ledgerScript)
    const status = await new PreparedWorkLedgerService(db).fail({
      tenantId: TENANT,
      preparedJobId: JOB,
      workerId: 'worker',
      leaseGeneration: 7,
      error: { code: 'PREPARED_ATOMIC_UNIT_CHAT_MATERIALIZATION_FAILED', message: 'Connection error.' },
      cause: new Error('Connection error.'),
    })
    expect(status).toBe('permanent_error')
    expect(statements.some((statement) => statement.sql.includes('GREATEST(attempt - 1, 0)'))).toBe(
      false
    )
  })

  it('does not touch siblings of an untracked lane (no index serves that selection)', async () => {
    const { db, statements } = recordingDb(() => [])
    expect(
      await deferPreparedWorkBudgetSiblings(db, {
        tenantId: TENANT,
        preparedJobId: JOB,
        lane: 'prepared.object_wiki',
        laneRegistryHash: HASH,
        jobVersion: 'object-wiki-regeneration.v1',
        tracked: false,
        resumeAt: new Date('2026-10-09T00:00:00Z'),
        now: new Date('2026-10-08T21:30:00Z'),
      })
    ).toBe(0)
    expect(statements).toHaveLength(0)
  })

  it('source not prepared: a hold with its own reason, never the attempt that ends the job (F50)', () => {
    const completion = {
      tenantId: TENANT,
      preparedJobId: JOB,
      workerId: 'worker',
      leaseGeneration: 4,
      metrics: {},
      outcome: 'failed_retryable' as const,
      failure: { code: 'EMAIL_SOURCE_NOT_PREPARED', class: 'execution' as const },
      budgetHold: { resumeAt: null, reason: 'EMAIL_SOURCE_NOT_PREPARED' as const },
    }
    expect(normalizeEmailSettlement(completion, 3, 3)).toEqual({
      outcome: 'failed_retryable',
      failure: { code: 'EMAIL_SOURCE_NOT_PREPARED', class: 'execution' },
      jobStatus: 'retry_scheduled',
      retryScheduled: true,
      budgetHold: true,
    })
    const now = new Date('2026-10-08T21:00:00Z')
    expect(
      preparedWorkBudgetHoldError({
        resumeAt: preparedWorkHoldBackoff(now, 0),
        now,
        reason: 'EMAIL_SOURCE_NOT_PREPARED',
      })
    ).toMatchObject({
      code: 'EMAIL_SOURCE_NOT_PREPARED',
      attempt_counted: false,
      waiting_until: '2026-10-08T21:00:30.000Z',
    })
    // 30 s doubling over the holds so far, capped at 15 minutes.
    expect(+preparedWorkHoldBackoff(now, 1) - +now).toBe(60_000)
    expect(+preparedWorkHoldBackoff(now, 3) - +now).toBe(240_000)
    expect(+preparedWorkHoldBackoff(now, 9) - +now).toBe(900_000)
    expect(preparedWorkWaitCount({ waiting_count: 4 })).toBe(4)
    expect(preparedWorkWaitCount({ waiting_count: 'x' })).toBe(0)
    expect(preparedWorkWaitCount(null)).toBe(0)
    expect(
      preparedWorkBudgetHoldMetrics({
        resumeAt: now,
        now,
        reason: 'EMAIL_SOURCE_NOT_PREPARED',
        waitCount: 2,
      })
    ).toMatchObject({ waiting_reason: 'EMAIL_SOURCE_NOT_PREPARED', waiting_count: 2 })
  })

  describe('provider refuses the stored key (finding F49)', () => {
    const quota = Object.assign(new Error('429 You exceeded your current quota insufficient_quota'), {
      status: 429,
      code: 'insufficient_quota',
    })

    it('recognises quota, billing and a rejected key; a short rate limit is not a key issue', () => {
      expect(preparedWorkProviderKeyIssue(quota)?.reason).toBe('PROVIDER_QUOTA_EXHAUSTED')
      expect(
        preparedWorkProviderKeyIssue(Object.assign(new Error('Payment required'), { status: 402 }))
          ?.reason
      ).toBe('PROVIDER_BILLING_REQUIRED')
      expect(
        preparedWorkProviderKeyIssue(
          Object.assign(new Error('Connection error.'), {
            cause: Object.assign(new Error('Incorrect API key'), { status: 401 }),
          })
        )?.reason
      ).toBe('PROVIDER_CREDENTIAL_INVALID')
      expect(
        preparedWorkProviderKeyIssue(Object.assign(new Error('Too many requests'), { status: 429 }))
      ).toBeNull()
      expect(preparedWorkProviderKeyIssue(Object.assign(new Error('boom'), { status: 500 }))).toBeNull()
      expect(preparedWorkProviderKeyIssue(new Error('Connection error.'))).toBeNull()
    })

    it('waits on the usual ladder, or until the time the provider named, at most a day', () => {
      const now = new Date('2026-10-08T21:00:00Z')
      expect(+preparedWorkProviderKeyResumeAt(now, 0, null) - +now).toBe(30_000)
      expect(+preparedWorkProviderKeyResumeAt(now, 2, { retryAfterMs: null }) - +now).toBe(120_000)
      expect(+preparedWorkProviderKeyResumeAt(now, 0, { retryAfterMs: 8 * 3_600_000 }) - +now).toBe(
        8 * 3_600_000
      )
      expect(+preparedWorkProviderKeyResumeAt(now, 0, { retryAfterMs: 72 * 3_600_000 }) - +now).toBe(
        24 * 3_600_000
      )
    })

    it('ledger.fail: no attempt used, typed reason PROVIDER_KEY_ISSUE, never permanent', async () => {
      const { db, statements } = recordingDb((sqlText) => {
        const rows = ledgerScript(sqlText) as Record<string, unknown>[]
        return rows.map((row) => ('max_attempts' in row ? { ...row, metrics_json: { waiting_count: 1 } } : row))
      })
      const status = await new PreparedWorkLedgerService(db).fail({
        tenantId: TENANT,
        preparedJobId: JOB,
        workerId: 'worker',
        leaseGeneration: 7,
        error: { code: 'PREPARED_ATOMIC_UNIT_CHAT_MATERIALIZATION_FAILED', message: 'quota' },
        cause: quota,
      })
      expect(status).toBe('retry_scheduled')
      const update = statements.find((statement) => /^update "prepared_job"/i.test(statement.sql))!
      expect(update.sql).toContain('GREATEST(attempt - 1, 0)')
      const stored = update.parameters.filter((value) => typeof value === 'string').join(' ')
      expect(stored).toContain('"code":"PROVIDER_KEY_ISSUE"')
      expect(stored).toContain('"source_code":"PROVIDER_QUOTA_EXHAUSTED"')
      expect(stored).toContain('"attempt_counted":false')
      expect(stored).toContain('"waiting_reason":"PROVIDER_KEY_ISSUE"')
      expect(stored).toContain('"waiting_count":2')
      expect(stored).not.toContain('permanent_error')
    })

    it('email: the same hold, with the wait the provider named', () => {
      const failure = providerFailure(
        Object.assign(new Error('429 quota exceeded per day'), {
          status: 429,
          headers: { 'retry-after': '3600' },
        })
      )
      expect(failure).toMatchObject({
        status: 'failed_retryable',
        code: 'EMAIL_EXTRACTION_PROVIDER_QUOTA_EXHAUSTED',
        budgetHold: { reason: 'PROVIDER_KEY_ISSUE', resumeAt: null, retryAfterMs: 3_600_000 },
      })
      expect(
        normalizeEmailSettlement(
          {
            tenantId: TENANT,
            preparedJobId: JOB,
            workerId: 'worker',
            leaseGeneration: 4,
            metrics: {},
            outcome: 'failed_retryable',
            failure: { code: 'EMAIL_EXTRACTION_PROVIDER_QUOTA_EXHAUSTED', class: 'provider' },
            budgetHold: { reason: 'PROVIDER_KEY_ISSUE', resumeAt: null, retryAfterMs: 3_600_000 },
          },
          3,
          3
        )
      ).toEqual({
        outcome: 'failed_retryable',
        failure: { code: 'PROVIDER_KEY_ISSUE', class: 'provider' },
        jobStatus: 'retry_scheduled',
        retryScheduled: true,
        budgetHold: true,
      })
      // An ordinary provider error still counts and still ends the job.
      expect(providerFailure(new Error('provider'))).not.toHaveProperty('budgetHold')
    })
  })
})
