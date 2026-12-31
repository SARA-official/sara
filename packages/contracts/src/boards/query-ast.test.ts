import { describe, expect, it } from 'vitest'
import { BOARD_ENTITY_FIELD_TYPES_V1 } from './entity-schema'
import {
  BOARD_QUERY_CHECKBOX_OPERATORS_V1,
  BOARD_QUERY_DATE_OPERATORS_V1,
  BOARD_QUERY_FIELD_TYPES_V1,
  BOARD_QUERY_FILTER_GROUP_OPERATORS_V1,
  BOARD_QUERY_MAX_FILTER_CONDITIONS_V1,
  BOARD_QUERY_MAX_FILTER_DEPTH_V1,
  BOARD_QUERY_MULTI_SELECT_OPERATORS_V1,
  BOARD_QUERY_NUMBER_OPERATORS_V1,
  BOARD_QUERY_OPERATOR_REGISTRY_V1,
  BOARD_QUERY_RELATION_OPERATORS_V1,
  BOARD_QUERY_SINGLE_OPTION_OPERATORS_V1,
  BOARD_QUERY_SORT_DIRECTIONS_V1,
  BOARD_QUERY_SORT_FIELD_TYPES_V1,
  BOARD_QUERY_SORT_NULLS_V1,
  BOARD_QUERY_TEXT_OPERATORS_V1,
  BoardQueryFilterConditionSchema,
  BoardQueryFilterSchema,
  BoardQueryRuntimeFieldRefSchema,
  BoardQueryScopeSchema,
  BoardQuerySchema,
  BoardQuerySortSchema,
} from './query-ast'

const boardId = '00000000-0000-4000-8000-000000000001'

function expectValid(schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) {
  const result = schema.safeParse(value)
  if (!result.success) {
    throw new Error(`expected valid, got errors: ${JSON.stringify((result as any).error?.issues)}`)
  }
}

function expectInvalid(
  schema: { safeParse: (v: unknown) => { success: boolean } },
  value: unknown
) {
  expect(schema.safeParse(value).success).toBe(false)
}

describe('field-kind vocabulary', () => {
  it('is a subset of BOARD_ENTITY_FIELD_TYPES_V1 — no parallel vocabulary', () => {
    for (const fieldType of BOARD_QUERY_FIELD_TYPES_V1) {
      expect(BOARD_ENTITY_FIELD_TYPES_V1 as readonly string[]).toContain(fieldType)
    }
  })

  it('covers scalar, option-backed, and relation filter field kinds', () => {
    expect([...BOARD_QUERY_FIELD_TYPES_V1].sort()).toEqual(
      [
        'checkbox',
        'date',
        'datetime',
        'email',
        'multi_select',
        'number',
        'relation',
        'select',
        'status',
        'text',
        'url',
      ].sort()
    )
  })

  it('keeps option-backed kinds out of the scalar sort vocabulary', () => {
    expect(BOARD_QUERY_SORT_FIELD_TYPES_V1).toEqual([
      'text',
      'url',
      'email',
      'number',
      'date',
      'datetime',
      'checkbox',
    ])
  })

  it('gives every field kind an operator-registry entry with no duplicate operators', () => {
    for (const fieldType of BOARD_QUERY_FIELD_TYPES_V1) {
      const operators = BOARD_QUERY_OPERATOR_REGISTRY_V1[fieldType]
      expect(operators.length).toBeGreaterThan(0)
      expect(new Set(operators).size).toBe(operators.length)
    }
  })

  it('shares one operator list across text/url/email, and another across date/datetime', () => {
    expect(BOARD_QUERY_OPERATOR_REGISTRY_V1.url).toBe(BOARD_QUERY_OPERATOR_REGISTRY_V1.text)
    expect(BOARD_QUERY_OPERATOR_REGISTRY_V1.email).toBe(BOARD_QUERY_OPERATOR_REGISTRY_V1.text)
    expect(BOARD_QUERY_OPERATOR_REGISTRY_V1.datetime).toBe(BOARD_QUERY_OPERATOR_REGISTRY_V1.date)
  })
})

