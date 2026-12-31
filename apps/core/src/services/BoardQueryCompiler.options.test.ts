import { describe, expect, it } from 'vitest'
import { BOARD_QUERY_FIELD_TYPES_V1, type BoardQuery } from '@sara/contracts'

import { createRecordingKysely } from '../tests/recording-kysely'
import {
  BOARD_QUERY_PROJECTION_FIELD_TYPES_V1,
  compileBoardQuery,
  compileBoardQueryMetrics,
  executeBoardQuery,
  type BoardQueryCustomField,
  type BoardQueryMetricField,
  type BoardQueryProjectionField,
} from './BoardQueryCompiler'

/**
 * Option-backed projected cells: `select`/`status` → `{option_key}`, `multi_select` →
 * `{option_keys}`. The compiled SQL shape and the cell decoding; the same reads against real
 * PostgreSQL, including the lane-key equality with the metrics group key, are
 * `BoardQueryCompiler.options.integration.test.ts`.
 */

const TENANT = '10000000-0000-4000-8000-000000000001'
const BOARD = '20000000-0000-4000-8000-000000000001'
const TITLE = '30000000-0000-4000-8000-000000000001'
const PRIORITY = '30000000-0000-4000-8000-0000000000e1'
const STAGE = '30000000-0000-4000-8000-0000000000e2'
const TAGS = '30000000-0000-4000-8000-0000000000e3'
const CODE = '30000000-0000-4000-8000-0000000000e4'

const field = (overrides: Partial<BoardQueryProjectionField>): BoardQueryProjectionField => ({
  id: CODE,
  key: 'client_code',
  name: 'Client code',
  field_type: 'text',
  scope: 'object',
  is_system: false,
  native_column: null,
  ...overrides,
})

const projectionFields: readonly BoardQueryProjectionField[] = [
  field({ id: TITLE, key: 'title', name: 'Title', is_system: true, native_column: 'title' }),
  field({ id: PRIORITY, key: 'client_priority', name: 'Priority', field_type: 'select' }),
  field({
    id: STAGE,
    key: 'stage',
    name: 'Stage',
    field_type: 'status',
    scope: 'board_membership',
  }),
  field({ id: TAGS, key: 'tags', name: 'Tags', field_type: 'multi_select' }),
]

const filterFields: readonly BoardQueryCustomField[] = [
  { id: PRIORITY, key: 'client_priority', field_type: 'select', scope: 'object' },
  {
    id: STAGE,
    key: 'stage',
    field_type: 'status',
    scope: 'board_membership',
    board_id: BOARD,
  },
  { id: TAGS, key: 'tags', field_type: 'multi_select', scope: 'object' },
]

function projectedQuery(fields = projectionFields): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: BOARD },
    filter: null,
    sort: [],
    projection: {
      row_mode: 'projected',
      fields: fields.map((f) => ({ scope: f.scope, field_id: f.id })),
    },
  }
}

function compile(fields = projectionFields) {
  const { db } = createRecordingKysely(() => [])
  return compileBoardQuery(db, {
    tenantId: TENANT,
    query: projectedQuery(fields),
    customFields: [],
    projectionFields: fields,
  }).statement.compile()
}

function compileFilter(filter: BoardQuery['filter']) {
  const { db } = createRecordingKysely(() => [])
  return compileBoardQuery(db, {
    tenantId: TENANT,
    query: { ...projectedQuery(), filter },
    customFields: filterFields,
    projectionFields,
  }).statement.compile()
}

function compileMetricFilter(filter: NonNullable<BoardQuery['filter']>) {
  const { db } = createRecordingKysely(() => [])
  return compileBoardQueryMetrics(db, {
    tenantId: TENANT,
    query: {
      scope: { entity_type_key: 'task', board_id: BOARD },
      filter: null,
      sort: [],
      metrics: [{ key: 'matching', operation: 'count_all', field: null, filter }],
    },
    customFields: filterFields,
    metricFields: [],
  }).globalStatement.compile()
}

