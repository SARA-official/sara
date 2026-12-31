import { describe, expect, it } from 'vitest'
import {
  BoardQueryMetricsSectionSchema,
  type BoardQuery,
  type BoardQueryFilter,
  type BoardQueryMetric,
} from '@sara/contracts'

import { createRecordingKysely } from '../tests/recording-kysely'
import {
  BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS,
  boardQueryExactAverage,
  boardQueryFingerprint,
  compileBoardQueryMetrics,
  compileBoardQueryWithMetrics,
  executeBoardQueryMetrics,
  executeBoardQueryWithMetrics,
  type BoardQueryCustomField,
  type BoardQueryMetricField,
  type BoardQueryProjectionField,
} from './BoardQueryCompiler'

/**
 * CB-METRICS — the metric pass's compiled SQL shape, its request validation and the assembly of
 * database answers into the wire section. Correctness against real PostgreSQL is
 * `BoardQueryCompiler.metrics.integration.test.ts`.
 */

const TENANT = '10000000-0000-4000-8000-000000000001'
const BOARD = '20000000-0000-4000-8000-000000000001'
const AMOUNT = '30000000-0000-4000-8000-0000000000a1'
const LOCAL_STAGE = '30000000-0000-4000-8000-0000000000a2'
const LOCAL_SELECT = '30000000-0000-4000-8000-0000000000aa'
const TAGS = '30000000-0000-4000-8000-0000000000a3'
const STATUS_NATIVE = '30000000-0000-4000-8000-0000000000a4'
const PRIORITY_NATIVE = '30000000-0000-4000-8000-0000000000b1'
const TITLE_NATIVE = '30000000-0000-4000-8000-0000000000b2'
const CLIENT_CODE = '30000000-0000-4000-8000-0000000000a5'
const DUE = '30000000-0000-4000-8000-0000000000a6'
const CURRENCY = '30000000-0000-4000-8000-0000000000a7'
const BROKEN_UNIT = '30000000-0000-4000-8000-0000000000a8'
const DONE = '30000000-0000-4000-8000-0000000000a9'

const customFields: readonly BoardQueryCustomField[] = [
  { id: CLIENT_CODE, key: 'client_code', field_type: 'text', scope: 'object' },
  { id: AMOUNT, key: 'amount', field_type: 'number', scope: 'object' },
  { id: DONE, key: 'done', field_type: 'checkbox', scope: 'object' },
]

function field(overrides: Partial<BoardQueryMetricField>): BoardQueryMetricField {
  return {
    id: AMOUNT,
    key: 'amount',
    name: 'Amount',
    field_type: 'number',
    scope: 'object',
    is_system: false,
    native_column: null,
    config_json: {},
    ...overrides,
  }
}

const metricFields: readonly BoardQueryMetricField[] = [
  field({}),
  field({
    id: LOCAL_STAGE,
    key: 'stage',
    name: 'Stage',
    field_type: 'status',
    scope: 'board_membership',
  }),
  field({ id: LOCAL_SELECT, key: 'category', name: 'Category', field_type: 'select' }),
  field({ id: TAGS, key: 'tags', name: 'Tags', field_type: 'multi_select' }),
  field({
    id: STATUS_NATIVE,
    key: 'status',
    name: 'Status',
    field_type: 'text',
    is_system: true,
    native_column: 'status',
  }),
  field({
    id: PRIORITY_NATIVE,
    key: 'priority',
    name: 'Priority',
    field_type: 'text',
    is_system: true,
    native_column: 'priority',
  }),
  field({
    id: TITLE_NATIVE,
    key: 'title',
    name: 'Title',
    field_type: 'text',
    is_system: true,
    native_column: 'title',
  }),
  field({ id: CLIENT_CODE, key: 'client_code', name: 'Client code', field_type: 'text' }),
  field({
    id: DUE,
    key: 'due_date',
    name: 'Due date',
    field_type: 'datetime',
    is_system: true,
    native_column: 'due_date',
  }),
  field({
    id: CURRENCY,
    key: 'value_eur',
    name: 'Value',
    config_json: { numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
  }),
  field({ id: BROKEN_UNIT, key: 'broken', name: 'Broken', config_json: { numeric_unit: 'EUR' } }),
  field({ id: DONE, key: 'done', name: 'Done', field_type: 'checkbox' }),
]

const ref = (id: string, scope: 'object' | 'board_membership' = 'object') => ({
  scope,
  field_id: id,
})

function metric(overrides: Partial<BoardQueryMetric>): BoardQueryMetric {
  return { key: 'm', operation: 'count_all', field: null, filter: null, ...overrides }
}

function query(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: BOARD },
    filter: null,
    sort: [],
    ...overrides,
  }
}

function compile(q: BoardQuery) {
  const { db } = createRecordingKysely(() => [])
  const compiled = compileBoardQueryMetrics(db, {
    tenantId: TENANT,
    query: q,
    customFields,
    metricFields,
  })
  return {
    compiled,
    global: compiled.globalStatement.compile() as { sql: string; parameters: unknown[] },
    group: compiled.groupStatement?.compile() as { sql: string; parameters: unknown[] } | undefined,
  }
}

function expectCode(fn: () => unknown, code: string) {
  expect(fn).toThrowError(expect.objectContaining({ code }) as unknown as Error)
}

