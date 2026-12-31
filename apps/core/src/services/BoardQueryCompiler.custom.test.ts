import { describe, expect, it } from 'vitest'
import type { BoardQuery } from '@sara/contracts'
import { createRecordingKysely } from '../tests/recording-kysely'
import {
  BoardQueryCompileError,
  compileBoardQuery,
  compileBoardQueryMetrics,
  type BoardQueryCustomField,
  type BoardQueryCustomEntity,
  type BoardQueryMetricField,
  type BoardQueryProjectionField,
} from './BoardQueryCompiler'

const tenant = '11111111-1111-4111-8111-111111111111'
const board = '22222222-2222-4222-8222-222222222222'
const customEntity: BoardQueryCustomEntity = {
  id: '33333333-3333-4333-8333-333333333333',
  titleFieldId: '44444444-4444-4444-8444-444444444444',
  titleFieldKey: 'name"; DROP TABLE task; --',
}

function query(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'client', board_id: board },
    filter: null,
    sort: [],
    ...overrides,
  }
}

describe('custom record Board query compiler', () => {
  it('does not select Board membership columns for an unprojected boardless type query', () => {
    const { db } = createRecordingKysely(() => [])
    const compiled = compileBoardQuery(db, { tenantId: tenant,
      query: query({ scope: { entity_type_key: 'client', board_id: null } }), customEntity })
    const { sql, parameters } = compiled.statement.compile()
    expect(sql).toContain('"custom_entity_record"')
    expect(sql).toContain('"object_ref_id"')
    expect(sql).not.toContain('"bm"')
    expect(sql).not.toContain('"board_membership_id"')
    expect(parameters).toContain(tenant)
    expect(parameters).toContain(customEntity.id)
  })

  it('selects a tenant-qualified, type-qualified and included membership row using fixed identifiers', () => {
    const { db } = createRecordingKysely(() => [])
    const compiled = compileBoardQuery(db, { tenantId: tenant, query: query(), customEntity })
    const { sql, parameters } = compiled.statement.compile()
    expect(sql).toContain('"custom_entity_record"')
    expect(sql).toContain('"custom_entity_record"."entity_type_id"')
    expect(sql).toContain('"ref"."entity_type_definition_id"')
    expect(sql).toContain('"custom_entity_record"."archived_at" is null')
    expect(sql).toContain('"bm"."is_active"')
    expect(sql).toContain('"bm"."resolved_effect"')
    expect(sql).toContain('"object_ref_id"')
    expect(sql).toContain('"board_membership_id"')
    expect(sql).not.toContain('DROP TABLE')
    expect(parameters).toContain(tenant)
    expect(parameters).toContain(board)
    expect(parameters).toContain(customEntity.id)
    expect(parameters).toContain('custom_entity_record')
  })

  it('reads the custom title field from the record and other object fields from typed values', () => {
    const { db } = createRecordingKysely(() => [])
    const compiled = compileBoardQuery(db, {
      tenantId: tenant,
      query: query({
        filter: {
          kind: 'condition',
          field_key: customEntity.titleFieldKey,
          field_type: 'text',
          operator: 'contains',
          value: 'hello',
        },
        sort: [{ field_key: 'score', field_type: 'number', direction: 'desc', nulls: 'last' }],
        projection: {
          row_mode: 'projected',
          fields: [
            { scope: 'object', field_id: customEntity.titleFieldId },
            { scope: 'object', field_id: '55555555-5555-4555-8555-555555555555' },
          ],
        },
      }),
      customEntity,
      customFields: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          key: 'score',
          field_type: 'number',
          scope: 'object',
        },
      ],
      projectionFields: [
        {
          id: customEntity.titleFieldId,
          key: customEntity.titleFieldKey,
          name: 'Name',
          field_type: 'text',
          scope: 'object',
          is_system: false,
          native_column: null,
        },
        {
          id: '55555555-5555-4555-8555-555555555555',
          key: 'score',
          name: 'Score',
          field_type: 'number',
          scope: 'object',
          is_system: false,
          native_column: null,
        },
      ],
    })
    const { sql, parameters } = compiled.statement.compile()
    expect(sql).toContain('"custom_entity_record"."title"')
    expect(sql).toContain('"entity_field_value"')
    expect(sql).not.toContain('DROP TABLE')
    expect(parameters).toContain('%hello%')
  })

  it('projects and groups a Board-local field through only the queried record membership', () => {
    const localId = '66666666-6666-4666-8666-666666666666'
    const localField: BoardQueryCustomField & BoardQueryProjectionField & BoardQueryMetricField = {
      id: localId,
      key: 'local_status',
      name: 'Local status',
      field_type: 'status',
      scope: 'board_membership',
      board_id: board,
      is_system: false,
      native_column: null,
      config_json: {},
    }
    const customFields = [localField]
    const request = query({
      projection: {
        row_mode: 'projected',
        fields: [
          { scope: 'object', field_id: customEntity.titleFieldId },
          { scope: 'board_membership', field_id: localId },
        ],
      },
      grouping: {
        field: { scope: 'board_membership', field_id: localId },
        mode: 'single',
        hidden_group_keys: [],
      },
      metrics: [{ key: 'records', operation: 'count_all', field: null, filter: null }],
    })
    const projectionFields: readonly BoardQueryProjectionField[] = [
      {
        id: customEntity.titleFieldId,
        key: customEntity.titleFieldKey,
        name: 'Name',
        field_type: 'text',
        scope: 'object',
        is_system: false,
        native_column: null,
      },
      localField,
    ]
    const { db } = createRecordingKysely(() => [])

    const page = compileBoardQuery(db, {
      tenantId: tenant,
      query: request,
      customEntity,
      customFields,
      projectionFields,
    }).statement.compile()
    expect(page.sql).toContain('"board_membership_field_value"')
    expect(page.sql).toContain('"board_membership_id" = "__page"."__membership_id"')
    expect(page.sql).toContain('"bmfv_p1"."tenant_id"')
    expect(page.sql).toContain('"bmfv_p1"."board_id"')
    expect(page.sql).toContain('"bmfv_p1"."field_definition_id"')
    expect(page.parameters).toContain(tenant)
    expect(page.parameters).toContain(board)
    expect(page.parameters).toContain(customEntity.id)
    expect(page.parameters).toContain(localId)

    const grouped = compileBoardQueryMetrics(db, {
      tenantId: tenant,
      query: request,
      customEntity,
      customFields,
      metricFields: [localField],
    }).groupStatement!.compile()
    expect(grouped.sql).toContain('"board_membership_field_value" as "bmfv_g"')
    expect(grouped.sql).toContain('"bmfv_g"."board_membership_id" = "eligible"."__membership_id"')
    expect(grouped.sql).toContain('"bmfv_g"."tenant_id"')
    expect(grouped.sql).toContain('"bmfv_g"."board_id"')
    expect(grouped.sql).toContain('"bmfv_g"."field_definition_id"')
    expect(grouped.parameters).toContain(tenant)
    expect(grouped.parameters).toContain(board)
    expect(grouped.parameters).toContain(customEntity.id)
    expect(grouped.parameters).toContain(localId)
  })

  it('uses the same qualified eligible set for count metrics', () => {
    const { db } = createRecordingKysely(() => [])
    const compiled = compileBoardQueryMetrics(db, {
      tenantId: tenant,
      query: query({
        metrics: [{ key: 'total', operation: 'count_all', field: null, filter: null }],
      }),
      customEntity,
      metricFields: [],
    })
    const { sql, parameters } = compiled.globalStatement.compile()
    expect(sql).toContain('"custom_entity_record"."entity_type_id"')
    expect(parameters).toContain(customEntity.id)
  })

  it('rejects custom types without server-resolved metadata', () => {
    const { db } = createRecordingKysely(() => [])
    expect(() => compileBoardQuery(db, { tenantId: tenant, query: query() })).toThrowError(
      BoardQueryCompileError
    )
  })

  it('compiles a boardless custom type query from server-resolved metadata (objects S1)', () => {
    const { db } = createRecordingKysely(() => [])
    expect(() =>
      compileBoardQuery(db, {
        tenantId: tenant,
        query: query({ scope: { entity_type_key: 'client', board_id: null } }),
        customEntity,
      })
    ).not.toThrow()
  })
})