describe('BoardQueryScopeSchema', () => {
  it('accepts an entity type with no board', () => {
    expectValid(BoardQueryScopeSchema, { entity_type_key: 'task', board_id: null })
  })

  it('accepts an entity type scoped to a board', () => {
    expectValid(BoardQueryScopeSchema, { entity_type_key: 'task', board_id: boardId })
  })

  it('rejects a runtime UUID as the stable key', () => {
    expectInvalid(BoardQueryScopeSchema, { entity_type_key: boardId, board_id: null })
  })

  it('rejects a malformed board_id', () => {
    expectInvalid(BoardQueryScopeSchema, { entity_type_key: 'task', board_id: 'not-a-uuid' })
  })

  it('rejects an unknown field — no tenant_id smuggled in, and no other extra key', () => {
    expectInvalid(BoardQueryScopeSchema, {
      entity_type_key: 'task',
      board_id: null,
      tenant_id: '00000000-0000-4000-8000-000000000099',
    })
  })
})

describe('text-like operators (text, url, email)', () => {
  it.each(['text', 'url', 'email'] as const)(
    '%s: matches the shared registry list',
    (fieldType) => {
      expect([...BOARD_QUERY_OPERATOR_REGISTRY_V1[fieldType]]).toEqual([
        ...BOARD_QUERY_TEXT_OPERATORS_V1,
      ])
    }
  )

  it.each(['text', 'url', 'email'] as const)(
    '%s: eq/neq accept a value, including empty string',
    (fieldType) => {
      expectValid(BoardQueryFilterConditionSchema, {
        kind: 'condition',
        field_key: 'title',
        field_type: fieldType,
        operator: 'eq',
        value: '',
      })
      expectValid(BoardQueryFilterConditionSchema, {
        kind: 'condition',
        field_key: 'title',
        field_type: fieldType,
        operator: 'neq',
        value: 'Acme Inc',
      })
    }
  )

  it.each(['contains', 'not_contains', 'starts_with', 'ends_with'] as const)(
    '%s: rejects an empty pattern',
    (operator) => {
      expectInvalid(BoardQueryFilterConditionSchema, {
        kind: 'condition',
        field_key: 'title',
        field_type: 'text',
        operator,
        value: '',
      })
    }
  )

  it.each(['contains', 'not_contains', 'starts_with', 'ends_with'] as const)(
    '%s: accepts a non-empty pattern',
    (operator) => {
      expectValid(BoardQueryFilterConditionSchema, {
        kind: 'condition',
        field_key: 'title',
        field_type: 'text',
        operator,
        value: 'acme',
      })
    }
  )

  it('in/not_in accept a non-empty array and reject an empty one', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'status',
      field_type: 'text',
      operator: 'in',
      values: ['open', 'closed'],
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'status',
      field_type: 'text',
      operator: 'in',
      values: [],
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'status',
      field_type: 'text',
      operator: 'not_in',
      values: [],
    })
  })

  it('is_empty/is_not_empty carry no value, and reject one if present', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'title',
      field_type: 'text',
      operator: 'is_empty',
    })
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'title',
      field_type: 'text',
      operator: 'is_not_empty',
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'title',
      field_type: 'text',
      operator: 'is_empty',
      value: 'x',
    })
  })

  it('rejects an operator from another field kind', () => {
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'title',
      field_type: 'text',
      operator: 'gt',
      value: 'x',
    })
  })

  it('rejects a value over the length ceiling', () => {
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'title',
      field_type: 'text',
      operator: 'eq',
      value: 'a'.repeat(4001),
    })
  })
})

describe('number operators', () => {
  it('matches the registry list', () => {
    expect([...BOARD_QUERY_OPERATOR_REGISTRY_V1.number]).toEqual([
      ...BOARD_QUERY_NUMBER_OPERATORS_V1,
    ])
  })

  it.each(['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] as const)(
    '%s: accepts a finite number',
    (operator) => {
      expectValid(BoardQueryFilterConditionSchema, {
        kind: 'condition',
        field_key: 'priority',
        field_type: 'number',
        operator,
        value: 3,
      })
    }
  )

  it.each(['eq', 'gt', 'lte'] as const)('%s: rejects NaN/Infinity', (operator) => {
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'priority',
      field_type: 'number',
      operator,
      value: Number.POSITIVE_INFINITY,
    })
  })

  it('between accepts min <= max and rejects min > max', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'priority',
      field_type: 'number',
      operator: 'between',
      min: 1,
      max: 5,
    })
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'priority',
      field_type: 'number',
      operator: 'between',
      min: 5,
      max: 5,
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'priority',
      field_type: 'number',
      operator: 'between',
      min: 5,
      max: 1,
    })
  })

  it('in/not_in accept a non-empty array of finite numbers, capped at 500', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'priority',
      field_type: 'number',
      operator: 'in',
      values: [1, 2, 3],
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'priority',
      field_type: 'number',
      operator: 'in',
      values: Array.from({ length: 501 }, (_, i) => i),
    })
  })

  it('is_empty/is_not_empty carry no value', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'priority',
      field_type: 'number',
      operator: 'is_empty',
    })
  })
})

