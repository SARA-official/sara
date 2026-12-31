import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BoardQuery, BoardQueryFilter, BoardQuerySort } from '@sara/contracts'

import type { Database } from '../config/database'
import {
  compileBoardQuery,
  executeBoardQuery,
  type BoardQueryCustomField,
  type BoardQueryPage,
  type BoardQueryProjectionField,
  type BoardQueryValidatedPageState,
} from './BoardQueryCompiler'

/**
 * Late materialization is an optimisation, never a different answer.
 *
 * An unfiltered projected page is compiled as a limited `__page` subquery whose stored values are
 * read afterwards; a filtered page keeps the single statement with its left joins. A filter that
 * matches every row therefore selects the other path for the same rows. This walks every page of
 * both, across sort shapes (custom text ASC NULLS FIRST and DESC, number DESC NULLS LAST with a
 * native tie-break key, title DESC, heavy ties, no sort at all), page sizes 1, 2 and 50,
 * `include_membership` on and off, Board-scoped and unscoped, and requires rows, order, `has_more`,
 * the next page state (its sort values and anchor; the fingerprint differs by construction, since
 * the filter is part of the query) and the membership arrays to be equal on every page.
 *
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 -- pnpm --filter @sara/core
 * test:integration -- src/services/BoardQueryCompiler.lateMaterialization.integration.test.ts`
 */

const ids = {
  tenant: randomUUID(),
  hat: randomUUID(),
  board: randomUUID(),
  entityType: randomUUID(),
  code: randomUUID(),
  amount: randomUUID(),
  done: randomUUID(),
  tags: randomUUID(),
  stage: randomUUID(),
  lead: randomUUID(),
  won: randomUUID(),
  alpha: randomUUID(),
  beta: randomUUID(),
  gamma: randomUUID(),
}

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 }),
  }),
})

const customFields: readonly BoardQueryCustomField[] = [
  { id: ids.code, key: 'code', field_type: 'text', scope: 'object' },
  { id: ids.amount, key: 'amount', field_type: 'number', scope: 'object' },
  { id: ids.done, key: 'done', field_type: 'checkbox', scope: 'object' },
]

const field = (
  id: string,
  key: string,
  fieldType: BoardQueryProjectionField['field_type'],
  extra: Partial<BoardQueryProjectionField> = {}
): BoardQueryProjectionField => ({
  id,
  key,
  name: key,
  field_type: fieldType,
  scope: 'object',
  is_system: false,
  native_column: null,
  ...extra,
})

const objectFields: readonly BoardQueryProjectionField[] = [
  field(randomUUID(), 'title', 'text', { is_system: true, native_column: 'title' }),
  field(ids.code, 'code', 'text'),
  field(ids.amount, 'amount', 'number'),
  field(ids.done, 'done', 'checkbox'),
  field(ids.tags, 'tags', 'multi_select'),
]
const boardFields: readonly BoardQueryProjectionField[] = [
  ...objectFields,
  field(ids.stage, 'stage', 'status', { scope: 'board_membership' }),
]

/** Matches every row: `neq` also admits NULL, and no title is this text. */
const MATCH_ALL: BoardQueryFilter = {
  kind: 'condition',
  field_key: 'title',
  field_type: 'text',
  operator: 'neq',
  value: 'no task carries this title',
}

const SORTS: readonly (readonly [string, readonly BoardQuerySort[]])[] = [
  [
    'custom text asc nulls first',
    [{ field_key: 'code', field_type: 'text', direction: 'asc', nulls: 'first' }],
  ],
  ['custom text desc', [{ field_key: 'code', field_type: 'text', direction: 'desc', nulls: null }]],
  [
    'number desc nulls last, then priority',
    [
      { field_key: 'amount', field_type: 'number', direction: 'desc', nulls: 'last' },
      { field_key: 'priority', field_type: 'text', direction: 'asc', nulls: null },
    ],
  ],
  ['title desc', [{ field_key: 'title', field_type: 'text', direction: 'desc', nulls: null }]],
  [
    'ties only (priority)',
    [{ field_key: 'priority', field_type: 'text', direction: 'asc', nulls: null }],
  ],
  ['no sort (tie-breaker only)', []],
]

const BOARD_ROWS = 20
const OFF_BOARD_ROWS = 5

