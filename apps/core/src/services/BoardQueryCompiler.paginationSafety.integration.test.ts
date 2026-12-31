import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BoardQuery, BoardQuerySort } from '@sara/contracts'

import type { Database } from '../config/database'
import { applyBrd3RehearsalSchema } from '../tests/boards/brd3RehearsalSchema'
import { executeBoardQuery } from './BoardQueryCompiler'

/**
 * BRD4.query-safety — Phase 3, fixture (d): second-page / empty-result / permission-change-mid-
 * pagination behaviour.
 *
 * `BoardQueryCompiler.ts`'s own `BOARD_QUERY_PAGINATION_CONTRACT` docblock states four properties
 * of keyset pagination under a visibility change between two page fetches: no row returned twice,
 * no visible row skipped, a row that becomes visible mid-pass is not backfilled (shown only if its
 * sort tuple is after the anchor), and a row that becomes invisible mid-pass disappears
 * immediately. `BoardQueryCompiler.integration.test.ts`'s "keyset pagination over real rows" suite
 * already proves the first two properties — but only for a *soft delete* (`deleted_at`). This file
 * does not repeat that: it proves the same properties for a **Board-membership permission change**
 * (`resolved_effect` flipping between `include`/`exclude`), which is a structurally different query
 * path — an `INNER JOIN board_membership` predicate re-evaluated on every page, not a
 * `deleted_at is null` filter — and it is the one property that file never exercises: a row
 * *becoming visible* mid-pass. It also proves the empty-envelope shape, including the specific
 * combination the design doc names together: a `has_more: true` first page whose only remaining
 * row is excluded before the second fetch, so the second page is legitimately empty.
 */

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 }),
  }),
})

const ids = {
  tenant: randomUUID(),
  hat: randomUUID(),
  board: randomUUID(),
}

let seedReport: { origin: string; applied: readonly string[] }

interface TiedTask {
  readonly id: string
  readonly refId: string
  readonly membershipId: string
}

let tiedTasks: TiedTask[] = []

/** Insert one task, its `object_ref`, and an active, included Board membership. */
async function seedIncludedTask(title: string): Promise<TiedTask> {
  const taskId = randomUUID()
  const refId = randomUUID()
  const membershipId = randomUUID()
  const originId = randomUUID()

  await db
    .insertInto('task')
    .values({
      id: taskId,
      tenant_id: ids.tenant,
      hat_id: ids.hat,
      title,
      status: 'todo',
      priority: 'medium',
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

  return { id: taskId, refId, membershipId }
}

async function setMembershipEffect(
  membershipId: string,
  effect: 'include' | 'exclude'
): Promise<void> {
  await db
    .updateTable('board_membership')
    .set(
      effect === 'include'
        ? { is_active: true, resolved_effect: 'include' }
        : { is_active: false, resolved_effect: 'exclude' }
    )
    .where('id', '=', membershipId)
    .execute()
}

const tiedSort: readonly BoardQuerySort[] = [
  { field_key: 'priority', field_type: 'text', direction: 'asc', nulls: null },
]

function boardQuery(): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: ids.board },
    filter: null,
    sort: [...tiedSort],
  }
}

async function fetchPage(
  limit: number,
  pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState | null
) {
  return executeBoardQuery(db, {
    tenantId: ids.tenant,
    query: boardQuery(),
    page: { limit, page_state: pageState },
  })
}

/** Walk every page, invoking `onAfterPage(pageIndex)` right after each fetch, before the next one. */
async function walk(
  limit: number,
  onAfterPage?: (pageIndex: number, rowIds: readonly string[]) => Promise<void>
): Promise<{ collected: string[]; pages: number }> {
  const collected: string[] = []
  let pageState: import('./BoardQueryCompiler').BoardQueryValidatedPageState | null = null
  let pageIndex = 0
  for (;;) {
    const page = await fetchPage(limit, pageState)
    const rowIds = page.rows.map((row) => String(row.id))
    collected.push(...rowIds)
    if (onAfterPage) await onAfterPage(pageIndex, rowIds)
    pageIndex += 1
    if (!page.has_more) break
    pageState = page.next_page_state
    expect(pageState).not.toBeNull()
    expect(pageIndex).toBeLessThan(20)
  }
  return { collected, pages: pageIndex }
}

