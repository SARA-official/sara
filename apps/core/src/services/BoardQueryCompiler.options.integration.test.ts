import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  BoardQueryResultResponseSchema,
  type BoardQuery,
  type BoardQueryMetricsSection,
} from '@sara/contracts'

import type { Database } from '../config/database'
import { BoardQueryService } from './BoardQueryService'
import { NOOP_NATIVE_ENTITY_TYPE_ENSURER } from '../tests/boards/brd3-native-entity-type-seed-fake-db'

/**
 * Option-backed projected cells against real PostgreSQL, end to end through `runQuery`.
 *
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 -- pnpm --filter @sara/core
 * test:integration -- src/services/BoardQueryCompiler.options.integration.test.ts`
 *
 * Proves: `select`/`status` cells are the option KEY; `multi_select` cells are the key list in the
 * order the user wrote it (the mapping's `sort_order`, as the canonical record read returns it),
 * with the option's `sort_order`, then key, breaking ties; a value row without options is `[]` and no value row is `null`;
 * another Board's value never shows; and — the lane-key contract — every row's projected Board-local
 * status key equals the metrics group key the same query computes for it.
 */

const ids = {
  tenant: randomUUID(),
  hat: randomUUID(),
  board: randomUUID(),
  otherBoard: randomUUID(),
  entityType: randomUUID(),
  priority: randomUUID(),
  stage: randomUUID(),
  otherStage: randomUUID(),
  tags: randomUUID(),
  high: randomUUID(),
  low: randomUUID(),
  lead: randomUUID(),
  won: randomUUID(),
  otherLead: randomUUID(),
  zeta: randomUUID(),
  alpha: randomUUID(),
  beta: randomUUID(),
}

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 }),
  }),
})

const secret = Buffer.alloc(32, 3)
const service = new BoardQueryService(db, 'read_only', {
  now: () => Date.parse('2026-09-25T10:00:00.000Z'),
  cursorSecret: () => secret,
  nativeEntityTypes: NOOP_NATIVE_ENTITY_TYPE_ENSURER,
})

/** refId per task label, filled in by the seed. */
const refs: Record<string, string> = {}

