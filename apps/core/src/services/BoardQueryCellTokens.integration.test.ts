import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BoardQueryResultResponseSchema, type BoardQuery } from '@sara/contracts'

import type { Database } from '../config/database'
import { executeBoardQueryCellTokens } from './BoardQueryCellTokens'
import { BoardQueryService } from './BoardQueryService'
import { NOOP_NATIVE_ENTITY_TYPE_ENSURER } from '../tests/boards/brd3-native-entity-type-seed-fake-db'
import { hasBoardValueRevisionStorage } from './EntitySchemaService'

/**
 * BRD6 cell tokens against real PostgreSQL, on whichever schema the migration chain produces: with
 * or without the value-revision migration (V20260925002000). Applies nothing; it measures which
 * world it is in first, and proves both halves of the contract on either.
 *
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 -- pnpm --filter @sara/core
 * test:integration -- src/services/BoardQueryCellTokens.integration.test.ts`
 *
 * - With the revision storage, a human in `schema` mode gets a token and `writable` for the stored
 *   field, and an agent gets neither. Without it, the canonical fence answers `false`.
 * - The fail-closed path always runs: on a database without the storage through the real fence, on
 *   one with it through a service whose fence answers `false`. Either way the rows come back with no
 *   tokens, no `board_membership_id` and nothing writable, byte-identical to a requester that never
 *   reaches the fence.
 * - A failing token read stays inside its savepoint: a real 42703 without the column, a real
 *   division by zero inside the fence with it. The surrounding snapshot stays usable.
 *
 * It also proves `projection.include_membership` (Kanban move inputs): the membership id and version
 * come from the row join, independently of the value fence, and a query without the flag is
 * byte-identical whether the flag is absent or `false`.
 */

const ids = {
  tenant: randomUUID(),
  hat: randomUUID(),
  board: randomUUID(),
  entityType: randomUUID(),
  titleField: randomUUID(),
  codeField: randomUUID(),
  task: randomUUID(),
  ref: randomUUID(),
  membership: randomUUID(),
  origin: randomUUID(),
  value: randomUUID(),
}

const db = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 }),
  }),
})

const secret = Buffer.alloc(32, 5)
const dependencies = {
  now: () => Date.parse('2026-09-25T09:00:00.000Z'),
  cursorSecret: () => secret,
  nativeEntityTypes: NOOP_NATIVE_ENTITY_TYPE_ENSURER,
}
/** The canonical fence: it measures the real schema. */
const service = new BoardQueryService(db, 'schema', dependencies)
/** A fence that answers "absent": the fail-closed world on a database that has the storage. */
const closedFenceService = new BoardQueryService(db, 'schema', {
  ...dependencies,
  valueRevisionFence: async () => false,
})

/** The four revision triggers the canonical fence also requires, counted independently. */
const REVISION_TRIGGERS = [
  'entity_field_value_value_revision',
  'board_membership_field_value_value_revision',
  'entity_field_value_option_value_revision',
  'board_membership_field_value_option_value_revision',
]

function projectedQuery(includeMembership?: boolean): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: ids.board },
    filter: null,
    sort: [],
    projection: {
      row_mode: 'projected',
      fields: [
        { scope: 'object', field_id: ids.titleField },
        { scope: 'object', field_id: ids.codeField },
      ],
      ...(includeMembership === undefined ? {} : { include_membership: includeMembership }),
    },
  }
}

function run(
  requesterKind: 'human' | 'agent',
  includeMembership?: boolean,
  via: BoardQueryService = service
) {
  return via.runQuery({
    tenantId: ids.tenant,
    principal: { id: randomUUID(), tenantRole: 'user', isPlatformAdmin: false, requesterKind },
    query: projectedQuery(includeMembership),
  })
}

let revisionColumnPresent = false
let revisionTriggersEnabled = 0

/** The service whose fence fails on this database: the real one without storage, else forced. */
function failClosedService(): BoardQueryService {
  return revisionColumnPresent ? closedFenceService : service
}

