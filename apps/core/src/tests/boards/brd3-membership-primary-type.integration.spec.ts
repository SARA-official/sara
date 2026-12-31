/**
 * The canonical membership reader and transaction-aware writer against disposable Schema V1.
 * The SQL validator remains the final tenant-qualified active-ref check on writes.
 */
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { BoardMembershipService } from '../../services/BoardMembershipService'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const admin = new pg.Pool({ connectionString: adminUrl, max: 2 })
const ids = {
  tenant: randomUUID(),
  otherTenant: randomUUID(),
  taskType: randomUUID(),
  customType: randomUUID(),
  otherCustomType: randomUUID(),
  foreignCustomType: randomUUID(),
  taskBoard: randomUUID(),
  customBoard: randomUUID(),
  otherCustomBoard: randomUUID(),
  nullBoard: randomUUID(),
  task: randomUUID(),
  nullBoardTask: randomUUID(),
  customRecord: randomUUID(),
  typeLockRecord: randomUUID(),
  deletedRecord: randomUUID(),
  foreignRecord: randomUUID(),
  routeRecord: randomUUID(),
  privateRecord: randomUUID(),
  actor: randomUUID(),
  privateOwner: randomUUID(),
}
let taskRef = ''
let nullBoardTaskRef = ''
let customRef = ''
let typeLockRef = ''
let deletedRef = ''
let foreignRef = ''
let routeRef = ''
let privateRef = ''

function runtime(tenantId: string): Kysely<Database> {
  const pool = new pg.Pool({ connectionString: adminUrl, max: 2 })
  pool.on('connect', (client) => {
    void client.query('SET ROLE sara_app')
    void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [tenantId])
    void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
  })
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
}

const tenantDb = runtime(ids.tenant)
const otherDb = runtime(ids.otherTenant)
const service = new BoardMembershipService(tenantDb, 'membership')
const otherService = new BoardMembershipService(otherDb, 'membership')

async function membershipCounts(): Promise<{ memberships: number; origins: number }> {
  const result = await admin.query<{ memberships: number; origins: number }>(
    `
    SELECT
      (SELECT count(*)::int FROM public.board_membership WHERE tenant_id = $1) AS memberships,
      (SELECT count(*)::int FROM public.board_membership_origin WHERE tenant_id = $1) AS origins
  `,
    [ids.tenant]
  )
  return result.rows[0]!
}

async function include(boardId: string, objectRefId: string) {
  return tenantDb.transaction().execute((trx) =>
    service.includeObjectInTransaction(trx, {
      tenantId: ids.tenant,
      boardId,
      objectRefId,
      createdBy: ids.actor,
    })
  )
}