describe('BoardQueryCompiler — option-backed projection', () => {
  it('includes computed types as projection-only, without admitting them to query operators', () => {
    expect(BOARD_QUERY_PROJECTION_FIELD_TYPES_V1).toEqual([
      'text',
      'url',
      'email',
      'number',
      'date',
      'datetime',
      'checkbox',
      'select',
      'status',
      'multi_select',
      'user',
      'formula',
      'rollup',
    ])
    expect(BOARD_QUERY_FIELD_TYPES_V1).not.toContain('user')
    expect(BOARD_QUERY_FIELD_TYPES_V1).not.toContain('formula')
    expect(BOARD_QUERY_FIELD_TYPES_V1).not.toContain('rollup')
  })

  it('reads a select/status key through the option its value names, tenant- and field-bound', () => {
    const { sql, parameters } = compile()
    // One scalar read per field: its value row and the one option that row names.
    expect(sql).toContain(
      '(select "opt_p1"."key" as "__projection_1" from "entity_field_value" as "efv_p1" inner join "entity_field_option" as "opt_p1" on ("opt_p1"."id" = "efv_p1"."option_id" and "opt_p1"."tenant_id" = $'
    )
    expect(sql).toMatch(
      /"opt_p1"\."field_definition_id" = \$\d+\) where "efv_p1"\."tenant_id" = \$\d+ and "efv_p1"\."object_ref_id" = "__page"\."__tiebreak_object_ref_id" and "efv_p1"\."field_definition_id" = \$\d+\) as "__projection_1"/
    )
    expect(sql).toContain(
      '(select "opt_p2"."key" as "__projection_2" from "board_membership_field_value" as "bmfv_p2" inner join "entity_field_option" as "opt_p2" on ("opt_p2"."id" = "bmfv_p2"."option_id"'
    )
    expect(sql).toMatch(
      /where "bmfv_p2"\."tenant_id" = \$\d+ and "bmfv_p2"\."board_membership_id" = "__page"\."__membership_id" and "bmfv_p2"\."board_id" = \$\d+ and "bmfv_p2"\."field_definition_id" = \$\d+\) as "__projection_2"/
    )
    // The option ids are never selected.
    expect(sql).not.toMatch(/"option_id" as "__projection_/)
    expect(parameters).toEqual(expect.arrayContaining([TENANT, BOARD, PRIORITY, STAGE]))
  })

  it("aggregates multi_select keys in the user's order (mapping sort_order, then option sort_order, then key), from this row's value only", () => {
    const { sql, parameters } = compile()
    expect(sql).toContain(
      'case when "efv_p3"."id" is null then null else coalesce((select array_agg("mo_p3"."key" order by "mvo_p3"."sort_order", "mo_p3"."sort_order", "mo_p3"."key") as "__option_keys" from "entity_field_value_option" as "mvo_p3" inner join "entity_field_option" as "mo_p3" on ("mo_p3"."id" = "mvo_p3"."option_id" and "mo_p3"."tenant_id" = $'
    )
    expect(sql).toMatch(
      /"mo_p3"\."field_definition_id" = \$\d+\) where "mvo_p3"\."tenant_id" = \$\d+ and "mvo_p3"\."value_id" = "efv_p3"\."id"\), '\{\}'\) end as "__projection_3" from "entity_field_value" as "efv_p3" where "efv_p3"\."tenant_id" = \$\d+ and "efv_p3"\."object_ref_id" = "__page"\."__tiebreak_object_ref_id" and "efv_p3"\."field_definition_id" = \$\d+\) as "__projection_3"/
    )
    expect(parameters.filter((p: unknown) => p === TAGS).length).toBeGreaterThanOrEqual(2)
  })

  it('adds no option join or alias when no option-backed field is projected', () => {
    const { sql } = compile([projectionFields[0]!, field({})])
    expect(sql).not.toMatch(/opt_p|mvo_p|mo_p|entity_field_option/)
  })

  it('decodes keys, key lists, empty lists and absent values into typed cells', async () => {
    const { db } = createRecordingKysely(() => [
      {
        id: '40000000-0000-4000-8000-000000000001',
        __tiebreak_object_ref_id: '50000000-0000-4000-8000-000000000001',
        __membership_id: '60000000-0000-4000-8000-000000000001',
        __projection_0: 'Ship it',
        __projection_1: 'high',
        __projection_2: 'lead',
        __projection_3: ['b', 'a'],
      },
      {
        id: '40000000-0000-4000-8000-000000000002',
        __tiebreak_object_ref_id: '50000000-0000-4000-8000-000000000002',
        __membership_id: '60000000-0000-4000-8000-000000000002',
        __projection_0: 'Plan it',
        __projection_1: null,
        __projection_2: null,
        __projection_3: [],
      },
      {
        id: '40000000-0000-4000-8000-000000000003',
        __tiebreak_object_ref_id: '50000000-0000-4000-8000-000000000003',
        __membership_id: '60000000-0000-4000-8000-000000000003',
        __projection_0: 'Drop it',
        __projection_1: null,
        __projection_2: null,
        __projection_3: null,
      },
    ])
    const page = await executeBoardQuery(db, {
      tenantId: TENANT,
      query: projectedQuery(),
      customFields: [],
      projectionFields,
    })
    expect(page.rows.map((row) => row.cells)).toEqual([
      {
        [TITLE]: { text: 'Ship it' },
        [PRIORITY]: { option_key: 'high' },
        [STAGE]: { option_key: 'lead' },
        // Order is the database's (user order, then option order and key); decoding never re-sorts.
        [TAGS]: { option_keys: ['b', 'a'] },
      },
      {
        [TITLE]: { text: 'Plan it' },
        [PRIORITY]: null,
        [STAGE]: null,
        [TAGS]: { option_keys: [] },
      },
      { [TITLE]: { text: 'Drop it' }, [PRIORITY]: null, [STAGE]: null, [TAGS]: null },
    ])
  })

  it('reads the lane key from the same column as the metrics group key for a Board-local status', () => {
    const { db } = createRecordingKysely(() => [])
    const stage: BoardQueryMetricField = { ...projectionFields[2]!, config_json: null }
    const metrics = compileBoardQueryMetrics(db, {
      tenantId: TENANT,
      query: {
        ...projectedQuery([projectionFields[2]!]),
        grouping: {
          field: { scope: 'board_membership', field_id: STAGE },
          mode: 'single',
          hidden_group_keys: [],
        },
      },
      customFields: [],
      metricFields: [stage],
    })
    const groupSql = metrics.groupStatement!.compile().sql
    const projectedSql = compile([projectionFields[2]!]).sql
    // Both are `entity_field_option.key` of the option that the Board-local value's `option_id`
    // names; the integration suite proves the resulting keys are equal row for row.
    expect(groupSql).toContain('"opt_g"."id" = "bmfv_g"."option_id"')
    expect(groupSql).toContain('"opt_g"."key" as "__group_key"')
    expect(projectedSql).toContain('"opt_p0"."id" = "bmfv_p0"."option_id"')
    expect(projectedSql).toContain('"opt_p0"."key" as "__projection_0"')
  })
})

