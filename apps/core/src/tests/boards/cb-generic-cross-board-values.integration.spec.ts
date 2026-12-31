/**
 * CB-GENERIC cross-Board value and archive acceptance on disposable Schema V1 PostgreSQL.
 *
 * The fixture is deliberately small: one custom record and one object_ref are shared by two
 * typed Boards, while each membership owns a value for its own Board-local field. The final
 * archive assertion checks the existing identity bridge and its value/membership history.
 */
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Keep the real audit writer; the isolated test database app role cannot create its partitions.
vi.mock('../../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => ({ partitionsCreated: 0 }) },
}))

import type { Database } from '../../config/database'
import { AssetService } from '../../services/AssetService'
import { BoardMembershipService } from '../../services/BoardMembershipService'
import { EntityValueService } from '../../services/EntityValueService'
import { TaskService } from '../../services/TaskService'
import { applyBrd3RehearsalSchema } from './brd3RehearsalSchema'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || ''
if (!adminUrl) {
  throw new Error(
    'SARA_TEST_ADMIN_DATABASE_URL must be supplied by the isolated integration runner'
  )
}
const ids = {
  tenant: randomUUID(),
  entityType: randomUUID(),
  boardA: randomUUID(),
  boardB: randomUUID(),
  intrinsicField: randomUUID(),
  relationField: randomUUID(),
  localFieldA: randomUUID(),
  localFieldB: randomUUID(),
  actor: randomUUID(),
}

const admin = new pg.Pool({ connectionString: adminUrl, max: 3 })
admin.on('connect', (client) => {
  void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [ids.tenant])
  void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
})

const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool: admin }) })
const appPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 })
appPool.on('connect', (client) => {
  void client.query('SET ROLE sara_app')
  void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [ids.tenant])
  void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
})
const appDb = new Kysely<Database>({ dialect: new PostgresDialect({ pool: appPool }) })
const actor = { type: 'user', id: ids.actor } as const
const memberships = new BoardMembershipService(appDb, 'membership')
const values = new EntityValueService(appDb, 'schema', Date.now, memberships)

async function ensureAuditPartitions(): Promise<void> {
  const now = new Date()
  for (let monthOffset = 0; monthOffset <= 2; monthOffset += 1) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + monthOffset, 1))
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
    const suffix = `y${start.getUTCFullYear()}m${String(start.getUTCMonth() + 1).padStart(2, '0')}`
    for (const table of ['audit_activity', 'audit_revisions']) {
      await sql
        .raw(
          `CREATE TABLE IF NOT EXISTS public.${table}_${suffix} PARTITION OF public.${table} ` +
            `FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`
        )
        .execute(db)
    }
  }
}

async function membership(boardId: string, objectRefId: string) {
  return appDb.transaction().execute((trx) =>
    memberships.includeObjectInTransaction(trx, {
      tenantId: ids.tenant,
      boardId,
      objectRefId,
      createdBy: ids.actor,
    })
  )
}