describe('BRD4.query-safety — pagination: second page, empty result, permission change mid-pass', () => {
  beforeAll(async () => {
    seedReport = await applyBrd3RehearsalSchema(db)
    await db
      .insertInto('tenant')
      .values({ id: ids.tenant, name: `brd4-pagesafety-${ids.tenant.slice(0, 8)}` } as never)
      .execute()
    await db
      .insertInto('hats')
      .values({ id: ids.hat, tenant_id: ids.tenant, name: 'BRD4 pagination safety' } as never)
      .execute()
    await db
      .insertInto('task_board')
      .values({
        id: ids.board,
        tenant_id: ids.tenant,
        name: 'BRD4 pagination board',
        owner_type: 'none',
      } as never)
      .execute()

    // Twelve rows, all the same `priority` — object-reference ordering makes the result total.
    for (let index = 0; index < 12; index += 1) {
      tiedTasks.push(await seedIncludedTask(`Tie ${String(index).padStart(2, '0')}`))
    }
    tiedTasks = [...tiedTasks].sort((a, b) => (a.refId < b.refId ? -1 : a.refId > b.refId ? 1 : 0))
  })

  afterAll(async () => {
    await db.deleteFrom('board_membership_origin').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('board_membership').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('task').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('task_board').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('object_ref').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('hats').where('tenant_id', '=', ids.tenant).execute()
    await db.deleteFrom('tenant').where('id', '=', ids.tenant).execute()
    await db.destroy()
  })

  it('seeded the BRD3 relations from E07s own migration files', () => {
    expect(seedReport.applied.length).toBe(3)
  })

  describe('the empty-result envelope', () => {
    it('is well-formed for a filter that matches nothing, not an error and not a null page', async () => {
      const page = await executeBoardQuery(db, {
        tenantId: ids.tenant,
        query: {
          scope: { entity_type_key: 'task', board_id: null },
          filter: {
            kind: 'condition',
            field_key: 'status',
            field_type: 'text',
            operator: 'eq',
            value: 'this-status-does-not-exist',
          },
          sort: [],
        },
        page: { limit: 25 },
      })
      expect(page).toEqual({ rows: [], has_more: false, next_page_state: null, page_size: 25 })
    })

    it('the second page is well-formed and empty when the only remaining row is excluded before it is fetched', async () => {
      // Six of the twelve tied rows, isolated by fetching a page of 5: has_more is true and a
      // pageState is minted, because a sixth row genuinely exists right now.
      const first = await fetchPage(5, null)
      expect(first.has_more).toBe(true)
      expect(first.next_page_state).not.toBeNull()
      expect(first.rows).toHaveLength(5)
      const firstIds = first.rows.map((row) => String(row.id))
      expect(firstIds).toEqual(tiedTasks.slice(0, 5).map((task) => task.id))

      // Before the caller ever fetches page 2, every one of the seven not-yet-read rows loses its
      // Board membership. Page 2's `has_more:true` promise from page 1 was accurate *at the time*;
      // it is not a promise that survives a permission change in between.
      for (const task of tiedTasks.slice(5)) {
        await setMembershipEffect(task.membershipId, 'exclude')
      }
      try {
        const second = await fetchPage(5, first.next_page_state)
        expect(second).toEqual({ rows: [], has_more: false, next_page_state: null, page_size: 5 })
      } finally {
        for (const task of tiedTasks.slice(5)) {
          await setMembershipEffect(task.membershipId, 'include')
        }
      }
    })
  })

  describe('a row excluded mid-pass (a permission narrowing), the INNER JOIN board_membership path', () => {
    it('an unread row disappears immediately — no skip of a row that stays visible, no duplicate', async () => {
      const victim = tiedTasks[9]
      const { collected } = await walk(5, async (pageIndex) => {
        if (pageIndex === 0) await setMembershipEffect(victim.membershipId, 'exclude')
      })
      await setMembershipEffect(victim.membershipId, 'include')

      expect(new Set(collected).size).toBe(collected.length)
      expect(collected).not.toContain(victim.id)
      expect(collected).toEqual(
        tiedTasks.filter((task) => task.id !== victim.id).map((task) => task.id)
      )
    })

    it('excluding a row already returned on page 1 has no effect on the rest of the walk', async () => {
      const victim = tiedTasks[0]
      const { collected } = await walk(5, async (pageIndex) => {
        if (pageIndex === 0) await setMembershipEffect(victim.membershipId, 'exclude')
      })
      await setMembershipEffect(victim.membershipId, 'include')

      expect(new Set(collected).size).toBe(collected.length)
      // The victim was already returned on page 1, before its membership changed; the keyset
      // predicate for later pages is strictly-after that row's own tuple regardless of its later
      // visibility, so it is neither re-shown nor retroactively removed from what was collected.
      expect(collected).toEqual(tiedTasks.map((task) => task.id))
    })
  })

  describe('a row included mid-pass (a permission widening)', () => {
    it('is picked up on a later page when its tuple sorts after the anchor — not backfilled, not lost', async () => {
      const widened = tiedTasks[9]
      await setMembershipEffect(widened.membershipId, 'exclude')

      const { collected } = await walk(5, async (pageIndex) => {
        // After page 1 (rows 0-4, none of which is the widened row), grant it membership again.
        if (pageIndex === 0) await setMembershipEffect(widened.membershipId, 'include')
      })

      expect(new Set(collected).size).toBe(collected.length)
      // Its tuple (id index 9) sorts after page 1's anchor (id index 4), so this pass's own
      // documented contract says it is picked up on a later page rather than being lost until the
      // next fresh pagination pass.
      expect(collected).toContain(widened.id)
      expect(collected).toEqual(tiedTasks.map((task) => task.id))
    })

    it('is not backfilled this pass when its tuple sorts before the anchor — the one property keyset does not give', async () => {
      const widened = tiedTasks[1]
      await setMembershipEffect(widened.membershipId, 'exclude')

      const { collected } = await walk(5, async (pageIndex) => {
        // Page 1 (limit 5) reads the five lowest-id *included* rows: with index 1 excluded, that
        // is indices [0, 2, 3, 4, 5] — its anchor is therefore index 5, already past index 1.
        if (pageIndex === 0) await setMembershipEffect(widened.membershipId, 'include')
      })
      await setMembershipEffect(widened.membershipId, 'include')

      expect(new Set(collected).size).toBe(collected.length)
      // Documented, not a defect: a row that becomes visible mid-pass with a tuple before the
      // anchor is not shown in this pass at all. It is not skipped in the sense of "lost forever"
      // — the compiler makes no claim about this pass, and a fresh pagination pass would see it.
      expect(collected).not.toContain(widened.id)
      expect(collected).toEqual(
        tiedTasks.filter((task) => task.id !== widened.id).map((task) => task.id)
      )
    })
  })
})
