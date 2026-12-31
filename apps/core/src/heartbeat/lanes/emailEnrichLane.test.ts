import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Dialect,
  type LogEvent,
} from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import {
  EmailEnrichLane,
  ENRICHMENT_KEEP_GATE_DECISIONS,
  isCanonicalKeepDecision,
  isEnrichEligibleQualification,
} from './emailEnrichLane'
import type { LaneModuleOptions } from './types'

/**
 * Captures the SQL the lane actually compiles. DummyDriver returns no rows, so these tests
 * assert the discovery predicate itself — the part D4 makes normative.
 */
function captureLane(): {
  lane: EmailEnrichLane
  options: LaneModuleOptions
  queries: Array<Extract<LogEvent, { level: 'query' }>>
} {
  const queries: Array<Extract<LogEvent, { level: 'query' }>> = []
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  const db = new Kysely<Database>({
    dialect,
    log(event) {
      if (event.level === 'query') queries.push(event)
    },
  })
  return {
    lane: new EmailEnrichLane(),
    options: {
      db,
      queue: {} as never,
      worker_id: 'worker-1',
      batch_size: 5,
      lease_duration_seconds: 120,
    } as unknown as LaneModuleOptions,
    queries,
  }
}

describe('email enrich eligibility decision set (D4 invariant 1)', () => {
  it('admits every canonical KEEP decision', () => {
    expect([...ENRICHMENT_KEEP_GATE_DECISIONS]).toEqual(['keep_low', 'keep_normal', 'keep_high'])
    for (const decision of ENRICHMENT_KEEP_GATE_DECISIONS) {
      expect(isCanonicalKeepDecision(decision)).toBe(true)
    }
  })

  it('refuses dropped, quarantined and review_fallback mail', () => {
    expect(isCanonicalKeepDecision('drop')).toBe(false)
    expect(isCanonicalKeepDecision('quarantine')).toBe(false)
    expect(isCanonicalKeepDecision('review_fallback')).toBe(false)
  })

  it('refuses a missing decision — gate_state alone never qualifies', () => {
    expect(isCanonicalKeepDecision(null)).toBe(false)
    expect(isCanonicalKeepDecision(undefined)).toBe(false)
    expect(isCanonicalKeepDecision('')).toBe(false)
  })
})

describe('email enrich executor admission with the bulk band', () => {
  it('admits a bulk-banded KEEP decision to the executor for terminal skipping', () => {
    expect(
      isEnrichEligibleQualification({
        gate_decision: 'keep_low',
        mailbox_context_json: { bulk_band: 'bulk' },
      })
    ).toBe(true)
  })

  it('admits KEEP mail without a band, with a null band, or from pre-band qualifications', () => {
    expect(
      isEnrichEligibleQualification({
        gate_decision: 'keep_normal',
        mailbox_context_json: { bulk_band: null },
      })
    ).toBe(true)
    expect(
      isEnrichEligibleQualification({ gate_decision: 'keep_high', mailbox_context_json: {} })
    ).toBe(true)
    expect(
      isEnrichEligibleQualification({ gate_decision: 'keep_low', mailbox_context_json: null })
    ).toBe(true)
    expect(isEnrichEligibleQualification({ gate_decision: 'keep_low' })).toBe(true)
  })

  it('still refuses non-KEEP decisions regardless of the band', () => {
    expect(isEnrichEligibleQualification({ gate_decision: 'drop', mailbox_context_json: {} })).toBe(
      false
    )
    expect(isEnrichEligibleQualification({ gate_decision: null, mailbox_context_json: {} })).toBe(
      false
    )
  })
})

