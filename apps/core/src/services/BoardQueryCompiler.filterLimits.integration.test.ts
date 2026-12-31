import { randomUUID } from 'node:crypto'
import { CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  BOARD_QUERY_MAX_FILTER_CONDITIONS_V1,
  BOARD_QUERY_MAX_FILTER_DEPTH_V1,
  type BoardQuery,
  type BoardQueryFilter,
  type BoardQueryMetric,
  type BoardQueryMetricsSection,
} from '@sara/contracts'

import type { Database } from '../config/database'
import { BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS, compileBoardQuery } from './BoardQueryCompiler'
import { BoardQueryService } from './BoardQueryService'
import { NOOP_NATIVE_ENTITY_TYPE_ENSURER } from '../tests/boards/brd3-native-entity-type-seed-fake-db'

/**
 * Plan `boards` rev0001 filter limits (100 filter rules, 8 nesting levels) — bounded cost at the
 * maximum, against real PostgreSQL, end to end through `BoardQueryService.runQuery`.
 *
 * Run on a disposable database only:
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 -- pnpm --filter @sara/core
 * test:integration -- src/services/BoardQueryCompiler.filterLimits.integration.test.ts`.
 *
 * Two requests at the limit: a 100-leaf, depth-8 query filter, and 100 leaves split across the
 * query filter (40) and six metric filters (10 each). Both must return a complete answer that
 * agrees with an in-memory evaluation of the same tree, well inside the metric pass's statement
 * timeout. The measured wall times are printed so a regression in cost is visible, not only a
 * regression in correctness.
 */

const FIXTURE_SIZE = 5_000
const RUNS = 5

const ids = {
  tenant: randomUUID(),
  hat: randomUUID(),
  board: randomUUID(),
  entityType: randomUUID(),
}

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 }),
  }),
})

const secret = Buffer.alloc(32, 9)
const PRINCIPAL = randomUUID()
const service = new BoardQueryService(db, 'read_only', {
  now: () => Date.parse('2026-09-25T08:00:00.000Z'),
  cursorSecret: () => secret,
  nativeEntityTypes: NOOP_NATIVE_ENTITY_TYPE_ENSURER,
})

interface FixtureTask {
  title: string
  description: string
  status: string
  priority: string
}

function fixtureTask(index: number): FixtureTask {
  return {
    title: `task-${index}`,
    description: `desc k${index % 5}. m${index % 3}.`,
    status: index % 2 === 0 ? 'todo' : 'done',
    priority: index % 3 === 0 ? 'high' : 'medium',
  }
}

const FIXTURE: readonly FixtureTask[] = Array.from({ length: FIXTURE_SIZE }, (_unused, index) =>
  fixtureTask(index)
)

// ---------------------------------------------------------------------------------------------
// The filter tree at the limit, and its in-memory oracle
// ---------------------------------------------------------------------------------------------

type Leaf = Extract<BoardQueryFilter, { kind: 'condition' }>
type GroupOperator = 'and' | 'or'

/**
 * Leaf `n` under a group with operator `op`. Under `and`: predicates that exclude at most one row
 * (`title neq`) or none (`priority neq 'low'`, a value the fixture never stores), so an `and`
 * level narrows little. Under `or`: selective ones — `title ends_with '-<k>'` matches exactly one
 * task, `description contains 'k<a>. m<b>.'` one fifteenth — so the tree discriminates.
 */
function leaf(op: GroupOperator, n: number): Leaf {
  if (op === 'and') {
    return n % 2 === 0
      ? {
          kind: 'condition',
          field_key: 'title',
          field_type: 'text',
          operator: 'neq',
          value: `task-${(n * 37) % FIXTURE_SIZE}`,
        }
      : {
          kind: 'condition',
          field_key: 'priority',
          field_type: 'text',
          operator: 'neq',
          value: 'low',
        }
  }
  return n % 7 !== 0
    ? {
        kind: 'condition',
        field_key: 'title',
        field_type: 'text',
        operator: 'ends_with',
        value: `-${(n * 13) % FIXTURE_SIZE}`,
      }
    : {
        kind: 'condition',
        field_key: 'description',
        field_type: 'text',
        operator: 'contains',
        value: `k${n % 5}. m${n % 3}.`,
      }
}