describe.each(['date', 'datetime'] as const)('%s operators', (fieldType) => {
  const value = fieldType === 'date' ? '2026-09-19' : '2026-09-19T12:00:00Z'
  const earlier = fieldType === 'date' ? '2026-01-01' : '2026-01-01T00:00:00Z'

  it('matches the shared date/datetime registry list', () => {
    expect([...BOARD_QUERY_OPERATOR_REGISTRY_V1[fieldType]]).toEqual([
      ...BOARD_QUERY_DATE_OPERATORS_V1,
    ])
  })

  it.each(['eq', 'neq', 'before', 'after', 'on_or_before', 'on_or_after'] as const)(
    '%s: accepts a well-formed value',
    (operator) => {
      expectValid(BoardQueryFilterConditionSchema, {
        kind: 'condition',
        field_key: 'due_date',
        field_type: fieldType,
        operator,
        value,
      })
    }
  )

  it("rejects a value in the other date kind's shape", () => {
    const wrongShapeValue = fieldType === 'date' ? '2026-09-19T12:00:00Z' : '2026-09-19'
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'due_date',
      field_type: fieldType,
      operator: 'eq',
      value: wrongShapeValue,
    })
  })

  it('between accepts min <= max and rejects min > max', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'due_date',
      field_type: fieldType,
      operator: 'between',
      min: earlier,
      max: value,
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'due_date',
      field_type: fieldType,
      operator: 'between',
      min: value,
      max: earlier,
    })
  })

  it('has no in/not_in operator', () => {
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'due_date',
      field_type: fieldType,
      operator: 'in',
      values: [value],
    })
  })

  it('is_empty/is_not_empty carry no value', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'due_date',
      field_type: fieldType,
      operator: 'is_empty',
    })
  })
})

describe('checkbox operators', () => {
  it('matches the registry list', () => {
    expect([...BOARD_QUERY_OPERATOR_REGISTRY_V1.checkbox]).toEqual([
      ...BOARD_QUERY_CHECKBOX_OPERATORS_V1,
    ])
  })

  it('eq accepts true/false and rejects a non-boolean', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'pinned',
      field_type: 'checkbox',
      operator: 'eq',
      value: true,
    })
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'pinned',
      field_type: 'checkbox',
      operator: 'eq',
      value: false,
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'pinned',
      field_type: 'checkbox',
      operator: 'eq',
      value: 'true',
    })
  })

  it('has no between/contains/gt operator', () => {
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'pinned',
      field_type: 'checkbox',
      operator: 'contains',
      value: 'x',
    })
  })

  it('is_empty/is_not_empty carry no value', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'pinned',
      field_type: 'checkbox',
      operator: 'is_not_empty',
    })
  })
})

describe.each(['select', 'status'] as const)('%s option operators', (fieldType) => {
  it('matches the stable-key operator registry', () => {
    expect(BOARD_QUERY_OPERATOR_REGISTRY_V1[fieldType]).toEqual(
      BOARD_QUERY_SINGLE_OPTION_OPERATORS_V1
    )
  })

  it.each(['in', 'not_in'] as const)('%s accepts stable keys and Task option identities', (operator) => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'stage',
      field_type: fieldType,
      operator,
      values: ['lead', 'won'],
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'stage',
      field_type: fieldType,
      operator,
      values: [],
    })
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'status_id',
      field_type: fieldType,
      operator,
      values: [boardId],
    })
  })

  it('accepts is_empty without a value and rejects scalar operators', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'stage',
      field_type: fieldType,
      operator: 'is_empty',
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'stage',
      field_type: fieldType,
      operator: 'eq',
      value: 'lead',
    })
  })
})

describe('multi_select option operators', () => {
  it('matches the stable-key set operator registry', () => {
    expect(BOARD_QUERY_OPERATOR_REGISTRY_V1.multi_select).toEqual(
      BOARD_QUERY_MULTI_SELECT_OPERATORS_V1
    )
  })

  it.each(['contains_any', 'contains_all', 'contains_none'] as const)(
    '%s accepts bounded stable option keys',
    (operator) => {
      expectValid(BoardQueryFilterConditionSchema, {
        kind: 'condition',
        field_key: 'tags',
        field_type: 'multi_select',
        operator,
        values: ['alpha', 'beta'],
      })
      expectInvalid(BoardQueryFilterConditionSchema, {
        kind: 'condition',
        field_key: 'tags',
        field_type: 'multi_select',
        operator,
        values: [],
      })
    }
  )

  it('accepts is_empty and rejects single-option operators', () => {
    expectValid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'tags',
      field_type: 'multi_select',
      operator: 'is_empty',
    })
    expectInvalid(BoardQueryFilterConditionSchema, {
      kind: 'condition',
      field_key: 'tags',
      field_type: 'multi_select',
      operator: 'in',
      values: ['alpha'],
    })
  })
})