describe('BoardQueryCompiler — option-backed filters', () => {
  it('binds select and Board-local status keys through tenant- and field-owned options', () => {
    const select = compileFilter({
      kind: 'condition',
      field_key: 'client_priority',
      field_type: 'select',
      operator: 'in',
      values: ['high', 'low'],
    })
    expect(select.sql).toContain('from "entity_field_value"')
    expect(select.sql).toContain('inner join "entity_field_option"')
    expect(select.sql).toContain('"entity_field_option"."field_definition_id" = $')
    expect(select.sql).toContain('"entity_field_option"."key" in ($')
    expect(select.parameters).toEqual(expect.arrayContaining([TENANT, PRIORITY, 'high', 'low']))

    const status = compileFilter({
      kind: 'condition',
      field_key: 'stage',
      field_type: 'status',
      operator: 'not_in',
      values: ['won'],
    })
    expect(status.sql).toContain('from "board_membership_field_value"')
    expect(status.sql).toContain('"board_membership_field_value"."board_id" = $')
    expect(status.sql).toContain('"board_membership_field_value"."board_membership_id" = "bm"."id"')
    expect(status.sql).toContain('"entity_field_option"."key" not in ($')
    expect(status.parameters).toEqual(expect.arrayContaining([TENANT, BOARD, STAGE, 'won']))
  })

  it('compiles multi-select set operators as correlated mapping semi-joins without row fanout', () => {
    const all = compileFilter({
      kind: 'condition',
      field_key: 'tags',
      field_type: 'multi_select',
      operator: 'contains_all',
      values: ['alpha', 'beta'],
    })
    expect(all.sql).toContain('exists (select 1')
    expect(all.sql).toContain('inner join "entity_field_value_option"')
    expect(all.sql).toContain('"entity_field_option"."field_definition_id" = $')
    expect(all.sql).toContain('group by "entity_field_value"."id"')
    expect(all.sql).toContain('having count(distinct "entity_field_option"."key") = $')
    expect(all.parameters).toEqual(expect.arrayContaining([TENANT, TAGS, 'alpha', 'beta', 2]))

    const none = compileFilter({
      kind: 'condition',
      field_key: 'tags',
      field_type: 'multi_select',
      operator: 'contains_none',
      values: ['alpha'],
    })
    expect(none.sql).toContain('not exists (select 1 as "__exists_probe"')
  })

  it('uses the same option-key predicate for a full-set metric filter', () => {
    const metric = compileMetricFilter({
      kind: 'condition',
      field_key: 'tags',
      field_type: 'multi_select',
      operator: 'contains_any',
      values: ['alpha'],
    })
    expect(metric.sql).toContain('"entity_field_value_option"')
    expect(metric.sql).toContain('"entity_field_option"."field_definition_id" = $')
    expect(metric.sql).toContain('"entity_field_option"."key" in ($')
    expect(metric.parameters).toEqual(expect.arrayContaining([TENANT, TAGS, 'alpha']))
  })
})
