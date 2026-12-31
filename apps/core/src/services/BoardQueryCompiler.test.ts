import { describe, expect, it } from 'vitest'
import type { BoardQuery, BoardQueryFilter, BoardQuerySort } from '@sara/contracts'
import {
  BOARD_QUERY_FIELD_TYPES_V1,
  BoardQueryProjectedRowSchema,
  BoardQuerySchema,
} from '@sara/contracts'

import { createRecordingKysely } from '../tests/recording-kysely'
import { executeBoardQueryCellTokens } from './BoardQueryCellTokens'
import {
  BOARD_QUERY_ALLOWED_IDENTIFIERS_V1,
  BOARD_QUERY_PAGE_SIZE_DEFAULT_V1,
  BOARD_QUERY_PAGE_SIZE_MAX_V1,
  BOARD_QUERY_PAGINATION_CONTRACT,
  BOARD_QUERY_PROJECTION_FIELD_TYPES_V1,
  BoardQueryCompileError,
  boardQueryFingerprint,
  boardQueryTaskAdapter,
  compileBoardQuery,
  compileBoardQueryMetrics,
  escapeBoardQueryLikeLiteral,
  executeBoardQuery,
  type BoardQueryCustomField,
  type BoardQueryProjectionField,
} from './BoardQueryCompiler'

const TENANT = '10000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '10000000-0000-4000-8000-000000000099'
const BOARD = '20000000-0000-4000-8000-000000000001'
const OTHER_BOARD = '20000000-0000-4000-8000-000000000002'
const CUSTOM_TEXT_FIELD_ID = '30000000-0000-4000-8000-0000000000aa'
const CUSTOM_NUMBER_FIELD_ID = '30000000-0000-4000-8000-0000000000bb'

const customFields: readonly BoardQueryCustomField[] = [
  { id: CUSTOM_TEXT_FIELD_ID, key: 'client_code', field_type: 'text', scope: 'object' },
  { id: CUSTOM_NUMBER_FIELD_ID, key: 'story_points', field_type: 'number', scope: 'object' },
  {
    id: '30000000-0000-4000-8000-0000000000cc',
    key: 'board_local_note',
    field_type: 'text',
    scope: 'board_membership',
    board_id: BOARD,
  },
]

const projectionFields: readonly BoardQueryProjectionField[] = [
  {
    id: '30000000-0000-4000-8000-000000000001',
    key: 'title',
    name: 'Title',
    field_type: 'text',
    scope: 'object',
    is_system: true,
    native_column: 'title',
  },
  {
    id: CUSTOM_TEXT_FIELD_ID,
    key: 'client_code',
    name: 'Client code',
    field_type: 'text',
    scope: 'object',
    is_system: false,
    native_column: null,
  },
  {
    id: '30000000-0000-4000-8000-000000000003',
    key: 'local_note',
    name: 'Local note',
    field_type: 'text',
    scope: 'board_membership',
    is_system: false,
    native_column: null,
  },
]

function query(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: null },
    filter: null,
    sort: [],
    ...overrides,
  }
}

function compile(input: {
  query: BoardQuery
  tenantId?: string
  limit?: number
  pageState?: import('./BoardQueryCompiler').BoardQueryValidatedPageState | null
  projectionFields?: readonly BoardQueryProjectionField[]
}) {
  const { db } = createRecordingKysely(() => [])
  const compiled = compileBoardQuery(db, {
    tenantId: input.tenantId ?? TENANT,
    query: input.query,
    customFields,
    projectionFields: input.projectionFields,
    page: { limit: input.limit, page_state: input.pageState ?? null },
  })
  return { compiled, ...compiled.statement.compile() }
}

describe('BoardQueryCompiler — base statement shape', () => {
  it('selects from the adapter registry backing table, never from the request', () => {
    const { sql } = compile({ query: query() })
    expect(boardQueryTaskAdapter().backing_table).toBe('task')
    expect(sql).toContain('from "task"')
  })

  it('applies the server-derived tenant as the first predicate, the EntityValueService idiom', () => {
    const { sql, parameters } = compile({ query: query() })
    const whereClause = sql.slice(sql.indexOf('where '))
    expect(whereClause).toContain('"task"."tenant_id" =')
    expect(sql).toContain('"ref"."tenant_id" =')
    expect(parameters).toContain(TENANT)
  })

  it('excludes soft-deleted rows', () => {
    const { sql } = compile({ query: query() })
    expect(sql).toContain('"task"."deleted_at" is null')
  })

  it('projects every native field of the task adapter under its contract key', () => {
    const { sql } = compile({ query: query() })
    for (const field of boardQueryTaskAdapter().native_fields) {
      expect(sql).toContain(`"task"."${field.native_column}" as "${field.key}"`)
    }
  })

  it('refuses an entity type this phase does not compile, rather than compiling an empty result', () => {
    expect(() =>
      compile({ query: query({ scope: { entity_type_key: 'company', board_id: null } }) })
    ).toThrowError(
      expect.objectContaining({ code: 'entity_type_not_supported' }) as unknown as Error
    )
  })

  it('joins object_ref for the canonical object-reference tie-breaker', () => {
    const { compiled, sql } = compile({ query: query() })
    expect(compiled.joinsObjectRef).toBe(true)
    expect(compiled.joinsBoardMembership).toBe(false)
    expect(sql).toContain('inner join "object_ref" as "ref"')
    expect(sql).not.toContain('board_membership')
  })
})