describe('CB-METRICS compiler — SQL shape', () => {
  it('reads a filtered custom field once per object from one pivot join, not an EXISTS per leaf', () => {
    const code = (value: string): BoardQueryFilter => ({
      kind: 'condition',
      field_key: 'client_code',
      field_type: 'text',
      operator: 'starts_with',
      value,
    })
    const { global } = compile(
      query({
        filter: {
          kind: 'group',
          operator: 'and',
          filters: [
            { kind: 'group', operator: 'or', filters: [code('A'), code('B')] },
            {
              kind: 'condition',
              field_key: 'amount',
              field_type: 'number',
              operator: 'neq',
              value: 5,
            },
          ],
        },
        metrics: [
          metric({
            key: 'acme',
            filter: {
              kind: 'condition',
              field_key: 'client_code',
              field_type: 'text',
              operator: 'eq',
              value: 'ACME',
            },
          }),
        ],
      })
    )
    expect(global.sql).not.toContain('exists')
    // One join for every custom field the query filter and the metric filters read.
    expect(global.sql.split('left join (select').length - 1).toBe(1)
    expect(global.sql).toContain(
      'left join (select "efv_fv"."object_ref_id" as "__object_ref_id", max("efv_fv"."value_text") filter(where "efv_fv"."field_definition_id" = $'
    )
    expect(global.sql).toContain('max("efv_fv"."value_number") filter(where')
    // Tenant-bound and limited to the filtered fields before grouping.
    expect(global.sql).toMatch(
      /where "efv_fv"\."tenant_id" = \$\d+ and "efv_fv"\."field_definition_id" in \(\$\d+, \$\d+\) group by "efv_fv"\."object_ref_id", "efv_fv"\."tenant_id"\) as "efv_f" on \("efv_f"\."__object_ref_id" = "ref"\."id" and "efv_f"\."tenant_id" = \$\d+\)/
    )
    // Same-field leaves share the one value; each leaf stays two-valued, and neq requires a
    // present value rather than treating a missing pivot value as unequal.
    expect(global.sql).toContain('(coalesce("efv_f"."__fvalue_0" ilike $')
    expect(global.sql).toContain('"efv_f"."__fvalue_1" is not null')
    expect(global.sql).toContain('not coalesce("efv_f"."__fvalue_1" = $')
    expect(global.sql).toContain('coalesce("efv_f"."__fvalue_0" = $')
    expect(global.parameters).toContain(CLIENT_CODE)
    expect(global.parameters).toContain(AMOUNT)

    // A boolean has no max(): its one value is read with bool_or, which is that value or NULL.
    const checkbox = compile(
      query({
        filter: {
          kind: 'condition',
          field_key: 'done',
          field_type: 'checkbox',
          operator: 'eq',
          value: true,
        },
        metrics: [metric({ key: 'objects' })],
      })
    )
    expect(checkbox.global.sql).toContain('bool_or("efv_fv"."value_boolean") filter(where')
    expect(checkbox.global.sql).toContain('coalesce("efv_f"."__fvalue_0" = $')
  })

  it('requires a present full-set pivot value for not_in', () => {
    const { global } = compile(
      query({
        filter: {
          kind: 'condition',
          field_key: 'client_code',
          field_type: 'text',
          operator: 'not_in',
          values: ['ACME', 'GLOBEX'],
        },
        metrics: [metric({ key: 'objects' })],
      })
    )
    expect(global.sql).toContain('"efv_f"."__fvalue_0" is not null')
    expect(global.sql).toContain('"efv_f"."__fvalue_0" != $')
    expect(global.sql).toContain('not coalesce("efv_f"."__fvalue_0" in (')
    expect(global.parameters).toContain('')
  })

  it('aggregates over one eligible CTE built from the row query base, one row per object', () => {
    const { global } = compile(
      query({ metrics: [metric({ key: 'total', operation: 'sum', field: ref(AMOUNT) })] })
    )
    // Every base join is unique on its key (task PK, object_ref and board_membership identity
    // constraints), so the base is one row per object without a second hashing DISTINCT pass.
    expect(
      global.sql.startsWith('with "eligible" as (select "ref"."id" as "__object_ref_id"')
    ).toBe(true)
    expect(global.sql).not.toContain('distinct')
    // Same authorization predicates as the row query: tenant, live object ref, included membership.
    expect(global.sql).toContain('"task"."tenant_id" =')
    expect(global.sql).toContain('"task"."deleted_at" is null')
    expect(global.sql).toContain('"ref"."deleted_at" is null')
    expect(global.sql).toContain('"bm"."is_active" =')
    expect(global.sql).toContain('"bm"."resolved_effect" =')
    expect(global.parameters).toContain(TENANT)
    expect(global.parameters).toContain(BOARD)
    expect(global.parameters).toContain('include')
  })

  it('has no page limit, cursor predicate or ordering inside the eligible set', () => {
    const { global } = compile(query({ metrics: [metric({ key: 'n' })] }))
    const eligible = global.sql.slice(0, global.sql.indexOf('"valued" as ('))
    expect(eligible).not.toMatch(/\blimit\b/)
    expect(eligible).not.toMatch(/\border by\b/)
    expect(eligible).not.toContain('"ref"."id" >')
    expect(global.sql).not.toMatch(/\blimit\b/)
  })

  it('joins stored values after deduplication, on their unique keys, never before', () => {
    const { global } = compile(
      query({ metrics: [metric({ key: 'total', operation: 'sum', field: ref(AMOUNT) })] })
    )
    const valued = global.sql.slice(global.sql.indexOf('"valued" as ('))
    expect(valued).toContain('left join "entity_field_value" as "efv_m0"')
    expect(valued).toContain('"efv_m0"."object_ref_id" = "eligible"."__object_ref_id"')
    expect(valued).toContain('"efv_m0"."field_definition_id" =')
    expect(global.sql).toContain('cast(sum("valued"."__mvalue_0") as text) as "__m0_agg"')
    expect(global.sql.indexOf('efv_m0')).toBeGreaterThan(global.sql.indexOf('"valued" as ('))
  })

  it('joins each stored field once per statement, however many metrics and the grouping read it', () => {
    const { global, group } = compile(
      query({
        grouping: {
          field: ref(LOCAL_STAGE, 'board_membership'),
          mode: 'single',
          hidden_group_keys: [],
        },
        metrics: [
          metric({ key: 'total', operation: 'sum', field: ref(AMOUNT) }),
          metric({ key: 'avg', operation: 'average', field: ref(AMOUNT) }),
          metric({ key: 'empty', operation: 'count_empty', field: ref(AMOUNT) }),
          metric({
            key: 'staged',
            operation: 'count_values',
            field: ref(LOCAL_STAGE, 'board_membership'),
          }),
        ],
      })
    )
    for (const sql of [global.sql, group!.sql]) {
      expect(sql.match(/left join "entity_field_value" as /g)).toHaveLength(1)
      expect(sql).toContain('left join "entity_field_value" as "efv_m0"')
      for (const i of [0, 1, 2]) expect(sql).toContain(`"efv_m0"."value_number" as "__mvalue_${i}"`)
      expect(sql).not.toMatch(/efv_m[12]/)
    }
    // The grouping reads the stage value the fourth metric already joined.
    expect(group!.sql.match(/left join "board_membership_field_value" as /g)).toHaveLength(1)
    expect(group!.sql).toContain('"opt_g"."id" = "bmfv_m3"."option_id"')
    expect(group!.sql).not.toContain('bmfv_g')
  })

  it('evaluates a metric filter inside the eligible set and applies it with FILTER', () => {
    const { global, compiled } = compile(
      query({
        metrics: [
          metric({
            key: 'high',
            filter: {
              kind: 'condition',
              field_key: 'priority',
              field_type: 'text',
              operator: 'eq',
              value: 'high',
            },
          }),
        ],
      })
    )
    expect(global.sql).toContain('as "__mfilter_0"')
    expect(global.sql).toContain('cast(count(*) filter(where "valued"."__mfilter_0") as text)')
    expect(global.parameters).toContain('high')
    expect(compiled.metrics[0]?.descriptor.filtered).toBe(true)
  })

  it('treats an empty text value as missing, like the is_empty filter does', () => {
    const { global } = compile(
      query({
        metrics: [metric({ key: 'codes', operation: 'count_values', field: ref(CLIENT_CODE) })],
      })
    )
    expect(global.sql).toContain(`nullif("efv_m0"."value_text", '')`)
  })

  it('groups a Board-local status by option key through the membership value', () => {
    const { group } = compile(
      query({
        grouping: {
          field: ref(LOCAL_STAGE, 'board_membership'),
          mode: 'single',
          hidden_group_keys: [],
        },
      })
    )
    expect(group?.sql).toContain('left join "board_membership_field_value" as "bmfv_g"')
    expect(group?.sql).toContain('"bmfv_g"."board_membership_id" = "eligible"."__membership_id"')
    expect(group?.sql).toContain('left join "entity_field_option" as "opt_g"')
    expect(group?.sql).toContain('"opt_g"."key" as "__group_key"')
    // One pass for the groups and the grand total: GROUPING SETS ((key), ()) as ROLLUP(key).
    expect(group?.sql).toContain('group by rollup("valued"."__group_key")')
    expect(group?.sql).toContain('grouping("valued"."__group_key") = 1 as "__total"')
    expect(group?.sql).toContain(
      'order by "grouped"."__total" desc, "grouped"."__group_key" asc nulls last'
    )
    expect(group?.sql).not.toContain('order by false')
    // 500 listed groups, the has-more probe and the total row.
    expect(group?.parameters.at(-1)).toBe(502)
  })

  it.each([
    ['select', ref(LOCAL_SELECT)],
    ['status', ref(LOCAL_STAGE, 'board_membership')],
  ])('orders %s groups by the canonical option order', (_label, groupField) => {
    const { group } = compile(
      query({
        grouping: {
          field: groupField,
          mode: 'single',
          hidden_group_keys: [],
          group_order: 'option',
        },
      })
    )
    expect(group?.sql).toContain('left join "entity_field_option" as "opt_g"')
    expect(group?.sql).toContain('"opt_g"."sort_order" as "__group_option_order"')
    expect(group?.sql).toContain('"grouped"."__group_option_order" asc nulls last')
  })

  it.each([
    ['number', AMOUNT],
    ['checkbox', DONE],
    ['native Task status', STATUS_NATIVE],
  ])('refuses option order for %s groups without a canonical option catalog', (_label, fieldId) => {
    expectCode(
      () =>
        compile(
          query({
            grouping: {
              field: ref(fieldId),
              mode: 'single',
              hidden_group_keys: [],
              group_order: 'option',
            },
          })
        ),
      'grouping_invalid'
    )
  })

  // (43639b6cc0): native Task priority is a task-group-options field, so it has a
  // canonical option catalog (urgent/high/medium/low) and option order is accepted for it.
  it('orders native Task priority groups by its derived option table, not by a refusal', () => {
    const { group } = compile(
      query({
        grouping: {
          field: ref(PRIORITY_NATIVE),
          mode: 'single',
          hidden_group_keys: [],
          group_order: 'option',
        },
      })
    )
    expect(group?.sql).toContain('as "task_group_options"')
    expect(group?.sql).toContain('"task_group_options"."sort_order" as "__group_option_order"')
  })

  it('builds nested primary and subgroup metrics from one eligible rollup', () => {
    const { group } = compile(
      query({
        grouping: {
          field: ref(LOCAL_STAGE, 'board_membership'),
          mode: 'single',
          hidden_group_keys: [],
          subgroup: { field: ref(DONE), mode: 'single' },
          group_order: 'count',
          show_empty_groups: false,
        },
      })
    )
    expect(group?.sql).toContain(
      'group by rollup("valued"."__group_key", "valued"."__subgroup_key")'
    )
    expect(group?.sql).toContain('grouping("valued"."__subgroup_key") = 1 as "__is_parent"')
    expect(group?.sql).toContain('as "__subgroup_total"')
    expect(group?.sql).toContain('cast("grouped"."__population" as numeric) desc')
    expect(group?.sql).toContain('"eligible"."__membership_id"')
    expect(group?.sql).toContain('"eligible"."__object_ref_id"')
  })

  it('refuses metric ordering when the saved metric key is not requested', () => {
    expectCode(
      () =>
        compile(
          query({
            grouping: {
              field: ref(LOCAL_STAGE, 'board_membership'),
              mode: 'single',
              hidden_group_keys: [],
              group_order: 'metric',
              group_metric_key: 'missing',
            },
          })
        ),
      'grouping_invalid'
    )
  })

  it('refuses nested explode rather than returning flattened groups', () => {
    expectCode(
      () =>
        compile(
          query({
            grouping: {
              field: ref(LOCAL_STAGE, 'board_membership'),
              mode: 'single',
              hidden_group_keys: [],
              subgroup: { field: ref(TAGS), mode: 'explode' },
            },
          })
        ),
      'grouping_invalid'
    )
  })

  it('adds finite empty option groups from active tenant field options only', () => {
    const { group } = compile(
      query({
        grouping: {
          field: ref(LOCAL_STAGE, 'board_membership'),
          mode: 'single',
          hidden_group_keys: [],
          show_empty_groups: true,
        },
      })
    )
    expect(group?.sql).toContain('"empty_option_rows"."archived_at" is null')
    expect(group?.sql).toContain('"empty_option_rows"."field_definition_id" =')
    expect(group?.sql).toContain('left join (select "valued"."__group_key"')
    expect(group?.sql).toContain('"existing_groups"."__group_key" is null')
    expect(group?.sql).toContain('\'0\' as "__population"')
  })

  it('explodes a multi-valued field through a set-based join of distinct (object, option key) pairs', () => {
    const { group, compiled } = compile(
      query({ grouping: { field: ref(TAGS), mode: 'explode', hidden_group_keys: [] } })
    )
    // Computed once over the field's value rows and joined on the owner, not probed per object.
    expect(group?.sql).not.toContain('lateral')
    expect(group?.sql).toContain(
      'left join (select distinct "gv"."object_ref_id" as "__object_ref_id", "go"."key" as "__group_key"'
    )
    expect(group?.sql).toContain('"entity_field_value_option" as "gm"')
    expect(group?.sql).toContain(
      ') as "group_keys" on ("group_keys"."__object_ref_id" = "valued"."__object_ref_id" and "group_keys"."tenant_id" = $'
    )
    // Tenant- and field-bounded before the join, so the pair set is this field's alone.
    expect(group?.sql).toMatch(
      /where "gv"\."tenant_id" = \$\d+ and "gv"\."field_definition_id" = \$\d+/
    )
    expect(group?.sql).toContain('group by "group_keys"."__group_key"')
    // Exploded groups overlap, so the total is its own aggregate over `valued`, same statement.
    expect(group?.sql).toContain(
      'union all select cast(null as text) as "__group_key", cast(count(*) as text) as "__population"'
    )
    expect(group?.sql).toContain('true as "__total" from "valued"')
    expect(group?.sql).not.toContain('rollup')
    // The option must belong to the grouped field itself, not merely to the tenant.
    expect(group?.sql).toContain('"go"."field_definition_id" = "gv"."field_definition_id"')
    expect(compiled.grouping?.explodes).toBe(true)
  })

  it('binds hidden group keys as parameters and counts them in a window', () => {
    const { group } = compile(
      query({
        grouping: {
          field: ref(LOCAL_STAGE, 'board_membership'),
          mode: 'single',
          hidden_group_keys: ['done', null],
        },
      })
    )
    expect(group?.sql).toContain('"grouped"."__group_key" is null')
    expect(group?.sql).toContain('coalesce("grouped"."__group_key" = any(')
    expect(group?.sql).toContain(
      'cast(count(*) filter(where not "grouped"."__total") over() as text) as "__group_total"'
    )
    expect(group?.parameters).toContainEqual(['done'])
    expect(group?.sql).toContain('asc, "grouped"."__group_key" asc nulls last')
    expect(group?.sql).not.toContain("'done'")
  })

  it('never renders a request string as SQL text', () => {
    const hostile = `x'); DROP TABLE task; --`
    const { global, group } = compile(
      query({
        grouping: {
          field: ref(LOCAL_STAGE, 'board_membership'),
          mode: 'single',
          hidden_group_keys: [hostile],
        },
        metrics: [
          metric({
            key: 'hostile',
            filter: {
              kind: 'condition',
              field_key: 'title',
              field_type: 'text',
              operator: 'contains',
              value: hostile,
            },
          }),
        ],
      })
    )
    expect(global.sql).not.toContain('DROP TABLE')
    expect(group?.sql).not.toContain('DROP TABLE')
  })
})