describe('relation operators', () => {
  const relationCondition = (operator: string, value?: unknown) => ({
    kind: 'condition',
    field_key: 'assignee',
    field_type: 'relation',
    operator,
    ...(value === undefined ? {} : { value }),
  })

  it('registers the filter-only relation operators', () => {
    expect([...BOARD_QUERY_RELATION_OPERATORS_V1]).toEqual([
      'contains',
      'does_not_contain',
      'is_empty',
    ])
    expect(BOARD_QUERY_OPERATOR_REGISTRY_V1.relation).toBe(BOARD_QUERY_RELATION_OPERATORS_V1)
  })

  it('accepts contains and does_not_contain with a typed target identity', () => {
    const target = {
      entity_type_key: 'contact',
      object_id: '00000000-0000-4000-8000-000000000002',
    }

    expectValid(BoardQueryFilterConditionSchema, relationCondition('contains', target))
    expectValid(BoardQueryFilterConditionSchema, relationCondition('does_not_contain', target))
  })

  it('accepts is_empty without an operand', () => {
    expectValid(BoardQueryFilterConditionSchema, relationCondition('is_empty'))
  })

  it('rejects malformed, extra, or client-authoritative target identity fields', () => {
    expectInvalid(
      BoardQueryFilterConditionSchema,
      relationCondition('contains', {
        entity_type_key: boardId,
        object_id: '00000000-0000-4000-8000-000000000002',
      })
    )
    expectInvalid(
      BoardQueryFilterConditionSchema,
      relationCondition('does_not_contain', {
        entity_type_key: 'contact',
        object_id: 'not-a-uuid',
      })
    )
    expectInvalid(
      BoardQueryFilterConditionSchema,
      relationCondition('contains', {
        entity_type_key: 'contact',
        object_id: '00000000-0000-4000-8000-000000000002',
        tenant_id: '00000000-0000-4000-8000-000000000099',
      })
    )
  })

  it('rejects a missing target, an operand for is_empty, and unrelated operators', () => {
    expectInvalid(BoardQueryFilterConditionSchema, relationCondition('contains'))
    expectInvalid(
      BoardQueryFilterConditionSchema,
      relationCondition('is_empty', { entity_type_key: 'contact', object_id: boardId })
    )
    expectInvalid(
      BoardQueryFilterConditionSchema,
      relationCondition('not_contains', { entity_type_key: 'contact', object_id: boardId })
    )
  })
})