describe('BoardQueryCompiler — canonical read projection', () => {
  const projectedQuery = (): BoardQuery =>
    query({
      scope: { entity_type_key: 'task', board_id: BOARD },
      projection: {
        row_mode: 'projected',
        fields: projectionFields.map((field) => ({ scope: field.scope, field_id: field.id })),
      },
    })

  it('selects requested native, object-value, and membership-value fields by resolved metadata', () => {
    const { sql, parameters } = compile({ query: projectedQuery(), projectionFields })
    expect(sql).toContain('"task"."title" as "__projection_0"')
    expect(sql).toContain(
      '(select "efv_p1"."value_text" as "__projection_1" from "entity_field_value" as "efv_p1" where'
    )
    expect(sql).toContain(
      '(select "bmfv_p2"."value_text" as "__projection_2" from "board_membership_field_value" as "bmfv_p2" where'
    )
    // The value reads use the late-materialized page's own membership id: the `bm` row that made
    // the row visible, carried out of the limited page subquery under its output alias.
    expect(sql).toContain('"bmfv_p2"."board_membership_id" = "__page"."__membership_id"')
    expect(sql).toContain('"bm"."id" as "__membership_id"')
    expect(parameters).toEqual(
      expect.arrayContaining([TENANT, BOARD, CUSTOM_TEXT_FIELD_ID, projectionFields[2]!.id])
    )
    expect(sql).not.toContain('client_code')
    expect(sql).not.toContain('local_note')
  })

  it('projects User identity through the typed value column without adding it to query operators', () => {
    const userField: BoardQueryProjectionField = {
      id: '30000000-0000-4000-8000-000000000004',
      key: 'reviewer',
      name: 'Reviewer',
      field_type: 'user',
      scope: 'object',
      is_system: false,
      native_column: null,
    }
    const userQuery = query({
      scope: { entity_type_key: 'task', board_id: BOARD },
      projection: {
        row_mode: 'projected',
        include_membership: true,
        fields: [{ scope: 'object', field_id: userField.id }],
      },
    })
    const { sql } = compile({ query: userQuery, projectionFields: [userField] })

    expect(BOARD_QUERY_PROJECTION_FIELD_TYPES_V1).toContain('user')
    expect(sql).toContain(
      '(select "efv_p0"."value_text" as "__projection_0" from "entity_field_value" as "efv_p0" where'
    )
    expect(BOARD_QUERY_FIELD_TYPES_V1).not.toContain('user')
    expect(
      BoardQuerySchema.safeParse({
        ...userQuery,
        sort: [{ field_key: 'reviewer', field_type: 'user', direction: 'asc', nulls: null }],
      }).success
    ).toBe(false)
    expect(
      BoardQuerySchema.safeParse({
        ...userQuery,
        filter: {
          kind: 'condition',
          field_key: 'reviewer',
          field_type: 'user',
          operator: 'eq',
          value: 'some-user-id',
        },
      }).success
    ).toBe(false)
  })

  it('decodes a saved User UUID and preserves its canonical membership CAS token', async () => {
    const userField: BoardQueryProjectionField = {
      id: '30000000-0000-4000-8000-0000000000dd',
      key: 'assignee',
      name: 'Assignee',
      field_type: 'user',
      scope: 'board_membership',
      is_system: false,
      native_column: null,
    }
    const userId = '70000000-0000-4000-8000-000000000001'
    const valueId = '50000000-0000-4000-8000-000000000001'
    const objectRefId = '40000000-0000-4000-8000-000000000001'
    const recordId = '40000000-0000-4000-8000-000000000002'
    const membershipId = '60000000-0000-4000-8000-000000000001'
    const projectedUserQuery = query({
      scope: { entity_type_key: 'task', board_id: BOARD },
      projection: {
        row_mode: 'projected',
        include_membership: true,
        fields: [{ scope: userField.scope, field_id: userField.id }],
      },
    })
    const { db, queries } = createRecordingKysely((index) => {
      if (index === 0) {
        return [
          {
            id: recordId,
            __tiebreak_object_ref_id: objectRefId,
            __membership_id: membershipId,
            __projection_0: userId,
          },
        ]
      }
      if (index === 2) {
        return [
          {
            board_membership_id: membershipId,
            field_definition_id: userField.id,
            value_id: valueId,
            value_revision: '7',
          },
        ]
      }
      return []
    })

    const page = await executeBoardQuery(db, {
      tenantId: TENANT,
      query: projectedUserQuery,
      projectionFields: [userField],
    })
    expect(page.rows).toEqual([
      {
        object_ref_id: objectRefId,
        record_id: recordId,
        cells: { [userField.id]: { text: userId } },
      },
    ])
    expect(page.row_membership_ids).toEqual([membershipId])

    const tokenRead = await executeBoardQueryCellTokens(
      db,
      {
        tenantId: TENANT,
        boardId: BOARD,
        fields: [userField],
        rows: [{ object_ref_id: objectRefId, board_membership_id: membershipId }],
      },
      { fence: null }
    )
    expect(tokenRead.state).toBe('read')
    if (tokenRead.state !== 'read') return
    const cellTokens = tokenRead.tokens.get(objectRefId)
    expect(cellTokens).toEqual({
      [userField.id]: { value_id: valueId, value_revision: '7' },
    })
    expect(queries[2]?.sql).toContain('from "board_membership_field_value" as "bmfv"')
    expect(queries[2]?.parameters).toEqual([TENANT, BOARD, membershipId, userField.id])
    expect(
      BoardQueryProjectedRowSchema.safeParse({
        ...page.rows[0],
        board_membership_id: membershipId,
        cell_tokens: cellTokens,
      }).success
    ).toBe(true)

    const { db: emptyDb } = createRecordingKysely((index) =>
      index === 0
        ? [
            {
              id: recordId,
              __tiebreak_object_ref_id: objectRefId,
              __membership_id: membershipId,
              __projection_0: null,
            },
          ]
        : []
    )
    const emptyPage = await executeBoardQuery(emptyDb, {
      tenantId: TENANT,
      query: projectedUserQuery,
      projectionFields: [userField],
    })
    expect(emptyPage.rows).toEqual([
      {
        object_ref_id: objectRefId,
        record_id: recordId,
        cells: { [userField.id]: null },
      },
    ])
  })

  it('joins stored values only for the limited page (late materialization)', () => {
    const sort: BoardQuerySort[] = [
      { field_key: 'story_points', field_type: 'number', direction: 'desc', nulls: 'last' },
      { field_key: 'title', field_type: 'text', direction: 'asc', nulls: null },
    ]
    const { sql } = compile({ query: { ...projectedQuery(), sort }, projectionFields })
    const pageStart = sql.indexOf('from (select ')
    const pageEnd = sql.indexOf(') as "__page"')
    expect(pageStart).toBeGreaterThan(0)
    expect(pageEnd).toBeGreaterThan(pageStart)
    const page = sql.slice(pageStart, pageEnd)
    const outer = sql.slice(0, pageStart) + sql.slice(pageEnd)
    // The page: identity, native cells, membership and sort keys, ordered, keyset-able and limited.
    expect(page).toContain('"ref"."id" as "__tiebreak_object_ref_id"')
    expect(page).toContain('"task"."title" as "__projection_0"')
    expect(page).toContain('left join "entity_field_value" as "efv_s0"')
    expect(page).toMatch(
      /order by "efv_s0"\."value_number" desc nulls last, "task"\."title" asc nulls last, "ref"\."id" asc limit \$\d+$/
    )
    expect(page).not.toContain('efv_p')
    expect(page).not.toContain('bmfv_p')
    // The outer statement: one scalar value read per field, keyed by the page's identities, in
    // the page's order, and no join at all.
    expect(outer).toContain(
      '(select "efv_p1"."value_text" as "__projection_1" from "entity_field_value" as "efv_p1" where "efv_p1"."tenant_id" = $'
    )
    expect(outer).toContain('"efv_p1"."object_ref_id" = "__page"."__tiebreak_object_ref_id"')
    expect(outer).not.toMatch(/\bjoin\b/)
    expect(outer).toContain('"__page"."__projection_0" as "__projection_0"')
    expect(outer).toContain('"__page"."__sort_0" as "__sort_0"')
    expect(outer).toMatch(
      /order by "__page"\."__sort_0" desc nulls last, "__page"\."__sort_1" asc nulls last, "__page"\."__tiebreak_object_ref_id" asc$/
    )
    expect(outer).not.toMatch(/\blimit\b/)
  })

  it('reads a projected value that is also a custom sort key from the page, not a second join', () => {
    const sort: BoardQuerySort[] = [
      { field_key: 'client_code', field_type: 'text', direction: 'asc', nulls: null },
    ]
    const { sql } = compile({ query: { ...projectedQuery(), sort }, projectionFields })
    expect(sql.match(/join "entity_field_value" as /g)).toHaveLength(1)
    expect(sql).toContain('left join "entity_field_value" as "efv_s0"')
    expect(sql).not.toContain('efv_p1')
    expect(sql).toContain('"__page"."__sort_0" as "__projection_1"')
    expect(sql).toContain('"__page"."__sort_0" as "__sort_0"')
  })

  it('keeps a filtered page a single statement with its left joins', () => {
    const filter: BoardQueryFilter = {
      kind: 'condition',
      field_key: 'client_code',
      field_type: 'text',
      operator: 'contains',
      value: 'acme',
    }
    const { sql } = compile({ query: { ...projectedQuery(), filter }, projectionFields })
    expect(sql).not.toContain('__page')
    expect(sql).toContain('left join "entity_field_value" as "efv_p1"')
    expect(sql).toContain('"efv_p1"."value_text" as "__projection_1"')
    expect(sql).toContain('"bmfv_p2"."board_membership_id" = "bm"."id"')
  })

  it('keeps a native-only projection a single statement', () => {
    const { sql } = compile({
      query: query({
        projection: {
          row_mode: 'projected',
          fields: [{ scope: 'object', field_id: projectionFields[0]!.id }],
        },
      }),
      projectionFields: projectionFields.slice(0, 1),
    })
    expect(sql).not.toContain('__page')
    expect(sql).toContain('"task"."title" as "__projection_0"')
  })

  it("selects the row join's own membership id out of band, and only for a Board-scoped projection", async () => {
    const { sql } = compile({ query: projectedQuery(), projectionFields })
    expect(sql).toContain('"bm"."id" as "__membership_id"')
    expect(
      compile({ query: query({ scope: { entity_type_key: 'task', board_id: BOARD } }) }).sql
    ).not.toContain('__membership_id')
    const unscoped = compile({
      query: query({
        projection: {
          row_mode: 'projected',
          fields: projectionFields
            .slice(0, 2)
            .map((field) => ({ scope: field.scope, field_id: field.id })),
        },
      }),
      projectionFields: projectionFields.slice(0, 2),
    })
    expect(unscoped.sql).not.toContain('__membership_id')

    const membershipId = '60000000-0000-4000-8000-000000000001'
    const { db } = createRecordingKysely(() => [
      {
        id: '40000000-0000-4000-8000-000000000001',
        __tiebreak_object_ref_id: '50000000-0000-4000-8000-000000000001',
        __membership_id: membershipId,
        __projection_0: 'Ship it',
        __projection_1: null,
        __projection_2: null,
      },
    ])
    const page = await executeBoardQuery(db, {
      tenantId: TENANT,
      query: projectedQuery(),
      customFields,
      projectionFields,
    })
    expect(page.row_membership_ids).toEqual([membershipId])
    // Never inside the projected row: the service adds it only alongside cell tokens.
    expect(Object.keys(page.rows[0]!)).toEqual(['object_ref_id', 'record_id', 'cells'])
  })

  describe('include_membership (Kanban move inputs)', () => {
    const withFlag = (include_membership: boolean | undefined): BoardQuery => {
      const base = projectedQuery()
      return {
        ...base,
        projection: {
          ...base.projection!,
          ...(include_membership === undefined ? {} : { include_membership }),
        },
      }
    }

    it("selects the same bm row's version as decimal text, only when asked", async () => {
      const flagged = compile({ query: withFlag(true), projectionFields })
      expect(flagged.sql).toContain('cast("bm"."version" as text) as "__membership_version"')
      // The same membership join, nothing new: exactly one board_membership relation either way.
      expect(flagged.sql.match(/"board_membership" as "bm"/g)).toHaveLength(1)

      const absent = compile({ query: withFlag(undefined), projectionFields })
      const off = compile({ query: withFlag(false), projectionFields })
      expect(absent.sql).not.toContain('__membership_version')
      expect(off.sql).toBe(absent.sql)
      expect(off.parameters).toEqual(absent.parameters)

      const { db } = createRecordingKysely(() => [
        {
          id: '40000000-0000-4000-8000-000000000001',
          __tiebreak_object_ref_id: '50000000-0000-4000-8000-000000000001',
          __membership_id: '60000000-0000-4000-8000-000000000001',
          __membership_version: '9007199254740993',
          __projection_0: 'Ship it',
          __projection_1: null,
          __projection_2: null,
        },
      ])
      const page = await executeBoardQuery(db, {
        tenantId: TENANT,
        query: withFlag(true),
        customFields,
        projectionFields,
      })
      expect(page.row_membership_versions).toEqual(['9007199254740993'])
      expect(Object.keys(page.rows[0]!)).toEqual(['object_ref_id', 'record_id', 'cells'])
    })

    it('adds nothing on a query without a Board, where there is no membership', () => {
      const unscoped = compile({
        query: query({
          projection: {
            row_mode: 'projected',
            include_membership: true,
            fields: projectionFields
              .slice(0, 2)
              .map((field) => ({ scope: field.scope, field_id: field.id })),
          },
        }),
        projectionFields: projectionFields.slice(0, 2),
      })
      expect(unscoped.sql).not.toContain('__membership')
      expect(unscoped.sql).not.toContain('"bm"')
    })

    it('never enters the cursor fingerprint: rows and their order do not depend on it', () => {
      const reference = boardQueryFingerprint(TENANT, withFlag(undefined), 50, projectionFields)
      expect(boardQueryFingerprint(TENANT, withFlag(true), 50, projectionFields)).toBe(reference)
      expect(boardQueryFingerprint(TENANT, withFlag(false), 50, projectionFields)).toBe(reference)
      // The other pole: a real row-shaping change still moves it.
      expect(
        boardQueryFingerprint(TENANT, withFlag(true), 50, projectionFields.slice(0, 2))
      ).not.toBe(reference)
    })
  })

  it('refuses an unresolved or scope-mismatched selected field', () => {
    expect(() =>
      compile({ query: projectedQuery(), projectionFields: projectionFields.slice(0, 2) })
    ).toThrowError(expect.objectContaining({ code: 'unknown_field' }) as unknown as Error)
    expect(() =>
      compile({
        query: query({
          projection: {
            row_mode: 'projected',
            fields: [{ scope: 'board_membership', field_id: projectionFields[2]!.id }],
          },
        }),
        projectionFields,
      })
    ).toThrowError(
      expect.objectContaining({ code: 'field_scope_not_supported' }) as unknown as Error
    )
  })

  it('binds the cursor fingerprint to normalized selected refs and resolved field types', () => {
    const first = projectedQuery()
    const reversed: BoardQuery = {
      ...first,
      projection: {
        row_mode: 'projected',
        fields: [...first.projection!.fields].reverse(),
      },
    }
    expect(boardQueryFingerprint(TENANT, first, 50, projectionFields)).toBe(
      boardQueryFingerprint(TENANT, reversed, 50, [...projectionFields].reverse())
    )
    expect(boardQueryFingerprint(TENANT, first, 50, projectionFields)).not.toBe(
      boardQueryFingerprint(TENANT, query({ scope: first.scope }), 50, [])
    )
    expect(boardQueryFingerprint(TENANT, first, 50, projectionFields)).not.toBe(
      boardQueryFingerprint(TENANT, first, 50, [
        { ...projectionFields[0]!, field_type: 'email' },
        ...projectionFields.slice(1),
      ])
    )
  })

  it('returns stable identities and typed cells while legacy execution stays loose', async () => {
    const { db } = createRecordingKysely(() => [
      {
        id: '40000000-0000-4000-8000-000000000001',
        __tiebreak_object_ref_id: '50000000-0000-4000-8000-000000000001',
        __projection_0: 'Ship it',
        __projection_1: 'ACME',
        __projection_2: null,
      },
    ])
    const page = await executeBoardQuery(db, {
      tenantId: TENANT,
      query: projectedQuery(),
      customFields,
      projectionFields,
    })
    expect(page.rows).toEqual([
      {
        object_ref_id: '50000000-0000-4000-8000-000000000001',
        record_id: '40000000-0000-4000-8000-000000000001',
        cells: {
          [projectionFields[0]!.id]: { text: 'Ship it' },
          [projectionFields[1]!.id]: { text: 'ACME' },
          [projectionFields[2]!.id]: null,
        },
      },
    ])
    expect(page.projection_fields).toHaveLength(3)

    const legacy = await executeBoardQuery(db, {
      tenantId: TENANT,
      query: query(),
    })
    expect(legacy).not.toHaveProperty('projection_fields')
  })
})

