import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../config/database'
import { applyBrd3RehearsalSchema } from '../tests/boards/brd3RehearsalSchema'
import {
  BoardQueryCompileError,
  executeBoardQuery,
  type BoardQueryCustomField,
  type BoardQueryProjectionField,
} from './BoardQueryCompiler'
import { EntityValueService } from './EntityValueService'
import type { BoardQuery, BoardQueryFilter, BoardQuerySort } from '@sara/contracts'

/**
 * The Query Engine compiler against real PostgreSQL.
 *
 * `BoardQueryCompiler.test.ts` and `.security.test.ts` assert on the compiled statement; they
 * cannot tell whether that statement *answers correctly*. This file executes it. It runs on a
 * disposable rehearsal database — `pnpm test-db run --mode schema-v1 -- pnpm --filter @sara/core
 * test:integration -- src/services/BoardQueryCompiler.integration.test.ts` — never on a shared one,
 * and it seeds the eight BRD3 relations from 's own migration files through
 * `applyBrd3RehearsalSchema` (see that module for exactly what is and is not executed verbatim).
 *
 * The pagination cases are the reason this file exists rather than being folded into the compiled
 * SQL suite: "a visibility change between two pages neither duplicates nor skips a row" is a claim
 * about what the database returns across two statements, and no amount of SQL-text inspection
 * settles it.
 */

const ids = {
  tenant: randomUUID(),
  otherTenant: randomUUID(),
  hat: randomUUID(),
  otherHat: randomUUID(),
  board: randomUUID(),
  otherBoard: randomUUID(),
  entityType: randomUUID(),
  titleField: randomUUID(),
  clientCodeField: randomUUID(),
  storyPointsField: randomUUID(),
  localNoteField: randomUUID(),
  localDateField: randomUUID(),
  otherLocalNoteField: randomUUID(),
  otherEntityType: randomUUID(),
  otherClientCodeField: randomUUID(),
}

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 }),
  }),
})

const customFields: readonly BoardQueryCustomField[] = [
  { id: ids.clientCodeField, key: 'client_code', field_type: 'text', scope: 'object' },
  { id: ids.storyPointsField, key: 'story_points', field_type: 'number', scope: 'object' },
  {
    id: ids.localNoteField,
    key: 'local_note',
    field_type: 'text',
    scope: 'board_membership',
    board_id: ids.board,
  },
  {
    id: ids.localDateField,
    key: 'qa_day',
    field_type: 'date',
    scope: 'board_membership',
    board_id: ids.board,
  },
]

const projectionFields: readonly BoardQueryProjectionField[] = [
  {
    id: ids.titleField,
    key: 'title',
    name: 'Title',
    field_type: 'text',
    scope: 'object',
    is_system: true,
    native_column: 'title',
  },
  {
    id: ids.clientCodeField,
    key: 'client_code',
    name: 'Client code',
    field_type: 'text',
    scope: 'object',
    is_system: false,
    native_column: null,
  },
  {
    id: ids.localNoteField,
    key: 'local_note',
    name: 'Local note',
    field_type: 'text',
    scope: 'board_membership',
    is_system: false,
    native_column: null,
  },
]

/** One seeded task, with the values the assertions below reason about. */
interface SeededTask {
  readonly id: string
  readonly title: string
  readonly status: string
  readonly priority: string
  readonly dueDate: Date | null
  readonly clientCode: string | null
  readonly refId: string
  readonly onBoard: boolean
  readonly tenantId: string
  readonly membershipId: string | null
}

const seeded: SeededTask[] = []

function query(overrides: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: null },
    filter: null,
    sort: [],
    ...overrides,
  }
}

async function run(input: {
  query: BoardQuery
  tenantId?: string
  limit?: number
  pageState?: import('./BoardQueryCompiler').BoardQueryValidatedPageState | null
  projectionFields?: readonly BoardQueryProjectionField[]
}) {
  return executeBoardQuery(db, {
    tenantId: input.tenantId ?? ids.tenant,
    query: input.query,
    customFields,
    projectionFields: input.projectionFields,
    page: { limit: input.limit ?? 50, page_state: input.pageState ?? null },
  })
}