async function membership(refId: string): Promise<string> {
  const membershipId = randomUUID()
  const originId = randomUUID()
  await db
    .insertInto('board_membership')
    .values({
      id: membershipId,
      tenant_id: ids.tenant,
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
      tenant_id: ids.tenant,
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
  return membershipId
}

async function value(refId: string, fieldId: string, fieldType: string, typed: object) {
  const valueId = randomUUID()
  await db
    .insertInto('entity_field_value')
    .values({
      id: valueId,
      tenant_id: ids.tenant,
      object_ref_id: refId,
      field_definition_id: fieldId,
      field_type: fieldType,
      field_scope: 'object',
      field_is_system: false,
      ...typed,
    } as never)
    .execute()
  return valueId
}

/** Deterministic per row number: duplicate titles, tied codes and amounts, gaps of every kind. */
async function seedTask(index: number): Promise<void> {
  const taskId = randomUUID()
  const refId = randomUUID()
  await db
    .insertInto('task')
    .values({
      id: taskId,
      tenant_id: ids.tenant,
      hat_id: ids.hat,
      title: `Task ${index % 9}`,
      status: 'todo',
      priority: ['low', 'medium', 'high', 'urgent'][index % 4],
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
  if (index % 5 !== 0) await value(refId, ids.code, 'text', { value_text: `C${index % 4}` })
  if (index % 6 !== 0) {
    await value(refId, ids.amount, 'number', { value_number: ((index * 37) % 5) * 100 })
  }
  if (index % 3 !== 0) await value(refId, ids.done, 'checkbox', { value_boolean: index % 2 === 0 })
  if (index % 4 !== 0) {
    const valueId = await value(refId, ids.tags, 'multi_select', {})
    const options = [ids.alpha, ids.beta, ids.gamma].filter((_, k) => (index + k) % 3 !== 0)
    for (const [position, option] of options.entries()) {
      await db
        .insertInto('entity_field_value_option')
        .values({
          tenant_id: ids.tenant,
          value_id: valueId,
          option_id: option,
          field_type: 'multi_select',
          sort_order: position,
        } as never)
        .execute()
    }
  }
  if (index >= BOARD_ROWS) return
  const membershipId = await membership(refId)
  if (index % 5 !== 1) {
    await db
      .insertInto('board_membership_field_value')
      .values({
        tenant_id: ids.tenant,
        board_id: ids.board,
        board_membership_id: membershipId,
        field_definition_id: ids.stage,
        field_type: 'status',
        field_scope: 'board_membership',
        field_board_id: ids.board,
        option_id: index % 2 === 0 ? ids.lead : ids.won,
      } as never)
      .execute()
  }
}

interface Variant {
  readonly boardScoped: boolean
  readonly includeMembership: boolean
}

function queryOf(
  sort: readonly BoardQuerySort[],
  variant: Variant,
  filter: BoardQueryFilter | null
): { query: BoardQuery; projectionFields: readonly BoardQueryProjectionField[] } {
  const projectionFields = variant.boardScoped ? boardFields : objectFields
  return {
    projectionFields,
    query: {
      scope: { entity_type_key: 'task', board_id: variant.boardScoped ? ids.board : null },
      filter,
      sort: [...sort],
      projection: {
        row_mode: 'projected',
        fields: projectionFields.map((entry) => ({ scope: entry.scope, field_id: entry.id })),
        ...(variant.includeMembership ? { include_membership: true } : {}),
      },
    },
  }
}

async function walk(
  sort: readonly BoardQuerySort[],
  variant: Variant,
  filter: BoardQueryFilter | null,
  limit: number
): Promise<BoardQueryPage[]> {
  const { query, projectionFields } = queryOf(sort, variant, filter)
  const pages: BoardQueryPage[] = []
  let pageState: BoardQueryValidatedPageState | null = null
  for (;;) {
    const page = await executeBoardQuery(db, {
      tenantId: ids.tenant,
      query,
      customFields,
      projectionFields,
      page: { limit, page_state: pageState },
    })
    pages.push(page)
    if (!page.has_more) return pages
    pageState = page.next_page_state
    expect(pageState).not.toBeNull()
    expect(pages.length).toBeLessThanOrEqual(BOARD_ROWS + OFF_BOARD_ROWS + 1)
  }
}

/** A page with its state's fingerprint removed: the filter is part of the query it binds. */
function comparable(page: BoardQueryPage) {
  const { next_page_state: state, ...rest } = page
  if (state === null) return { ...rest, next_page_state: null }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { query_fingerprint: _fingerprint, ...anchor } = state
  return { ...rest, next_page_state: anchor }
}

const VARIANTS: readonly (readonly [string, Variant])[] = [
  ['Board-scoped with include_membership', { boardScoped: true, includeMembership: true }],
  ['Board-scoped without include_membership', { boardScoped: true, includeMembership: false }],
  ['unscoped', { boardScoped: false, includeMembership: false }],
]

describe('Late materialization answers exactly what the single statement answers', () => {
  beforeAll(async () => {
    const present = await sql<{ name: string | null }>`
      select to_regclass('public.entity_field_value_option')::text as name`.execute(db)
    if (present.rows.some((row) => row.name === null)) {
      throw new Error('Run on `pnpm test-db run --mode schema-v1`: BRD3 relations are absent.')
    }
    await db
      .insertInto('tenant')
      .values({ id: ids.tenant, name: `late-mat-${ids.tenant.slice(0, 8)}` } as never)
      .execute()
    await db
      .insertInto('hats')
      .values({ id: ids.hat, tenant_id: ids.tenant, name: 'late materialization' } as never)
      .execute()
    await db
      .insertInto('task_board')
      .values({
        id: ids.board,
        tenant_id: ids.tenant,
        name: 'Late materialization',
        owner_type: 'none',
      } as never)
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
    const def = (id: string, key: string, fieldType: string, extra = {}) => ({
      id,
      tenant_id: ids.tenant,
      entity_type_id: ids.entityType,
      board_id: null,
      key,
      name: key,
      field_type: fieldType,
      scope: 'object',
      is_system: false,
      ...extra,
    })
    await db
      .insertInto('entity_field_definition')
      .values([
        def(ids.code, 'code', 'text'),
        def(ids.amount, 'amount', 'number'),
        def(ids.done, 'done', 'checkbox'),
        def(ids.tags, 'tags', 'multi_select'),
        def(ids.stage, 'stage', 'status', { scope: 'board_membership', board_id: ids.board }),
      ] as never)
      .execute()
    const option = (id: string, fieldId: string, key: string, sortOrder: number) => ({
      id,
      tenant_id: ids.tenant,
      field_definition_id: fieldId,
      key,
      label: key,
      sort_order: sortOrder,
    })
    await db
      .insertInto('entity_field_option')
      .values([
        option(ids.lead, ids.stage, 'lead', 1),
        option(ids.won, ids.stage, 'won', 2),
        option(ids.alpha, ids.tags, 'alpha', 1),
        option(ids.beta, ids.tags, 'beta', 2),
        option(ids.gamma, ids.tags, 'gamma', 3),
      ] as never)
      .execute()
    for (let index = 0; index < BOARD_ROWS + OFF_BOARD_ROWS; index += 1) await seedTask(index)
  })

  afterAll(async () => {
    const tenants = [ids.tenant]
    await db.deleteFrom('board_membership_field_value').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_membership_origin').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_membership').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_value_option').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_value').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_option').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_definition').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_type_definition').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('task').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('task_board').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('object_ref').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('hats').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_query_epoch').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('tenant').where('id', 'in', tenants).execute()
    await db.destroy()
  })

  it('compiles the two paths the comparison is about', () => {
    for (const [filter, late] of [
      [null, true],
      [MATCH_ALL, false],
    ] as const) {
      const { query, projectionFields } = queryOf(SORTS[2]![1], VARIANTS[0]![1], filter)
      const { sql: text } = compileBoardQuery(db, {
        tenantId: ids.tenant,
        query,
        customFields,
        projectionFields,
      }).statement.compile()
      expect(text.includes('"__page"')).toBe(late)
    }
  })

  describe.each(VARIANTS)('%s', (_label, variant) => {
    it.each(SORTS)('walks every page identically: %s', async (_sortLabel, sort) => {
      const expectedRows = variant.boardScoped ? BOARD_ROWS : BOARD_ROWS + OFF_BOARD_ROWS
      for (const limit of [1, 2, 50]) {
        const late = await walk(sort, variant, null, limit)
        const single = await walk(sort, variant, MATCH_ALL, limit)
        expect(late.map(comparable)).toEqual(single.map(comparable))
        expect(late.flatMap((page) => page.rows)).toHaveLength(expectedRows)
        expect(late).toHaveLength(Math.max(1, Math.ceil(expectedRows / limit)))
        if (variant.boardScoped) {
          expect(late.every((page) => page.row_membership_ids?.length === page.rows.length)).toBe(
            true
          )
        }
        expect(late.some((page) => page.row_membership_versions !== undefined)).toBe(
          variant.includeMembership
        )
      }
    })
  })
})
