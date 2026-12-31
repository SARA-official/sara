import { describe, expect, it } from 'vitest'
import { BoardQueryProjectedRowSchema } from '@sara/contracts'

import { createRecordingKysely } from '../tests/recording-kysely'
import {
  boardQueryTokenFields,
  compileBoardQueryCellTokens,
  executeBoardQueryCellTokens,
} from './BoardQueryCellTokens'
import type { BoardQueryProjectionField } from './BoardQueryCompiler'

/**
 * BRD6 cell tokens — the compiled SQL shape and the fail-closed paths. The same reads against a
 * real, un-migrated PostgreSQL are `BoardQueryCellTokens.integration.test.ts`.
 */

const TENANT = '10000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '10000000-0000-4000-8000-000000000002'
const BOARD = '20000000-0000-4000-8000-000000000001'
const REF_A = '40000000-0000-4000-8000-00000000000a'
const REF_B = '40000000-0000-4000-8000-00000000000b'
const CODE = '30000000-0000-4000-8000-0000000000c1'
const STAGE = '30000000-0000-4000-8000-0000000000c2'
const TITLE = '30000000-0000-4000-8000-0000000000c3'
const VALUE_A = '50000000-0000-4000-8000-00000000000a'
const VALUE_STAGE_B = '50000000-0000-4000-8000-00000000000b'
const MEMBERSHIP_A = '60000000-0000-4000-8000-00000000000a'
const MEMBERSHIP_B = '60000000-0000-4000-8000-00000000000b'

function field(overrides: Partial<BoardQueryProjectionField>): BoardQueryProjectionField {
  return {
    id: CODE,
    key: 'client_code',
    name: 'Client code',
    field_type: 'text',
    scope: 'object',
    is_system: false,
    native_column: null,
    ...overrides,
  }
}

const FIELDS: readonly BoardQueryProjectionField[] = [
  field({ id: TITLE, key: 'title', name: 'Title', is_system: true, native_column: 'title' }),
  field({}),
  field({ id: STAGE, key: 'stage', name: 'Stage', scope: 'board_membership' }),
]

function input(overrides: Partial<Parameters<typeof executeBoardQueryCellTokens>[1]> = {}) {
  return {
    tenantId: TENANT,
    boardId: BOARD,
    fields: FIELDS,
    rows: [
      { object_ref_id: REF_A, board_membership_id: MEMBERSHIP_A },
      { object_ref_id: REF_B, board_membership_id: MEMBERSHIP_B },
    ],
    ...overrides,
  }
}

const mentionsRevision = (sql: string) => /value_revision/.test(sql)

describe('BoardQueryCellTokens field selection', () => {
  it('reads tokens only for value-row fields, never for a native column, once per field', () => {
    expect(boardQueryTokenFields([...FIELDS, field({})]).map((f) => f.id)).toEqual([CODE, STAGE])
  })
})

describe('BoardQueryCellTokens fail-closed fence', () => {
  it('never names value_revision when the fence fails, and releases its savepoint', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const read = await executeBoardQueryCellTokens(db, input(), { fence: async () => false })
    expect(read).toEqual({ state: 'fence_failed' })
    expect(queries.some((query) => mentionsRevision(query.sql))).toBe(false)
    expect(queries.map((query) => query.sql)).toEqual([
      'savepoint board_query_cell_tokens',
      'rollback to savepoint board_query_cell_tokens',
      'release savepoint board_query_cell_tokens',
    ])
  })

  it('turns a failing fence probe into fence_failed inside the savepoint, never a throw', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const read = await executeBoardQueryCellTokens(db, input(), {
      fence: async () => {
        throw Object.assign(new Error('catalog unavailable'), { code: '57014' })
      },
    })
    expect(read).toMatchObject({ state: 'failed', undefinedColumn: false })
    expect(queries.some((query) => mentionsRevision(query.sql))).toBe(false)
    expect(queries.at(-2)?.sql).toBe('rollback to savepoint board_query_cell_tokens')
    expect(queries.at(-1)?.sql).toBe('release savepoint board_query_cell_tokens')
  })

  it('reports a 42703 from the token read as undefinedColumn and keeps the transaction usable', async () => {
    const { db, queries } = createRecordingKysely((index) => {
      if (index === 1) {
        throw Object.assign(new Error('column efv.value_revision does not exist'), {
          code: '42703',
        })
      }
      return []
    })
    const read = await executeBoardQueryCellTokens(db, input(), { fence: null })
    expect(read).toMatchObject({ state: 'failed', undefinedColumn: true })
    expect(queries.at(-2)?.sql).toBe('rollback to savepoint board_query_cell_tokens')
    expect(queries.at(-1)?.sql).toBe('release savepoint board_query_cell_tokens')
  })

  it('refuses a revision outside the token contract instead of handing it out', async () => {
    const { db } = createRecordingKysely((index) =>
      index === 1
        ? [
            {
              object_ref_id: REF_A,
              field_definition_id: CODE,
              value_id: VALUE_A,
              value_revision: '0',
            },
          ]
        : []
    )
    const read = await executeBoardQueryCellTokens(db, input(), { fence: null })
    expect(read).toMatchObject({ state: 'failed', undefinedColumn: false })
  })
})