describe('BoardQueryCompiler — native-column filters', () => {
  const condition = (overrides: Record<string, unknown>): BoardQueryFilter =>
    ({
      kind: 'condition',
      field_key: 'status',
      field_type: 'text',
      operator: 'eq',
      value: 'open',
      ...overrides,
    }) as BoardQueryFilter

  it('binds the value and never writes it into the statement text', () => {
    const { sql, parameters } = compile({ query: query({ filter: condition({}) }) })
    expect(sql).toContain('"task"."status" = $')
    expect(sql).not.toContain('open')
    expect(parameters).toContain('open')
  })

  it('compiles a recursive and/or/not tree in the order the AST states it', () => {
    const filter: BoardQueryFilter = {
      kind: 'group',
      operator: 'or',
      filters: [
        condition({ operator: 'eq', value: 'open' }),
        {
          kind: 'not',
          filter: {
            kind: 'group',
            operator: 'and',
            filters: [
              condition({ field_key: 'priority', value: 'low' }),
              condition({ field_key: 'title', operator: 'contains', value: 'draft' }),
            ],
          },
        },
      ],
    }
    const { sql, parameters } = compile({ query: query({ filter }) })
    expect(sql).toContain('or')
    expect(sql).toContain('not (')
    expect(parameters).toEqual(expect.arrayContaining(['open', 'low', '%draft%']))
  })

  it('escapes LIKE wildcards in a contains pattern so "100%" is not a prefix search', () => {
    expect(escapeBoardQueryLikeLiteral('100%_\\x')).toBe('100\\%\\_\\\\x')
    const { parameters } = compile({
      query: query({
        filter: condition({ field_key: 'title', operator: 'contains', value: '50%' }),
      }),
    })
    expect(parameters).toContain('%50\\%%')
  })

  it('requires a present native value for neq and not_in', () => {
    for (const filter of [
      condition({ operator: 'neq' }),
      condition({ operator: 'not_in', values: ['open', 'done'] } as never),
    ]) {
      const { sql, parameters } = compile({ query: query({ filter }) })
      expect(sql).toContain('"task"."status" is not null')
      expect(sql).toContain('"task"."status" != $')
      expect(parameters).toContain('')
    }
  })

  it('treats the empty string as empty for a text-like field', () => {
    const { sql, parameters } = compile({
      query: query({ filter: condition({ operator: 'is_not_empty', value: undefined }) }),
    })
    expect(sql).toContain('"task"."status" is not null')
    expect(parameters).toContain('')
  })

  it('refuses an operator the registry does not grant that field kind', () => {
    expect(() =>
      compile({
        query: query({
          filter: condition({ field_key: 'title', field_type: 'text', operator: 'gt', value: 'a' }),
        }),
      })
    ).toThrowError(expect.objectContaining({ code: 'operator_not_supported' }) as unknown as Error)
  })

  it('refuses a field kind the adapter disagrees with', () => {
    expect(() =>
      compile({
        query: query({
          filter: condition({ field_key: 'due_date', field_type: 'text', value: 'x' }),
        }),
      })
    ).toThrowError(expect.objectContaining({ code: 'field_type_mismatch' }) as unknown as Error)
  })
})

