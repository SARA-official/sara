import { describe, expect, it } from 'vitest'
import {
  BOARD_QUERY_MAX_FILTER_CONDITIONS_V1,
  BOARD_QUERY_MAX_FILTER_DEPTH_V1,
  type BoardQuery,
  type BoardQueryFilter,
  type BoardQueryMetric,
  type BoardQuerySort,
} from '@sara/contracts'

import { createRecordingKysely } from '../tests/recording-kysely'
import {
  BOARD_QUERY_COMPLEXITY_BUDGET_V1,
  BoardQueryCompileError,
  compileBoardQuery,
  compileBoardQueryMetrics,
  executeBoardQuery,
  type BoardQueryCustomField,
} from './BoardQueryCompiler'

/**
 * BRD4.query-safety — Phase 3, fixture (b): the complexity/cost-limit gate.
 *
 * Phase 2 shipped with no enforcement point for this at all: `query-ast.ts`'s array-size ceilings
 * are request-shape bounds, explicitly not a cost gate, and defer the real one to this phase. The
 * filter dimensions are the plan's technical defaults (`boards` rev0001: 100 filter rules, 8
 * nesting levels), owned by the contract as `BOARD_QUERY_MAX_FILTER_CONDITIONS_V1` /
 * `BOARD_QUERY_MAX_FILTER_DEPTH_V1`; the AST's per-group cap reads the same constant. So
 * `BOARD_QUERY_COMPLEXITY_BUDGET_V1` and its enforcement in `compileBoardQuery` are new code this
 * phase adds to the compiler, not a pre-existing behaviour this file merely documents.
 *
 * The design doc's non-goal is explicit: the limit must reject *visibly* — a typed error the
 * caller sees — and never silently drop part of a requested filter or sort to sneak under budget.
 * This file proves both halves of that: the rejection (a typed `query_too_complex` error, one case
 * per budget dimension), and the "visibly" half via the same instrument
 * `knowledge-trace-query-cost.spec.ts` uses to bound a route's database cost — a scripted Kysely
 * driver that records every `executeQuery` call. An over-budget query must cause *zero* of them:
 * not a truncated statement that quietly ran anyway.
 */

const TENANT = '10000000-0000-4000-8000-000000000001'
const BUDGET = BOARD_QUERY_COMPLEXITY_BUDGET_V1

function query(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: null },
    filter: null,
    sort: [],
    ...overrides,
  }
}

/** `n` sibling conditions under one `and` group — the "group/condition count" dimension. */
function conditionGroup(count: number): BoardQueryFilter {
  const filters: BoardQueryFilter[] = Array.from({ length: count }, (_unused, index) => ({
    kind: 'condition',
    field_key: 'title',
    field_type: 'text',
    operator: 'eq',
    value: `value-${index}`,
  }))
  return { kind: 'group', operator: 'and', filters }
}

/** A single-child `not(group(not(group(...))))` chain of the requested depth. */
function deepChain(depth: number): BoardQueryFilter {
  let node: BoardQueryFilter = {
    kind: 'condition',
    field_key: 'title',
    field_type: 'text',
    operator: 'eq',
    value: 'leaf',
  }
  for (let level = 1; level < depth; level += 1) {
    node =
      level % 2 === 0
        ? { kind: 'not', filter: node }
        : { kind: 'group', operator: 'and', filters: [node] }
  }
  return node
}

/** `n` distinct-key native sort keys — no custom-field join needed for the sort-count dimension. */
const NATIVE_SORT_KEYS: readonly BoardQuerySort[] = [
  { field_key: 'title', field_type: 'text', direction: 'asc', nulls: null },
  { field_key: 'description', field_type: 'text', direction: 'asc', nulls: null },
  { field_key: 'status', field_type: 'text', direction: 'asc', nulls: null },
  { field_key: 'priority', field_type: 'text', direction: 'asc', nulls: null },
  { field_key: 'due_date', field_type: 'datetime', direction: 'asc', nulls: null },
  { field_key: 'completed_at', field_type: 'datetime', direction: 'asc', nulls: null },
]

