import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BoardQuery, BoardQueryFilter } from '@sara/contracts'

import type { Database } from '../config/database'
import { applyBrd3RehearsalSchema } from '../tests/boards/brd3RehearsalSchema'
import { executeBoardQuery, type BoardQueryCustomField } from './BoardQueryCompiler'

/**
 * BRD4.query-safety — Phase 3, fixture (c): semantic parity between a native adapter column and a
 * typed custom field carrying the same logical meaning.
 *
 * The compiler takes two structurally different paths to the same answer: a native column is a
 * direct `eb(column, op, value)` against `task`, and a custom field is a correlated `EXISTS`
 * subquery against `entity_field_value`, with its own NULL handling for "no value row at all"
 * (`BoardQueryCompiler.ts`'s `compileCondition`, the comment above `positivePredicate` — "That
 * equivalence is the semantic-parity property Phase 3 asserts"). Nothing before this file actually
 * proves the two paths agree; `BoardQueryCompiler.test.ts`/`.integration.test.ts` exercise each path
 * on its own operators but never the same logical data through both.
 *
 * This file seeds two representations of the same facts per task — a native `text` column
 * (`status`) mirrored into a custom `text` field, and a native `datetime` column (`due_date`)
 * mirrored into a custom `datetime` field, including one task where *both* sides are genuinely
 * empty (no native value, no value row at all) — then runs the identical logical filter through
 * both paths for every operator each field kind supports, and asserts the row sets returned are
 * exactly equal.
 */

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 }),
  }),
})

const ids = {
  tenant: randomUUID(),
  hat: randomUUID(),
  entityType: randomUUID(),
  statusMirrorField: randomUUID(),
  dueDateMirrorField: randomUUID(),
}

const customFields: readonly BoardQueryCustomField[] = [
  { id: ids.statusMirrorField, key: 'status_mirror', field_type: 'text', scope: 'object' },
  { id: ids.dueDateMirrorField, key: 'due_date_mirror', field_type: 'datetime', scope: 'object' },
]

let seedReport: { origin: string; applied: readonly string[] }

async function seedParityTask(input: {
  title: string
  status: string
  dueDate: Date | null
}): Promise<void> {
  const taskId = randomUUID()
  const refId = randomUUID()
  await db
    .insertInto('task')
    .values({
      id: taskId,
      tenant_id: ids.tenant,
      hat_id: ids.hat,
      title: input.title,
      status: input.status,
      due_date: input.dueDate,
    } as never)
    .execute()
  await db
    .insertInto('object_ref')
    .values({
      id: refId,
      tenant_id: ids.tenant,
      object_type: 'task',
      object_id: taskId,
      source_hash: `hash-${taskId}`,
    } as never)
    .execute()

  // Each mirror is written independently and faithfully to its own native counterpart's
  // nullability, not to one shared flag: `status` is a required column and is never empty, so
  // `status_mirror` always gets a value row; `due_date` is nullable, so `due_date_mirror` gets a
  // value row if and only if the native `due_date` is non-null. Tying both mirrors to one flag
  // would make the fixture assert its own seeding bug rather than the compiler's behaviour — a
  // task with a real `status` but a deliberately-absent `status_mirror` is not "the same logical
  // data represented two ways," it is two different facts, and parity has nothing to say about it.
  await db
    .insertInto('entity_field_value')
    .values({
      tenant_id: ids.tenant,
      object_ref_id: refId,
      field_definition_id: ids.statusMirrorField,
      field_type: 'text',
      field_scope: 'object',
      field_is_system: false,
      value_text: input.status,
    } as never)
    .execute()
  if (input.dueDate !== null) {
    await db
      .insertInto('entity_field_value')
      .values({
        tenant_id: ids.tenant,
        object_ref_id: refId,
        field_definition_id: ids.dueDateMirrorField,
        field_type: 'datetime',
        field_scope: 'object',
        field_is_system: false,
        value_datetime: input.dueDate,
      } as never)
      .execute()
  }
}

function query(filter: BoardQueryFilter): BoardQuery {
  return { scope: { entity_type_key: 'task', board_id: null }, filter, sort: [] }
}

async function titlesFor(filter: BoardQueryFilter): Promise<string[]> {
  const page = await executeBoardQuery(db, {
    tenantId: ids.tenant,
    query: query(filter),
    customFields,
    page: { limit: 50 },
  })
  return page.rows.map((row) => String(row.title)).sort()
}

function nativeCondition(overrides: Record<string, unknown>): BoardQueryFilter {
  return {
    kind: 'condition',
    field_key: 'status',
    field_type: 'text',
    ...overrides,
  } as BoardQueryFilter
}

function customCondition(overrides: Record<string, unknown>): BoardQueryFilter {
  return {
    kind: 'condition',
    field_key: 'status_mirror',
    field_type: 'text',
    ...overrides,
  } as BoardQueryFilter
}

function nativeDateCondition(overrides: Record<string, unknown>): BoardQueryFilter {
  return {
    kind: 'condition',
    field_key: 'due_date',
    field_type: 'datetime',
    ...overrides,
  } as BoardQueryFilter
}

function customDateCondition(overrides: Record<string, unknown>): BoardQueryFilter {
  return {
    kind: 'condition',
    field_key: 'due_date_mirror',
    field_type: 'datetime',
    ...overrides,
  } as BoardQueryFilter
}