describe('BoardQueryCompiler — custom-field values', () => {
  const customCondition: BoardQueryFilter = {
    kind: 'condition',
    field_key: 'client_code',
    field_type: 'text',
    operator: 'eq',
    value: 'ACME',
  }

  it('reads through entity_field_value with tenant first, then the definition id', () => {
    const { sql, parameters } = compile({ query: query({ filter: customCondition }) })
    expect(sql).toContain('from "entity_field_value"')
    const subquery = sql.slice(sql.indexOf('exists'))
    expect(subquery.indexOf('"entity_field_value"."tenant_id"')).toBeLessThan(
      subquery.indexOf('"entity_field_value"."field_definition_id"')
    )
    expect(parameters).toContain(CUSTOM_TEXT_FIELD_ID)
  })

  it('never renders the tenant-authored field key, only its database id', () => {
    const { sql, parameters } = compile({ query: query({ filter: customCondition }) })
    expect(sql).not.toContain('client_code')
    expect(parameters).not.toContain('client_code')
  })

  it('writes the predicate against the frozen typed column for the field kind', () => {
    const { sql } = compile({ query: query({ filter: customCondition }) })
    expect(sql).toContain('"entity_field_value"."value_text"')
    const numeric = compile({
      query: query({
        filter: {
          kind: 'condition',
          field_key: 'story_points',
          field_type: 'number',
          operator: 'gte',
          value: 3,
        },
      }),
    })
    expect(numeric.sql).toContain('"entity_field_value"."value_number"')
  })

  it('correlates through object_ref rather than widening the base row set', () => {
    const { compiled, sql } = compile({ query: query({ filter: customCondition }) })
    expect(compiled.joinsObjectRef).toBe(true)
    expect(sql).toContain('inner join "object_ref" as "ref"')
    expect(sql).toContain('"entity_field_value"."object_ref_id" = "ref"."id"')
  })

  it('requires a present custom-field value for neq and not_in', () => {
    for (const filter of [
      { ...customCondition, operator: 'neq' } as BoardQueryFilter,
      {
        kind: 'condition',
        field_key: 'client_code',
        field_type: 'text',
        operator: 'not_in',
        values: ['ACME'],
      } as BoardQueryFilter,
    ]) {
      const { sql, parameters } = compile({ query: query({ filter }) })
      expect(sql).toContain('exists')
      expect(sql).not.toContain('not exists')
      expect(sql).toContain('"entity_field_value"."value_text" is not null')
      expect(sql).toContain('"entity_field_value"."value_text" != $')
      expect(parameters).toContain('')
    }
  })

  it('filters a Board-local scalar value through the authorized membership without a join', () => {
    const { sql, parameters } = compile({
      query: query({
        scope: { entity_type_key: 'task', board_id: BOARD },
        filter: {
          kind: 'condition',
          field_key: 'board_local_note',
          field_type: 'text',
          operator: 'eq',
          value: 'x',
        },
      }),
    })
    expect(sql).toContain('from "board_membership_field_value"')
    expect(sql).toContain('"board_membership_field_value"."board_membership_id" = "bm"."id"')
    expect(sql).toContain('"board_membership_field_value"."tenant_id" = $')
    expect(sql).toContain('"board_membership_field_value"."board_id" = $')
    expect(parameters).toEqual(expect.arrayContaining([TENANT, BOARD, 'x']))
    expect(sql).not.toContain('join "board_membership_field_value"')
  })

  it('requires a present Board-local value for neq and not_in', () => {
    for (const filter of [
      {
        kind: 'condition',
        field_key: 'board_local_note',
        field_type: 'text',
        operator: 'neq',
        value: 'x',
      },
      {
        kind: 'condition',
        field_key: 'board_local_note',
        field_type: 'text',
        operator: 'not_in',
        values: ['x'],
      },
    ] as const) {
      const { sql, parameters } = compile({
        query: query({
          scope: { entity_type_key: 'task', board_id: BOARD },
          filter: filter as BoardQueryFilter,
        }),
      })
      expect(sql).toContain('exists')
      expect(sql).not.toContain('not exists')
      expect(sql).toContain('"board_membership_field_value"."value_text" is not null')
      expect(sql).toContain('"board_membership_field_value"."value_text" != $')
      expect(parameters).toContain('')
    }
  })

  it('does not resolve a Board-local field outside its owning Board', () => {
    expect(() =>
      compile({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'board_local_note',
            field_type: 'text',
            operator: 'eq',
            value: 'x',
          },
        }),
      })
    ).toThrowError(expect.objectContaining({ code: 'unknown_field' }) as unknown as Error)

    expect(() =>
      compile({
        query: query({
          scope: { entity_type_key: 'task', board_id: OTHER_BOARD },
          filter: {
            kind: 'condition',
            field_key: 'board_local_note',
            field_type: 'text',
            operator: 'eq',
            value: 'x',
          },
        }),
      })
    ).toThrowError(expect.objectContaining({ code: 'unknown_field' }) as unknown as Error)
  })

  it('sorts by a Board-local scalar through the same authorized membership and revision', () => {
    const { sql, parameters } = compile({
      query: query({
        scope: { entity_type_key: 'task', board_id: BOARD },
        sort: [
          {
            field_key: 'board_local_note',
            field_type: 'text',
            direction: 'asc',
            nulls: 'last',
          },
        ],
        projection: {
          row_mode: 'projected',
          include_membership: true,
          fields: projectionFields.map((field) => ({
            scope: field.scope,
            field_id: field.id,
          })),
        },
      }),
      projectionFields,
    })
    expect(sql).toContain('left join "board_membership_field_value" as "efv_s0"')
    expect(sql).toContain('"efv_s0"."board_membership_id" = "bm"."id"')
    expect(sql).toContain('"efv_s0"."tenant_id" = $')
    expect(sql).toContain('"efv_s0"."board_id" = $')
    expect(sql).toContain('"efv_s0"."field_definition_id" = $')
    expect(sql).toContain('cast("bm"."version" as text) as "__membership_version"')
    expect(sql).toContain('order by "efv_s0"."value_text" asc nulls last, "ref"."id" asc')
    expect(parameters).toEqual(expect.arrayContaining([TENANT, BOARD]))
  })

  it('uses the Board-local typed value and object reference in the next-page keyset', () => {
    const sorted = query({
      scope: { entity_type_key: 'task', board_id: BOARD },
      sort: [
        {
          field_key: 'board_local_note',
          field_type: 'text',
          direction: 'asc',
          nulls: 'last',
        },
      ],
    })
    const pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState = {
      version: 1,
      query_fingerprint: boardQueryFingerprint(TENANT, sorted, 50),
      sort_values: [{ t: 's', v: 'middle' }],
      object_ref_id: '00000000-0000-4000-8000-000000000005',
    }
    const { sql, parameters } = compile({ query: sorted, pageState })
    expect(sql).toContain('"efv_s0"."value_text" > $')
    expect(sql).toContain('"efv_s0"."value_text" is null')
    expect(sql).toContain('"ref"."id" > $')
    expect(parameters).toEqual(
      expect.arrayContaining(['middle', '00000000-0000-4000-8000-000000000005'])
    )
  })
})