describe('email enrich discovery predicate', () => {
  const previousAllowlist = process.env.HEARTBEAT_TENANT_ALLOWLIST

  beforeEach(() => {
    process.env.HEARTBEAT_TENANT_ALLOWLIST = 'tenant-a'
  })

  afterEach(() => {
    if (previousAllowlist === undefined) delete process.env.HEARTBEAT_TENANT_ALLOWLIST
    else process.env.HEARTBEAT_TENANT_ALLOWLIST = previousAllowlist
  })

  it('requires a completed gate and a canonical KEEP decision on the latest qualification', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const compiled = queries[0].query
    expect(compiled.sql).toContain('"gate_state" =')
    expect(compiled.sql).toContain('exists')
    expect(compiled.sql).toContain('"email_qualification" as "eq"')
    expect(compiled.sql).toContain('"eq"."gate_decision" in')
    // "Latest" = the same MAX(processed_at) shape Lane A/B use.
    expect(compiled.sql).toMatch(/MAX\(eq2\.processed_at\)/i)
    expect(compiled.parameters).toContain('done')
    for (const decision of ENRICHMENT_KEEP_GATE_DECISIONS) {
      expect(compiled.parameters).toContain(decision)
    }
  })

  it('lets bulk-banded KEEP mail reach the executor instead of leaving it pending', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const compiled = queries[0].query
    expect(compiled.sql).not.toContain("eq.mailbox_context_json ->> 'bulk_band'")
  })

  it('never admits a non-KEEP decision into the discovery parameters', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const compiled = queries[0].query
    for (const decision of ['drop', 'quarantine', 'review_fallback']) {
      expect(compiled.parameters).not.toContain(decision)
    }
  })

  it('keeps the pre-existing spam, retry and lease conditions', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const compiled = queries[0].query
    expect(compiled.sql).toContain('"spam_state" =')
    expect(compiled.sql).toContain('"ai_processing_state" =')
    expect(compiled.sql).toContain('"enrich_lease_until" is null')
    expect(compiled.parameters).toContain('pending')
    expect(compiled.parameters).toContain('failed')
  })

  it('discovers nothing at all while the tenant rollout gate is default-denied', async () => {
    delete process.env.HEARTBEAT_TENANT_ALLOWLIST
    const { lane, options, queries } = captureLane()

    const result = await lane.discover(options)

    expect(result).toEqual({ items: [], has_more: false })
    expect(queries).toHaveLength(0)
  })
})

describe('email enrich discovery window fairness', () => {
  const previousAllowlist = process.env.HEARTBEAT_TENANT_ALLOWLIST

  beforeEach(() => {
    process.env.HEARTBEAT_TENANT_ALLOWLIST = 'tenant-a'
  })

  afterEach(() => {
    if (previousAllowlist === undefined) delete process.env.HEARTBEAT_TENANT_ALLOWLIST
    else process.env.HEARTBEAT_TENANT_ALLOWLIST = previousAllowlist
  })

  /**
   * The bounded window admits fresh 'pending' mail and retry-due 'failed' rows together. An
   * unordered LIMIT lets a standing population of retry-due rows occupy the whole window, so
   * fresh mail is never seen — measured live 2026-08-17 as 96 retry-due rows against a 15-row
   * window. These assert the ordering that makes the selection deterministic; without it the
   * compiled SQL carries no `order by` at all.
   */
  it('orders pending mail ahead of retry-due failed rows', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const compiled = queries[0].query
    expect(compiled.sql).toContain('order by')
    expect(compiled.sql).toMatch(/case when "ai_processing_state" = 'pending' then 0 else 1 end/)
    // The fairness ordering must precede the limit, or it orders nothing that matters.
    expect(compiled.sql.indexOf('order by')).toBeLessThan(compiled.sql.indexOf('limit'))
  })

  it('breaks ties oldest-first so discovery is FIFO rather than physical-order dependent', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const compiled = queries[0].query
    expect(compiled.sql).toMatch(/order by[\s\S]*coalesce\("received_at", "ingested_at"\) asc/)
  })

  /**
   * received_at is nullable in the live schema and Postgres sorts NULLs LAST in ASC, so a bare
   * `order by received_at` would park a null-dated row behind every dated row of its own
   * population — the same starvation shape at the tail that this ordering fixes at the head.
   * ingested_at is NOT NULL, so coalescing makes the sort key total.
   */
  it('never sorts on a nullable column alone, so null-dated mail cannot be parked at the tail', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    const orderByClause = queries[0].query.sql.slice(queries[0].query.sql.indexOf('order by'))
    expect(orderByClause).toContain('coalesce("received_at", "ingested_at")')
    expect(orderByClause).not.toMatch(/order by[^,]*"received_at" asc/)
  })

  it('still bounds the window at batch_size + 10', async () => {
    const { lane, options, queries } = captureLane()

    await lane.discover(options)

    // batch_size is 5 in captureLane(); the ordering must not change the window size.
    expect(queries[0].query.parameters).toContain(15)
  })
})


