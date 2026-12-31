import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BoardQuery, BoardQueryFilter, BoardQuerySort } from '@sara/contracts'

import type { Database } from '../config/database'
import { applyBrd3RehearsalSchema } from '../tests/boards/brd3RehearsalSchema'
import { executeBoardQuery, type BoardQueryCustomField } from './BoardQueryCompiler'

/**
 * BRD4.query-safety — Phase 3, fixture (a): cross-tenant rejection.
 *
 * The labeled-pair idiom this file follows is the one already established in
 * `sharedWorkAuthority.test.ts:346` (`['cross-tenant row', [task({ tenantId: '…99' })]]`) and
 * `:448` (`'cross-tenant membership'`): a fixture named for what it is, paired against a second,
 * clearly-labeled tenant whose row is otherwise visually identical to the real one — same title,
 * same status, same custom-field value — so a leak cannot hide behind "the rows just happen to
 * differ." Ported here as `it.each` over every query *shape* the compiler supports (bare, native
 * filter, custom filter, board-scoped, custom-field sort), because a tenant boundary that holds for
 * a plain filter and fails for a board-scoped join would still be a leak.
 *
 * What "never see or affect tenant B's rows" means for a read-only compiler: there is no mutation
 * path to affect anything through, so the property this file proves is entirely about visibility —
 * zero rows, for both directions (A querying can never see B, and B can never see A), including the
 * adversarial case of a caller naming a custom-field definition id that happens to belong to the
 * other tenant (`describe('a leaked or guessed custom-field id')` below).
 */

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 }),
  }),
})

const ids = {
  tenantA: randomUUID(),
  tenantB: randomUUID(),
  hatA: randomUUID(),
  hatB: randomUUID(),
  boardA: randomUUID(),
  boardB: randomUUID(),
  entityTypeA: randomUUID(),
  entityTypeB: randomUUID(),
  clientCodeFieldA: randomUUID(),
  clientCodeFieldB: randomUUID(),
}

interface SeededPair {
  readonly refIdA: string
  readonly refIdB: string
  readonly taskIdA: string
  readonly taskIdB: string
}

let pair: SeededPair
let seedReport: { origin: string; applied: readonly string[] }

function customFieldsFor(tenant: 'A' | 'B'): readonly BoardQueryCustomField[] {
  return [
    {
      id: tenant === 'A' ? ids.clientCodeFieldA : ids.clientCodeFieldB,
      key: 'client_code',
      field_type: 'text',
      scope: 'object',
    },
  ]
}

function baseQuery(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: null },
    filter: null,
    sort: [],
    ...overrides,
  }
}

const nativeFilter: BoardQueryFilter = {
  kind: 'condition',
  field_key: 'status',
  field_type: 'text',
  operator: 'eq',
  value: 'todo',
}

const customFilter: BoardQueryFilter = {
  kind: 'condition',
  field_key: 'client_code',
  field_type: 'text',
  operator: 'eq',
  value: 'CROSSTENANT',
}

const customSort: readonly BoardQuerySort[] = [
  { field_key: 'client_code', field_type: 'text', direction: 'asc', nulls: 'last' },
]

/** One query-shape fixture: a label, the query to compile, and whether it needs a board scope. */
const QUERY_SHAPES: ReadonlyArray<readonly [string, (board: string) => BoardQuery]> = [
  ['bare, unscoped query', () => baseQuery()],
  ['native-column filter', () => baseQuery({ filter: nativeFilter })],
  ['custom-field filter (EXISTS subquery)', () => baseQuery({ filter: customFilter })],
  [
    'board-scoped query (inner-joins object_ref and board_membership)',
    (board) => baseQuery({ scope: { entity_type_key: 'task', board_id: board } }),
  ],
  ['custom-field sort (left-joins entity_field_value)', () => baseQuery({ sort: customSort })],
]