describe('BoardQueryCompiler — Board scope', () => {
  it('restricts to live including memberships of the named Board', () => {
    const { compiled, sql, parameters } = compile({
      query: query({ scope: { entity_type_key: 'task', board_id: BOARD } }),
    })
    expect(compiled.joinsBoardMembership).toBe(true)
    expect(sql).toContain('inner join "object_ref" as "ref"')
    expect(sql).toContain('inner join "board_membership" as "bm"')
    expect(sql).toContain('"bm"."resolved_effect" =')
    expect(parameters).toContain(BOARD)
    expect(parameters).toContain('include')
  })

  it('scopes the membership join to the same server-derived tenant as the base row', () => {
    const { sql, parameters } = compile({
      query: query({ scope: { entity_type_key: 'task', board_id: BOARD } }),
      tenantId: OTHER_TENANT,
    })
    expect(sql).toContain('"bm"."tenant_id" =')
    expect(
      (parameters as readonly unknown[]).filter((value) => value === OTHER_TENANT).length
    ).toBeGreaterThanOrEqual(3)
    expect(parameters).not.toContain(TENANT)
  })
})

describe('BoardQueryCompiler — sort plan and the mandatory tie-breaker', () => {
  const sort = (overrides: Partial<BoardQuerySort> = {}): BoardQuerySort => ({
    field_key: 'due_date',
    field_type: 'datetime',
    direction: 'asc',
    nulls: null,
    ...overrides,
  })

  it('always appends the object-reference id as the final sort key', () => {
    const { sql } = compile({ query: query({ sort: [sort()] }) })
    expect(sql.trimEnd()).toMatch(/order by .*"ref"."id" asc limit \$\d+$/)
    expect(BOARD_QUERY_PAGINATION_CONTRACT.tie_breaker).toBe('object_ref_id asc')
  })

  it('appends the tie-breaker even when the caller states no sort at all', () => {
    const { sql } = compile({ query: query({ sort: [] }) })
    expect(sql).toContain('order by "ref"."id" asc')
  })

  it("materialises Postgres' own NULL placement rather than assuming it", () => {
    expect(compile({ query: query({ sort: [sort({ direction: 'asc' })] }) }).sql).toContain(
      'asc nulls last'
    )
    expect(compile({ query: query({ sort: [sort({ direction: 'desc' })] }) }).sql).toContain(
      'desc nulls first'
    )
    expect(
      compile({ query: query({ sort: [sort({ direction: 'asc', nulls: 'first' })] }) }).sql
    ).toContain('asc nulls first')
  })

  it('left joins one entity_field_value per custom sort key and cannot multiply rows', () => {
    const { sql, parameters } = compile({
      query: query({
        sort: [sort({ field_key: 'client_code', field_type: 'text' })],
      }),
    })
    expect(sql).toContain('left join "entity_field_value" as "efv_s0"')
    expect(sql).toContain('"efv_s0"."value_text" as "__sort_0"')
    expect(parameters).toContain(CUSTOM_TEXT_FIELD_ID)
  })

  it('refuses the same sort key twice, which could never break a tie', () => {
    expect(() => compile({ query: query({ sort: [sort(), sort()] }) })).toThrowError(
      expect.objectContaining({ code: 'sort_plan_invalid' }) as unknown as Error
    )
  })

  it('selects every sort key under its own alias so page state reads what the order used', () => {
    const { sql } = compile({
      query: query({ sort: [sort(), sort({ field_key: 'priority', field_type: 'text' })] }),
    })
    expect(sql).toContain('as "__sort_0"')
    expect(sql).toContain('as "__sort_1"')
    expect(sql).toContain('as "__tiebreak_object_ref_id"')
  })
})