/**
 * Exactly `leaves` conditions in exactly `depth` levels (the leaf counts as one, as the compiler
 * counts it): a chain of `depth - 1` groups alternating `or` / `and` with an `or` innermost, each
 * holding its share of leaves plus the next group. `offset` rotates the predicates so separate
 * trees differ.
 */
function treeAtLimit(leaves: number, depth: number, offset = 0): BoardQueryFilter {
  const groupLevels = depth - 1
  const perLevel = Math.floor(leaves / groupLevels)
  let next = offset
  let node: BoardQueryFilter | null = null
  for (let level = groupLevels; level >= 1; level -= 1) {
    const own = level === groupLevels ? leaves - perLevel * (groupLevels - 1) : perLevel
    const operator: GroupOperator = (groupLevels - level) % 2 === 0 ? 'or' : 'and'
    const filters: BoardQueryFilter[] = Array.from({ length: own }, () => leaf(operator, next++))
    if (node !== null) filters.push(node)
    node = { kind: 'group', operator, filters }
  }
  return node!
}

function leafCount(filter: BoardQueryFilter): number {
  if (filter.kind === 'group')
    return filter.filters.reduce((sum, child) => sum + leafCount(child), 0)
  if (filter.kind === 'not') return leafCount(filter.filter)
  return 1
}

function treeDepth(filter: BoardQueryFilter): number {
  if (filter.kind === 'group') return 1 + Math.max(...filter.filters.map(treeDepth))
  if (filter.kind === 'not') return 1 + treeDepth(filter.filter)
  return 1
}

function matches(filter: BoardQueryFilter, task: FixtureTask): boolean {
  if (filter.kind === 'group') {
    return filter.operator === 'and'
      ? filter.filters.every((child) => matches(child, task))
      : filter.filters.some((child) => matches(child, task))
  }
  if (filter.kind === 'not') return !matches(filter.filter, task)
  const actual = task[filter.field_key as keyof FixtureTask]
  const expected = (filter as { value: string }).value
  switch (filter.operator) {
    case 'contains':
      return actual.toLowerCase().includes(expected.toLowerCase())
    case 'ends_with':
      return actual.toLowerCase().endsWith(expected.toLowerCase())
    case 'eq':
      return actual === expected
    case 'neq':
      return actual !== expected
    default:
      throw new Error(`oracle does not model ${filter.operator}`)
  }
}

function oracleCount(...filters: BoardQueryFilter[]): number {
  return FIXTURE.filter((task) => filters.every((filter) => matches(filter, task))).length
}

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------

function query(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: ids.board },
    filter: null,
    sort: [],
    ...overrides,
  }
}

function run(q: BoardQuery) {
  return service.runQuery({
    tenantId: ids.tenant,
    principal: { id: PRINCIPAL, tenantRole: 'user', isPlatformAdmin: false },
    query: q,
    page: { limit: 50, cursor: null },
  })
}

function metricsOf(response: unknown): BoardQueryMetricsSection {
  const section = (response as { metrics?: BoardQueryMetricsSection }).metrics
  if (section === undefined) throw new Error('response carried no metrics section')
  return section
}

async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number[] }> {
  const ms: number[] = []
  let result: T | undefined
  for (let attempt = 0; attempt < RUNS; attempt += 1) {
    const started = performance.now()
    result = await fn()
    ms.push(Math.round((performance.now() - started) * 10) / 10)
  }
  return { result: result as T, ms }
}