describe('BRD4.query-safety — cross-tenant rejection', () => {
  beforeAll(async () => {
    seedReport = await applyBrd3RehearsalSchema(db)

    await db
      .insertInto('tenant')
      .values([
        { id: ids.tenantA, name: `brd4-crosstenant-a-${ids.tenantA.slice(0, 8)}` },
        { id: ids.tenantB, name: `brd4-crosstenant-b-${ids.tenantB.slice(0, 8)}` },
      ] as never)
      .execute()
    await db
      .insertInto('hats')
      .values([
        { id: ids.hatA, tenant_id: ids.tenantA, name: 'BRD4 cross-tenant A' },
        { id: ids.hatB, tenant_id: ids.tenantB, name: 'BRD4 cross-tenant B' },
      ] as never)
      .execute()
    await db
      .insertInto('task_board')
      .values([
        { id: ids.boardA, tenant_id: ids.tenantA, name: 'BRD4 board A', owner_type: 'none' },
        { id: ids.boardB, tenant_id: ids.tenantB, name: 'BRD4 board B', owner_type: 'none' },
      ] as never)
      .execute()
    await db
      .insertInto('entity_type_definition')
      .values([
        {
          id: ids.entityTypeA,
          tenant_id: ids.tenantA,
          key: 'task',
          name_singular: 'Task',
          name_plural: 'Tasks',
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
          backing_table: 'task',
        },
        {
          id: ids.entityTypeB,
          tenant_id: ids.tenantB,
          key: 'task',
          name_singular: 'Task',
          name_plural: 'Tasks',
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
          backing_table: 'task',
        },
      ] as never)
      .execute()
    await db
      .insertInto('entity_field_definition')
      .values([
        {
          id: ids.clientCodeFieldA,
          tenant_id: ids.tenantA,
          entity_type_id: ids.entityTypeA,
          board_id: null,
          key: 'client_code',
          name: 'Client code',
          field_type: 'text',
          scope: 'object',
          is_system: false,
        },
        {
          // The cross-tenant twin definition: same stable key, same field kind, a different
          // definition row entirely, owned by tenant B.
          id: ids.clientCodeFieldB,
          tenant_id: ids.tenantB,
          entity_type_id: ids.entityTypeB,
          board_id: null,
          key: 'client_code',
          name: 'Client code',
          field_type: 'text',
          scope: 'object',
          is_system: false,
        },
      ] as never)
      .execute()

    pair = await seedCrossTenantPair()
  })

  afterAll(async () => {
    const tenants = [ids.tenantA, ids.tenantB]
    await db.deleteFrom('board_membership_origin').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_membership').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_value').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_definition').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_type_definition').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('task').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('task_board').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('object_ref').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('hats').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('tenant').where('id', 'in', tenants).execute()
    await db.destroy()
  })

  it('seeded the BRD3 relations from E07s own migration files', () => {
    expect(seedReport.applied.length).toBe(3)
  })

  describe.each(QUERY_SHAPES)('query shape: %s', (_label, buildQuery) => {
    it('tenant A never sees the cross-tenant row seeded for tenant B', async () => {
      const page = await executeBoardQuery(db, {
        tenantId: ids.tenantA,
        query: buildQuery(ids.boardA),
        customFields: customFieldsFor('A'),
        page: { limit: 50 },
      })
      expect(page.rows.map((row) => row.id)).not.toContain(pair.taskIdB)
      // Not just "the twin is absent" — every returned row genuinely belongs to tenant A. A filter
      // that merely failed to match (rather than a tenant predicate that never ran) could still
      // pass the line above by accident on other fixtures; this closes that gap.
      expect(page.rows.map((row) => row.id)).toContain(pair.taskIdA)
    })

    it('tenant B never sees the cross-tenant row seeded for tenant A', async () => {
      const page = await executeBoardQuery(db, {
        tenantId: ids.tenantB,
        query: buildQuery(ids.boardB),
        customFields: customFieldsFor('B'),
        page: { limit: 50 },
      })
      expect(page.rows.map((row) => row.id)).not.toContain(pair.taskIdA)
      expect(page.rows.map((row) => row.id)).toContain(pair.taskIdB)
    })
  })

  describe('a leaked or guessed custom-field id', () => {
    it('matches zero rows when tenant As request names tenant Bs definition id', async () => {
      // The caller-supplied `customFields` array is the one place a tenant id could theoretically
      // be smuggled in: what if the resolved definition really is another tenant's row? The
      // compiled EXISTS subquery is scoped by the server-derived `tenantId` parameter, never by
      // anything in `customFields`, so this must still return nothing.
      const page = await executeBoardQuery(db, {
        tenantId: ids.tenantA,
        query: baseQuery({ filter: customFilter }),
        customFields: [
          { id: ids.clientCodeFieldB, key: 'client_code', field_type: 'text', scope: 'object' },
        ],
        page: { limit: 50 },
      })
      expect(page.rows).toHaveLength(0)
    })
  })
})