describe('BoardQueryCompiler — page size', () => {
  it('asks the database for limit + 1 so has_more is measured, not inferred', () => {
    const { parameters } = compile({ query: query(), limit: 25 })
    expect(parameters.at(-1)).toBe(26)
  })

  it('defaults to the stated default rather than an unbounded read', () => {
    const { parameters } = compile({ query: query() })
    expect(parameters.at(-1)).toBe(BOARD_QUERY_PAGE_SIZE_DEFAULT_V1 + 1)
  })

  it('refuses an out-of-range page size visibly instead of clamping it', () => {
    expect(() => compile({ query: query(), limit: BOARD_QUERY_PAGE_SIZE_MAX_V1 + 1 })).toThrowError(
      expect.objectContaining({ code: 'page_size_out_of_range' }) as unknown as Error
    )
    expect(() => compile({ query: query(), limit: 0 })).toThrowError(BoardQueryCompileError)
  })
})

describe('BoardQueryCompiler — validated page state', () => {
  it('fingerprints the tenant, the query and the page size together', () => {
    const base = boardQueryFingerprint(TENANT, query(), 50)
    expect(boardQueryFingerprint(OTHER_TENANT, query(), 50)).not.toBe(base)
    expect(boardQueryFingerprint(TENANT, query(), 51)).not.toBe(base)
    expect(
      boardQueryFingerprint(
        TENANT,
        query({
          sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
        }),
        50
      )
    ).not.toBe(base)
    expect(
      boardQueryFingerprint(
        TENANT,
        { sort: [], filter: null, scope: { board_id: null, entity_type_key: 'task' } },
        50
      )
    ).toBe(base)
  })

  it('refuses page state from a different query shape or tenant', () => {
    const pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState = {
      version: 1 as const,
      query_fingerprint: boardQueryFingerprint(TENANT, query(), 50),
      sort_values: [],
      object_ref_id: '00000000-0000-4000-8000-000000000001',
    }
    expect(() =>
      compile({
        query: query({
          sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
        }),
        pageState,
      })
    ).toThrowError(expect.objectContaining({ code: 'page_state_invalid' }) as unknown as Error)
    expect(() => compile({ query: query(), tenantId: OTHER_TENANT, pageState })).toThrowError(
      expect.objectContaining({ code: 'page_state_invalid' }) as unknown as Error
    )
  })

  it('refuses structurally invalid trusted page state', () => {
    const fingerprint = boardQueryFingerprint(TENANT, query(), 50)
    const base = {
      version: 1 as const,
      query_fingerprint: fingerprint,
      sort_values: [],
      object_ref_id: '00000000-0000-4000-8000-000000000001',
    }
    expect(() =>
      compile({ query: query(), pageState: { ...base, version: 2 as never } })
    ).toThrowError(expect.objectContaining({ code: 'page_state_invalid' }) as unknown as Error)
    expect(() =>
      compile({
        query: query({
          sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
        }),
        pageState: base,
      })
    ).toThrowError(expect.objectContaining({ code: 'page_state_invalid' }) as unknown as Error)
    expect(() =>
      compile({ query: query(), pageState: { ...base, object_ref_id: '' } })
    ).toThrowError(expect.objectContaining({ code: 'page_state_invalid' }) as unknown as Error)
  })
})