async function seedTask(
  label: string,
  seed: {
    priority?: string
    stage?: string
    otherBoardStage?: string
    tags?: readonly string[]
    /** Mapping rows written with one shared position, so only the tie-breakers order them. */
    tiedTags?: readonly string[]
    /** Same-tenant option owned by another field, permitted by the intentionally loose mapping FK. */
    foreignTagOption?: string
  }
): Promise<void> {
  const taskId = randomUUID()
  const refId = randomUUID()
  refs[label] = refId
  await db
    .insertInto('task')
    .values({
      id: taskId,
      tenant_id: ids.tenant,
      hat_id: ids.hat,
      title: label,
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
  const membershipId = await membership(ids.board, refId)
  const otherMembershipId = await membership(ids.otherBoard, refId)
  if (seed.priority !== undefined) {
    await db
      .insertInto('entity_field_value')
      .values({
        tenant_id: ids.tenant,
        object_ref_id: refId,
        field_definition_id: ids.priority,
        field_type: 'select',
        field_scope: 'object',
        field_is_system: false,
        option_id: seed.priority,
      } as never)
      .execute()
  }
  if (seed.stage !== undefined) {
    await boardValue(ids.board, membershipId, ids.stage, seed.stage)
  }
  if (seed.otherBoardStage !== undefined) {
    await boardValue(ids.otherBoard, otherMembershipId, ids.otherStage, seed.otherBoardStage)
  }
  const tags = seed.tags ?? seed.tiedTags
  if (tags !== undefined) {
    const valueId = randomUUID()
    await db
      .insertInto('entity_field_value')
      .values({
        id: valueId,
        tenant_id: ids.tenant,
        object_ref_id: refId,
        field_definition_id: ids.tags,
        field_type: 'multi_select',
        field_scope: 'object',
        field_is_system: false,
      } as never)
      .execute()
    for (const [index, option] of tags.entries()) {
      await db
        .insertInto('entity_field_value_option')
        .values({
          tenant_id: ids.tenant,
          value_id: valueId,
          option_id: option,
          field_type: 'multi_select',
          // The position the user wrote, exactly as the value service stores it.
          sort_order: seed.tiedTags !== undefined ? 0 : index,
        } as never)
        .execute()
    }
    if (seed.foreignTagOption !== undefined) {
      await db
        .insertInto('entity_field_value_option')
        .values({
          tenant_id: ids.tenant,
          value_id: valueId,
          option_id: seed.foreignTagOption,
          field_type: 'multi_select',
          sort_order: tags.length,
        } as never)
        .execute()
    }
  }
}

async function boardValue(boardId: string, membershipId: string, fieldId: string, option: string) {
  await db
    .insertInto('board_membership_field_value')
    .values({
      tenant_id: ids.tenant,
      board_id: boardId,
      board_membership_id: membershipId,
      field_definition_id: fieldId,
      field_type: 'status',
      field_scope: 'board_membership',
      field_board_id: boardId,
      option_id: option,
    } as never)
    .execute()
}

async function membership(boardId: string, refId: string): Promise<string> {
  const membershipId = randomUUID()
  const originId = randomUUID()
  await db
    .insertInto('board_membership')
    .values({
      id: membershipId,
      tenant_id: ids.tenant,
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
      tenant_id: ids.tenant,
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
  return membershipId
}

function projected(extra: Partial<BoardQuery> = {}): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: ids.board },
    filter: null,
    sort: [],
    projection: {
      row_mode: 'projected',
      fields: [
        { scope: 'object', field_id: ids.priority },
        { scope: 'board_membership', field_id: ids.stage },
        { scope: 'object', field_id: ids.tags },
      ],
    },
    ...extra,
  }
}

function run(query: BoardQuery) {
  return service.runQuery({
    tenantId: ids.tenant,
    principal: { id: randomUUID(), tenantRole: 'user', isPlatformAdmin: false },
    query,
  })
}

async function matchingRefs(filter: NonNullable<BoardQuery['filter']>): Promise<Set<string>> {
  const result = await run(projected({ filter }))
  return new Set(result.rows.map((row) => String(row.object_ref_id)))
}

describe('Option-backed projected cells against real PostgreSQL', () => {
  beforeAll(async () => {
    const present = await sql<{ name: string | null }>`
      select to_regclass('public.entity_field_value_option')::text as name
      union all select to_regclass('public.board_query_epoch')::text`.execute(db)
    if (present.rows.some((row) => row.name === null)) {
      throw new Error(
        'Run on `pnpm test-db run --mode schema-v1`: BRD3/epoch relations are absent.'
      )
    }
    await db
      .insertInto('tenant')
      .values({ id: ids.tenant, name: `options-${ids.tenant.slice(0, 8)}` } as never)
      .execute()
    await db
      .insertInto('hats')
      .values({ id: ids.hat, tenant_id: ids.tenant, name: 'options' } as never)
      .execute()
    await db
      .insertInto('task_board')
      .values([
        { id: ids.board, tenant_id: ids.tenant, name: 'Options board', owner_type: 'none' },
        { id: ids.otherBoard, tenant_id: ids.tenant, name: 'Other board', owner_type: 'none' },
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
        def(ids.priority, 'client_priority', 'select'),
        def(ids.stage, 'stage', 'status', { scope: 'board_membership', board_id: ids.board }),
        def(ids.otherStage, 'foreign_stage', 'status', {
          scope: 'board_membership',
          board_id: ids.otherBoard,
        }),
        def(ids.tags, 'tags', 'multi_select'),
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
        option(ids.high, ids.priority, 'high', 1),
        option(ids.low, ids.priority, 'low', 2),
        option(ids.lead, ids.stage, 'lead', 1),
        option(ids.won, ids.stage, 'won', 2),
        option(ids.otherLead, ids.otherStage, 'other_lead', 1),
        // Catalogue order (tie-breakers only): beta(1), zeta(1), alpha(2).
        option(ids.zeta, ids.tags, 'zeta', 1),
        option(ids.alpha, ids.tags, 'alpha', 2),
        option(ids.beta, ids.tags, 'beta', 1),
      ] as never)
      .execute()

    // Archived catalogue options remain valid historical values while stored rows reference them.
    await db
      .updateTable('entity_field_option')
      .set({ archived_at: new Date() })
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', ids.high)
      .execute()

    await seedTask('first', {
      priority: ids.high,
      stage: ids.lead,
      tags: [ids.alpha, ids.zeta, ids.beta],
      foreignTagOption: ids.otherLead,
    })
    await seedTask('second', { priority: ids.low, stage: ids.won, tags: [] })
    await seedTask('third', { stage: ids.lead, otherBoardStage: ids.otherLead })
    await seedTask('fourth', {})
    await seedTask('fifth', { tiedTags: [ids.alpha, ids.zeta, ids.beta] })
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

  it('projects option keys, ordered key lists, empty lists and absent values', async () => {
    const result = await run(projected())
    expect(BoardQueryResultResponseSchema.safeParse(result).success).toBe(true)
    const byRef = new Map(result.rows.map((row) => [String(row.object_ref_id), row.cells]))
    expect(byRef.get(refs.first!)).toEqual({
      [ids.priority]: { option_key: 'high' },
      [ids.stage]: { option_key: 'lead' },
      // The order the user wrote, not the catalogue order (which would be beta, zeta, alpha).
      [ids.tags]: { option_keys: ['alpha', 'zeta', 'beta'] },
    })
    expect(byRef.get(refs.second!)).toEqual({
      [ids.priority]: { option_key: 'low' },
      [ids.stage]: { option_key: 'won' },
      [ids.tags]: { option_keys: [] },
    })
    // Its other-Board status value (`other_lead`) never shows on this Board.
    expect(byRef.get(refs.third!)).toEqual({
      [ids.priority]: null,
      [ids.stage]: { option_key: 'lead' },
      [ids.tags]: null,
    })
    expect(byRef.get(refs.fourth!)).toEqual({
      [ids.priority]: null,
      [ids.stage]: null,
      [ids.tags]: null,
    })
    // Equal user positions: the option's sort_order, then key, decide.
    expect(byRef.get(refs.fifth!)).toEqual({
      [ids.priority]: null,
      [ids.stage]: null,
      [ids.tags]: { option_keys: ['beta', 'zeta', 'alpha'] },
    })
    expect(JSON.stringify(result)).not.toContain(ids.lead)
  })

  it('gives every row the lane key the metrics section groups it under (Board-local status)', async () => {
    const result = await run(
      projected({
        grouping: {
          field: { scope: 'board_membership', field_id: ids.stage },
          mode: 'single',
          hidden_group_keys: [],
        },
      })
    )
    const section = (result as { metrics?: BoardQueryMetricsSection }).metrics
    expect(section?.state).toBe('complete')
    const projectedCounts = new Map<string | null, number>()
    for (const row of result.rows) {
      const cell = (row.cells as Record<string, { option_key?: string } | null>)[ids.stage]
      const key = cell?.option_key ?? null
      projectedCounts.set(key, (projectedCounts.get(key) ?? 0) + 1)
    }
    const groupCounts = new Map(
      section!.groups.map((group) => [group.key, Number(group.population_count)])
    )
    expect(projectedCounts).toEqual(groupCounts)
    expect(groupCounts).toEqual(
      new Map<string | null, number>([
        ['lead', 2],
        ['won', 1],
        [null, 2],
      ])
    )
  })

  it('filters select and Board-local status by stable keys, with not_in excluding missing', async () => {
    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'client_priority',
        field_type: 'select',
        operator: 'in',
        values: ['high'],
      })
    ).resolves.toEqual(new Set([refs.first!]))

    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'client_priority',
        field_type: 'select',
        operator: 'not_in',
        values: ['high'],
      })
    ).resolves.toEqual(new Set([refs.second!]))

    await expect(
      matchingRefs({
        kind: 'group',
        operator: 'or',
        filters: [
          {
            kind: 'condition',
            field_key: 'client_priority',
            field_type: 'select',
            operator: 'not_in',
            values: ['high'],
          },
          {
            kind: 'condition',
            field_key: 'client_priority',
            field_type: 'select',
            operator: 'is_empty',
          },
        ],
      })
    ).resolves.toEqual(new Set([refs.second!, refs.third!, refs.fourth!, refs.fifth!]))

    // The same key on the other Board's field/value is not a match for this Board-local status.
    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'stage',
        field_type: 'status',
        operator: 'in',
        values: ['other_lead'],
      })
    ).resolves.toEqual(new Set())
    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'stage',
        field_type: 'status',
        operator: 'in',
        values: ['lead'],
      })
    ).resolves.toEqual(new Set([refs.first!, refs.third!]))

    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'foreign_stage',
        field_type: 'status',
        operator: 'in',
        values: ['other_lead'],
      })
    ).rejects.toMatchObject({ code: 'unknown_field', subject: 'foreign_stage' })
  })

  it('filters multi-select values with any, all, none and empty set semantics', async () => {
    for (const operator of ['contains_any', 'contains_all'] as const) {
      await expect(
        matchingRefs({
          kind: 'condition',
          field_key: 'tags',
          field_type: 'multi_select',
          operator,
          values: operator === 'contains_any' ? ['alpha'] : ['alpha', 'beta'],
        })
      ).resolves.toEqual(new Set([refs.first!, refs.fifth!]))
    }

    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'tags',
        field_type: 'multi_select',
        operator: 'contains_none',
        values: ['alpha'],
      })
    ).resolves.toEqual(new Set([refs.second!, refs.third!, refs.fourth!]))

    // The mapping FK permits this same-tenant option, but its owning field is different.
    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'tags',
        field_type: 'multi_select',
        operator: 'contains_any',
        values: ['other_lead'],
      })
    ).resolves.toEqual(new Set())
    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'tags',
        field_type: 'multi_select',
        operator: 'contains_all',
        values: ['alpha', 'other_lead'],
      })
    ).resolves.toEqual(new Set())
    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'tags',
        field_type: 'multi_select',
        operator: 'contains_none',
        values: ['other_lead'],
      })
    ).resolves.toEqual(
      new Set([refs.first!, refs.second!, refs.third!, refs.fourth!, refs.fifth!])
    )

    await expect(
      matchingRefs({
        kind: 'condition',
        field_key: 'tags',
        field_type: 'multi_select',
        operator: 'is_empty',
      })
    ).resolves.toEqual(new Set([refs.second!, refs.third!, refs.fourth!]))
  })

  it('applies the identical option predicate to full-set metric filters', async () => {
    const result = await run(
      projected({
        metrics: [
          {
            key: 'alpha_records',
            operation: 'count_all',
            field: null,
            filter: {
              kind: 'condition',
              field_key: 'tags',
              field_type: 'multi_select',
              operator: 'contains_any',
              values: ['alpha'],
            },
          },
        ],
      })
    )
    const section = (result as { metrics?: BoardQueryMetricsSection }).metrics
    expect(section?.state).toBe('complete')
    expect(section?.global.results[0]).toMatchObject({
      key: 'alpha_records',
      state: 'complete',
      value: '2',
    })
  })
})