describe('CB-METRICS compiler — request validation', () => {
  it.each([
    ['sum over text', metric({ key: 'x', operation: 'sum', field: ref(CLIENT_CODE) })],
    ['average over a checkbox', metric({ key: 'x', operation: 'average', field: ref(DONE) })],
    ['min over a checkbox', metric({ key: 'x', operation: 'min', field: ref(DONE) })],
    [
      'count over a multi-valued field',
      metric({ key: 'x', operation: 'count_values', field: ref(TAGS) }),
    ],
    ['count_all with a field', metric({ key: 'x', operation: 'count_all', field: ref(AMOUNT) })],
  ])('refuses %s as metric_field_incompatible', (_label, bad) => {
    expectCode(() => compile(query({ metrics: [bad] })), 'metric_field_incompatible')
  })

  it('refuses a field it was not handed as unknown_field, never as empty', () => {
    expectCode(
      () =>
        compile(
          query({
            metrics: [
              metric({
                key: 'x',
                operation: 'count_empty',
                field: ref('30000000-0000-4000-8000-00000000dead'),
              }),
            ],
          })
        ),
      'unknown_field'
    )
  })

  it('refuses a scope that disagrees with the resolved definition', () => {
    expectCode(
      () =>
        compile(
          query({
            metrics: [
              metric({
                key: 'x',
                operation: 'count_values',
                field: ref(AMOUNT, 'board_membership'),
              }),
            ],
          })
        ),
      'unknown_field'
    )
  })

  it('refuses a Board-local field on a query without a Board', () => {
    expectCode(
      () =>
        compile(
          query({
            scope: { entity_type_key: 'task', board_id: null },
            grouping: {
              field: ref(LOCAL_STAGE, 'board_membership'),
              mode: 'single',
              hidden_group_keys: [],
            },
          })
        ),
      'field_scope_not_supported'
    )
  })

  it.each([
    ['a native free-text column', ref(TITLE_NATIVE)],
    ['a custom text field', ref(CLIENT_CODE)],
  ])('refuses grouping by %s: free text has no bounded group key in V1', (_label, field) => {
    expectCode(
      () => compile(query({ grouping: { field, mode: 'single', hidden_group_keys: [] } })),
      'grouping_invalid'
    )
  })

  it.each([
    ['a Board-local status', ref(LOCAL_STAGE, 'board_membership')],
    ['a checkbox', ref(DONE)],
    ['a number', ref(AMOUNT)],
    ['a native datetime', ref(DUE)],
  ])('still groups by %s', (_label, field) => {
    expect(() =>
      compile(query({ grouping: { field, mode: 'single', hidden_group_keys: [] } }))
    ).not.toThrow()
  })

  it.each([
    ['status', STATUS_NATIVE],
    ['priority', PRIORITY_NATIVE],
  ])(
    'groups by the CHECK-bounded native task.%s column through the adapter allow-list',
    (column, id) => {
      const { group } = compile(
        query({ grouping: { field: ref(id), mode: 'single', hidden_group_keys: [] } })
      )
      expect(group?.sql).toContain(`"task"."${column}" as "__gnative"`)
      if (column === 'priority') {
        // Priority is a task-group-options field; its key is the text cast of the column.
        expect(group?.sql).toContain(`cast("eligible"."__gnative" as text) as "__group_key"`)
      } else {
        expect(group?.sql).toContain(`nullif("eligible"."__gnative", '')`)
      }
    }
  )

  it('refuses mode "explode" on a single-valued field', () => {
    expectCode(
      () =>
        compile(query({ grouping: { field: ref(DONE), mode: 'explode', hidden_group_keys: [] } })),
      'grouping_invalid'
    )
  })

  it('refuses single-mode grouping on a multi-valued field', () => {
    expectCode(
      () =>
        compile(query({ grouping: { field: ref(TAGS), mode: 'single', hidden_group_keys: [] } })),
      'grouping_invalid'
    )
  })

  it('resolves a metric filter through the same registry and refuses an unknown key', () => {
    expectCode(
      () =>
        compile(
          query({
            metrics: [
              metric({
                key: 'x',
                filter: {
                  kind: 'condition',
                  field_key: 'not_a_field',
                  field_type: 'text',
                  operator: 'eq',
                  value: 'a',
                },
              }),
            ],
          })
        ),
      'unknown_field'
    )
  })

  function leaves(count: number): BoardQuery['filter'] {
    return {
      kind: 'group',
      operator: 'and',
      filters: Array.from({ length: count }, (_, index) => ({
        kind: 'condition' as const,
        field_key: 'title',
        field_type: 'text' as const,
        operator: 'contains' as const,
        value: `v${index}`,
      })),
    }
  }

  it('shares one condition budget between the query filter and every metric filter', () => {
    // 25 + 6 × 25 = 175 leaves: each filter fits the 100-leaf budget alone, the request does not.
    const q = query({
      filter: leaves(25),
      metrics: Array.from({ length: 6 }, (_, index) =>
        metric({ key: `m${index}`, filter: leaves(25) })
      ),
    })
    expect(() => compile(q)).toThrowError(
      expect.objectContaining({
        code: 'query_too_complex',
        subject: 'filter_condition_count',
        message: expect.stringContaining('175 leaf conditions'),
      }) as unknown as Error
    )
    // Exactly at the shared budget of 100 is accepted; one leaf more is refused.
    expect(() =>
      compile(query({ filter: leaves(50), metrics: [metric({ key: 'n', filter: leaves(50) })] }))
    ).not.toThrow()
    expect(() =>
      compile(query({ filter: leaves(50), metrics: [metric({ key: 'n', filter: leaves(51) })] }))
    ).toThrowError(
      expect.objectContaining({
        code: 'query_too_complex',
        subject: 'filter_condition_count',
        message: expect.stringContaining('101 leaf conditions'),
      }) as unknown as Error
    )
  })

  it('refuses a seventh metric whole instead of dropping one', () => {
    const metrics = Array.from({ length: 7 }, (_, index) => metric({ key: `m${index}` }))
    expectCode(() => compile(query({ metrics })), 'query_too_complex')
  })
})