describe('BoardQueryCompiler — the keyset predicate', () => {
  const sortPlan: BoardQuerySort[] = [
    { field_key: 'priority', field_type: 'text', direction: 'asc', nulls: null },
    { field_key: 'due_date', field_type: 'datetime', direction: 'desc', nulls: null },
  ]

  function pageTwo(anchor: Array<{ t: 's' | 'd'; v: string } | { t: 'z' }>) {
    const q = query({ sort: sortPlan })
    const pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState = {
      version: 1 as const,
      query_fingerprint: boardQueryFingerprint(TENANT, q, 50),
      sort_values: anchor,
      object_ref_id: '00000000-0000-4000-8000-000000000005',
    }
    return compile({ query: q, pageState })
  }

  it('never emits OFFSET', () => {
    const { sql } = pageTwo([
      { t: 's', v: 'high' },
      { t: 'd', v: '2026-01-01T00:00:00.000Z' },
    ])
    expect(sql).not.toMatch(/\boffset\b/i)
    expect(BOARD_QUERY_PAGINATION_CONTRACT.offset_used).toBe(false)
  })

  it('builds one lexicographic branch per sort key plus the tie-breaker branch', () => {
    const { sql, parameters } = pageTwo([
      { t: 's', v: 'high' },
      { t: 'd', v: '2026-01-01T00:00:00.000Z' },
    ])
    // asc on priority (compiled as its numeric priority_rank): strictly greater; desc on due_date: strictly less.
    expect(sql).toContain('"task"."priority_rank" >')
    expect(sql).toContain('"task"."due_date" <')
    expect(sql).toContain('"ref"."id" >')
    expect(parameters).toContain('high')
    expect(parameters).toContain('00000000-0000-4000-8000-000000000005')
  })

  it('does not use SQL row-value comparison, which has no per-column direction', () => {
    const { sql } = pageTwo([
      { t: 's', v: 'high' },
      { t: 'd', v: '2026-01-01T00:00:00.000Z' },
    ])
    expect(sql).not.toMatch(/\(\s*"task"\."priority_rank"\s*,\s*"task"\."due_date"\s*\)/)
  })

  it('treats a NULL anchor on a NULLS LAST key as "nothing follows it"', () => {
    const { sql } = pageTwo([{ t: 'z' }, { t: 'd', v: '2026-01-01T00:00:00.000Z' }])
    // priority (priority_rank) is asc → nulls last → no row sorts after a NULL priority.
    expect(sql).toContain('false')
    expect(sql).toContain('"task"."priority_rank" is null')
  })

  it('treats a NULL anchor on a NULLS FIRST key as "every non-NULL follows it"', () => {
    const q = query({
      sort: [{ field_key: 'priority', field_type: 'text', direction: 'desc', nulls: null }],
    })
    const pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState = {
      version: 1 as const,
      query_fingerprint: boardQueryFingerprint(TENANT, q, 50),
      sort_values: [{ t: 'z' }],
      object_ref_id: '00000000-0000-4000-8000-000000000005',
    }
    const { sql } = compile({ query: q, pageState })
    expect(sql).toContain('"task"."priority_rank" is not null')
  })

  it('also admits NULLs as "after" a real value when they sort last', () => {
    const { sql } = pageTwo([
      { t: 's', v: 'high' },
      { t: 'd', v: '2026-01-01T00:00:00.000Z' },
    ])
    expect(sql).toContain('"task"."priority_rank" is null')
  })
})