beforeAll(async () => {
  expect(adminUrl).not.toBe('')
  await admin.query(
    `INSERT INTO public.tenant (id, name) VALUES ($1, 'Membership guard A'), ($2, 'Membership guard B')`,
    [ids.tenant, ids.otherTenant]
  )
  await admin.query(
    `
    INSERT INTO public.entity_type_definition
      (id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type,
       backing_object_type, backing_table)
    VALUES
      ($1, $5, 'task', 'Task', 'Tasks', 'system', 'native_table', 'task', 'public.task'),
      ($2, $5, 'invoice', 'Invoice', 'Invoices', 'custom', 'generic_record', NULL, NULL),
      ($3, $5, 'deal', 'Deal', 'Deals', 'custom', 'generic_record', NULL, NULL),
      ($4, $6, 'invoice', 'Invoice', 'Invoices', 'custom', 'generic_record', NULL, NULL)
  `,
    [
      ids.taskType,
      ids.customType,
      ids.otherCustomType,
      ids.foreignCustomType,
      ids.tenant,
      ids.otherTenant,
    ]
  )
  await admin.query(
    `
    INSERT INTO public.task_board (id, tenant_id, name, owner_type, primary_entity_type_id)
    VALUES
      ($1, $5, 'Task Board', 'none', $6),
      ($2, $5, 'Invoice Board', 'none', $7),
      ($3, $5, 'Deal Board', 'none', $8),
      ($4, $9, 'Legacy unbound Board', 'none', NULL)
  `,
    [
      ids.taskBoard,
      ids.customBoard,
      ids.otherCustomBoard,
      ids.nullBoard,
      ids.tenant,
      ids.taskType,
      ids.customType,
      ids.otherCustomType,
      ids.otherTenant,
    ]
  )
  const hats = await admin.query<{ tenant_id: string; id: string }>(
    `
    INSERT INTO public.hats (tenant_id, name)
    VALUES ($1, 'Membership guard A'), ($2, 'Membership guard B')
    RETURNING tenant_id, id
  `,
    [ids.tenant, ids.otherTenant]
  )
  const hat = hats.rows.find((row) => row.tenant_id === ids.tenant)!.id
  const otherHat = hats.rows.find((row) => row.tenant_id === ids.otherTenant)!.id
  await admin.query(
    `
    INSERT INTO public.task (id, tenant_id, hat_id, title)
    VALUES ($1, $3, $5, 'Task member'), ($2, $4, $6, 'Legacy task member')
  `,
    [ids.task, ids.nullBoardTask, ids.tenant, ids.otherTenant, hat, otherHat]
  )
  for (const [tenantId, taskId] of [
    [ids.tenant, ids.task],
    [ids.otherTenant, ids.nullBoardTask],
  ]) {
    await admin.query(
      `
      INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_kind, source_hash)
      VALUES ($1, 'task', $2, 'system_created', 'membership-guard-probe')
      ON CONFLICT (tenant_id, object_type, object_id) DO NOTHING
    `,
      [tenantId, taskId]
    )
  }
  const refs = await admin.query<{ tenant_id: string; object_id: string; id: string }>(
    `
    SELECT tenant_id, object_id, id FROM public.object_ref
    WHERE (tenant_id = $1 AND object_id = $3) OR (tenant_id = $2 AND object_id = $4)
  `,
    [ids.tenant, ids.otherTenant, ids.task, ids.nullBoardTask]
  )
  taskRef = refs.rows.find((row) => row.object_id === ids.task)!.id
  nullBoardTaskRef = refs.rows.find((row) => row.object_id === ids.nullBoardTask)!.id

  await admin.query(
    `
    INSERT INTO public.custom_entity_record
      (id, tenant_id, entity_type_id, title, created_by_type)
    VALUES
      ($1, $4, $5, 'Active invoice', 'system'),
      ($2, $4, $5, 'Archived invoice', 'system'),
      ($3, $6, $7, 'Foreign invoice', 'system'),
      ($8, $4, $5, 'Lock probe invoice', 'system'),
      ($9, $4, $5, 'Object route invoice', 'system'),
      ($10, $4, $5, 'Private invoice', 'system')
  `,
    [
      ids.customRecord,
      ids.deletedRecord,
      ids.foreignRecord,
      ids.tenant,
      ids.customType,
      ids.otherTenant,
      ids.foreignCustomType,
      ids.typeLockRecord,
      ids.routeRecord,
      ids.privateRecord,
    ]
  )
  await admin.query('UPDATE public.custom_entity_record SET archived_at = now() WHERE id = $1', [
    ids.deletedRecord,
  ])
  const privateObject = await admin.query<{ id: string }>(
    `UPDATE public.object_ref
     SET visibility_scope = 'private', owner_user_id = $1
     WHERE tenant_id = $2 AND object_type = 'custom_entity_record' AND object_id = $3
     RETURNING id`,
    [ids.privateOwner, ids.tenant, ids.privateRecord]
  )
  privateRef = privateObject.rows[0]!.id
  const customRefs = await admin.query<{ object_id: string; id: string }>(
    `
    SELECT object_id, id FROM public.object_ref
    WHERE object_id = ANY($1::uuid[])
  `,
    [[ids.customRecord, ids.deletedRecord, ids.foreignRecord, ids.typeLockRecord, ids.routeRecord]]
  )
  customRef = customRefs.rows.find((row) => row.object_id === ids.customRecord)!.id
  typeLockRef = customRefs.rows.find((row) => row.object_id === ids.typeLockRecord)!.id
  deletedRef = customRefs.rows.find((row) => row.object_id === ids.deletedRecord)!.id
  foreignRef = customRefs.rows.find((row) => row.object_id === ids.foreignRecord)!.id
  routeRef = customRefs.rows.find((row) => row.object_id === ids.routeRecord)!.id
})