describe('bulk enrichment terminal state', () => {
  it('restores skipped after successful lease release without invoking the model', async () => {
    const state = { ai_processing_state: 'pending', feed_state: 'pending' }
    const updates: Array<{ values: Record<string, unknown>; predicates: unknown[][] }> = []
    const events: string[] = []
    const db = {
      isTransaction: true,
      selectFrom: (table: string) => {
        const query = {
          selectAll: () => query, select: () => query, where: () => query,
          orderBy: () => query, limit: () => query,
          executeTakeFirst: async () => table === 'email_qualification'
            ? { mailbox_context_json: { bulk_band: 'bulk' } }
            : { id: 'bulk-mail', tenant_id: 'owner-tenant', user_id: 'owner',
                message_kind: 'received', direction: 'inbound', ai_allowed: true, ai_summary: null },
        }
        return query
      },
      updateTable: () => {
        const update = { values: {} as Record<string, unknown>, predicates: [] as unknown[][] }
        const query = {
          set: (values: Record<string, unknown>) => { update.values = values; return query },
          where: (...predicate: unknown[]) => { update.predicates.push(predicate); return query },
          execute: async () => {
            updates.push(update)
            Object.assign(state, update.values)
            events.push(`update:${state.ai_processing_state}`)
            return []
          },
        }
        return query
      },
    }
    const release = vi.fn(async () => {
      state.ai_processing_state = 'completed'
      events.push('release:completed')
    })
    const summary = vi.fn()
    vi.doMock('../../config/database', () => ({ getDatabase: () => db }))
    vi.doMock('../lease', () => ({ releaseEnrichLease: release, clearUnstartedEmailLaneLease: vi.fn() }))
    vi.doMock('../pipelineRunStore', () => ({ createPipelineRunStore: () => ({
      claimEnrich: async () => ({ claimed: true, run_id: 'run', attempt: 0 }),
      markSuccess: vi.fn(), markError: vi.fn(),
    }) }))
    vi.doMock('../../services/email-index/EmailIndexReleaseExecution', () => ({ emailIndexExecutionAllowed: async () => true }))
    vi.doMock('../../services/EmailReplyJudgmentService', () => ({
      EmailReplyJudgmentService: class { async recordObserved() {} },
    }))
    vi.doMock('../../services/EmailSenderPolicyService', () => ({
      emailSenderPolicyService: { resolvePolicyForSender: async () => ({ action: 'none' }) },
    }))
    vi.doMock('../../services/EmailTriageService', () => ({
      emailTriageService: { getEffectiveSettings: async () => ({ enabled: true, ai_step_enabled: true, m7: { enabled: false } }) },
    }))
    vi.doMock('../executors/emailEnrichSummary', () => ({ runEmailEnrichSummary: summary, writeEmailEnrichSummary: vi.fn() }))
    try {
      const { executeEmailEnrich } = await import('../executors/emailEnrichExecutor')
      const result = await executeEmailEnrich({ data: {
        tenant_id: 'owner-tenant', message_id: 'bulk-mail', worker_id: 'worker',
      } } as Parameters<typeof executeEmailEnrich>[0])

      expect(result.success).toBe(true)
      expect(events).toEqual(['update:skipped', 'release:completed', 'update:skipped'])
      expect(state).toMatchObject({ ai_processing_state: 'skipped', feed_state: 'skipped' })
      expect(updates[1].predicates).toEqual([
        ['tenant_id', '=', 'owner-tenant'], ['id', '=', 'bulk-mail'],
        ['feed_state', '=', 'skipped'], [expect.anything(), '=', 'bulk_band'],
      ])
      expect(summary).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock('../../config/database')
      vi.doUnmock('../lease')
      vi.doUnmock('../pipelineRunStore')
      vi.doUnmock('../../services/email-index/EmailIndexReleaseExecution')
      vi.doUnmock('../../services/EmailReplyJudgmentService')
      vi.doUnmock('../../services/EmailSenderPolicyService')
      vi.doUnmock('../../services/EmailTriageService')
      vi.doUnmock('../executors/emailEnrichSummary')
    }
  })
})