describe('BoardQueryCompiler — paging through fixtures', () => {
  const sortPlan: BoardQuerySort[] = [
    { field_key: 'priority', field_type: 'text', direction: 'asc', nulls: null },
  ]

  function row(id: string, priority: string | null) {
    return {
      __tiebreak_object_ref_id: id,
      title: `task ${id}`,
      description: null,
      status: 'open',
      priority,
      due_date: null,
      completed_at: null,
      __sort_0: priority,
    }
  }

  it('slices the probe row off and mints page state from the last returned row', async () => {
    const rows = [row('a', 'high'), row('b', 'low'), row('c', 'medium')]
    const { db } = createRecordingKysely(() => rows)
    const page = await executeBoardQuery(db, {
      tenantId: TENANT,
      query: query({ sort: sortPlan }),
      page: { limit: 2 },
    })
    expect(page.rows.map((entry) => entry.id)).toEqual(['a', 'b'])
    expect(page.has_more).toBe(true)
    const pageState = page.next_page_state
    expect(pageState?.object_ref_id).toBe('b')
    expect(pageState?.sort_values).toEqual([{ t: 's', v: 'low' }])
  })

  it('reports no page state when the database returned no probe row', async () => {
    const { db } = createRecordingKysely(() => [row('a', 'high')])
    const page = await executeBoardQuery(db, {
      tenantId: TENANT,
      query: query({ sort: sortPlan }),
      page: { limit: 2 },
    })
    expect(page.has_more).toBe(false)
    expect(page.next_page_state).toBeNull()
  })

  it('strips its own plumbing aliases out of the rows it hands back', async () => {
    const { db } = createRecordingKysely(() => [row('a', 'high')])
    const page = await executeBoardQuery(db, {
      tenantId: TENANT,
      query: query({ sort: sortPlan }),
      page: { limit: 5 },
    })
    expect(Object.keys(page.rows[0] as object)).not.toContain('__sort_0')
    expect(Object.keys(page.rows[0] as object)).not.toContain('__tiebreak_object_ref_id')
    expect(page.rows[0]).toMatchObject({ id: 'a', priority: 'high' })
  })

  it('carries a NULL sort value through page state without losing it', async () => {
    // `priority` sorts asc → NULLS LAST is Postgres' default, so the NULL row is last; here the
    // fixture returns the anchor row first and the probe row second, and page state must carry the
    // anchor's NULL as a NULL rather than dropping the key.
    const { db } = createRecordingKysely(() => [row('a', null), row('b', 'high')])
    const page = await executeBoardQuery(db, {
      tenantId: TENANT,
      query: query({ sort: sortPlan }),
      page: { limit: 1 },
    })
    expect(page.next_page_state?.sort_values).toEqual([{ t: 'z' }])
  })
})

describe('BoardQueryCompiler — the Phase 1 AST is the contract, not a re-invented shape', () => {
  it('compiles a query that Phase 1s own Zod schema accepts', () => {
    const parsed = BoardQuerySchema.parse({
      scope: { entity_type_key: 'task', board_id: null },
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
            operator: 'on_or_before',
            value: '2026-12-31T00:00:00.000Z',
          },
        ],
      },
      sort: [{ field_key: 'due_date', field_type: 'datetime', direction: 'asc', nulls: 'last' }],
    })
    const { sql } = compile({ query: parsed as BoardQuery })
    expect(sql).toContain('"task"."status"')
    expect(sql).toContain('"task"."due_date"')
  })
})

function contactQuery(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'contact', board_id: BOARD },
    filter: null,
    sort: [],
    ...overrides,
  }
}

describe('Contact native Board query compiler', () => {
  it('uses fixed view, object-ref and included membership identifiers with tenant parameters', () => {
    const { db } = createRecordingKysely(() => [])
    const compiled = compileBoardQuery(db, { tenantId: TENANT, query: contactQuery() })
    const { sql, parameters } = compiled.statement.compile()
    expect(sql).toContain('from "contact"')
    expect(sql).toContain('"contact"."tenant_id"')
    expect(sql).toContain('"ref"."object_type"')
    expect(sql).toContain('"bm"."board_id"')
    expect(sql).toContain('"bm"."is_active"')
    expect(sql).toContain('"bm"."resolved_effect"')
    expect(sql).toContain('"contact"."first_name"')
    expect(sql).toContain('"contact"."last_name"')
    expect(sql).not.toContain('"contact"."deleted_at"')
    expect(parameters).toContain(TENANT)
    expect(parameters).toContain(BOARD)
    expect(parameters).toContain('contact')
    for (const column of ['title_before', 'first_name', 'last_name', 'title_after']) {
      expect(BOARD_QUERY_ALLOWED_IDENTIFIERS_V1.has(column)).toBe(true)
    }
  })

  it('filters deleted and merged-away persons through the canonical Contact view predicate', () => {
    const { db } = createRecordingKysely(() => [])
    const request = contactQuery({
      filter: {
        kind: 'condition',
        field_key: 'last_name',
        field_type: 'text',
        operator: 'contains',
        value: 'Lovelace',
      },
      sort: [{ field_key: 'first_name', field_type: 'text', direction: 'asc', nulls: 'last' }],
      metrics: [{ key: 'total', operation: 'count_all', field: null, filter: null }],
    })
    const page = compileBoardQuery(db, { tenantId: TENANT, query: request }).statement.compile()
    const metrics = compileBoardQueryMetrics(db, {
      tenantId: TENANT,
      query: request,
      metricFields: [],
    }).globalStatement.compile()
    for (const statement of [page, metrics]) {
      expect(statement.sql).toContain('public.contact lifecycle')
      expect(statement.sql).toContain('"lifecycle"."deleted_at" is null')
      expect(statement.sql).toContain('public.contact_merge_redirect merged_away')
      expect(statement.sql).toContain('merged_away.source_id')
      expect(statement.sql).toContain('"lifecycle"."tenant_id"')
      expect(statement.sql).not.toContain('"contact"."deleted_at"')
      expect(statement.parameters).toContain(TENANT)
      expect(statement.parameters).toContain(BOARD)
    }
    expect(page.parameters).toContain('%Lovelace%')
    expect(page.sql).toContain('"contact"."first_name"')
  })

  it('rejects unbound Contact, spoofed custom metadata and unknown native keys', () => {
    const { db } = createRecordingKysely(() => [])
    expect(() =>
      compileBoardQuery(db, {
        tenantId: TENANT,
        query: contactQuery({ scope: { entity_type_key: 'contact', board_id: null } }),
      })
    ).toThrowError(BoardQueryCompileError)
    expect(() =>
      compileBoardQuery(db, {
        tenantId: TENANT,
        query: contactQuery(),
        customEntity: {
          id: '33333333-3333-4333-8333-333333333333',
          titleFieldId: '44444444-4444-4444-8444-444444444444',
          titleFieldKey: 'first_name',
        },
      })
    ).toThrowError(BoardQueryCompileError)
    expect(() =>
      compileBoardQuery(db, {
        tenantId: TENANT,
        query: contactQuery({
          sort: [
            { field_key: 'deleted_at', field_type: 'datetime', direction: 'asc', nulls: 'last' },
          ],
        }),
      })
    ).toThrowError(BoardQueryCompileError)
  })
})