describe('the filter tree (condition / group / not)', () => {
  const isPinned = {
    kind: 'condition' as const,
    field_key: 'pinned',
    field_type: 'checkbox' as const,
    operator: 'eq' as const,
    value: true,
  }
  const titleContainsAcme = {
    kind: 'condition' as const,
    field_key: 'title',
    field_type: 'text' as const,
    operator: 'contains' as const,
    value: 'acme',
  }

  it('accepts a bare condition', () => {
    expectValid(BoardQueryFilterSchema, isPinned)
  })

  it('accepts an and/or group of two or more filters', () => {
    expectValid(BoardQueryFilterSchema, {
      kind: 'group',
      operator: 'and',
      filters: [isPinned, titleContainsAcme],
    })
    expectValid(BoardQueryFilterSchema, {
      kind: 'group',
      operator: 'or',
      filters: [isPinned, titleContainsAcme],
    })
  })

  it('rejects a group with zero filters', () => {
    expectInvalid(BoardQueryFilterSchema, { kind: 'group', operator: 'and', filters: [] })
  })

  it('accepts a not-negation, including a negated group', () => {
    expectValid(BoardQueryFilterSchema, { kind: 'not', filter: isPinned })
    expectValid(BoardQueryFilterSchema, {
      kind: 'not',
      filter: { kind: 'group', operator: 'or', filters: [isPinned, titleContainsAcme] },
    })
  })

  it('accepts nested groups several levels deep', () => {
    expectValid(BoardQueryFilterSchema, {
      kind: 'group',
      operator: 'and',
      filters: [
        isPinned,
        {
          kind: 'not',
          filter: {
            kind: 'group',
            operator: 'or',
            filters: [titleContainsAcme, isPinned],
          },
        },
      ],
    })
  })

  it('rejects an unknown group operator', () => {
    expectInvalid(BoardQueryFilterSchema, { kind: 'group', operator: 'xor', filters: [isPinned] })
  })

  it('rejects an unknown kind', () => {
    expectInvalid(BoardQueryFilterSchema, { kind: 'nand', filters: [isPinned] })
  })

  it('confirms the two exported group operators', () => {
    expect([...BOARD_QUERY_FILTER_GROUP_OPERATORS_V1]).toEqual(['and', 'or'])
  })

  it('rejects a group carrying a stray extra key', () => {
    expectInvalid(BoardQueryFilterSchema, {
      kind: 'group',
      operator: 'and',
      filters: [isPinned],
      extra: true,
    })
  })

  it('rejects a not-negation carrying a stray extra key', () => {
    expectInvalid(BoardQueryFilterSchema, { kind: 'not', filter: isPinned, extra: true })
  })
  describe('plan boards rev0001 limits (100 filter rules, 8 nesting levels)', () => {
    const leaves = (count: number) =>
      Array.from({ length: count }, (_unused, index) => ({
        ...titleContainsAcme,
        value: `v${index}`,
      }))

    it('names the plan limits as contract constants', () => {
      expect(BOARD_QUERY_MAX_FILTER_CONDITIONS_V1).toBe(100)
      expect(BOARD_QUERY_MAX_FILTER_DEPTH_V1).toBe(8)
    })

    it('accepts one group holding every rule the compiler allows', () => {
      expectValid(BoardQueryFilterSchema, {
        kind: 'group',
        operator: 'and',
        filters: leaves(BOARD_QUERY_MAX_FILTER_CONDITIONS_V1),
      })
    })

    it('rejects a group with more children than the whole request may have rules', () => {
      expectInvalid(BoardQueryFilterSchema, {
        kind: 'group',
        operator: 'and',
        filters: leaves(BOARD_QUERY_MAX_FILTER_CONDITIONS_V1 + 1),
      })
    })

    it('leaves depth to the compiler: a tree one level past the limit still parses', () => {
      let node: unknown = titleContainsAcme
      for (let level = 1; level < BOARD_QUERY_MAX_FILTER_DEPTH_V1 + 1; level += 1) {
        node = { kind: 'group', operator: 'and', filters: [node] }
      }
      expectValid(BoardQueryFilterSchema, node)
    })
  })
})

describe('BoardQuerySortSchema', () => {
  it('accepts a full sort key', () => {
    expectValid(BoardQuerySortSchema, {
      field_key: 'due_date',
      field_type: 'datetime',
      direction: 'asc',
      nulls: 'last',
    })
  })

  it('requires an explicit nulls value or null — no implicit default field', () => {
    expectValid(BoardQuerySortSchema, {
      field_key: 'due_date',
      field_type: 'datetime',
      direction: 'desc',
      nulls: null,
    })
    expectInvalid(BoardQuerySortSchema, {
      field_key: 'due_date',
      field_type: 'datetime',
      direction: 'desc',
    })
  })

  it('rejects an unsupported field_type (e.g. a relation)', () => {
    expectInvalid(BoardQuerySortSchema, {
      field_key: 'assignee',
      field_type: 'relation',
      direction: 'asc',
      nulls: null,
    })
  })

  it.each(['select', 'status', 'multi_select'] as const)(
    'keeps %s sorting unavailable until its cursor contract exists',
    (fieldType) => {
      expectInvalid(BoardQuerySortSchema, {
        field_key: 'stage',
        field_type: fieldType,
        direction: 'asc',
        nulls: 'last',
      })
    }
  )

  it('rejects an unknown direction', () => {
    expectInvalid(BoardQuerySortSchema, {
      field_key: 'due_date',
      field_type: 'datetime',
      direction: 'ascending',
      nulls: null,
    })
  })

  it('confirms the exported direction and nulls vocabularies', () => {
    expect([...BOARD_QUERY_SORT_DIRECTIONS_V1]).toEqual(['asc', 'desc'])
    expect([...BOARD_QUERY_SORT_NULLS_V1]).toEqual(['first', 'last'])
  })
})