describe('CB-METRICS executor — assembling the section', () => {
  const metrics: BoardQueryMetric[] = [
    metric({ key: 'n' }),
    metric({ key: 'total', operation: 'sum', field: ref(CURRENCY) }),
    metric({ key: 'avg', operation: 'average', field: ref(AMOUNT) }),
    metric({ key: 'missing', operation: 'count_empty', field: ref(AMOUNT) }),
    metric({ key: 'latest', operation: 'max', field: ref(DUE) }),
    metric({ key: 'broken', operation: 'sum', field: ref(BROKEN_UNIT) }),
  ]

  const globalRow = {
    __population: '4',
    __m0_population: '4',
    __m1_population: '4',
    __m1_values: '3',
    __m1_agg: '9007199254740993',
    __m2_population: '4',
    __m2_values: '3',
    __m2_agg: '10',
    __m3_population: '4',
    __m3_values: '3',
    __m4_population: '4',
    __m4_values: '0',
    __m4_agg: null,
    __m5_population: '4',
    __m5_values: '1',
    __m5_agg: '5',
  }
  const emptyGroup = {
    ...globalRow,
    __group_key: null,
    __population: '0',
    __m0_population: '0',
    __m1_population: '0',
    __m1_values: '0',
    __m1_agg: null,
    __hidden: false,
    __group_total: '3',
    __hidden_total: '1',
  }

  it('returns exact strings, null empties with reasons, units and a partial state', async () => {
    // One grouped statement: the total row (the global section) and the groups.
    const { db, queries } = createRecordingKysely((index) =>
      index !== 0
        ? []
        : [
            { ...globalRow, __group_key: null, __total: true, __hidden: false },
            {
              ...globalRow,
              __group_key: 'open',
              __hidden: false,
              __group_total: '3',
              __hidden_total: '1',
            },
            emptyGroup,
            {
              ...globalRow,
              __group_key: 'done',
              __hidden: true,
              __group_total: '3',
              __hidden_total: '1',
            },
          ]
    )
    const section = await executeBoardQueryMetrics(db, {
      tenantId: TENANT,
      query: query({
        metrics,
        grouping: {
          field: ref(LOCAL_STAGE, 'board_membership'),
          mode: 'single',
          hidden_group_keys: ['done'],
        },
      }),
      customFields,
      metricFields,
    })

    expect(
      BoardQueryMetricsSectionSchema.safeParse({
        ...section,
        as_of: '2026-09-25T08:00:00.000Z',
        data_epoch: '1',
      }).success
    ).toBe(true)
    const byKey = Object.fromEntries(section.global.results.map((result) => [result.key, result]))
    expect(byKey.n).toMatchObject({ state: 'complete', value: '4', population_count: '4' })
    // Beyond Number.MAX_SAFE_INTEGER, untouched.
    expect(byKey.total).toMatchObject({ value: '9007199254740993', missing_count: '1' })
    expect(byKey.avg).toMatchObject({ value: '3.3333', value_count: '3' })
    expect(byKey.missing).toMatchObject({ value: '1', empty: false })
    expect(byKey.latest).toMatchObject({ value: null, empty: true, empty_reason: 'no_values' })
    expect(byKey.broken).toEqual({
      key: 'broken',
      state: 'unavailable',
      value: null,
      unavailable_reason: 'numeric_unit_invalid',
    })
    expect(section.state).toBe('partial')
    expect(section.descriptors.find((d) => d.key === 'total')?.unit).toEqual({
      kind: 'minor_units',
      currency: 'EUR',
      scale: 2,
    })

    // Hidden groups leave the list, not the totals; the empty bucket stays, labelled null, and is
    // never mistaken for the total row, which GROUPING() marks rather than its NULL key.
    expect(section.groups.map((group) => group.key)).toEqual(['open', null])
    expect(queries).toHaveLength(1)
    expect(section.group_total).toBe('3')
    expect(section.hidden_group_count).toBe('1')
    expect(section.groups_has_more).toBe(false)
    expect(section.groups_are_additive).toBe(true)
    const emptyTotal = section.groups[1]?.results.find((result) => result.key === 'total')
    expect(emptyTotal).toMatchObject({ value: null, empty: true, empty_reason: 'no_objects' })
  })

  it('turns an over-long native status group key into an unavailable section', async () => {
    // One grouped statement (index 1 after the savepoint and its timeout): the total row, then the
    // group.
    const { db, queries } = createRecordingKysely((index) =>
      index === 1
        ? [
            { __group_key: null, __population: '1', __m0_population: '1', __total: true },
            {
              __group_key: 'x'.repeat(201),
              __population: '1',
              __m0_population: '1',
              __total: false,
              __hidden: false,
              __group_total: '1',
              __hidden_total: '0',
            },
          ]
        : []
    )
    const section = await executeBoardQueryMetrics(
      db,
      {
        tenantId: TENANT,
        query: query({
          metrics: [metric({ key: 'n' })],
          grouping: { field: ref(STATUS_NATIVE), mode: 'single', hidden_group_keys: [] },
        }),
        customFields,
        metricFields,
      },
      { isolateFailure: true }
    )
    expect(section.state).toBe('unavailable')
    expect(section.groups).toEqual([])
    expect(queries.slice(-1).map((entry) => entry.sql)).toEqual([
      'rollback to savepoint board_query_metrics; release savepoint board_query_metrics',
    ])
  })

  it('discloses more groups than it lists instead of truncating silently', async () => {
    const rows = Array.from({ length: 501 }, (_, index) => ({
      __group_key: `g${String(index).padStart(3, '0')}`,
      __population: '1',
      __m0_population: '1',
      __hidden: false,
      __group_total: '800',
      __hidden_total: '0',
    }))
    const { db } = createRecordingKysely((index) =>
      index === 0 ? [{ __population: '800', __m0_population: '800', __total: true }, ...rows] : []
    )
    const section = await executeBoardQueryMetrics(db, {
      tenantId: TENANT,
      query: query({
        metrics: [metric({ key: 'n' })],
        grouping: {
          field: ref(LOCAL_STAGE, 'board_membership'),
          mode: 'single',
          hidden_group_keys: [],
        },
      }),
      customFields,
      metricFields,
    })
    expect(section.groups).toHaveLength(500)
    expect(section.groups_has_more).toBe(true)
  })

  it('assembles nested buckets beneath their primary group without flattening', async () => {
    const { db } = createRecordingKysely((index) =>
      index === 0
        ? [
            {
              __total: true,
              __group_key: null,
              __population: '2',
              __m0_population: '2',
              __group_total: '1',
              __hidden_total: '0',
              __subgroup_total: '1',
            },
            {
              __total: false,
              __is_parent: true,
              __group_key: 'open',
              __subgroup_key: null,
              __population: '2',
              __m0_population: '2',
              __hidden: false,
              __group_total: '1',
              __hidden_total: '0',
              __subgroup_total: '1',
            },
            {
              __total: false,
              __is_parent: false,
              __group_key: 'open',
              __subgroup_key: 'true',
              __population: '1',
              __m0_population: '1',
              __hidden: false,
              __group_total: '1',
              __hidden_total: '0',
              __subgroup_total: '1',
            },
          ]
        : []
    )
    const section = await executeBoardQueryMetrics(db, {
      tenantId: TENANT,
      query: query({
        metrics: [metric({ key: 'n' })],
        grouping: {
          field: ref(LOCAL_STAGE, 'board_membership'),
          mode: 'single',
          hidden_group_keys: [],
          subgroup: { field: ref(DONE), mode: 'single' },
        },
      }),
      customFields,
      metricFields,
    })
    expect(section.groups).toEqual([
      {
        key: 'open',
        population_count: '2',
        results: [expect.objectContaining({ key: 'n', value: '2', population_count: '2' })],
        subgroups: [
          {
            key: 'true',
            population_count: '1',
            results: [expect.objectContaining({ key: 'n', value: '1', population_count: '1' })],
          },
        ],
      },
    ])
  })

  it('marks exploded groups as non-additive', async () => {
    const { db } = createRecordingKysely(() => [])
    const section = await executeBoardQueryMetrics(db, {
      tenantId: TENANT,
      query: query({ grouping: { field: ref(TAGS), mode: 'explode', hidden_group_keys: [] } }),
      customFields,
      metricFields,
    })
    expect(section.groups_are_additive).toBe(false)
    expect(section.global.population_count).toBe('0')
  })

  it('turns an aggregate failure into an unavailable section inside a savepoint, never a zero', async () => {
    const { db, queries } = createRecordingKysely((index) => {
      // 0 savepoint and statement timeout, 1 the global aggregate — which times out.
      if (index === 1) throw new Error('canceling statement due to statement timeout')
      return []
    })
    let observed: unknown = null
    const section = await executeBoardQueryMetrics(
      db,
      {
        tenantId: TENANT,
        query: query({ metrics: [metric({ key: 'n' })] }),
        customFields,
        metricFields,
      },
      { isolateFailure: true, onFailure: (error) => (observed = error) }
    )
    expect(section.state).toBe('unavailable')
    expect(section.global).toEqual({
      population_count: null,
      results: [
        { key: 'n', state: 'unavailable', value: null, unavailable_reason: 'metric_query_failed' },
      ],
    })
    expect(queries.map((query) => query.sql)).toEqual([
      `savepoint board_query_metrics; select set_config('statement_timeout', '5000ms', true)`,
      expect.stringContaining('with "eligible" as'),
      'rollback to savepoint board_query_metrics; release savepoint board_query_metrics',
    ])
    expect(observed).toBeInstanceOf(Error)
  })

  it('bounds a successful pass with a local statement timeout and undoes it afterwards', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const section = await executeBoardQueryMetrics(
      db,
      {
        tenantId: TENANT,
        query: query({ metrics: [metric({ key: 'n' })] }),
        customFields,
        metricFields,
      },
      { isolateFailure: true }
    )
    expect(section.state).toBe('complete')
    expect(BOARD_QUERY_METRICS_STATEMENT_TIMEOUT_MS).toBe(5_000)
    expect(queries.map((query) => query.sql)).toEqual([
      `savepoint board_query_metrics; select set_config('statement_timeout', '5000ms', true)`,
      expect.stringContaining('with "eligible" as'),
      'rollback to savepoint board_query_metrics; release savepoint board_query_metrics',
    ])
  })

  it.each([
    [
      'a malformed average sum',
      { __population: '2', __m0_population: '2', __m0_values: '2', __m0_agg: '1e5' },
    ],
    [
      'a malformed count',
      { __population: 'NaN', __m0_population: 'x', __m0_values: '2', __m0_agg: '4' },
    ],
  ])('maps %s inside the isolation: unavailable, never a 500', async (_label, row) => {
    const { db, queries } = createRecordingKysely((index) => (index === 1 ? [row] : []))
    const section = await executeBoardQueryMetrics(
      db,
      {
        tenantId: TENANT,
        query: query({
          metrics: [metric({ key: 'avg', operation: 'average', field: ref(AMOUNT) })],
        }),
        customFields,
        metricFields,
      },
      { isolateFailure: true }
    )
    expect(section.state).toBe('unavailable')
    expect(section.global.results[0]).toMatchObject({ unavailable_reason: 'metric_query_failed' })
    expect(queries.slice(-1).map((query) => query.sql)).toEqual([
      'rollback to savepoint board_query_metrics; release savepoint board_query_metrics',
    ])
  })

  it('never rolls back to a savepoint it did not create', async () => {
    const { db, queries } = createRecordingKysely((index) => {
      if (index === 0) throw new Error('current transaction is aborted')
      return []
    })
    await expect(
      executeBoardQueryMetrics(
        db,
        {
          tenantId: TENANT,
          query: query({ metrics: [metric({ key: 'n' })] }),
          customFields,
          metricFields,
        },
        { isolateFailure: true }
      )
    ).rejects.toThrow('current transaction is aborted')
    expect(queries.map((query) => query.sql)).toEqual([
      `savepoint board_query_metrics; select set_config('statement_timeout', '5000ms', true)`,
    ])
  })

  it('throws request errors before touching the database', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    await expect(
      executeBoardQueryMetrics(
        db,
        {
          tenantId: TENANT,
          query: query({
            metrics: [metric({ key: 'x', operation: 'sum', field: ref(CLIENT_CODE) })],
          }),
          customFields,
          metricFields,
        },
        { isolateFailure: true }
      )
    ).rejects.toMatchObject({ code: 'metric_field_incompatible' })
    expect(queries).toHaveLength(0)
  })
})