describe('BoardQueryCellTokens savepoint cleanup never repeats a step', () => {
  const failAt = (failing: number) =>
    createRecordingKysely((index) => {
      if (index === failing) {
        throw Object.assign(new Error('savepoint step failed'), { code: '3B001' })
      }
      return []
    })
  const sqlOf = (queries: readonly { sql: string }[]) => queries.map((query) => query.sql)

  it('answers failed without any rollback or release when the savepoint itself fails', async () => {
    const { db, queries } = failAt(0)
    const read = await executeBoardQueryCellTokens(db, input(), { fence: async () => true })
    expect(read).toMatchObject({ state: 'failed', undefinedColumn: false })
    expect(sqlOf(queries)).toEqual(['savepoint board_query_cell_tokens'])
  })

  it('never re-issues rollback or release when release throws after a successful rollback', async () => {
    // 0 savepoint, 1 object read, 2 Board-local read, 3 rollback to, 4 release (throws).
    const { db, queries } = failAt(4)
    const read = await executeBoardQueryCellTokens(db, input(), { fence: null })
    expect(read).toMatchObject({ state: 'failed' })
    expect(sqlOf(queries)).toEqual([
      'savepoint board_query_cell_tokens',
      expect.stringContaining('from "entity_field_value"'),
      expect.stringContaining('from "board_membership_field_value"'),
      'rollback to savepoint board_query_cell_tokens',
      'release savepoint board_query_cell_tokens',
    ])
  })

  it('never re-issues a step when release throws on the fence-failed path', async () => {
    // 0 savepoint, 1 rollback to, 2 release (throws).
    const { db, queries } = failAt(2)
    const read = await executeBoardQueryCellTokens(db, input(), { fence: async () => false })
    expect(read).toMatchObject({ state: 'failed' })
    expect(sqlOf(queries)).toEqual([
      'savepoint board_query_cell_tokens',
      'rollback to savepoint board_query_cell_tokens',
      'release savepoint board_query_cell_tokens',
    ])
  })

  it('does not retry a rollback that threw, and issues nothing after it', async () => {
    // 0 savepoint, 1 object read (throws), 2 rollback to (throws), 3 release.
    const { db, queries } = createRecordingKysely((index) => {
      if (index === 1 || index === 2) throw new Error(`step ${index} failed`)
      return []
    })
    const read = await executeBoardQueryCellTokens(db, input(), { fence: null })
    expect(read).toMatchObject({ state: 'failed' })
    const statements = sqlOf(queries)
    expect(statements.filter((sql) => sql.startsWith('rollback to'))).toHaveLength(1)
    expect(statements.filter((sql) => sql.startsWith('release'))).toHaveLength(0)
  })
})

describe('BoardQueryCellTokens option-backed fields', () => {
  const PRIORITY = '30000000-0000-4000-8000-0000000000c9'
  const VALUE_PRIORITY = '50000000-0000-4000-8000-0000000000c9'
  const optionInput = () =>
    input({
      fields: [
        FIELDS[0]!,
        field({ id: PRIORITY, key: 'client_priority', name: 'Priority', field_type: 'select' }),
      ],
    })

  it('gives a projected select field a token entry when the fence passes', async () => {
    expect(boardQueryTokenFields(optionInput().fields).map((f) => f.id)).toEqual([PRIORITY])
    const { db, queries } = createRecordingKysely((index) =>
      index === 1
        ? [
            {
              object_ref_id: REF_A,
              field_definition_id: PRIORITY,
              value_id: VALUE_PRIORITY,
              value_revision: '2',
            },
          ]
        : []
    )
    const read = await executeBoardQueryCellTokens(db, optionInput(), { fence: async () => true })
    expect(queries[1]?.parameters).toContain(PRIORITY)
    expect(read.state).toBe('read')
    if (read.state !== 'read') return
    expect(Object.fromEntries(read.tokens)).toEqual({
      [REF_A]: { [PRIORITY]: { value_id: VALUE_PRIORITY, value_revision: '2' } },
      [REF_B]: { [PRIORITY]: null },
    })
  })

  it('gives it no token and names no revision when the fence fails', async () => {
    const { db, queries } = createRecordingKysely(() => [])
    const read = await executeBoardQueryCellTokens(db, optionInput(), { fence: async () => false })
    expect(read).toEqual({ state: 'fence_failed' })
    expect(queries.some((query) => mentionsRevision(query.sql))).toBe(false)
    expect(queries.some((query) => query.parameters.includes(PRIORITY))).toBe(false)
  })
})