describe('BoardQuerySchema (the full query)', () => {
  it('accepts a query with a null filter and empty sort', () => {
    expectValid(BoardQuerySchema, {
      scope: { entity_type_key: 'task', board_id: null },
      filter: null,
      sort: [],
    })
  })

  it('accepts a query with a filter tree and sort keys', () => {
    expectValid(BoardQuerySchema, {
      scope: { entity_type_key: 'task', board_id: boardId },
      filter: {
        kind: 'group',
        operator: 'and',
        filters: [
          {
            kind: 'condition',
            field_key: 'status',
            field_type: 'text',
            operator: 'eq',
            value: 'open',
          },
          {
            kind: 'condition',
            field_key: 'due_date',
            field_type: 'datetime',
            operator: 'before',
            value: '2026-12-31T00:00:00Z',
          },
        ],
      },
      sort: [{ field_key: 'due_date', field_type: 'datetime', direction: 'asc', nulls: 'last' }],
    })
  })

  it('rejects a query missing scope', () => {
    expectInvalid(BoardQuerySchema, { filter: null, sort: [] })
  })

  it('rejects a sixth runtime sort instead of relying on the compiler to refuse it later', () => {
    expectInvalid(BoardQuerySchema, {
      scope: { entity_type_key: 'task', board_id: null },
      filter: null,
      sort: Array.from({ length: 6 }, (_, i) => ({
        field_key: `field_${i}`,
        field_type: 'text' as const,
        direction: 'asc' as const,
        nulls: null,
      })),
    })
  })

  it('accepts an opt-in projected mode with canonical scope and field ids', () => {
    expectValid(BoardQuerySchema, {
      scope: { entity_type_key: 'task', board_id: boardId },
      filter: null,
      sort: [],
      projection: {
        row_mode: 'projected',
        fields: [
          { scope: 'object', field_id: '10000000-0000-4000-8000-000000000001' },
          {
            scope: 'board_membership',
            field_id: '10000000-0000-4000-8000-000000000002',
          },
        ],
      },
    })
  })

  it('accepts an optional boolean include_membership flag and nothing else under that name', () => {
    const projected = (projection: Record<string, unknown>) => ({
      scope: { entity_type_key: 'task', board_id: boardId },
      filter: null,
      sort: [],
      projection: {
        row_mode: 'projected',
        fields: [{ scope: 'object', field_id: '10000000-0000-4000-8000-000000000001' }],
        ...projection,
      },
    })
    expectValid(BoardQuerySchema, projected({}))
    expectValid(BoardQuerySchema, projected({ include_membership: true }))
    expectValid(BoardQuerySchema, projected({ include_membership: false }))
    expectInvalid(BoardQuerySchema, projected({ include_membership: 'yes' }))
    expectInvalid(BoardQuerySchema, projected({ include_membership: 1 }))
    // Still a strict object: no neighbouring key rides in with the flag.
    expectInvalid(BoardQuerySchema, projected({ include_membership: true, view_id: boardId }))
  })

  it('accepts only a runtime field reference for opt-in relation grouping', () => {
    const projected = (relation_grouping: unknown) => ({
      scope: { entity_type_key: 'task', board_id: boardId },
      filter: null,
      sort: [],
      projection: {
        row_mode: 'projected',
        fields: [{ scope: 'object', field_id: '10000000-0000-4000-8000-000000000001' }],
        relation_grouping,
      },
    })
    expectValid(BoardQuerySchema, projected({
      scope: 'object',
      field_id: '10000000-0000-4000-8000-000000000002',
    }))
    expectInvalid(BoardQuerySchema, projected({
      scope: 'object',
      field_id: '10000000-0000-4000-8000-000000000002',
      field_type: 'relation',
    }))
  })

  it('rejects portable field keys and duplicate runtime field references in a projection', () => {
    expectInvalid(BoardQueryRuntimeFieldRefSchema, {
      scope: 'object',
      field_key: 'title',
      field_type: 'text',
    })
    expectInvalid(BoardQuerySchema, {
      scope: { entity_type_key: 'task', board_id: boardId },
      filter: null,
      sort: [],
      projection: {
        row_mode: 'projected',
        fields: [
          { scope: 'object', field_id: '10000000-0000-4000-8000-000000000001' },
          { scope: 'object', field_id: '10000000-0000-4000-8000-000000000001' },
        ],
      },
    })
  })

  it('rejects an unknown top-level key — no ad hoc pagination field smuggled in yet', () => {
    expectInvalid(BoardQuerySchema, {
      scope: { entity_type_key: 'task', board_id: null },
      filter: null,
      sort: [],
      limit: 50,
    })
  })
})