describe('CB-METRICS exact average', () => {
  it.each([
    ['10', '3', '3.3333'],
    ['20', '3', '6.6667'],
    ['-20', '3', '-6.6667'],
    ['1', '8', '0.1250'],
    ['0.00005', '1', '0.0001'],
    ['-0.00004', '1', '0.0000'],
    ['123456789012345678901234567890', '1', '123456789012345678901234567890.0000'],
    ['10.50', '2', '5.2500'],
  ])('%s / %s = %s', (sum, count, expected) => {
    expect(boardQueryExactAverage(sum, count, 4)).toBe(expected)
  })

  it('refuses a zero or malformed denominator', () => {
    expect(() => boardQueryExactAverage('1', '0', 4)).toThrow()
    expect(() => boardQueryExactAverage('1e3', '1', 4)).toThrow()
  })
})

describe('CB-METRICS cursor identity', () => {
  it('keeps grouping and metrics out of the row fingerprint', () => {
    const rows = query()
    const withMetrics = query({
      grouping: {
        field: ref(LOCAL_STAGE, 'board_membership'),
        mode: 'single',
        hidden_group_keys: ['done'],
      },
      metrics: [metric({ key: 'n' })],
    })
    expect(boardQueryFingerprint(TENANT, withMetrics, 50)).toBe(
      boardQueryFingerprint(TENANT, rows, 50)
    )
    // Everything that does shape the row page still does.
    expect(
      boardQueryFingerprint(
        TENANT,
        query({
          filter: {
            kind: 'condition',
            field_key: 'status',
            field_type: 'text',
            operator: 'eq',
            value: 'todo',
          },
        }),
        50
      )
    ).not.toBe(boardQueryFingerprint(TENANT, rows, 50))
  })
})