describe('BoardQueryCellTokens fence-pass read', () => {
  it('reads tenant-first on the unique keys, for exactly the page rows and projected fields', () => {
    const { db } = createRecordingKysely(() => [])
    const compiled = compileBoardQueryCellTokens(db, input())
    const object = compiled.objectStatement!.compile()
    const membership = compiled.membershipStatement!.compile()

    expect(object.sql).toBe(
      'select "efv"."object_ref_id" as "object_ref_id", "efv"."field_definition_id" as "field_definition_id", "efv"."id" as "value_id", efv.value_revision::text as "value_revision" from "entity_field_value" as "efv" where "efv"."tenant_id" = $1 and "efv"."object_ref_id" in ($2, $3) and "efv"."field_definition_id" in ($4)'
    )
    expect(object.parameters).toEqual([TENANT, REF_A, REF_B, CODE])

    // Board-local values are keyed by the memberships the row read itself joined; this module
    // never reads `board_membership`, so it cannot find a membership the row path did not.
    expect(membership.sql).toBe(
      'select "bmfv"."board_membership_id" as "board_membership_id", "bmfv"."field_definition_id" as "field_definition_id", "bmfv"."id" as "value_id", bmfv.value_revision::text as "value_revision" from "board_membership_field_value" as "bmfv" where "bmfv"."tenant_id" = $1 and "bmfv"."board_id" = $2 and "bmfv"."board_membership_id" in ($3, $4) and "bmfv"."field_definition_id" in ($5)'
    )
    expect(membership.parameters).toEqual([TENANT, BOARD, MEMBERSHIP_A, MEMBERSHIP_B, STAGE])
    expect(membership.sql).not.toContain('"board_membership" as')
  })

  it('binds only the authenticated tenant: another tenant id never reaches either statement', () => {
    const { db } = createRecordingKysely(() => [])
    const compiled = compileBoardQueryCellTokens(db, input())
    for (const statement of [compiled.objectStatement!, compiled.membershipStatement!]) {
      const { parameters } = statement.compile()
      expect(parameters).not.toContain(OTHER_TENANT)
      expect(parameters.filter((parameter) => parameter === TENANT).length).toBeGreaterThan(0)
    }
  })

  it('reads nothing for an empty page or a page of native fields only', () => {
    const { db } = createRecordingKysely(() => [])
    const empty = compileBoardQueryCellTokens(db, input({ rows: [] }))
    expect(empty.objectStatement).toBeNull()
    expect(empty.membershipStatement).toBeNull()
    const native = compileBoardQueryCellTokens(db, input({ fields: [FIELDS[0]!] }))
    expect(native.objectStatement).toBeNull()
    expect(native.membershipStatement).toBeNull()
  })

  it('never reads a Board-local token without a Board', () => {
    const { db } = createRecordingKysely(() => [])
    const compiled = compileBoardQueryCellTokens(db, input({ boardId: null }))
    expect(compiled.membershipStatement).toBeNull()
    const noMemberships = compileBoardQueryCellTokens(
      db,
      input({
        rows: [
          { object_ref_id: REF_A, board_membership_id: null },
          { object_ref_id: REF_B, board_membership_id: null },
        ],
      })
    )
    expect(noMemberships.membershipStatement).toBeNull()
    expect(compiled.objectStatement).not.toBeNull()
  })

  it('maps found rows to tokens and every unobserved cell to null, per row and field', async () => {
    const { db, queries } = createRecordingKysely((index) => {
      if (index === 2) {
        return [
          {
            object_ref_id: REF_A,
            field_definition_id: CODE,
            value_id: VALUE_A,
            value_revision: '3',
          },
        ]
      }
      if (index === 3) {
        return [
          {
            board_membership_id: MEMBERSHIP_B,
            field_definition_id: STAGE,
            value_id: VALUE_STAGE_B,
            value_revision: '9007199254740993',
          },
        ]
      }
      return []
    })
    let fenceRuns = 0
    const read = await executeBoardQueryCellTokens(db, input(), {
      fence: async (executor) => {
        fenceRuns += 1
        // The probe runs inside the savepoint, as a statement of its own.
        await executor.selectNoFrom((eb) => eb.val(1).as('probe')).execute()
        return true
      },
    })
    expect(fenceRuns).toBe(1)
    expect(queries[0]?.sql).toBe('savepoint board_query_cell_tokens')
    expect(queries.filter((query) => mentionsRevision(query.sql))).toHaveLength(2)
    expect(read.state).toBe('read')
    if (read.state !== 'read') return
    expect(Object.fromEntries(read.tokens)).toEqual({
      [REF_A]: { [CODE]: { value_id: VALUE_A, value_revision: '3' }, [STAGE]: null },
      [REF_B]: {
        [CODE]: null,
        // Beyond Number.MAX_SAFE_INTEGER, untouched: the revision is a decimal string.
        [STAGE]: { value_id: VALUE_STAGE_B, value_revision: '9007199254740993' },
      },
    })
    // Every produced token map is a valid wire `cell_tokens` value.
    for (const [objectRefId, cellTokens] of read.tokens) {
      expect(
        BoardQueryProjectedRowSchema.safeParse({
          object_ref_id: objectRefId,
          record_id: objectRefId,
          cells: {},
          cell_tokens: cellTokens,
        }).success
      ).toBe(true)
    }
  })
})