const CUSTOM_FIELDS: readonly BoardQueryCustomField[] = [
  {
    id: '30000000-0000-4000-8000-000000000001',
    key: 'field_a',
    field_type: 'text',
    scope: 'object',
  },
  {
    id: '30000000-0000-4000-8000-000000000002',
    key: 'field_b',
    field_type: 'text',
    scope: 'object',
  },
  {
    id: '30000000-0000-4000-8000-000000000003',
    key: 'field_c',
    field_type: 'text',
    scope: 'object',
  },
  {
    id: '30000000-0000-4000-8000-000000000004',
    key: 'field_d',
    field_type: 'text',
    scope: 'object',
  },
]

/** `n` distinct custom-field sort keys — the "join count" dimension. */
function customSortKeys(n: number): BoardQuerySort[] {
  return CUSTOM_FIELDS.slice(0, n).map((field) => ({
    field_key: field.key,
    field_type: field.field_type,
    direction: 'asc' as const,
    nulls: null,
  })) as BoardQuerySort[]
}

function expectTooComplex(build: () => unknown, subject: string): void {
  let thrown: unknown
  try {
    build()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(BoardQueryCompileError)
  expect((thrown as BoardQueryCompileError).code).toBe('query_too_complex')
  expect((thrown as BoardQueryCompileError).subject).toBe(subject)
}

describe('BRD4.query-safety — complexity budget, both poles', () => {
  describe('filter condition count', () => {
    it('compiles at the budget boundary', () => {
      const { db } = createRecordingKysely(() => [])
      expect(() =>
        compileBoardQuery(db, {
          tenantId: TENANT,
          query: query({ filter: conditionGroup(BUDGET.maxFilterConditions) }),
          page: { limit: 10 },
        })
      ).not.toThrow()
    })

    it('refuses one condition past the boundary', () => {
      const { db } = createRecordingKysely(() => [])
      expectTooComplex(
        () =>
          compileBoardQuery(db, {
            tenantId: TENANT,
            query: query({ filter: conditionGroup(BUDGET.maxFilterConditions + 1) }),
            page: { limit: 10 },
          }),
        'filter_condition_count'
      )
    })
  })

  describe('filter tree depth', () => {
    it('compiles at the budget boundary', () => {
      const { db } = createRecordingKysely(() => [])
      expect(() =>
        compileBoardQuery(db, {
          tenantId: TENANT,
          query: query({ filter: deepChain(BUDGET.maxFilterDepth) }),
          page: { limit: 10 },
        })
      ).not.toThrow()
    })

    it('refuses one level past the boundary', () => {
      const { db } = createRecordingKysely(() => [])
      expectTooComplex(
        () =>
          compileBoardQuery(db, {
            tenantId: TENANT,
            query: query({ filter: deepChain(BUDGET.maxFilterDepth + 1) }),
            page: { limit: 10 },
          }),
        'filter_depth'
      )
    })
  })

  describe('sort key count', () => {
    it('compiles at the budget boundary, tighter than the AST ceiling of 8', () => {
      const { db } = createRecordingKysely(() => [])
      expect(BUDGET.maxSortKeys).toBeLessThan(8)
      expect(() =>
        compileBoardQuery(db, {
          tenantId: TENANT,
          query: query({ sort: NATIVE_SORT_KEYS.slice(0, BUDGET.maxSortKeys) }),
          page: { limit: 10 },
        })
      ).not.toThrow()
    })

    it('refuses one sort key past the boundary', () => {
      const { db } = createRecordingKysely(() => [])
      expectTooComplex(
        () =>
          compileBoardQuery(db, {
            tenantId: TENANT,
            query: query({ sort: NATIVE_SORT_KEYS.slice(0, BUDGET.maxSortKeys + 1) }),
            page: { limit: 10 },
          }),
        'sort_key_count'
      )
    })
  })

  describe('custom-field sort join count', () => {
    it('compiles at the budget boundary', () => {
      const { db } = createRecordingKysely(() => [])
      expect(() =>
        compileBoardQuery(db, {
          tenantId: TENANT,
          query: query({ sort: customSortKeys(BUDGET.maxCustomFieldSortJoins) }),
          customFields: CUSTOM_FIELDS,
          page: { limit: 10 },
        })
      ).not.toThrow()
    })

    it('refuses one custom-field sort join past the boundary', () => {
      const { db } = createRecordingKysely(() => [])
      expectTooComplex(
        () =>
          compileBoardQuery(db, {
            tenantId: TENANT,
            query: query({ sort: customSortKeys(BUDGET.maxCustomFieldSortJoins + 1) }),
            customFields: CUSTOM_FIELDS,
            page: { limit: 10 },
          }),
        'custom_field_sort_joins'
      )
    })
  })
})

describe('BRD4.query-safety — the rejection is visible, never a silent narrowing', () => {
  it('issues zero statements for an over-budget query — the request is refused whole, not trimmed', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await expect(
      executeBoardQuery(db, {
        tenantId: TENANT,
        query: query({ filter: conditionGroup(BUDGET.maxFilterConditions + 10) }),
        page: { limit: 10 },
      })
    ).rejects.toBeInstanceOf(BoardQueryCompileError)
    // Not "compiled with the first 100 conditions and ran anyway" — no round trip happened at all.
    expect(queries).toHaveLength(0)
  })

  it('an under-budget sibling of the same shape still runs its one statement normally', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await executeBoardQuery(db, {
      tenantId: TENANT,
      query: query({ filter: conditionGroup(3) }),
      page: { limit: 10 },
    })
    expect(queries).toHaveLength(1)
  })

  it('reports the error code the caller is expected to branch on, not a generic failure', () => {
    const { db } = createRecordingKysely(() => [])
    let thrown: unknown
    let compiled: unknown
    try {
      compiled = compileBoardQuery(db, {
        tenantId: TENANT,
        query: query({ filter: deepChain(BUDGET.maxFilterDepth + 5) }),
        page: { limit: 10 },
      })
    } catch (error) {
      thrown = error
    }
    expect(compiled).toBeUndefined()
    expect(thrown).toBeInstanceOf(BoardQueryCompileError)
    const compileError = thrown as BoardQueryCompileError
    expect(compileError.code).toBe('query_too_complex')
    // The subject names which budget dimension was breached, echoed for the caller's envelope —
    // never a fragment of the request's own filter/value text.
    expect(compileError.subject).toBe('filter_depth')
  })

  it('an unresolvable field is refused as malformed before complexity is even considered', () => {
    // A request that is both over-budget AND names an unknown field must fail as unknown_field,
    // not query_too_complex — field resolution happens first, per the compiler's own ordering.
    const { db } = createRecordingKysely(() => [])
    const filters: BoardQueryFilter[] = [
      ...Array.from({ length: BUDGET.maxFilterConditions + 5 }, () => ({
        kind: 'condition' as const,
        field_key: 'title',
        field_type: 'text' as const,
        operator: 'eq' as const,
        value: 'x',
      })),
      {
        kind: 'condition',
        field_key: 'this_field_does_not_exist',
        field_type: 'text',
        operator: 'eq',
        value: 'x',
      },
    ]
    let thrown: unknown
    try {
      compileBoardQuery(db, {
        tenantId: TENANT,
        query: query({ filter: { kind: 'group', operator: 'and', filters } }),
        page: { limit: 10 },
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(BoardQueryCompileError)
    expect((thrown as BoardQueryCompileError).code).toBe('unknown_field')
  })
})

/**
 * A realistic filter tree of exactly `leaves` conditions and exactly `depth` levels: a chain of
 * `depth - 1` alternating `and`/`or` groups, each holding its share of leaves plus the next group,
 * across several native fields and operators. `depth` counts the leaf, as `filterTreeDepth` does.
 */
function planShapedTree(leaves: number, depth: number): BoardQueryFilter {
  const groupLevels = depth - 1
  const perLevel = Math.floor(leaves / groupLevels)
  const fields = [
    { field_key: 'title', operator: 'contains' as const },
    { field_key: 'description', operator: 'contains' as const },
    { field_key: 'status', operator: 'eq' as const },
    { field_key: 'priority', operator: 'neq' as const },
  ]
  let next = 0
  const leaf = (): BoardQueryFilter => {
    const shape = fields[next % fields.length]!
    next += 1
    return {
      kind: 'condition',
      field_key: shape.field_key,
      field_type: 'text',
      operator: shape.operator,
      value: `v${next}`,
    }
  }
  let node: BoardQueryFilter | null = null
  for (let level = groupLevels; level >= 1; level -= 1) {
    const own = level === groupLevels ? leaves - perLevel * (groupLevels - 1) : perLevel
    const filters: BoardQueryFilter[] = Array.from({ length: own }, leaf)
    if (node !== null) filters.push(node)
    node = { kind: 'group', operator: level % 2 === 0 ? 'or' : 'and', filters }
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

describe('BRD4.query-safety — plan boards rev0001 filter limits (100 rules, 8 levels)', () => {
  it('binds the compiler budget to the contract constants the plan names', () => {
    expect(BOARD_QUERY_MAX_FILTER_CONDITIONS_V1).toBe(100)
    expect(BOARD_QUERY_MAX_FILTER_DEPTH_V1).toBe(8)
    expect(BUDGET.maxFilterConditions).toBe(BOARD_QUERY_MAX_FILTER_CONDITIONS_V1)
    expect(BUDGET.maxFilterDepth).toBe(BOARD_QUERY_MAX_FILTER_DEPTH_V1)
  })

  it('builds the fixtures it claims to build', () => {
    for (const [leaves, depth] of [
      [100, 8],
      [101, 8],
      [100, 9],
      [101, 9],
    ] as const) {
      const tree = planShapedTree(leaves, depth)
      expect(leafCount(tree)).toBe(leaves)
      expect(treeDepth(tree)).toBe(depth)
    }
  })

  it('compiles and runs exactly 100 leaves at depth 8 as one statement', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const filter = planShapedTree(100, 8)
    const compiled = compileBoardQuery(db, {
      tenantId: TENANT,
      query: query({ filter }),
      page: { limit: 50 },
    })
    const { parameters } = compiled.statement.compile() as { parameters: unknown[] }
    // Every leaf reaches the statement as a bound parameter; nothing was dropped to fit.
    for (let index = 1; index <= 100; index += 1) {
      expect(parameters.some((value) => String(value).includes(`v${index}`))).toBe(true)
    }
    await executeBoardQuery(db, { tenantId: TENANT, query: query({ filter }), page: { limit: 50 } })
    expect(queries).toHaveLength(1)
  })

  it('refuses 101 leaves at depth 8 as filter_condition_count', () => {
    const { db } = createRecordingKysely(() => [])
    expectTooComplex(
      () =>
        compileBoardQuery(db, {
          tenantId: TENANT,
          query: query({ filter: planShapedTree(101, 8) }),
          page: { limit: 50 },
        }),
      'filter_condition_count'
    )
  })

  it('refuses 100 leaves at depth 9 as filter_depth', () => {
    const { db } = createRecordingKysely(() => [])
    expectTooComplex(
      () =>
        compileBoardQuery(db, {
          tenantId: TENANT,
          query: query({ filter: planShapedTree(100, 9) }),
          page: { limit: 50 },
        }),
      'filter_depth'
    )
  })

  it('refuses 101 leaves at depth 9 with zero statements issued', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await expect(
      executeBoardQuery(db, {
        tenantId: TENANT,
        query: query({ filter: planShapedTree(101, 9) }),
        page: { limit: 50 },
      })
    ).rejects.toMatchObject({ code: 'query_too_complex', subject: 'filter_condition_count' })
    expect(queries).toHaveLength(0)
  })

  describe('metric filters', () => {
    function metric(key: string, filter: BoardQueryFilter | null): BoardQueryMetric {
      return { key, operation: 'count_all', field: null, filter }
    }

    it('compiles 100 leaves in total across the query filter and six metric filters', () => {
      const { db } = createRecordingKysely(() => [])
      const metrics = Array.from({ length: 6 }, (_unused, index) =>
        metric(`m${index}`, planShapedTree(10, 8))
      )
      expect(leafCount(planShapedTree(40, 8)) + metrics.length * 10).toBe(100)
      expect(() =>
        compileBoardQueryMetrics(db, {
          tenantId: TENANT,
          query: query({ filter: planShapedTree(40, 8), metrics }),
          metricFields: [],
        })
      ).not.toThrow()
    })

    it('holds a single metric filter to the same 100-leaf and 8-level limits', () => {
      const { db } = createRecordingKysely(() => [])
      const compile = (filter: BoardQueryFilter) =>
        compileBoardQueryMetrics(db, {
          tenantId: TENANT,
          query: query({ metrics: [metric('m', filter)] }),
          metricFields: [],
        })
      expect(() => compile(planShapedTree(100, 8))).not.toThrow()
      expectTooComplex(() => compile(planShapedTree(101, 8)), 'filter_condition_count')
      expectTooComplex(() => compile(planShapedTree(100, 9)), 'filter_depth')
    })
  })
})
