import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Dialect,
  type LogEvent,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../../config/database'
import { KyselyAIUsageAccountingRepository, queryCurrentBudgetLiabilities } from './AIUsageAccountingRepository'
import type { AIUsageAccountingQuery } from './contracts'

function query(): AIUsageAccountingQuery {
  return {
    scope: 'platform',
    tenantId: null,
    from: new Date('2026-07-01T00:00:00.000Z'),
    to: new Date('2026-08-01T00:00:00.000Z'),
    bucket: 'day',
    provider: null,
    model: null,
    workload: null,
    currency: 'USD',
    unmatchedLimit: 100,
  }
}

function captureRepository(answer: (sql: string) => unknown[] = () => []): {
  repository: KyselyAIUsageAccountingRepository
  db: Kysely<Database>
  queries: Array<Extract<LogEvent, { level: 'query' }>>
} {
  const queries: Array<Extract<LogEvent, { level: 'query' }>> = []
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new (class extends DummyDriver {
      override async acquireConnection() {
        return {
          executeQuery: async (compiled: CompiledQuery) => ({ rows: answer(compiled.sql) as never[] }),
          async *streamQuery() {},
        }
      }
    })(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  const db = new Kysely<Database>({
    dialect,
    log(event) {
      if (event.level === 'query') queries.push(event)
    },
  })
  return { repository: new KyselyAIUsageAccountingRepository(db), db, queries }
}

describe('KyselyAIUsageAccountingRepository query truth semantics', () => {
  it('reads each day part once per report and requires every selected-currency cost to be known', async () => {
    const group = { at: '2026-07-02T00:00:00+00:00', provider: 'openai', model: 'm', workload: 'w', test_pot: false }
    const line = { ...group, attempts: 3, succeeded: 2, failed: 1, timed_out: 0, cancelled: 0, terminal_unknown: 0,
      terminal_known: 3, usage_known: 3, cost_known: 1, input: '10', cached_input: null, cache_write_input: null,
      output: '5', reasoning: null, total: '15', audio_input: null, audio_output: null, item_count: null,
      first_started_at: '2026-07-02T09:10:00+00:00', control_plane: false }
    const cost = { ...group, currency: 'USD', cost_known: 2, estimated: '9007199254740993', reported: '0', reconciled: '0',
      adjustment: '0', effective: '9007199254740993', estimated_count: '3', reported_count: '0', reconciled_count: '0',
      adjustment_count: '0', unknown_count: '0' }
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const { repository, queries } = captureRepository((sql) => sql.includes('ai_usage_rows_v1')
      ? [{ tenant_id: tenantId, part_from: new Date('2026-07-02T00:00:00Z'), part_to: new Date('2026-07-03T00:00:00Z'),
          attempts: [line], costs: [cost, { ...cost, currency: 'EUR', cost_known: 1 }], reservations: [] }]
      : [])
    const [inUsd, inAny, costs] = await Promise.all([repository.queryUsage({ ...query(), tenantId }),
      repository.queryUsage({ ...query(), tenantId, currency: null }), repository.queryCosts({ ...query(), tenantId })])

    expect(queries.filter(({ query }) => query.sql.includes('ai_usage_rows_v1'))).toHaveLength(1)
    expect(inUsd).toMatchObject([{ bucketStart: new Date('2026-07-02T00:00:00Z'), attemptCount: 3, costKnownCount: 2,
      earliestReconciliationUnknownAt: new Date('2026-07-02T09:10:00Z') }])
    expect(inAny[0]!.costKnownCount).toBe(1)
    expect(costs).toMatchObject([{ currency: 'USD', effectiveAmountMicros: 9007199254740993n }])
  })

  it('does not attribute tenantless or model-less unmatched evidence to an explicit target', async () => {
    const { repository, queries } = captureRepository()
    await repository.queryUnmatchedSummary({
      ...query(),
      tenantId: '11111111-1111-4111-8111-111111111111',
      model: 'gpt-5.4-mini',
    })
    const compiled = queries[0].query

    expect(compiled.sql).toMatch(/"item"\."tenant_id" = \$\d+::UUID/i)
    expect(compiled.sql).toMatch(/"item"\."reported_model" = \$\d+/i)
    expect(compiled.sql).not.toMatch(/"item"\."tenant_id" IS NULL/i)
    expect(compiled.sql).not.toMatch(/"item"\."reported_model" IS NULL/i)
  })

  it('uses item occurrence for matched and unresolved reconciliation currency coverage', async () => {
    const { repository, queries } = captureRepository()
    await repository.queryReconciliation(query())
    const compiled = queries[0].query

    expect(compiled.sql).toContain('reconciliation.item_occurred_at >=')
    expect(compiled.sql).toContain('reconciliation.item_occurred_at <')
    expect(compiled.sql).toMatch(/reconciliation\.currency IS NULL/i)
    expect(compiled.sql).toContain('unresolved_since')
    expect(compiled.parameters).toContain('USD')
  })

  it('aggregates current liabilities by logical budget period across policy rotations', async () => {
    const { db, queries } = captureRepository()
    await queryCurrentBudgetLiabilities(db, {
      tenantIds: ['11111111-1111-4111-8111-111111111111'],
      at: new Date('2026-07-31T23:59:59.999Z'),
    })
    const compiled = queries[0].query

    expect(compiled.sql).toContain('array_agg')
    expect(compiled.sql).toContain('DISTINCT policy_version_id::TEXT')
    expect(compiled.sql).toMatch(
      /GROUP BY tenant_id, budget_key, currency, period_kind, period_timezone,\s*period_start, period_end/i
    )
    expect(compiled.sql).not.toMatch(/GROUP BY tenant_id, policy_version_id/i)
  })
})