describe('BRD4.query-safety — semantic parity, native column vs. mirrored custom field', () => {
  beforeAll(async () => {
    seedReport = await applyBrd3RehearsalSchema(db)

    await db
      .insertInto('tenant')
      .values({ id: ids.tenant, name: `brd4-parity-${ids.tenant.slice(0, 8)}` } as never)
      .execute()
    await db
      .insertInto('hats')
      .values({ id: ids.hat, tenant_id: ids.tenant, name: 'BRD4 parity' } as never)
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
      .insertInto('entity_field_definition')
      .values([
        {
          id: ids.statusMirrorField,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'status_mirror',
          name: 'Status mirror',
          field_type: 'text',
          scope: 'object',
          is_system: false,
        },
        {
          id: ids.dueDateMirrorField,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'due_date_mirror',
          name: 'Due date mirror',
          field_type: 'datetime',
          scope: 'object',
          is_system: false,
        },
      ] as never)
      .execute()

    // `task.status` carries a real check constraint (`task_status_canonical_check`) limiting it to
    // `backlog|todo|in_progress|review|done|cancelled` — measured against the rehearsal DB, not
    // assumed, after an invented value ('open') failed the constraint on first run.
    await seedParityTask({
      title: 'Open Alpha',
      status: 'todo',
      dueDate: new Date('2026-03-01T00:00:00.000Z'),
    })
    await seedParityTask({
      title: 'Open Bravo',
      status: 'todo',
      dueDate: new Date('2026-02-01T00:00:00.000Z'),
    })
    await seedParityTask({
      title: 'Done Charlie',
      status: 'done',
      dueDate: new Date('2026-01-15T00:00:00.000Z'),
    })
    await seedParityTask({
      title: 'Review Delta',
      status: 'review',
      dueDate: new Date('2026-04-10T00:00:00.000Z'),
    })
    await seedParityTask({
      // Both representations are genuinely empty for this task: native due_date is NULL, and the
      // custom mirror has no value row at all (rather than a stray empty-string/zero value).
      title: 'Cancelled Echo (no due date, either representation)',
      status: 'cancelled',
      dueDate: null,
    })
  })

  afterAll(async () => {
    await db.deleteFrom('entity_field_value').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('entity_field_definition').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('entity_type_definition').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('task').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('object_ref').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('hats').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('tenant').where('id', '=', ids.tenant).execute()
    await db.destroy()
  })

  it('seeded the BRD3 relations from E07s own migration files', () => {
    expect(seedReport.applied.length).toBe(3)
  })

  describe('text field kind (status <-> status_mirror)', () => {
    it.each([
      ['eq', { operator: 'eq', value: 'todo' }, ['Open Alpha', 'Open Bravo']],
      [
        'neq',
        { operator: 'neq', value: 'todo' },
        ['Cancelled Echo (no due date, either representation)', 'Done Charlie', 'Review Delta'],
      ],
      ['contains', { operator: 'contains', value: 'view' }, ['Review Delta']],
      ['starts_with', { operator: 'starts_with', value: 'to' }, ['Open Alpha', 'Open Bravo']],
      [
        'in',
        { operator: 'in', values: ['todo', 'done'] },
        ['Done Charlie', 'Open Alpha', 'Open Bravo'],
      ],
      ['is_empty', { operator: 'is_empty' }, []],
      [
        'is_not_empty',
        { operator: 'is_not_empty' },
        [
          'Cancelled Echo (no due date, either representation)',
          'Done Charlie',
          'Open Alpha',
          'Open Bravo',
          'Review Delta',
        ],
      ],
    ] as const)(
      'operator "%s" returns identical rows via the native column and the custom field',
      async (_label, overrides, expected) => {
        const nativeTitles = await titlesFor(nativeCondition(overrides as Record<string, unknown>))
        const customTitles = await titlesFor(customCondition(overrides as Record<string, unknown>))
        expect(nativeTitles).toEqual([...expected].sort())
        expect(customTitles).toEqual(nativeTitles)
      }
    )
  })

  describe('datetime field kind (due_date <-> due_date_mirror)', () => {
    it.each([
      ['eq', { operator: 'eq', value: '2026-03-01T00:00:00.000Z' }, ['Open Alpha']],
      [
        'before',
        { operator: 'before', value: '2026-02-15T00:00:00.000Z' },
        ['Done Charlie', 'Open Bravo'],
      ],
      [
        'after',
        { operator: 'after', value: '2026-02-15T00:00:00.000Z' },
        ['Open Alpha', 'Review Delta'],
      ],
      [
        'between',
        { operator: 'between', min: '2026-01-01T00:00:00.000Z', max: '2026-02-28T00:00:00.000Z' },
        ['Done Charlie', 'Open Bravo'],
      ],
      // The empty-value parity case: native NULL vs. "no value row at all" must agree.
      [
        'is_empty',
        { operator: 'is_empty' },
        ['Cancelled Echo (no due date, either representation)'],
      ],
      [
        'is_not_empty',
        { operator: 'is_not_empty' },
        ['Done Charlie', 'Open Alpha', 'Open Bravo', 'Review Delta'],
      ],
    ] as const)(
      'operator "%s" returns identical rows via the native column and the custom field',
      async (_label, overrides, expected) => {
        const nativeTitles = await titlesFor(
          nativeDateCondition(overrides as Record<string, unknown>)
        )
        const customTitles = await titlesFor(
          customDateCondition(overrides as Record<string, unknown>)
        )
        expect(nativeTitles).toEqual([...expected].sort())
        expect(customTitles).toEqual(nativeTitles)
      }
    )
  })
})