afterAll(async () => {
  await tenantDb.destroy()
  await otherDb.destroy()
  await admin.end()
})

describe('Board membership primary entity type guard', () => {
  it('lists live same-type records and redacts private titles for other principals', async () => {
    const list = (principalId: string) =>
      service.listBoardMemberships(ids.tenant, ids.customBoard, { principalId })
    const { items } = await list(ids.actor)
    expect(items.map((item) => item.object)).toEqual(
      expect.arrayContaining([
        { object_type: 'custom_entity_record', object_id: ids.customRecord, title: 'Active invoice' },
        { object_type: 'custom_entity_record', object_id: ids.privateRecord, title: null },
      ])
    )
    expect(items.some((item) => item.object.object_id === ids.deletedRecord)).toBe(false)
    const owned = await list(ids.privateOwner)
    expect(owned.items.find((item) => item.object.object_id === ids.privateRecord)?.object.title).toBe(
      'Private invoice'
    )
  })

  it('filters explicit includes before paginating and omits type-only members', async () => {
    await include(ids.customBoard, privateRef)
    await include(ids.customBoard, customRef)

    const options = { principalId: ids.actor, origin: 'explicit' as const, limit: 1 }
    const first = await service.listBoardMemberships(ids.tenant, ids.customBoard, options)
    expect(first.items).toHaveLength(1)
    expect(first.next_cursor).toBe(first.items[0]?.id)
    const second = await service.listBoardMemberships(ids.tenant, ids.customBoard, {
      ...options,
      cursor: first.next_cursor!,
    })
    expect(second.items).toHaveLength(1)
    expect(second.next_cursor).toBeNull()
    expect(new Set([...first.items, ...second.items].map((item) => item.object.object_id))).toEqual(
      new Set([ids.privateRecord, ids.customRecord])
    )
  })

  it('accepts the same custom type through the transaction-aware writer', async () => {
    await expect(include(ids.customBoard, customRef)).resolves.toMatchObject({ is_active: true })
  })

  it('includes only the exact active tenant custom record through the canonical object writer', async () => {
    const included = await service.includeObject(
      ids.tenant,
      ids.customBoard,
      routeRef,
      ids.routeRecord,
      ids.actor
    )
    expect(included).toMatchObject({ changed: true, membership: { is_active: true } })

    const before = await membershipCounts()
    await expect(
      service.includeObject(ids.tenant, ids.customBoard, routeRef, ids.customRecord, ids.actor)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      service.includeObject(ids.tenant, ids.customBoard, foreignRef, ids.foreignRecord, ids.actor)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      service.includeObject(ids.tenant, ids.otherCustomBoard, routeRef, ids.routeRecord, ids.actor)
    ).rejects.toMatchObject({ code: 'BOARD_ENTITY_TYPE_MISMATCH' })
    expect(await membershipCounts()).toEqual(before)
  })

  it('keeps a Board FK KEY SHARE compatible and waits for an in-flight type archive', async () => {
    const blocker = await admin.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query('SELECT id FROM public.task_board WHERE id = $1 FOR KEY SHARE', [
        ids.customBoard,
      ])
      // A FOR UPDATE Board lock would time out here; FOR NO KEY UPDATE is FK-compatible.
      await expect(
        tenantDb.transaction().execute(async (trx) => {
          await sql`SET LOCAL lock_timeout = '250ms'`.execute(trx)
          return service.includeObjectInTransaction(trx, {
            tenantId: ids.tenant,
            boardId: ids.customBoard,
            objectRefId: customRef,
            createdBy: ids.actor,
          })
        })
      ).resolves.toMatchObject({ is_active: true })
      await blocker.query('ROLLBACK')

      await blocker.query('BEGIN')
      await blocker.query('SELECT id FROM public.entity_type_definition WHERE id = $1 FOR UPDATE', [
        ids.customType,
      ])
      const before = await membershipCounts()
      // An unlocked type read would admit this ref while archive holds the row; SHARE must wait.
      await expect(
        tenantDb.transaction().execute(async (trx) => {
          await sql`SET LOCAL lock_timeout = '250ms'`.execute(trx)
          return service.includeObjectInTransaction(trx, {
            tenantId: ids.tenant,
            boardId: ids.customBoard,
            objectRefId: typeLockRef,
            createdBy: ids.actor,
          })
        })
      ).rejects.toMatchObject({ code: '55P03' })
      expect(await membershipCounts()).toEqual(before)
      await blocker.query('ROLLBACK')
      await expect(include(ids.customBoard, typeLockRef)).resolves.toMatchObject({
        is_active: true,
      })
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined)
      blocker.release()
    }
  })

  it.each([
    [
      'another custom type',
      () => include(ids.otherCustomBoard, customRef),
      'BOARD_ENTITY_TYPE_MISMATCH',
    ],
    ['Task on custom Board', () => include(ids.customBoard, taskRef), 'BOARD_ENTITY_TYPE_MISMATCH'],
    ['custom on Task Board', () => include(ids.taskBoard, customRef), 'BOARD_ENTITY_TYPE_MISMATCH'],
    ['foreign tenant ref', () => include(ids.customBoard, foreignRef), 'NOT_FOUND'],
    ['archived ref', () => include(ids.customBoard, deletedRef), 'NOT_FOUND'],
    ['missing ref', () => include(ids.customBoard, randomUUID()), 'NOT_FOUND'],
  ])('rejects %s before membership and origin writes', async (_label, action, code) => {
    const before = await membershipCounts()
    await expect(action()).rejects.toMatchObject({ code })
    expect(await membershipCounts()).toEqual(before)
  })

  it('keeps a Task membership on a typed Task Board and refuses Task on custom Board', async () => {
    const included = await service.setExplicit(
      ids.tenant,
      ids.task,
      ids.taskBoard,
      ids.actor,
      'include'
    )
    expect(included.membership).toMatchObject({ is_active: true })
    const { items } = await service.listBoardMemberships(ids.tenant, ids.taskBoard, {
      principalId: ids.actor,
    })
    expect(items.map((item) => item.object)).toEqual([
      { object_type: 'task', object_id: ids.task, title: 'Task member' },
    ])
    const before = await membershipCounts()
    await expect(
      service.setExplicit(ids.tenant, ids.task, ids.customBoard, ids.actor, 'include')
    ).rejects.toMatchObject({ code: 'BOARD_ENTITY_TYPE_MISMATCH' })
    expect(await membershipCounts()).toEqual(before)
  })

  it('preserves the documented NULL Board Task-only legacy exception', async () => {
    const board = await admin.query<{ primary_entity_type_id: string | null }>(
      'SELECT primary_entity_type_id FROM public.task_board WHERE id = $1',
      [ids.nullBoard]
    )
    expect(board.rows[0]?.primary_entity_type_id).toBeNull()
    const included = await otherService.setExplicit(
      ids.otherTenant,
      ids.nullBoardTask,
      ids.nullBoard,
      ids.actor,
      'include'
    )
    expect(included.membership).toMatchObject({ is_active: true })
    // A custom ref in this same tenant cannot use the legacy Task-only exception.
    await expect(
      otherDb.transaction().execute((trx) =>
        otherService.includeObjectInTransaction(trx, {
          tenantId: ids.otherTenant,
          boardId: ids.nullBoard,
          objectRefId: foreignRef,
          createdBy: ids.actor,
        })
      )
    ).rejects.toMatchObject({ code: 'BOARD_ENTITY_TYPE_MISMATCH' })
    expect(nullBoardTaskRef).not.toBe('')
  })
})