describe('CB-METRICS combined page and metrics statement', () => {
  const OBJECT_REF = '40000000-0000-4000-8000-000000000001'
  const RECORD = '50000000-0000-4000-8000-000000000001'
  const MEMBERSHIP = '60000000-0000-4000-8000-000000000001'
  const projectionFields: readonly BoardQueryProjectionField[] = [
    {
      id: TITLE_NATIVE,
      key: 'title',
      name: 'Title',
      field_type: 'text',
      scope: 'object',
      is_system: true,
      native_column: 'title',
    },
    {
      id: AMOUNT,
      key: 'amount',
      name: 'Amount',
      field_type: 'number',
      scope: 'object',
      is_system: false,
      native_column: null,
    },
  ]
  const combinedQuery = query({
    projection: {
      row_mode: 'projected',
      fields: [ref(TITLE_NATIVE), ref(AMOUNT)],
      include_membership: true,
    },
    sort: [
      { field_key: 'priority', field_type: 'text', direction: 'asc', nulls: null },
      { field_key: 'amount', field_type: 'number', direction: 'desc', nulls: 'last' },
    ],
    filter: {
      kind: 'condition',
      field_key: 'client_code',
      field_type: 'text',
      operator: 'eq',
      value: 'ACME',
    },
    metrics: [metric({ key: 'n' })],
    grouping: {
      field: ref(LOCAL_STAGE, 'board_membership'),
      mode: 'single',
      hidden_group_keys: [],
    },
  })
  const pageInput = {
    tenantId: TENANT,
    query: combinedQuery,
    customFields,
    projectionFields,
    page: { limit: 1 },
  }
  const metricsInput = { tenantId: TENANT, query: combinedQuery, customFields, metricFields }
  const pageRow = {
    __tiebreak_object_ref_id: OBJECT_REF,
    id: RECORD,
    __projection_0: 'First',
    __projection_1: '12',
    __membership_id: MEMBERSHIP,
    __membership_version: '3',
    __sort_0: 'high',
    __sort_1: '12',
  }
  const metricRows = [
    { __group_key: null, __population: '2', __m0_population: '2', __total: true, __hidden: false },
    {
      __group_key: 'next',
      __population: '2',
      __m0_population: '2',
      __total: false,
      __hidden: false,
      __group_total: '1',
      __hidden_total: '0',
    },
  ]
  const OPEN = `savepoint board_query_metrics; select set_config('statement_timeout', '5000ms', true)`
  const CLOSE = 'rollback to savepoint board_query_metrics; release savepoint board_query_metrics'

  it('computes the eligible base once and reads the page and the metric rows from it', () => {
    const { db } = createRecordingKysely(() => [])
    const { sql } = compileBoardQueryWithMetrics(db, pageInput, metricsInput).statement.compile()
    // The base join and the filter's value pivot each appear exactly once: inside `eligible`.
    expect(sql.split('from "task" inner join "object_ref" as "ref"').length - 1).toBe(1)
    expect(sql.split('left join (select "efv_fv"').length - 1).toBe(1)
    expect(sql).not.toContain('exists')
    expect(sql).toMatch(/^with "eligible" as \(/)
    expect(sql).toContain('"__metrics" as (select "grouped".*')
    // The page reads the CTE under the backing table's name, with its identity from the CTE row.
    expect(sql).toContain('from "eligible" as "task"')
    expect(sql).toContain('"task"."__object_ref_id" as "__tiebreak_object_ref_id"')
    expect(sql).toContain('"bm"."version" as "__membership_version"')
    expect(sql).toContain('cast("task"."__membership_version" as text) as "__membership_version"')
    // `eligible` is emitted in the page's native sort prefix, so the custom key is joined lazily.
    expect(sql).toMatch(/order by "task"\."priority_rank" asc nulls last\), "valued" as/)
    expect(sql).toContain(
      'order by "__metrics_row"."__total" desc, "__metrics_row"."__hidden" asc, "__metrics_row"."__group_key" asc nulls last'
    )
    expect(sql).toContain('as text) as "__metrics_json"')
    // Only the columns the page reads are copied into the CTE: no description.
    expect(sql).not.toContain('"description"')
  })

  it('builds a native-only page (no late materialization) under the same one WITH list', () => {
    const { db } = createRecordingKysely(() => [])
    const nativeOnly = {
      ...pageInput,
      query: {
        ...combinedQuery,
        projection: { row_mode: 'projected' as const, fields: [ref(TITLE_NATIVE)] },
      },
      projectionFields: projectionFields.filter((field) => field.id === TITLE_NATIVE),
    }
    const { sql } = compileBoardQueryWithMetrics(db, nativeOnly, metricsInput).statement.compile()
    expect(sql.split('with "eligible" as').length - 1).toBe(1)
    expect(sql).not.toContain('"__page"')
    expect(sql).toContain('from "eligible" as "task" left join "entity_field_value" as "efv_s1"')
    expect(sql).toMatch(/limit \$\d+$/)
  })

  it('returns the page and the metrics section from one statement inside the savepoint', async () => {
    const { db, queries } = createRecordingKysely((index) =>
      index === 1
        ? [
            { ...pageRow, __metrics_json: JSON.stringify(metricRows) },
            {
              ...pageRow,
              __tiebreak_object_ref_id: '40000000-0000-4000-8000-000000000002',
              __metrics_json: JSON.stringify(metricRows),
            },
          ]
        : []
    )
    const result = await executeBoardQueryWithMetrics(db as never, pageInput, metricsInput)
    expect(queries.map((entry) => entry.sql)).toEqual([
      OPEN,
      expect.stringContaining('with "eligible" as'),
      CLOSE,
    ])
    expect(result.page.rows).toEqual([
      {
        object_ref_id: OBJECT_REF,
        record_id: RECORD,
        cells: { [TITLE_NATIVE]: { text: 'First' }, [AMOUNT]: { number: 12 } },
      },
    ])
    expect(result.page.has_more).toBe(true)
    expect(result.page.next_page_state?.object_ref_id).toBe(OBJECT_REF)
    expect(result.page.row_membership_ids).toEqual([MEMBERSHIP])
    expect(result.page.row_membership_versions).toEqual(['3'])
    expect(result.metrics.state).toBe('complete')
    expect(result.metrics.global.population_count).toBe('2')
    expect(result.metrics.groups.map((group) => group.key)).toEqual(['next'])
  })

  it('reads the metric rows on their own when the page is empty', async () => {
    const { db, queries } = createRecordingKysely((index) => (index === 2 ? metricRows : []))
    const result = await executeBoardQueryWithMetrics(db as never, pageInput, metricsInput)
    expect(queries.map((entry) => entry.sql)).toEqual([
      OPEN,
      expect.stringContaining('"__metrics_json"'),
      expect.not.stringContaining('"__metrics_json"'),
      CLOSE,
    ])
    expect(queries[2]?.sql).toMatch(/^with "eligible" as/)
    expect(result.page.rows).toEqual([])
    expect(result.metrics.global.population_count).toBe('2')
  })

  it('still returns the page, read on its own, when the combined statement fails', async () => {
    const timeout = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    })
    const { db, queries } = createRecordingKysely((index) => {
      if (index === 1) throw timeout
      return index === 3 ? [pageRow] : []
    })
    let observed: unknown = null
    const result = await executeBoardQueryWithMetrics(db as never, pageInput, metricsInput, {
      onFailure: (error) => (observed = error),
    })
    expect(observed).toBe(timeout)
    const statements = queries.map((entry) => entry.sql)
    expect(statements.slice(0, 3)).toEqual([
      OPEN,
      expect.stringContaining('"__metrics_json"'),
      CLOSE,
    ])
    // The separate row statement, after the savepoint is gone: no metrics timeout applies to it.
    expect(statements).toHaveLength(4)
    expect(statements[3]).not.toContain('"eligible"')
    expect(statements[3]).toContain('exists')
    expect(result.page.rows).toHaveLength(1)
    expect(result.metrics.state).toBe('unavailable')
    expect(result.metrics.global.results[0]).toMatchObject({
      unavailable_reason: 'metric_query_failed',
    })
  })

  it('treats a missing metrics column as a failed pass, never as empty metrics', async () => {
    // Index 5 is the separate metrics statement: it answers, so the section is re-read, not empty.
    const { db, queries } = createRecordingKysely((index) =>
      index === 1 || index === 3 ? [pageRow] : index === 5 ? metricRows : []
    )
    let combinedFailure: unknown = null
    const result = await executeBoardQueryWithMetrics(db as never, pageInput, metricsInput, {
      onCombinedFailure: (error) => (combinedFailure = error),
    })
    expect(combinedFailure).toBeInstanceOf(Error)
    expect(queries).toHaveLength(7)
    expect(result.metrics.global.population_count).toBe('2')
    expect(result.page.rows).toHaveLength(1)
  })

  it('reports a failure that is not the metrics timing out, and answers from the separate statements', async () => {
    const defect = Object.assign(new Error('column does not exist'), { code: '42703' })
    const { db, queries } = createRecordingKysely((index) => {
      if (index === 1) throw defect
      return index === 3 ? [pageRow] : index === 5 ? metricRows : []
    })
    let metricsFailure: unknown = null
    let combinedFailure: unknown = null
    const result = await executeBoardQueryWithMetrics(db as never, pageInput, metricsInput, {
      onFailure: (error) => (metricsFailure = error),
      onCombinedFailure: (error) => (combinedFailure = error),
    })
    // Never the routine degraded-metrics signal: the defect is reported on its own channel.
    expect(combinedFailure).toBe(defect)
    expect(metricsFailure).toBeNull()
    const statements = queries.map((entry) => entry.sql)
    expect(statements).toEqual([
      OPEN,
      expect.stringContaining('"__metrics_json"'),
      CLOSE,
      expect.not.stringContaining('"eligible"'),
      OPEN,
      expect.stringMatching(/^with "eligible" as/),
      CLOSE,
    ])
    expect(result.page.rows).toHaveLength(1)
    expect(result.metrics.state).not.toBe('unavailable')
    expect(result.metrics.global.population_count).toBe('2')
  })

  it('fails the request when the separate row statement shares the defect', async () => {
    const defect = Object.assign(new Error('column does not exist'), { code: '42703' })
    const { db } = createRecordingKysely((index) => {
      if (index === 1 || index === 3) throw defect
      return []
    })
    await expect(
      executeBoardQueryWithMetrics(db as never, pageInput, metricsInput, {
        onCombinedFailure: () => undefined,
      })
    ).rejects.toBe(defect)
  })
})