beforeAll(async () => {
  expect(adminUrl, 'SARA_TEST_ADMIN_DATABASE_URL must point at the disposable test clone').not.toBe(
    ''
  )
  await applyBrd3RehearsalSchema(db)
  await ensureAuditPartitions()

  await db
    .insertInto('tenant')
    .values({ id: ids.tenant, name: `cb-generic-${ids.tenant.slice(0, 8)}` } as never)
    .execute()
  await db
    .insertInto('entity_type_definition')
    .values({
      id: ids.entityType,
      tenant_id: ids.tenant,
      key: `cb_${ids.entityType.replaceAll('-', '').slice(0, 12)}`,
      name_singular: 'Cross-board record',
      name_plural: 'Cross-board records',
      entity_kind: 'custom',
      backing_type: 'generic_record',
    } as never)
    .execute()
  await db
    .insertInto('task_board')
    .values([
      {
        id: ids.boardA,
        tenant_id: ids.tenant,
        name: 'CB Generic A',
        owner_type: 'none',
        primary_entity_type_id: ids.entityType,
      },
      {
        id: ids.boardB,
        tenant_id: ids.tenant,
        name: 'CB Generic B',
        owner_type: 'none',
        primary_entity_type_id: ids.entityType,
      },
    ] as never)
    .execute()

  const field = (
    id: string,
    key: string,
    boardId: string | null,
    fieldType = 'text',
    config = '{}'
  ) => ({
    id,
    tenant_id: ids.tenant,
    entity_type_id: ids.entityType,
    board_id: boardId,
    key,
    name: key,
    field_type: fieldType,
    scope: boardId === null ? 'object' : 'board_membership',
    is_system: false,
    native_column: null,
    is_required: false,
    is_unique: false,
    validation_json: sql`'{}'::jsonb`,
    config_json: sql`${config}::jsonb`,
    sort_order: 0,
    introduced_in_schema_version: 1,
  })
  await db
    .insertInto('entity_field_definition')
    .values([
      field(ids.intrinsicField, 'source_value', null),
      field(
        ids.relationField,
        'related_records',
        null,
        'relation',
        JSON.stringify({
          target_entity_type_keys: [`cb_${ids.entityType.replaceAll('-', '').slice(0, 12)}`],
        })
      ),
      field(ids.localFieldA, 'board_state', ids.boardA),
      field(ids.localFieldB, 'board_state', ids.boardB),
    ] as never)
    .execute()

  const definition = await sql<{ def: string }>`
    SELECT pg_get_functiondef('public.board_membership_validate_object_ref_v1()'::regprocedure) AS def
  `.execute(db)
  expect(definition.rows[0]?.def).toMatch(
    /IF referenced_object_type IN \('task', 'custom_entity_record'\) THEN\s+RETURN NEW;\s+END IF;/u
  )
})

afterAll(async () => {
  await appDb.destroy()
  await db.destroy()
})