/** PostgreSQL's own execution time for the compiled row statement, from EXPLAIN ANALYZE. */
async function serverExecutionMs(q: BoardQuery): Promise<number> {
  const compiled = compileBoardQuery(db, {
    tenantId: ids.tenant,
    query: q,
    page: { limit: 50 },
  }).statement.compile() as { sql: string; parameters: readonly unknown[] }
  const plan = await db.executeQuery<{ 'QUERY PLAN': [{ 'Execution Time': number }] }>(
    CompiledQuery.raw(`explain (analyze, format json) ${compiled.sql}`, [...compiled.parameters])
  )
  return plan.rows[0]!['QUERY PLAN'][0]['Execution Time']
}

function report(label: string, ms: readonly number[], serverMs: number): void {
  const sorted = [...ms].sort((a, b) => a - b)
  // Printed deliberately: the timing is the evidence this file exists to produce.
  console.info(
    `[filter-limits] ${label}: fixture=${FIXTURE_SIZE} runs=${RUNS} wall_ms=${JSON.stringify(ms)} ` +
      `median=${sorted[Math.floor(sorted.length / 2)]} max=${sorted.at(-1)} ` +
      `row_statement_server_ms=${serverMs.toFixed(1)}`
  )
}

describe('plan boards rev0001 filter limits at the maximum, against real PostgreSQL', () => {
  beforeAll(async () => {
    const present = await sql<{ name: string | null }>`
      select to_regclass('public.board_membership_origin')::text as name
      union all select to_regclass('public.board_query_epoch')::text`.execute(db)
    if (present.rows.some((row) => row.name === null)) {
      throw new Error(
        'Run on `pnpm test-db run --mode schema-v1`: BRD3/epoch relations are absent.'
      )
    }

    await db
      .insertInto('tenant')
      .values({ id: ids.tenant, name: `filter-limits-${ids.tenant.slice(0, 8)}` } as never)
      .execute()
    await db
      .insertInto('hats')
      .values({ id: ids.hat, tenant_id: ids.tenant, name: 'filter limits' } as never)
      .execute()
    await db
      .insertInto('task_board')
      .values({
        id: ids.board,
        tenant_id: ids.tenant,
        name: 'Filter limits board',
        owner_type: 'none',
      } as never)
      .execute()
    await db
      .insertInto('entity_type_definition')
      .values({
        id: ids.entityType,
        tenant_id: ids.tenant,
        key: 'task',
        name_singular: 'Task',
        name_plural: 'Tasks',
        entity_kind: 'system',
        backing_type: 'native_table',
        backing_object_type: 'task',
        backing_table: 'task',
      } as never)
      .execute()

    const CHUNK = 500
    for (let start = 0; start < FIXTURE.length; start += CHUNK) {
      const slice = FIXTURE.slice(start, start + CHUNK).map((task) => ({
        task,
        taskId: randomUUID(),
        refId: randomUUID(),
        membershipId: randomUUID(),
        originId: randomUUID(),
      }))
      await db
        .insertInto('task')
        .values(
          slice.map(({ task, taskId }) => ({
            id: taskId,
            tenant_id: ids.tenant,
            hat_id: ids.hat,
            ...task,
          })) as never
        )
        .execute()
      await db
        .insertInto('object_ref')
        .values(
          slice.map(({ taskId, refId }) => ({
            id: refId,
            tenant_id: ids.tenant,
            object_type: 'task',
            object_id: taskId,
            source_hash: `hash-${taskId}`,
          })) as never
        )
        .execute()
      await db
        .insertInto('board_membership')
        .values(
          slice.map(({ refId, membershipId }) => ({
            id: membershipId,
            tenant_id: ids.tenant,
            board_id: ids.board,
            object_ref_id: refId,
            is_active: false,
            resolved_effect: 'none',
          })) as never
        )
        .execute()
      await db
        .insertInto('board_membership_origin')
        .values(
          slice.map(({ membershipId, originId }) => ({
            id: originId,
            tenant_id: ids.tenant,
            board_id: ids.board,
            membership_id: membershipId,
            origin_kind: 'explicit',
            effect: 'include',
            origin_key: 'explicit',
          })) as never
        )
        .execute()
    }
    await sql`
      update public.board_membership as bm
         set is_active = true,
             resolved_effect = 'include',
             winning_origin_kind = 'explicit',
             winning_origin_id = o.id
        from public.board_membership_origin as o
       where o.membership_id = bm.id
         and o.tenant_id = bm.tenant_id
         and bm.tenant_id = ${ids.tenant}`.execute(db)
    await sql`analyze public.task`.execute(db)
    await sql`analyze public.object_ref`.execute(db)
    await sql`analyze public.board_membership`.execute(db)
  }, 120_000)

  afterAll(async () => {
    const tenants = [ids.tenant]
    await db.deleteFrom('board_membership_origin').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_membership').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_type_definition').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('task').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('task_board').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('object_ref').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('hats').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_query_epoch').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('tenant').where('id', 'in', tenants).execute()
    await db.destroy()
  }, 120_000)

  it('builds trees of exactly the limit it claims', () => {
    const tree = treeAtLimit(BOARD_QUERY_MAX_FILTER_CONDITIONS_V1, BOARD_QUERY_MAX_FILTER_DEPTH_V1)
    expect(leafCount(tree)).toBe(100)
    expect(treeDepth(tree)).toBe(8)
  })

  it('answers a 100-leaf, depth-8 query filter completely and well inside the timeout', async () => {
    const filter = treeAtLimit(100, 8)
    const expected = oracleCount(filter)
    // Neither everything nor nothing: the tree really discriminates on this fixture.
    expect(expected).toBeGreaterThan(0)
    expect(expected).toBeLessThan(FIXTURE_SIZE)

    const rowsOnly = await timed(() => run(query({ filter })))
    expect(rowsOnly.result.rows).toHaveLength(Math.min(50, expected))
    expect(rowsOnly.result.has_more).toBe(expected > 50)
    report(
      'query filter 100 leaves / depth 8, rows only',
      rowsOnly.ms,
      await serverExecutionMs(query({ filter }))
    )

    const counted = await timed(() =>
      run(
        query({
          filter,
          metrics: [{ key: 'matching', operation: 'count_all', field: null, filter: null }],
        })
      )
    )
    const section = metricsOf(counted.result)
    expect(section.state).toBe('complete')
    expect(section.global.results[0]).toMatchObject({ state: 'complete', value: String(expected) })
    report(
      'query filter 100 leaves / depth 8, rows + count_all',
      counted.ms,
      await serverExecutionMs(query({ filter }))
    )

    for (const ms of [...rowsOnly.ms, ...counted.ms]) {
      expect(ms).toBeLessThan(BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS)
    }
  })

  it('answers 100 leaves in total across the query filter and six metric filters', async () => {
    const filter = treeAtLimit(40, 8)
    const metrics: BoardQueryMetric[] = Array.from({ length: 6 }, (_unused, index) => ({
      key: `m${index}`,
      operation: 'count_all',
      field: null,
      filter: treeAtLimit(10, 8, 7 * (index + 1)),
    }))
    expect(
      leafCount(filter) + metrics.reduce((sum, metric) => sum + leafCount(metric.filter!), 0)
    ).toBe(100)
    for (const tree of [filter, ...metrics.map((metric) => metric.filter!)]) {
      expect(treeDepth(tree)).toBe(8)
    }

    const measured = await timed(() => run(query({ filter, metrics })))
    const section = metricsOf(measured.result)
    expect(section.state).toBe('complete')
    expect(section.global.population_count).toBe(String(oracleCount(filter)))
    metrics.forEach((metric, index) => {
      expect(section.global.results[index]).toMatchObject({
        state: 'complete',
        value: String(oracleCount(filter, metric.filter!)),
      })
    })
    report(
      'query 40 + metrics 6x10 = 100 leaves / depth 8',
      measured.ms,
      await serverExecutionMs(query({ filter }))
    )

    for (const ms of measured.ms) {
      expect(ms).toBeLessThan(BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS)
    }
  })
})