async function seedTask(input: {
  tenantId: string
  hatId: string
  title: string
  status?: string
  priority?: string
  dueDate?: Date | null
  clientCode?: string | null
  /** Which tenant's `client_code` definition the value row points at. */
  clientCodeFieldId?: string
  storyPoints?: number | null
  onBoard?: boolean
}): Promise<SeededTask> {
  const taskId = randomUUID()
  const refId = randomUUID()
  const status = input.status ?? 'todo'
  const priority = input.priority ?? 'medium'
  const dueDate = input.dueDate ?? null

  await db
    .insertInto('task')
    .values({
      id: taskId,
      tenant_id: input.tenantId,
      hat_id: input.hatId,
      title: input.title,
      status,
      priority,
      due_date: dueDate,
    } as never)
    .execute()

  await db
    .insertInto('object_ref')
    .values({
      id: refId,
      tenant_id: input.tenantId,
      object_type: 'task',
      object_id: taskId,
      source_hash: `hash-${taskId}`,
    } as never)
    .execute()

  if (input.clientCode != null) {
    await db
      .insertInto('entity_field_value')
      .values({
        tenant_id: input.tenantId,
        object_ref_id: refId,
        field_definition_id: input.clientCodeFieldId ?? ids.clientCodeField,
        field_type: 'text',
        field_scope: 'object',
        field_is_system: false,
        value_text: input.clientCode,
      } as never)
      .execute()
  }
  if (input.storyPoints != null) {
    await db
      .insertInto('entity_field_value')
      .values({
        tenant_id: input.tenantId,
        object_ref_id: refId,
        field_definition_id: ids.storyPointsField,
        field_type: 'number',
        field_scope: 'object',
        field_is_system: false,
        value_number: input.storyPoints,
      } as never)
      .execute()
  }

  let membershipId: string | null = null
  if (input.onBoard === true) {
    // `board_membership` and `board_membership_origin` reference each other, and the resolution
    // shape check forbids naming a winning origin before one exists. Insert unresolved, add the
    // origin, then resolve — the same order BoardMembershipService uses.
    membershipId = randomUUID()
    const originId = randomUUID()
    await db
      .insertInto('board_membership')
      .values({
        id: membershipId,
        tenant_id: input.tenantId,
        board_id: ids.board,
        object_ref_id: refId,
        is_active: false,
        resolved_effect: 'none',
      } as never)
      .execute()
    await db
      .insertInto('board_membership_origin')
      .values({
        id: originId,
        tenant_id: input.tenantId,
        board_id: ids.board,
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

  const row: SeededTask = {
    id: taskId,
    title: input.title,
    status,
    priority,
    dueDate,
    clientCode: input.clientCode ?? null,
    refId,
    onBoard: input.onBoard === true,
    tenantId: input.tenantId,
    membershipId,
  }
  seeded.push(row)
  return row
}

let seedReport: { origin: string; ref: string | null; applied: readonly string[] }

describe('BoardQueryCompiler against a real disposable PostgreSQL', () => {
  beforeAll(async () => {
    seedReport = await applyBrd3RehearsalSchema(db)

    await db
      .insertInto('tenant')
      .values([
        { id: ids.tenant, name: `brd4-${ids.tenant.slice(0, 8)}` },
        { id: ids.otherTenant, name: `brd4-${ids.otherTenant.slice(0, 8)}` },
      ] as never)
      .execute()
    await db
      .insertInto('hats')
      .values([
        { id: ids.hat, tenant_id: ids.tenant, name: 'BRD4 query engine' },
        { id: ids.otherHat, tenant_id: ids.otherTenant, name: 'BRD4 other tenant' },
      ] as never)
      .execute()
    await db
      .insertInto('task_board')
      .values([
        {
          id: ids.board,
          tenant_id: ids.tenant,
          name: 'BRD4 board',
          owner_type: 'none',
        },
        {
          id: ids.otherBoard,
          tenant_id: ids.tenant,
          name: 'BRD4 other board',
          owner_type: 'none',
        },
      ] as never)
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
    await db
      .insertInto('entity_type_definition')
      .values({
        id: ids.otherEntityType,
        tenant_id: ids.otherTenant,
        key: 'task',
        name_singular: 'Task',
        name_plural: 'Tasks',
        entity_kind: 'system',
        backing_type: 'native_table',
        backing_object_type: 'task',
        backing_table: 'task',
      } as never)
      .execute()
    await db
      .insertInto('entity_field_definition')
      .values([
        {
          id: ids.titleField,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'title',
          name: 'Title',
          field_type: 'text',
          scope: 'object',
          is_system: true,
          native_column: 'title',
        },
        {
          id: ids.clientCodeField,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'client_code',
          name: 'Client code',
          field_type: 'text',
          scope: 'object',
          is_system: false,
        },
        {
          id: ids.storyPointsField,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'story_points',
          name: 'Story points',
          field_type: 'number',
          scope: 'object',
          is_system: false,
        },
        {
          id: ids.localNoteField,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: ids.board,
          key: 'local_note',
          name: 'Local note',
          field_type: 'text',
          scope: 'board_membership',
          is_system: false,
        },
        {
          id: ids.localDateField,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: ids.board,
          key: 'qa_day',
          name: 'QA day',
          field_type: 'date',
          scope: 'board_membership',
          is_system: false,
        },
        {
          id: ids.otherLocalNoteField,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: ids.otherBoard,
          key: 'local_note',
          name: 'Other local note',
          field_type: 'text',
          scope: 'board_membership',
          is_system: false,
        },
        {
          // The cross-tenant pole: the same stable key, a different definition row, a different
          // tenant. The composite foreign key on `entity_field_value` makes anything else
          // unrepresentable, which is itself part of what this suite reads.
          id: ids.otherClientCodeField,
          tenant_id: ids.otherTenant,
          entity_type_id: ids.otherEntityType,
          board_id: null,
          key: 'client_code',
          name: 'Client code',
          field_type: 'text',
          scope: 'object',
          is_system: false,
        },
      ] as never)
      .execute()

    // Deliberately unordered inserts, so nothing below can pass on insertion order.
    await seedTask({
      tenantId: ids.tenant,
      hatId: ids.hat,
      title: 'Charlie',
      status: 'todo',
      priority: 'high',
      dueDate: new Date('2026-03-01T00:00:00.000Z'),
      clientCode: 'ACME',
      storyPoints: 5,
      onBoard: true,
    })
    await seedTask({
      tenantId: ids.tenant,
      hatId: ids.hat,
      title: 'Alpha',
      status: 'todo',
      priority: 'high',
      dueDate: null,
      clientCode: 'ACME',
      onBoard: true,
    })
    await seedTask({
      tenantId: ids.tenant,
      hatId: ids.hat,
      title: 'Bravo',
      status: 'done',
      priority: 'low',
      dueDate: new Date('2026-01-15T00:00:00.000Z'),
      clientCode: 'GLOBEX',
      storyPoints: 13,
      onBoard: false,
    })
    await seedTask({
      tenantId: ids.tenant,
      hatId: ids.hat,
      title: 'Delta',
      status: 'todo',
      priority: 'high',
      dueDate: new Date('2026-02-01T00:00:00.000Z'),
      clientCode: null,
      onBoard: true,
    })
    // The cross-tenant pole: identical in every visible respect, different tenant.
    await seedTask({
      tenantId: ids.otherTenant,
      hatId: ids.otherHat,
      title: 'Charlie',
      status: 'todo',
      priority: 'high',
      dueDate: new Date('2026-03-01T00:00:00.000Z'),
      clientCode: 'ACME',
      clientCodeFieldId: ids.otherClientCodeField,
    })

    const charlie = seeded.find(
      (row) => row.tenantId === ids.tenant && row.title === 'Charlie'
    ) as SeededTask
    await db
      .insertInto('board_membership_field_value')
      .values({
        tenant_id: ids.tenant,
        board_id: ids.board,
        board_membership_id: charlie.membershipId,
        field_definition_id: ids.localNoteField,
        field_type: 'text',
        field_scope: 'board_membership',
        field_board_id: ids.board,
        value_text: 'Visible only on BRD4 board',
      } as never)
      .execute()
    await db
      .insertInto('board_membership_field_value')
      .values({
        tenant_id: ids.tenant,
        board_id: ids.board,
        board_membership_id: charlie.membershipId,
        field_definition_id: ids.localDateField,
        field_type: 'date',
        field_scope: 'board_membership',
        field_board_id: ids.board,
        value_date: '2026-10-07',
      } as never)
      .execute()

    // Delta has a second membership and value on another Board. A projection through `ids.board`
    // must still return NULL for its `ids.localNoteField` cell rather than crossing either Board
    // identity in the membership-value join.
    const delta = seeded.find(
      (row) => row.tenantId === ids.tenant && row.title === 'Delta'
    ) as SeededTask
    const otherMembershipId = randomUUID()
    const otherOriginId = randomUUID()
    await db
      .insertInto('board_membership')
      .values({
        id: otherMembershipId,
        tenant_id: ids.tenant,
        board_id: ids.otherBoard,
        object_ref_id: delta.refId,
        is_active: false,
        resolved_effect: 'none',
      } as never)
      .execute()
    await db
      .insertInto('board_membership_origin')
      .values({
        id: otherOriginId,
        tenant_id: ids.tenant,
        board_id: ids.otherBoard,
        membership_id: otherMembershipId,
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
        winning_origin_id: otherOriginId,
      } as never)
      .where('id', '=', otherMembershipId)
      .execute()
    await db
      .insertInto('board_membership_field_value')
      .values({
        tenant_id: ids.tenant,
        board_id: ids.otherBoard,
        board_membership_id: otherMembershipId,
        field_definition_id: ids.otherLocalNoteField,
        field_type: 'text',
        field_scope: 'board_membership',
        field_board_id: ids.otherBoard,
        value_text: 'Must not leak across Boards',
      } as never)
      .execute()
  })

  afterAll(async () => {
    const tenants = [ids.tenant, ids.otherTenant]
    // Dependency order, not alphabetical: every one of these references the next.
    await db.deleteFrom('board_membership_origin').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_membership_field_value').where('tenant_id', 'in', tenants).execute()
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
    expect(['database/migrations', 'git-show']).toContain(seedReport.origin)
  })

  it('reads one Board-bound custom record through its title, typed value and canonical identity', async () => {
    const custom = {
      type: randomUUID(),
      titleField: randomUUID(),
      scoreField: randomUUID(),
      board: randomUUID(),
      record: randomUUID(),
      membership: randomUUID(),
      origin: randomUUID(),
    }
    await db
      .insertInto('entity_type_definition')
      .values({
        id: custom.type,
        tenant_id: ids.tenant,
        key: `client_${custom.type.slice(0, 8)}`,
        name_singular: 'Client',
        name_plural: 'Clients',
        entity_kind: 'custom',
        backing_type: 'generic_record',
        title_field_id: null,
      } as never)
      .execute()
    await db
      .insertInto('entity_field_definition')
      .values([
        {
          id: custom.titleField,
          tenant_id: ids.tenant,
          entity_type_id: custom.type,
          key: 'name',
          name: 'Name',
          field_type: 'text',
          scope: 'object',
          is_system: false,
          is_required: true,
        },
        {
          id: custom.scoreField,
          tenant_id: ids.tenant,
          entity_type_id: custom.type,
          key: 'score',
          name: 'Score',
          field_type: 'number',
          scope: 'object',
          is_system: false,
        },
      ] as never)
      .execute()
    await db
      .updateTable('entity_type_definition')
      .set({ title_field_id: custom.titleField })
      .where('id', '=', custom.type)
      .execute()
    await db
      .insertInto('task_board')
      .values({
        id: custom.board,
        tenant_id: ids.tenant,
        name: 'Clients',
        owner_type: 'none',
        primary_entity_type_id: custom.type,
      } as never)
      .execute()
    await db
      .insertInto('custom_entity_record')
      .values({
        id: custom.record,
        tenant_id: ids.tenant,
        entity_type_id: custom.type,
        title: 'Acme',
        created_by_type: 'system',
      } as never)
      .execute()
    const objectRef = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', ids.tenant)
      .where('object_type', '=', 'custom_entity_record')
      .where('object_id', '=', custom.record)
      .executeTakeFirstOrThrow()
    await db
      .insertInto('entity_field_value')
      .values({
        tenant_id: ids.tenant,
        object_ref_id: objectRef.id,
        field_definition_id: custom.scoreField,
        field_type: 'number',
        field_scope: 'object',
        field_is_system: false,
        value_number: 7,
      } as never)
      .execute()
    await db
      .insertInto('board_membership')
      .values({
        id: custom.membership,
        tenant_id: ids.tenant,
        board_id: custom.board,
        object_ref_id: objectRef.id,
        is_active: false,
        resolved_effect: 'none',
      } as never)
      .execute()
    await db
      .insertInto('board_membership_origin')
      .values({
        id: custom.origin,
        tenant_id: ids.tenant,
        board_id: custom.board,
        membership_id: custom.membership,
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
        winning_origin_id: custom.origin,
      } as never)
      .where('id', '=', custom.membership)
      .execute()

    const customQuery: BoardQuery = {
      scope: { entity_type_key: `client_${custom.type.slice(0, 8)}`, board_id: custom.board },
      filter: {
        kind: 'condition',
        field_key: 'score',
        field_type: 'number',
        operator: 'gte',
        value: 4,
      },
      sort: [{ field_key: 'score', field_type: 'number', direction: 'desc', nulls: 'last' }],
      projection: {
        row_mode: 'projected',
        fields: [
          { scope: 'object', field_id: custom.titleField },
          { scope: 'object', field_id: custom.scoreField },
        ],
        include_membership: true,
      },
    }
    const queryInput = (tenantId: string) => ({
      tenantId,
      query: customQuery,
      customEntity: { id: custom.type, titleFieldId: custom.titleField, titleFieldKey: 'name' },
      customFields: [
        {
          id: custom.scoreField,
          key: 'score',
          field_type: 'number' as const,
          scope: 'object' as const,
        },
      ],
      projectionFields: [
        {
          id: custom.titleField,
          key: 'name',
          name: 'Name',
          field_type: 'text' as const,
          scope: 'object' as const,
          is_system: false,
          native_column: null,
        },
        {
          id: custom.scoreField,
          key: 'score',
          name: 'Score',
          field_type: 'number' as const,
          scope: 'object' as const,
          is_system: false,
          native_column: null,
        },
      ],
    })
    const runtime = (tenantId: string) => {
      const pool = new pg.Pool({
        connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL,
        max: 1,
      })
      pool.on('connect', (client) => {
        void client.query('SET ROLE sara_app')
        void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [tenantId])
        void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
      })
      return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
    }
    const allowed = runtime(ids.tenant)
    const denied = runtime(ids.otherTenant)
    try {
      const page = await executeBoardQuery(allowed, queryInput(ids.tenant))
      expect(page.rows).toEqual([
        {
          object_ref_id: objectRef.id,
          record_id: custom.record,
          cells: {
            [custom.titleField]: { text: 'Acme' },
            [custom.scoreField]: { number: 7 },
          },
        },
      ])
      expect(page.row_membership_ids).toEqual([custom.membership])
      expect((await executeBoardQuery(denied, queryInput(ids.otherTenant))).rows).toEqual([])
    } finally {
      await allowed.destroy()
      await denied.destroy()
      // This fixture's type points at its title definition, while the wider suite's teardown
      // removes definitions first. Release that pointer and this fixture's own Board/ref rows.
      await db.deleteFrom('board_membership_origin').where('id', '=', custom.origin).execute()
      await db.deleteFrom('board_membership').where('id', '=', custom.membership).execute()
      await db.deleteFrom('entity_field_value').where('object_ref_id', '=', objectRef.id).execute()
      await db.deleteFrom('custom_entity_record').where('id', '=', custom.record).execute()
      await db.deleteFrom('object_ref').where('id', '=', objectRef.id).execute()
      await db.deleteFrom('task_board').where('id', '=', custom.board).execute()
      await db
        .updateTable('entity_type_definition')
        .set({ title_field_id: null })
        .where('id', '=', custom.type)
        .execute()
    }
  })

  describe('native columns', () => {
    it('returns only this tenants rows, and the cross-tenant twin is not among them', async () => {
      const page = await run({ query: query() })
      const titles = page.rows.map((row) => row.title).sort()
      expect(titles).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta'])
      const otherTenantIds = seeded
        .filter((row) => row.tenantId === ids.otherTenant)
        .map((row) => row.id)
      for (const rowId of otherTenantIds) {
        expect(page.rows.map((row) => row.id)).not.toContain(rowId)
      }
    })

    it('answers the same query for the other tenant with only its own row', async () => {
      const page = await run({ query: query(), tenantId: ids.otherTenant })
      expect(page.rows.map((row) => row.title)).toEqual(['Charlie'])
    })

    it('filters on a native column', async () => {
      const page = await run({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'status',
            field_type: 'text',
            operator: 'eq',
            value: 'todo',
          } as BoardQueryFilter,
        }),
      })
      expect(page.rows.map((row) => row.title).sort()).toEqual(['Alpha', 'Charlie', 'Delta'])
    })

    it('matches a contains filter case-insensitively and literally', async () => {
      const page = await run({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'title',
            field_type: 'text',
            operator: 'contains',
            value: 'rav',
          } as BoardQueryFilter,
        }),
      })
      expect(page.rows.map((row) => row.title)).toEqual(['Bravo'])

      const wildcard = await run({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'title',
            field_type: 'text',
            operator: 'contains',
            value: '%',
          } as BoardQueryFilter,
        }),
      })
      // An unescaped `%` would match every row; escaped, it matches none.
      expect(wildcard.rows).toHaveLength(0)
    })

    it('excludes missing/empty native values from neq/not_in unless is_empty is explicit', async () => {
      const missingDate = await run({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'due_date',
            field_type: 'datetime',
            operator: 'neq',
            value: '2026-03-01T00:00:00.000Z',
          },
        }),
      })
      expect(missingDate.rows.map((row) => row.title).sort()).toEqual(['Bravo', 'Delta'])

      const alpha = seeded.find(
        (row) => row.tenantId === ids.tenant && row.title === 'Alpha'
      ) as SeededTask
      await db.updateTable('task').set({ title: '' }).where('id', '=', alpha.id).execute()
      const condition = (operator: 'neq' | 'not_in'): BoardQueryFilter =>
        operator === 'not_in'
          ? {
              kind: 'condition',
              field_key: 'title',
              field_type: 'text',
              operator: 'not_in',
              values: ['Charlie'],
            }
          : {
              kind: 'condition',
              field_key: 'title',
              field_type: 'text',
              operator: 'neq',
              value: 'Charlie',
            }
      try {
        for (const operator of ['neq', 'not_in'] as const) {
          const page = await run({ query: query({ filter: condition(operator) }) })
          expect(page.rows.map((row) => row.title).sort()).toEqual(['Bravo', 'Delta'])
        }

        const empty = await run({
          query: query({
            filter: {
              kind: 'condition',
              field_key: 'title',
              field_type: 'text',
              operator: 'is_empty',
            } as BoardQueryFilter,
          }),
        })
        expect(empty.rows.map((row) => row.id)).toEqual([alpha.id])

        const explicitOr = await run({
          query: query({
            filter: {
              kind: 'group',
              operator: 'or',
              filters: [
                condition('neq'),
                {
                  kind: 'condition',
                  field_key: 'title',
                  field_type: 'text',
                  operator: 'is_empty',
                },
              ],
            },
          }),
        })
        expect(explicitOr.rows.map((row) => row.id).sort()).toEqual(
          seeded
            .filter((row) => row.tenantId === ids.tenant && row.title !== 'Charlie')
            .map((row) => row.id)
            .sort()
        )
      } finally {
        await db.updateTable('task').set({ title: 'Alpha' }).where('id', '=', alpha.id).execute()
      }
    })
  })

  describe('typed custom-field values in entity_field_value', () => {
    it('filters on a custom text value', async () => {
      const page = await run({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'client_code',
            field_type: 'text',
            operator: 'eq',
            value: 'ACME',
          } as BoardQueryFilter,
        }),
      })
      expect(page.rows.map((row) => row.title).sort()).toEqual(['Alpha', 'Charlie'])
    })

    it('filters on a custom number value with a range operator', async () => {
      const page = await run({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'story_points',
            field_type: 'number',
            operator: 'gte',
            value: 10,
          } as BoardQueryFilter,
        }),
      })
      expect(page.rows.map((row) => row.title)).toEqual(['Bravo'])
    })

    it('does not read another tenants value row for the same stable key', async () => {
      const page = await run({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'client_code',
            field_type: 'text',
            operator: 'eq',
            value: 'ACME',
          } as BoardQueryFilter,
        }),
        tenantId: ids.otherTenant,
      })
      // The other tenant's task does carry `client_code = ACME` — but against its own definition
      // row, and the compiler binds *this* caller's definition id. The key collides; the id does
      // not, so nothing leaks in either direction.
      expect(page.rows).toHaveLength(0)
    })

    it('treats "no value row" as empty, the same way a NULL native column is empty', async () => {
      const nativeEmpty = await run({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'due_date',
            field_type: 'datetime',
            operator: 'is_empty',
          } as BoardQueryFilter,
        }),
      })
      const customEmpty = await run({
        query: query({
          filter: {
            kind: 'condition',
            field_key: 'client_code',
            field_type: 'text',
            operator: 'is_empty',
          } as BoardQueryFilter,
        }),
      })
      expect(nativeEmpty.rows.map((row) => row.title)).toEqual(['Alpha'])
      expect(customEmpty.rows.map((row) => row.title)).toEqual(['Delta'])
    })

    it('excludes a missing custom value from neq/not_in unless is_empty is explicit', async () => {
      const condition = (operator: 'neq' | 'not_in'): BoardQueryFilter =>
        operator === 'not_in'
          ? {
              kind: 'condition',
              field_key: 'client_code',
              field_type: 'text',
              operator: 'not_in',
              values: ['ACME'],
            }
          : {
              kind: 'condition',
              field_key: 'client_code',
              field_type: 'text',
              operator: 'neq',
              value: 'ACME',
            }
      for (const operator of ['neq', 'not_in'] as const) {
        const page = await run({ query: query({ filter: condition(operator) }) })
        expect(page.rows.map((row) => row.title)).toEqual(['Bravo'])
      }

      const explicitOr = await run({
        query: query({
          filter: {
            kind: 'group',
            operator: 'or',
            filters: [
              condition('neq'),
              {
                kind: 'condition',
                field_key: 'client_code',
                field_type: 'text',
                operator: 'is_empty',
              },
            ],
          },
        }),
      })
      expect(explicitOr.rows.map((row) => row.title).sort()).toEqual(['Bravo', 'Delta'])
    })

    it('does not multiply rows when a custom field is also the sort key', async () => {
      const page = await run({
        query: query({
          sort: [{ field_key: 'client_code', field_type: 'text', direction: 'asc', nulls: 'last' }],
        }),
      })
      expect(page.rows).toHaveLength(4)
      expect(new Set(page.rows.map((row) => row.id)).size).toBe(4)
    })

    it('sorts by a custom value with the requested NULL placement', async () => {
      const last = await run({
        query: query({
          sort: [{ field_key: 'client_code', field_type: 'text', direction: 'asc', nulls: 'last' }],
        }),
      })
      expect(last.rows.at(-1)?.title).toBe('Delta')
      const first = await run({
        query: query({
          sort: [
            { field_key: 'client_code', field_type: 'text', direction: 'asc', nulls: 'first' },
          ],
        }),
      })
      expect(first.rows.at(0)?.title).toBe('Delta')
    })
  })

  describe('typed Board-local values in board_membership_field_value', () => {
    it('filters only the row whose authorized membership carries the matching value', async () => {
      const page = await run({
        query: query({
          scope: { entity_type_key: 'task', board_id: ids.board },
          filter: {
            kind: 'condition',
            field_key: 'local_note',
            field_type: 'text',
            operator: 'eq',
            value: 'Visible only on BRD4 board',
          } as BoardQueryFilter,
        }),
      })
      expect(page.rows.map((row) => row.title)).toEqual(['Charlie'])
    })

    it('excludes a missing local value from neq/not_in unless is_empty is explicit', async () => {
      const alpha = seeded.find(
        (row) => row.tenantId === ids.tenant && row.onBoard && row.title === 'Alpha'
      ) as SeededTask
      await db
        .insertInto('board_membership_field_value')
        .values({
          tenant_id: ids.tenant,
          board_id: ids.board,
          board_membership_id: alpha.membershipId,
          field_definition_id: ids.localNoteField,
          field_type: 'text',
          field_scope: 'board_membership',
          field_board_id: ids.board,
          value_text: 'Another local note',
        } as never)
        .execute()

      const condition = (operator: 'neq' | 'not_in'): BoardQueryFilter =>
        operator === 'not_in'
          ? {
              kind: 'condition',
              field_key: 'local_note',
              field_type: 'text',
              operator: 'not_in',
              values: ['Visible only on BRD4 board'],
            }
          : {
              kind: 'condition',
              field_key: 'local_note',
              field_type: 'text',
              operator: 'neq',
              value: 'Visible only on BRD4 board',
            }
      try {
        for (const operator of ['neq', 'not_in'] as const) {
          const page = await run({
            query: query({
              scope: { entity_type_key: 'task', board_id: ids.board },
              filter: condition(operator),
            }),
          })
          expect(page.rows.map((row) => row.title)).toEqual(['Alpha'])
        }

        const empty = await run({
          query: query({
            scope: { entity_type_key: 'task', board_id: ids.board },
            filter: {
              kind: 'condition',
              field_key: 'local_note',
              field_type: 'text',
              operator: 'is_empty',
            },
          }),
        })
        expect(empty.rows.map((row) => row.title)).toEqual(['Delta'])

        const explicitOr = await run({
          query: query({
            scope: { entity_type_key: 'task', board_id: ids.board },
            filter: {
              kind: 'group',
              operator: 'or',
              filters: [
                condition('neq'),
                {
                  kind: 'condition',
                  field_key: 'local_note',
                  field_type: 'text',
                  operator: 'is_empty',
                },
              ],
            },
          }),
        })
        expect(explicitOr.rows.map((row) => row.title).sort()).toEqual(['Alpha', 'Delta'])
      } finally {
        await db
          .deleteFrom('board_membership_field_value')
          .where('tenant_id', '=', ids.tenant)
          .where('board_id', '=', ids.board)
          .where('board_membership_id', '=', alpha.membershipId as string)
          .where('field_definition_id', '=', ids.localNoteField)
          .execute()
      }
    })

    it('pages across local values and NULLs without duplicates or omissions', async () => {
      const sorted = query({
        scope: { entity_type_key: 'task', board_id: ids.board },
        sort: [
          {
            field_key: 'local_note',
            field_type: 'text',
            direction: 'asc',
            nulls: 'last',
          },
        ],
      })
      const seen: string[] = []
      let pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState | null = null
      do {
        const page = await run({ query: sorted, limit: 1, pageState })
        seen.push(...page.rows.map((row) => String(row.id)))
        pageState = page.next_page_state
      } while (pageState !== null)

      const expected = seeded
        .filter((row) => row.tenantId === ids.tenant && row.onBoard)
        .map((row) => row.id)
        .sort()
      const charlie = seeded.find(
        (row) => row.tenantId === ids.tenant && row.onBoard && row.title === 'Charlie'
      ) as SeededTask
      const expectedOrder = [
        charlie.id,
        ...seeded
          .filter((row) => row.tenantId === ids.tenant && row.onBoard && row.id !== charlie.id)
          .sort((left, right) => left.refId.localeCompare(right.refId))
          .map((row) => row.id),
      ]
      expect([...seen].sort()).toEqual(expected)
      expect(seen).toEqual(expectedOrder)
      expect(new Set(seen).size).toBe(seen.length)
      expect(seen).toHaveLength(3)
    })

    it('refuses a Board-local sort definition owned by another Board', async () => {
      await expect(
        executeBoardQuery(db, {
          tenantId: ids.tenant,
          query: query({
            scope: { entity_type_key: 'task', board_id: ids.board },
            sort: [
              {
                field_key: 'other_local_note',
                field_type: 'text',
                direction: 'asc',
                nulls: 'last',
              },
            ],
          }),
          customFields: [
            ...customFields,
            {
              id: ids.otherLocalNoteField,
              key: 'other_local_note',
              field_type: 'text',
              scope: 'board_membership',
              board_id: ids.otherBoard,
            },
          ],
          page: { limit: 1, page_state: null },
        })
      ).rejects.toMatchObject({ code: 'unknown_field' })
    })
  })

  describe('projected rows', () => {
    it('keeps a stored Board DATE on its calendar day in the query and value reads', async () => {
      const charlie = seeded.find(
        (row) => row.tenantId === ids.tenant && row.title === 'Charlie'
      ) as SeededTask
      const dateField = {
        id: ids.localDateField,
        key: 'qa_day',
        name: 'QA day',
        field_type: 'date',
        scope: 'board_membership',
        is_system: false,
        native_column: null,
      } as const
      const page = await run({
        query: query({
          scope: { entity_type_key: 'task', board_id: ids.board, object_ref_id: charlie.refId },
          projection: {
            row_mode: 'projected',
            include_membership: true,
            fields: [{ scope: 'board_membership', field_id: ids.localDateField }],
          },
        }),
        projectionFields: [dateField],
      })
      expect((page.rows[0]?.cells as Record<string, unknown>)[ids.localDateField]).toEqual({
        date: '2026-10-07',
      })

      const values = await new EntityValueService(db, 'schema').readMembershipValues({
        tenantId: ids.tenant,
        boardId: ids.board,
        boardMembershipId: charlie.membershipId as string,
      })
      expect(values.values).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field_id: ids.localDateField,
            value: { date: '2026-10-07' },
          }),
        ])
      )
    })

    it('returns only the exact authorized Board object and no neighboring or foreign values', async () => {
      const charlie = seeded.find(
        (row) => row.tenantId === ids.tenant && row.title === 'Charlie'
      ) as SeededTask
      const outsideBoard = seeded.find(
        (row) => row.tenantId === ids.tenant && !row.onBoard
      ) as SeededTask
      const foreign = seeded.find((row) => row.tenantId === ids.otherTenant) as SeededTask
      const selected = projectionFields.slice(0, 2)
      const exactQuery = (boardId: string, objectRefId: string) =>
        query({
          scope: { entity_type_key: 'task', board_id: boardId, object_ref_id: objectRefId },
          projection: {
            row_mode: 'projected',
            include_membership: true,
            fields: selected.map((field) => ({ scope: field.scope, field_id: field.id })),
          },
        })
      const allowed = await run({
        query: exactQuery(ids.board, charlie.refId),
        projectionFields: selected,
      })
      expect(allowed.rows).toEqual([
        expect.objectContaining({
          object_ref_id: charlie.refId,
          cells: {
            [ids.titleField]: { text: 'Charlie' },
            [ids.clientCodeField]: { text: 'ACME' },
          },
        }),
      ])
      expect(allowed.row_membership_ids).toEqual([charlie.membershipId])
      for (const denied of [
        exactQuery(ids.board, outsideBoard.refId),
        exactQuery(ids.board, foreign.refId),
        exactQuery(ids.otherBoard, charlie.refId),
      ]) {
        const result = await run({ query: denied, projectionFields: selected })
        expect(result.rows).toEqual([])
        expect(result.row_membership_ids).toEqual([])
      }
    })

    it('projects native, object, and Board-membership values with stable identity and NULL absence', async () => {
      const projected = query({
        scope: { entity_type_key: 'task', board_id: ids.board },
        sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
        projection: {
          row_mode: 'projected',
          fields: projectionFields.map((field) => ({
            scope: field.scope,
            field_id: field.id,
          })),
        },
      })
      const page = await run({ query: projected, projectionFields })
      expect(page.projection_fields).toEqual(
        projectionFields.map((field) => ({
          field: { scope: field.scope, field_id: field.id },
          field_key: field.key,
          field_type: field.field_type,
          name: field.name,
        }))
      )
      expect(page.rows).toHaveLength(3)

      const rowsByTitle = new Map(
        page.rows.map((row) => [
          (row.cells as Record<string, { text?: string } | null>)[ids.titleField]?.text,
          row,
        ])
      )
      const charlie = seeded.find(
        (row) => row.tenantId === ids.tenant && row.title === 'Charlie'
      ) as SeededTask
      expect(rowsByTitle.get('Charlie')).toEqual({
        object_ref_id: charlie.refId,
        record_id: charlie.id,
        cells: {
          [ids.titleField]: { text: 'Charlie' },
          [ids.clientCodeField]: { text: 'ACME' },
          [ids.localNoteField]: { text: 'Visible only on BRD4 board' },
        },
      })
      expect(
        (rowsByTitle.get('Delta')?.cells as Record<string, unknown>)[ids.localNoteField]
      ).toBeNull()
    })

    it('does not disclose this tenants custom values through another tenants projection', async () => {
      const selected = projectionFields.slice(0, 2)
      const page = await run({
        tenantId: ids.otherTenant,
        projectionFields: selected,
        query: query({
          projection: {
            row_mode: 'projected',
            fields: selected.map((field) => ({ scope: field.scope, field_id: field.id })),
          },
        }),
      })
      expect(page.rows).toHaveLength(1)
      expect(page.rows[0]).toMatchObject({
        cells: {
          [ids.titleField]: { text: 'Charlie' },
          [ids.clientCodeField]: null,
        },
      })
      expect(page.rows[0]?.object_ref_id).toBe(
        seeded.find((row) => row.tenantId === ids.otherTenant)?.refId
      )
    })
  })

  describe('Board scope', () => {
    it('returns only rows with a live including membership of that Board', async () => {
      const page = await run({
        query: query({ scope: { entity_type_key: 'task', board_id: ids.board } }),
      })
      expect(page.rows.map((row) => row.title).sort()).toEqual(['Alpha', 'Charlie', 'Delta'])
    })

    it('drops a row the moment its membership resolves to exclude', async () => {
      const bravo = seeded.find((row) => row.title === 'Alpha') as SeededTask
      await db
        .updateTable('board_membership')
        .set({ is_active: false, resolved_effect: 'exclude' } as never)
        .where('tenant_id', '=', ids.tenant)
        .where('object_ref_id', '=', bravo.refId)
        .execute()
      const page = await run({
        query: query({ scope: { entity_type_key: 'task', board_id: ids.board } }),
      })
      expect(page.rows.map((row) => row.title).sort()).toEqual(['Charlie', 'Delta'])

      await db
        .updateTable('board_membership')
        .set({ is_active: true, resolved_effect: 'include' } as never)
        .where('tenant_id', '=', ids.tenant)
        .where('object_ref_id', '=', bravo.refId)
        .execute()
    })
  })

  describe('keyset pagination over real rows', () => {
    const tieTenant = randomUUID()
    const tieHat = randomUUID()
    let tieTasks: string[] = []

    beforeAll(async () => {
      await db
        .insertInto('tenant')
        .values({ id: tieTenant, name: `brd4-tie-${tieTenant.slice(0, 8)}` } as never)
        .execute()
      await db
        .insertInto('hats')
        .values({ id: tieHat, tenant_id: tieTenant, name: 'BRD4 ties' } as never)
        .execute()
      // Twelve rows, every one with the *same* sort-key value. Only the mandatory object-ref
      // Object-reference ordering gives this a total order.
      const rows = Array.from({ length: 12 }, (_unused, index) => ({
        id: randomUUID(),
        tenant_id: tieTenant,
        hat_id: tieHat,
        title: `Tie ${String(index).padStart(2, '0')}`,
        status: 'todo',
        priority: 'medium',
      }))
      await db
        .insertInto('task')
        .values(rows as never)
        .execute()
      const refs = rows.map((row) => ({
        id: randomUUID(),
        tenant_id: tieTenant,
        object_type: 'task',
        object_id: row.id,
        source_hash: `hash-${row.id}`,
      }))
      await db
        .insertInto('object_ref')
        .values(refs as never)
        .execute()
      tieTasks = refs
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
        .map((ref) => ref.object_id)
    })

    afterAll(async () => {
      await db.deleteFrom('task').where('tenant_id', '=', tieTenant).execute()
      await db.deleteFrom('object_ref').where('tenant_id', '=', tieTenant).execute()
      await db.deleteFrom('tenant').where('id', '=', tieTenant).execute()
    })

    const tiedSort: BoardQuerySort[] = [
      { field_key: 'priority', field_type: 'text', direction: 'asc', nulls: null },
    ]

    async function walk(
      limit: number,
      mutateAfterFirstPage?: (firstPageIds: readonly string[]) => Promise<void>
    ) {
      const collected: string[] = []
      let pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState | null = null
      let pages = 0
      for (;;) {
        const page: Awaited<ReturnType<typeof run>> = await run({
          query: query({ sort: tiedSort }),
          tenantId: tieTenant,
          limit,
          pageState,
        })
        collected.push(...page.rows.map((row) => String(row.id)))
        pages += 1
        if (pages === 1 && mutateAfterFirstPage) await mutateAfterFirstPage(collected.slice())
        if (!page.has_more) break
        pageState = page.next_page_state
        expect(pageState).not.toBeNull()
        expect(pages).toBeLessThan(20)
      }
      return { collected, pages }
    }

    it('walks every tied row exactly once, in object-reference order', async () => {
      const { collected, pages } = await walk(5)
      expect(pages).toBe(3)
      expect(collected).toEqual(tieTasks)
      expect(new Set(collected).size).toBe(collected.length)
    })

    it('neither duplicates nor skips when a row already returned is deleted mid-pass', async () => {
      let victim = ''
      const { collected } = await walk(5, async (firstPageIds) => {
        victim = firstPageIds[0] as string
        await db
          .updateTable('task')
          .set({ deleted_at: new Date() } as never)
          .where('id', '=', victim)
          .execute()
      })
      await db
        .updateTable('task')
        .set({ deleted_at: null } as never)
        .where('id', '=', victim)
        .execute()

      expect(new Set(collected).size).toBe(collected.length)
      // Every row is present exactly once; the deleted row was already on page 1 and is not
      // re-read. The expected order is the object-reference order captured in tieTasks, while
      // the returned values remain task IDs.
      expect(collected).toEqual(tieTasks)
    })

    it('neither duplicates nor skips when an unread row is deleted mid-pass', async () => {
      const victim = tieTasks[9]
      const { collected } = await walk(5, async () => {
        await db
          .updateTable('task')
          .set({ deleted_at: new Date() } as never)
          .where('id', '=', victim)
          .execute()
      })
      await db
        .updateTable('task')
        .set({ deleted_at: null } as never)
        .where('id', '=', victim)
        .execute()

      expect(new Set(collected).size).toBe(collected.length)
      expect(collected).not.toContain(victim)
      expect(collected).toEqual(tieTasks.filter((id) => id !== victim))
    })

    it('is the property OFFSET does not have — the same deletion makes OFFSET skip a row', async () => {
      const victim = tieTasks[0]
      // Page 1 under OFFSET semantics, before the deletion.
      const firstPage = tieTasks.slice(0, 5)
      await db
        .updateTable('task')
        .set({ deleted_at: new Date() } as never)
        .where('id', '=', victim)
        .execute()
      const offsetSecondPage = (
        await db
          .selectFrom('task')
          .innerJoin('object_ref as ref', 'ref.object_id', 'task.id')
          .select('task.id')
          .where('task.tenant_id', '=', tieTenant)
          .where('task.deleted_at', 'is', null)
          .orderBy('task.priority', 'asc')
          .orderBy('ref.id', 'asc')
          .offset(5)
          .limit(5)
          .execute()
      ).map((row) => String(row.id))
      await db
        .updateTable('task')
        .set({ deleted_at: null } as never)
        .where('id', '=', victim)
        .execute()

      const seen = new Set([...firstPage, ...offsetSecondPage])
      // tieTasks[5] is the row OFFSET loses: page 1 already ended before it, and after the
      // deletion the sixth surviving row is tieTasks[6].
      expect(seen.has(tieTasks[5])).toBe(false)
      expect(offsetSecondPage[0]).toBe(tieTasks[6])
    })

    it('refuses a pageState replayed against a different query shape', async () => {
      const page = await run({ query: query({ sort: tiedSort }), tenantId: tieTenant, limit: 3 })
      expect(page.next_page_state).not.toBeNull()
      await expect(
        run({
          query: query({
            sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
          }),
          tenantId: tieTenant,
          pageState: page.next_page_state,
          limit: 3,
        })
      ).rejects.toBeInstanceOf(BoardQueryCompileError)
    })

    it('refuses a pageState replayed against a different tenant', async () => {
      const page = await run({ query: query({ sort: tiedSort }), tenantId: tieTenant, limit: 3 })
      await expect(
        run({
          query: query({ sort: tiedSort }),
          tenantId: ids.tenant,
          pageState: page.next_page_state,
          limit: 3,
        })
      ).rejects.toBeInstanceOf(BoardQueryCompileError)
    })
  })

  describe('NULL-aware keyset ordering', () => {
    it('pages mixed directions with NULLs without duplicates or omissions', async () => {
      const sortPlan: BoardQuerySort[] = [
        { field_key: 'due_date', field_type: 'datetime', direction: 'asc', nulls: 'last' },
        { field_key: 'priority', field_type: 'text', direction: 'desc', nulls: 'first' },
      ]
      const expected = seeded
        .filter((row) => row.tenantId === ids.tenant)
        .sort((left, right) => {
          if (left.dueDate === null && right.dueDate !== null) return 1
          if (left.dueDate !== null && right.dueDate === null) return -1
          if (left.dueDate !== null && right.dueDate !== null) {
            const due = left.dueDate.getTime() - right.dueDate.getTime()
            if (due !== 0) return due
          }
          const priority = right.priority.localeCompare(left.priority)
          return priority !== 0 ? priority : left.refId.localeCompare(right.refId)
        })
        .map((row) => row.id)
      const collected: string[] = []
      let pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState | null = null
      for (;;) {
        const page: Awaited<ReturnType<typeof run>> = await run({
          query: query({ sort: sortPlan }),
          limit: 2,
          pageState,
        })
        collected.push(...page.rows.map((row) => String(row.id)))
        if (!page.has_more) break
        pageState = page.next_page_state
      }
      expect(collected).toEqual(expected)
      expect(new Set(collected).size).toBe(expected.length)
    })

    it('pages through a nullable sort key without losing the NULL row', async () => {
      const sortPlan: BoardQuerySort[] = [
        { field_key: 'due_date', field_type: 'datetime', direction: 'asc', nulls: 'last' },
      ]
      const collected: unknown[] = []
      let pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState | null = null
      for (let page = 0; page < 6; page += 1) {
        const result: Awaited<ReturnType<typeof run>> = await run({
          query: query({ sort: sortPlan }),
          limit: 1,
          pageState,
        })
        collected.push(...result.rows.map((row) => row.title))
        if (!result.has_more) break
        pageState = result.next_page_state
      }
      expect(collected).toEqual(['Bravo', 'Delta', 'Charlie', 'Alpha'])
    })

    it('pages a descending nullable sort key, NULLs first', async () => {
      const sortPlan: BoardQuerySort[] = [
        { field_key: 'due_date', field_type: 'datetime', direction: 'desc', nulls: 'first' },
      ]
      const collected: unknown[] = []
      let pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState | null = null
      for (let page = 0; page < 6; page += 1) {
        const result: Awaited<ReturnType<typeof run>> = await run({
          query: query({ sort: sortPlan }),
          limit: 2,
          pageState,
        })
        collected.push(...result.rows.map((row) => row.title))
        if (!result.has_more) break
        pageState = result.next_page_state
      }
      expect(collected).toEqual(['Alpha', 'Charlie', 'Delta', 'Bravo'])
    })
  })
})