describe('CB-GENERIC cross-Board values on Schema V1', () => {
  it('uses an exact object value token and schema revision for boardless value writes', async () => {
    const type = await db
      .selectFrom('entity_type_definition')
      .select('schema_version')
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', ids.entityType)
      .executeTakeFirstOrThrow()
    const created = await values.createRecord(
      ids.tenant,
      { entity_type_id: ids.entityType, title: 'CAS-protected object record' },
      actor
    )
    const firstWrite = await values.setObjectValue(
      ids.tenant,
      {
        object_ref_id: created.object_ref_id!,
        field_id: ids.intrinsicField,
        value: { text: 'first value' },
        expected_schema_version: type.schema_version,
        expected: null,
      },
      actor
    )
    expect(firstWrite.outcome).toBe('set')

    const loaded = await values.readObjectRecord({
      tenantId: ids.tenant,
      recordId: created.record.id,
      requesterKind: 'human',
      principalId: ids.actor,
    })
    const cell = loaded.editable_cells?.find(
      (candidate) => candidate.field_id === ids.intrinsicField
    )
    expect(cell).toMatchObject({
      value: { text: 'first value' },
      token: { value_id: firstWrite.value_id, value_revision: expect.any(String) },
    })

    await expect(
      values.setObjectValue(
        ids.tenant,
        {
          object_ref_id: created.object_ref_id!,
          field_id: ids.intrinsicField,
          value: { text: 'stale empty-token overwrite' },
          expected_schema_version: type.schema_version,
          expected: null,
        },
        actor
      )
    ).rejects.toMatchObject({ code: 'BOARD_VALUE_CONFLICT' })

    const token = cell?.token
    expect(token).not.toBeNull()
    const updated = await values.setObjectValue(
      ids.tenant,
      {
        object_ref_id: created.object_ref_id!,
        field_id: ids.intrinsicField,
        value: { text: 'second value' },
        expected_schema_version: type.schema_version,
        expected: token!,
      },
      actor
    )
    expect(updated.outcome).toBe('set')
    await expect(
      values.readObjectRecord({
        tenantId: ids.tenant,
        recordId: created.record.id,
        requesterKind: 'human',
        principalId: ids.actor,
      })
    ).resolves.toMatchObject({
      editable_cells: expect.arrayContaining([
        expect.objectContaining({ field_id: ids.intrinsicField, value: { text: 'second value' } }),
      ]),
    })

    await db
      .updateTable('entity_type_definition')
      .set({ schema_version: Number(type.schema_version) + 1 })
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', ids.entityType)
      .execute()
    const currentCell = (
      await values.readObjectRecord({
        tenantId: ids.tenant,
        recordId: created.record.id,
        requesterKind: 'human',
      })
    ).editable_cells?.find((candidate) => candidate.field_id === ids.intrinsicField)
    await expect(
      values.setObjectValue(
        ids.tenant,
        {
          object_ref_id: created.object_ref_id!,
          field_id: ids.intrinsicField,
          value: { text: 'stale schema overwrite' },
          expected_schema_version: type.schema_version,
          expected: currentCell!.token!,
        },
        actor
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' })
  })

  it('shares intrinsic values, isolates membership values, and keeps identity history on archive', async () => {
    const created = await values.createRecord(
      ids.tenant,
      { entity_type_id: ids.entityType, title: 'Shared generic record' },
      actor
    )
    expect(created.object_ref_present).toBe(true)
    expect(created.object_ref_id).not.toBeNull()

    const objectValue = await values.setObjectValue(
      ids.tenant,
      {
        object_ref_id: created.object_ref_id!,
        field_id: ids.intrinsicField,
        value: { text: 'shared intrinsic value' },
      },
      actor
    )
    const membershipA = await membership(ids.boardA, created.object_ref_id!)
    const membershipB = await membership(ids.boardB, created.object_ref_id!)
    await values.setMembershipValue(
      ids.tenant,
      {
        board_id: ids.boardA,
        board_membership_id: membershipA.membership_id,
        field_id: ids.localFieldA,
        value: { text: 'Board A value' },
      },
      actor
    )
    await values.setMembershipValue(
      ids.tenant,
      {
        board_id: ids.boardB,
        board_membership_id: membershipB.membership_id,
        field_id: ids.localFieldB,
        value: { text: 'Board B value' },
      },
      actor
    )

    expect(membershipA.is_active).toBe(true)
    expect(membershipB.is_active).toBe(true)
    const shared = await values.readObjectValues({
      tenantId: ids.tenant,
      objectRefId: created.object_ref_id!,
    })
    const boardA = await values.readMembershipValues({
      tenantId: ids.tenant,
      boardId: ids.boardA,
      boardMembershipId: membershipA.membership_id,
    })
    const boardB = await values.readMembershipValues({
      tenantId: ids.tenant,
      boardId: ids.boardB,
      boardMembershipId: membershipB.membership_id,
    })
    expect(shared.values).toHaveLength(1)
    expect(shared.values[0]).toMatchObject({
      field_id: ids.intrinsicField,
      value: { text: 'shared intrinsic value' },
    })
    expect(boardA.values).toHaveLength(1)
    expect(boardA.values[0]).toMatchObject({
      field_id: ids.localFieldA,
      value: { text: 'Board A value' },
    })
    expect(boardB.values).toHaveLength(1)
    expect(boardB.values[0]).toMatchObject({
      field_id: ids.localFieldB,
      value: { text: 'Board B value' },
    })
    expect(boardA.values[0]?.value).not.toEqual(boardB.values[0]?.value)
    expect(objectValue.scope).toBe('object')

    const refBefore = await db
      .selectFrom('object_ref')
      .select([
        'id',
        'tenant_id',
        'object_type',
        'object_id',
        'entity_type_definition_id',
        'created_at',
        'deleted_at',
      ])
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', created.object_ref_id!)
      .executeTakeFirstOrThrow()
    const objectValueIdsBefore = await db
      .selectFrom('entity_field_value')
      .select('id')
      .where('tenant_id', '=', ids.tenant)
      .where('object_ref_id', '=', created.object_ref_id!)
      .execute()
    const localValueIdsBefore = await db
      .selectFrom('board_membership_field_value')
      .select(['id', 'board_id', 'board_membership_id'])
      .where('tenant_id', '=', ids.tenant)
      .where('board_membership_id', 'in', [membershipA.membership_id, membershipB.membership_id])
      .orderBy('board_id')
      .execute()
    const membershipsBefore = await db
      .selectFrom('board_membership')
      .select(['id', 'board_id', 'object_ref_id'])
      .where('tenant_id', '=', ids.tenant)
      .where('id', 'in', [membershipA.membership_id, membershipB.membership_id])
      .orderBy('board_id')
      .execute()

    const archived = await values.archiveRecord(
      ids.tenant,
      {
        board_id: ids.boardA,
        record_id: created.record.id,
        expected_record_version: created.record.record_version,
      },
      actor
    )
    expect(archived.record.archived_at).not.toBeNull()
    expect(archived.object_ref_present).toBe(true)
    expect(archived.object_ref_id).toBe(created.object_ref_id)

    const refAfter = await db
      .selectFrom('object_ref')
      .select([
        'id',
        'tenant_id',
        'object_type',
        'object_id',
        'entity_type_definition_id',
        'created_at',
        'deleted_at',
      ])
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', created.object_ref_id!)
      .executeTakeFirstOrThrow()
    const objectValueIdsAfter = await db
      .selectFrom('entity_field_value')
      .select('id')
      .where('tenant_id', '=', ids.tenant)
      .where('object_ref_id', '=', created.object_ref_id!)
      .execute()
    const localValueIdsAfter = await db
      .selectFrom('board_membership_field_value')
      .select(['id', 'board_id', 'board_membership_id'])
      .where('tenant_id', '=', ids.tenant)
      .where('board_membership_id', 'in', [membershipA.membership_id, membershipB.membership_id])
      .orderBy('board_id')
      .execute()
    const membershipsAfter = await db
      .selectFrom('board_membership')
      .select(['id', 'board_id', 'object_ref_id'])
      .where('tenant_id', '=', ids.tenant)
      .where('id', 'in', [membershipA.membership_id, membershipB.membership_id])
      .orderBy('board_id')
      .execute()

    expect(refAfter).toMatchObject({
      id: refBefore.id,
      tenant_id: ids.tenant,
      object_type: 'custom_entity_record',
      object_id: created.record.id,
      entity_type_definition_id: ids.entityType,
      created_at: refBefore.created_at,
    })
    expect(refBefore.deleted_at).toBeNull()
    expect(refAfter.deleted_at).not.toBeNull()
    expect(objectValueIdsAfter).toEqual(objectValueIdsBefore)
    expect(localValueIdsAfter).toEqual(localValueIdsBefore)
    expect(membershipsAfter).toEqual(membershipsBefore)
  })

  it('archives an object type without deleting its records and refuses later value mutations', async () => {
    const { EntitySchemaService } = await import('../../services/EntitySchemaService')
    const schema = new EntitySchemaService(db, 'schema')
    const taskService = new TaskService(db)
    const assetService = new AssetService(db)
    const created = await values.createRecord(
      ids.tenant,
      { entity_type_id: ids.entityType, title: 'Preserved after type archive' },
      actor
    )
    const type = await db
      .selectFrom('entity_type_definition')
      .select(['id', 'schema_version'])
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', ids.entityType)
      .executeTakeFirstOrThrow()
    const seeded = await values.setObjectValue(
      ids.tenant,
      {
        object_ref_id: created.object_ref_id!,
        field_id: ids.intrinsicField,
        value: { text: 'retained value' },
        expected_schema_version: type.schema_version,
        expected: null,
      },
      actor
    )
    const beforeArchive = await values.readObjectRecord({
      tenantId: ids.tenant,
      recordId: created.record.id,
      requesterKind: 'human',
      principalId: ids.actor,
    })
    const valueToken = beforeArchive.editable_cells?.find(
      (candidate) => candidate.field_id === ids.intrinsicField
    )?.token
    expect(valueToken).toMatchObject({
      value_id: seeded.value_id,
      value_revision: expect.any(String),
    })
    const activeSchema = await schema.readSchema({ tenantId: ids.tenant, boardId: null })
    expect(activeSchema.entity_types.some((entry) => entry.entity_type.id === ids.entityType)).toBe(
      true
    )

    const archived = await schema.archiveEntityType(
      ids.tenant,
      ids.entityType,
      actor,
      type.schema_version
    )
    expect(archived.entity_type).toMatchObject({ status: 'archived' })
    const directory = await schema.readSchema({ tenantId: ids.tenant, boardId: null })
    expect(directory.entity_types.some((entry) => entry.entity_type.id === ids.entityType)).toBe(
      false
    )
    await expect(
      values.readObjectRecord({ tenantId: ids.tenant, recordId: created.record.id })
    ).resolves.toMatchObject({
      record: { id: created.record.id, title: 'Preserved after type archive' },
      object_ref_id: created.object_ref_id,
    })

    const storedValue = await db
      .selectFrom('entity_field_value')
      .select(['id', 'value_text'])
      .where('tenant_id', '=', ids.tenant)
      .where('object_ref_id', '=', created.object_ref_id!)
      .where('field_definition_id', '=', ids.intrinsicField)
      .executeTakeFirstOrThrow()
    expect(storedValue).toMatchObject({ id: seeded.value_id, value_text: 'retained value' })
    const loaded = await values.readObjectRecord({
      tenantId: ids.tenant,
      recordId: created.record.id,
      requesterKind: 'human',
      principalId: ids.actor,
    })
    const cell = loaded.editable_cells?.find(
      (candidate) => candidate.field_id === ids.intrinsicField
    )
    expect(cell).toBeUndefined()
    await expect(
      values.setObjectValue(
        ids.tenant,
        {
          object_ref_id: created.object_ref_id!,
          field_id: ids.intrinsicField,
          value: { text: 'must be refused' },
          expected_schema_version: type.schema_version,
          expected: valueToken!,
        },
        actor
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      values.setRelation(
        ids.tenant,
        {
          source_object_ref_id: created.object_ref_id!,
          field_id: ids.relationField,
          target_object_ref_ids: [],
          expected_target_object_ref_ids: [],
        },
        actor
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      taskService.createBoardRecordComment({
        recordId: created.record.id,
        tenantId: ids.tenant,
        userId: ids.actor,
        body: 'must not be added after type archive',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    vi.spyOn(assetService, 'mailboxAccessForUser').mockResolvedValue(undefined as never)
    const assetLookup = vi
      .spyOn(
        assetService as unknown as { writableAssetId: (...args: never[]) => never },
        'writableAssetId'
      )
      .mockImplementation(() => {
        throw new Error('archived record guard should run before asset lookup')
      })
    await expect(
      assetService.setBoardRecordAssetLink({
        tenant_id: ids.tenant,
        actor_id: ids.actor,
        record_id: created.record.id,
        asset_id: randomUUID(),
        operation: 'link',
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(assetLookup).not.toHaveBeenCalled()
    await expect(
      db
        .selectFrom('entity_field_value')
        .select('value_text')
        .where('tenant_id', '=', ids.tenant)
        .where('id', '=', seeded.value_id!)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({ value_text: 'retained value' })
  })
})