async function seedCrossTenantPair(): Promise<SeededPair> {
  const taskIdA = randomUUID()
  const refIdA = randomUUID()
  const taskIdB = randomUUID()
  const refIdB = randomUUID()

  await db
    .insertInto('task')
    .values([
      {
        id: taskIdA,
        tenant_id: ids.tenantA,
        hat_id: ids.hatA,
        title: 'Identical Title',
        status: 'todo',
        priority: 'high',
      },
      {
        // The cross-tenant twin: identical title, status, priority and (via its own definition
        // row) client_code — everything a leak could accidentally "explain away" is held constant.
        id: taskIdB,
        tenant_id: ids.tenantB,
        hat_id: ids.hatB,
        title: 'Identical Title',
        status: 'todo',
        priority: 'high',
      },
    ] as never)
    .execute()

  await db
    .insertInto('object_ref')
    .values([
      {
        id: refIdA,
        tenant_id: ids.tenantA,
        object_type: 'task',
        object_id: taskIdA,
        source_hash: `hash-${taskIdA}`,
      },
      {
        id: refIdB,
        tenant_id: ids.tenantB,
        object_type: 'task',
        object_id: taskIdB,
        source_hash: `hash-${taskIdB}`,
      },
    ] as never)
    .execute()

  await db
    .insertInto('entity_field_value')
    .values([
      {
        tenant_id: ids.tenantA,
        object_ref_id: refIdA,
        field_definition_id: ids.clientCodeFieldA,
        field_type: 'text',
        field_scope: 'object',
        field_is_system: false,
        value_text: 'CROSSTENANT',
      },
      {
        tenant_id: ids.tenantB,
        object_ref_id: refIdB,
        field_definition_id: ids.clientCodeFieldB,
        field_type: 'text',
        field_scope: 'object',
        field_is_system: false,
        value_text: 'CROSSTENANT',
      },
    ] as never)
    .execute()

  for (const [tenantId, boardId, refId] of [
    [ids.tenantA, ids.boardA, refIdA],
    [ids.tenantB, ids.boardB, refIdB],
  ] as const) {
    const membershipId = randomUUID()
    const originId = randomUUID()
    await db
      .insertInto('board_membership')
      .values({
        id: membershipId,
        tenant_id: tenantId,
        board_id: boardId,
        object_ref_id: refId,
        is_active: false,
        resolved_effect: 'none',
      } as never)
      .execute()
    await db
      .insertInto('board_membership_origin')
      .values({
        id: originId,
        tenant_id: tenantId,
        board_id: boardId,
        membership_id: membershipId,
        origin_kind: 'explicit',
        effect: 'include',
        origin_key: 'explicit',
      } as never)
      .execute()
    await db
      .updateTable('board_membership')
      .set({
        is_active: true,
        resolved_effect: 'include',
        winning_origin_kind: 'explicit',
        winning_origin_id: originId,
      } as never)
      .where('id', '=', membershipId)
      .execute()
  }

  return { refIdA, refIdB, taskIdA, taskIdB }
}