describe('BRD6 cell tokens on the schema the migration chain produces', () => {
  beforeAll(async () => {
    const present = await sql<{ name: string | null }>`
      select to_regclass('public.entity_field_value')::text as name
      union all select to_regclass('public.board_query_epoch')::text`.execute(db)
    if (present.rows.some((row) => row.name === null)) {
      throw new Error(
        'Run on `pnpm test-db run --mode schema-v1`: BRD3/epoch relations are absent.'
      )
    }
    const column = await sql<{ present: boolean }>`
      select exists (
        select 1 from pg_catalog.pg_attribute
        where attrelid = to_regclass('public.entity_field_value')
          and attname = 'value_revision' and attnum > 0 and not attisdropped
      ) as present`.execute(db)
    revisionColumnPresent = column.rows[0]?.present === true
    const triggers = await sql<{ enabled: string }>`
      select count(*)::text as enabled from pg_catalog.pg_trigger
      where tgname in (${sql.join(REVISION_TRIGGERS)}) and tgenabled = 'O'`.execute(db)
    revisionTriggersEnabled = Number(triggers.rows[0]?.enabled ?? 0)

    await db
      .insertInto('tenant')
      .values({ id: ids.tenant, name: `cell-tokens-${ids.tenant.slice(0, 8)}` } as never)
      .execute()
    await db
      .insertInto('hats')
      .values({ id: ids.hat, tenant_id: ids.tenant, name: 'cell tokens' } as never)
      .execute()
    await db
      .insertInto('task_board')
      .values({
        id: ids.board,
        tenant_id: ids.tenant,
        name: 'Cell token board',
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
    const def = (id: string, key: string, extra: Record<string, unknown> = {}) => ({
      id,
      tenant_id: ids.tenant,
      entity_type_id: ids.entityType,
      board_id: null,
      key,
      name: key,
      field_type: 'text',
      scope: 'object',
      is_system: false,
      ...extra,
    })
    await db
      .insertInto('entity_field_definition')
      .values([
        def(ids.titleField, 'title', { is_system: true, native_column: 'title' }),
        def(ids.codeField, 'code'),
      ] as never)
      .execute()
    await db
      .insertInto('task')
      .values({
        id: ids.task,
        tenant_id: ids.tenant,
        hat_id: ids.hat,
        title: 'Ship the cell tokens',
        status: 'todo',
        priority: 'medium',
      } as never)
      .execute()
    await db
      .insertInto('object_ref')
      .values({
        id: ids.ref,
        tenant_id: ids.tenant,
        object_type: 'task',
        object_id: ids.task,
        source_hash: `hash-${ids.task}`,
      } as never)
      .execute()
    await db
      .insertInto('board_membership')
      .values({
        id: ids.membership,
        tenant_id: ids.tenant,
        board_id: ids.board,
        object_ref_id: ids.ref,
        is_active: false,
        resolved_effect: 'none',
      } as never)
      .execute()
    await db
      .insertInto('board_membership_origin')
      .values({
        id: ids.origin,
        tenant_id: ids.tenant,
        board_id: ids.board,
        membership_id: ids.membership,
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
        winning_origin_id: ids.origin,
      } as never)
      .where('id', '=', ids.membership)
      .execute()
    await db
      .insertInto('entity_field_value')
      .values({
        id: ids.value,
        tenant_id: ids.tenant,
        object_ref_id: ids.ref,
        field_definition_id: ids.codeField,
        field_type: 'text',
        field_scope: 'object',
        field_is_system: false,
        value_text: 'ACME',
      } as never)
      .execute()
  })

  afterAll(async () => {
    const tenants = [ids.tenant]
    await db.deleteFrom('board_membership_origin').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('board_membership').where('tenant_id', 'in', tenants).execute()
    await db.deleteFrom('entity_field_value').where('tenant_id', 'in', tenants).execute()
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

  it('measures the schema it runs on, and the canonical fence agrees with it', async () => {
    // Both worlds are legitimate, but only the one this checkout's migrations build: a database
    // that disagrees with them is the wrong database, and every branch below would judge it wrongly.
    const shipped = existsSync(
      resolve(
        __dirname,
        '../../../../database/archive/schema-v1-folded-2026-10-05/migrations/V20260925002000__board_value_revisions.sql'
      )
    )
    expect(revisionColumnPresent).toBe(shipped)
    // The migration installs the column and its four triggers together; a half-applied state is a
    // finding in itself, not a world this suite knows how to judge.
    expect(revisionTriggersEnabled).toBe(revisionColumnPresent ? REVISION_TRIGGERS.length : 0)
    await expect(hasBoardValueRevisionStorage(db)).resolves.toBe(revisionColumnPresent)
  })

  it('returns tokens and writability to a human only where the revision storage exists', async () => {
    const human = await run('human')
    expect(BoardQueryResultResponseSchema.safeParse(human).success).toBe(true)
    if (!revisionColumnPresent) {
      // Without the storage the canonical fence refuses; the fail-closed cases below prove the rows.
      expect(human.rows.some((row) => 'cell_tokens' in row)).toBe(false)
      expect(service.valueRevisionFenceCached).toBe(false)
      return
    }
    expect(human.rows).toEqual([
      expect.objectContaining({
        object_ref_id: ids.ref,
        board_membership_id: ids.membership,
        // The stored field only: a native (system) field has no value row and so no token.
        cell_tokens: { [ids.codeField]: { value_id: ids.value, value_revision: '1' } },
      }),
    ])
    const fields = new Map(
      ('fields' in human ? human.fields : []).map((field) => [field.field.field_id, field])
    )
    expect(fields.get(ids.codeField)).toMatchObject({ writable: true })
    expect('writable' in (fields.get(ids.titleField) ?? {})).toBe(false)
    expect(service.valueRevisionFenceCached).toBe(true)

    // An agent never reaches the fence: the same rows, no tokens, nothing writable.
    const agent = await run('agent')
    expect(agent.rows.some((row) => 'cell_tokens' in row)).toBe(false)
    expect('fields' in agent && agent.fields.some((field) => 'writable' in field)).toBe(false)
  })

  it('fails closed: rows with no tokens and nothing writable for a human in schema mode', async () => {
    const result = await run('human', undefined, failClosedService())
    expect(BoardQueryResultResponseSchema.safeParse(result).success).toBe(true)
    expect(result).toMatchObject({
      storage_present: true,
      row_mode: 'projected',
      rows: [
        {
          object_ref_id: ids.ref,
          record_id: ids.task,
          cells: {
            [ids.titleField]: { text: 'Ship the cell tokens' },
            [ids.codeField]: { text: 'ACME' },
          },
        },
      ],
    })
    expect(result.rows.some((row) => 'cell_tokens' in row)).toBe(false)
    expect(result.rows.some((row) => 'board_membership_id' in row)).toBe(false)
    expect('fields' in result && result.fields.some((field) => 'writable' in field)).toBe(false)
    expect(failClosedService().valueRevisionFenceCached).toBe(false)
  })

  it('fails closed byte-identically to a requester that never reaches the fence', async () => {
    const human = await run('human', undefined, failClosedService())
    const agent = await run('agent', undefined, failClosedService())
    expect(JSON.stringify(human)).toBe(JSON.stringify(agent))
  })

  it('returns Kanban move inputs from the row join, independent of the value fence', async () => {
    const stored = await db
      .selectFrom('board_membership')
      .select(sql<string>`version::text`.as('version'))
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', ids.membership)
      .executeTakeFirstOrThrow()
    const result = await run('agent', true)
    expect(BoardQueryResultResponseSchema.safeParse(result).success).toBe(true)
    expect(result.rows).toEqual([
      expect.objectContaining({
        object_ref_id: ids.ref,
        board_membership_id: ids.membership,
        membership_version: stored.version,
      }),
    ])
    // An agent never gets cell tokens, whatever the fence would say: move inputs only.
    expect(result.rows.some((row) => 'cell_tokens' in row)).toBe(false)
  })

  it('is byte-identical without the flag, whether absent or false', async () => {
    const absent = await run('human')
    const off = await run('human', false)
    expect(JSON.stringify(off)).toBe(JSON.stringify(absent))
    expect(absent.rows.some((row) => 'membership_version' in row)).toBe(false)
  })

  it('isolates a failing token read in its savepoint; the snapshot stays usable', async () => {
    const input = {
      tenantId: ids.tenant,
      boardId: ids.board,
      fields: [
        {
          id: ids.codeField,
          key: 'code',
          name: 'code',
          field_type: 'text' as const,
          scope: 'object' as const,
          is_system: false,
          native_column: null,
        },
      ],
      rows: [{ object_ref_id: ids.ref, board_membership_id: ids.membership }],
    }
    await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (transaction) => {
        const fenced = await executeBoardQueryCellTokens(transaction, input, {
          fence: hasBoardValueRevisionStorage,
        })
        if (revisionColumnPresent) {
          expect(fenced.state).toBe('read')
          // A real statement error inside the savepoint, raised where the fence runs.
          const failing = await executeBoardQueryCellTokens(transaction, input, {
            fence: async (executor) => {
              await sql`select 1 / 0`.execute(executor)
              return true
            },
          })
          expect(failing).toMatchObject({ state: 'failed', undefinedColumn: false })
        } else {
          expect(fenced).toEqual({ state: 'fence_failed' })
          // Forced past the fence, the read names the absent column: a real 42703.
          const forced = await executeBoardQueryCellTokens(transaction, input, { fence: null })
          expect(forced).toMatchObject({ state: 'failed', undefinedColumn: true })
        }

        // The transaction the rows were read in is still usable after the failed read.
        const after = await transaction
          .selectFrom('entity_field_value')
          .select('value_text')
          .where('tenant_id', '=', ids.tenant)
          .where('id', '=', ids.value)
          .executeTakeFirst()
        expect(after?.value_text).toBe('ACME')
      })
  })
})
