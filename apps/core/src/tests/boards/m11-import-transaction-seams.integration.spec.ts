/** Caller-owned transaction seams reuse the existing M11 Board write owners. */
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The restricted runtime role cannot create audit partitions. Keep the real writer and provision
// the disposable test partition as admin before the canonical record write.
vi.mock('../../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => ({ partitionsCreated: 0 }) },
}))

import type { Database } from '../../config/database'
import { BoardMembershipService } from '../../services/BoardMembershipService'
import { BoardService } from '../../services/BoardService'
import { BoardViewConfigService } from '../../services/BoardViewConfigService'
import { EntitySchemaService } from '../../services/EntitySchemaService'
import { EntityValueService } from '../../services/EntityValueService'
import { OperationError } from '../../utils/errors'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const tenantId = randomUUID()
const foreignTenantId = randomUUID()
const principalId = randomUUID()
const actor = { type: 'user', id: principalId } as const

function runtimeDatabase(id: string): { db: Kysely<Database>; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: adminUrl, max: 2 })
  pool.on('connect', (client) => {
    void client.query('SET ROLE sara_app')
    void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [id])
    void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
  })
  return { db: new Kysely<Database>({ dialect: new PostgresDialect({ pool }) }), pool }
}

const admin = new Kysely<Database>({
  dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: adminUrl, max: 1 }) }),
})
const tenantRuntime = runtimeDatabase(tenantId)
const foreignRuntime = runtimeDatabase(foreignTenantId)
const memberships = new BoardMembershipService(tenantRuntime.db, 'membership')
const boards = new BoardService(tenantRuntime.db, undefined, 'schema')
const schemas = new EntitySchemaService(tenantRuntime.db, 'schema')
const values = new EntityValueService(tenantRuntime.db, 'schema', Date.now, memberships)
const views = new BoardViewConfigService(tenantRuntime.db, boards)

function key(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}

function viewConfig(
  boardId: string,
  entityTypeKey: string,
  fieldKey: string,
  schemaVersion: number
) {
  return {
    view_type: 'table' as const,
    schema_version: schemaVersion,
    config_version: 1 as const,
    query: {
      scope: { entity_type_key: entityTypeKey, board_id: boardId },
      filter: null,
      sort: [
        {
          field_key: fieldKey,
          field_type: 'number' as const,
          direction: 'asc' as const,
          nulls: null,
        },
      ],
    },
    order_mode: 'sorted' as const,
    grouping: null,
    visible_fields: [],
    card_fields: [],
    column_layout: [],
    density: 'comfortable' as const,
    metrics: [],
    hidden_group_keys: [],
    show_empty_groups: false,
  }
}

async function countById(table: string, id: string): Promise<number> {
  const result = await sql<{ count: string }>`
    SELECT count(*)::text AS count FROM public.${sql.raw(table)} WHERE id = ${id}::uuid
  `.execute(admin)
  return Number(result.rows[0]?.count ?? 0)
}

async function countByTenantAndKey(table: string, keyValue: string): Promise<number> {
  const result = await sql<{ count: string }>`
    SELECT count(*)::text AS count FROM public.${sql.raw(table)}
    WHERE tenant_id = ${tenantId}::uuid AND key = ${keyValue}
  `.execute(admin)
  return Number(result.rows[0]?.count ?? 0)
}

beforeAll(async () => {
  expect(adminUrl, 'Use only the disposable Schema V1 test database').not.toBe('')
  const now = new Date()
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  const suffix = `y${start.getUTCFullYear()}m${String(start.getUTCMonth() + 1).padStart(2, '0')}`
  for (const table of ['audit_activity', 'audit_revisions']) {
    await sql
      .raw(
        `CREATE TABLE IF NOT EXISTS public.${table}_${suffix} PARTITION OF public.${table} ` +
          `FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`
      )
      .execute(admin)
  }
  await admin
    .insertInto('tenant')
    .values([
      { id: tenantId, name: `M11 seam ${tenantId.slice(0, 8)}` },
      { id: foreignTenantId, name: `M11 foreign ${foreignTenantId.slice(0, 8)}` },
    ] as never)
    .execute()
  await sql`
    INSERT INTO auth.users (
      id, aud, role, email, confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    ) VALUES (
      ${principalId}, 'authenticated', 'authenticated',
      ${`m11-seams-${principalId}@tenant-isolation.invalid`}, now(), '{}'::jsonb, '{}'::jsonb, now(), now()
    )
  `.execute(admin)
  await sql`INSERT INTO public.user_roles (user_id, tenant_id, role)
    VALUES (${principalId}::uuid, ${tenantId}::uuid, 'user')`.execute(admin)
})

afterAll(async () => {
  await Promise.all([tenantRuntime.db.destroy(), foreignRuntime.db.destroy()])
  await admin.deleteFrom('tenant').where('id', 'in', [tenantId, foreignTenantId]).execute()
  await sql`DELETE FROM auth.users WHERE id = ${principalId}::uuid`.execute(admin)
  await admin.destroy()
})

describe('M11 caller-owned canonical transaction seams', () => {
  it('reuses the public schema writer and fences foreign-tenant and shared-view access', async () => {
    const typeKey = key('m11_public')
    const amountKey = key('amount')
    const createdType = await schemas.createEntityType(
      tenantId,
      {
        key: typeKey,
        name_singular: 'Public seam record',
        name_plural: 'Public seam records',
      },
      actor
    )
    expect(await countByTenantAndKey('entity_type_definition', typeKey)).toBe(1)

    const boardId = await tenantRuntime.db.transaction().execute((trx) =>
      boards.createWithinTransaction(trx, {
        tenantId,
        name: `M11 authority ${randomUUID().slice(0, 8)}`,
        primaryEntityTypeId: createdType.entity_type.id,
      })
    )
    const fieldResult = await schemas.createField(
      tenantId,
      {
        entity_type_id: createdType.entity_type.id,
        expected_schema_version: createdType.entity_type.schema_version,
        key: amountKey,
        name: 'Amount',
        field_type: 'number',
        scope: 'object',
      },
      actor
    )
    const amount = fieldResult.fields.find(
      (field) => field.name === 'Amount' && field.field_type === 'number'
    )
    expect(amount).toBeDefined()
    expect(amount!.key).toBe(amountKey)
    const config = viewConfig(boardId, typeKey, amount!.key, fieldResult.entity_type.schema_version)
    const principal = { id: principalId, tenantRole: 'user' as const, isPlatformAdmin: false }
    const defaultViewsBefore = await tenantRuntime.db
      .selectFrom('board_view_config')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .execute()
    expect(defaultViewsBefore.length).toBeGreaterThan(0)

    await expect(
      tenantRuntime.db.transaction().execute((trx) =>
        views.createViewWithinTransaction(trx, {
          tenantId,
          boardId,
          principal,
          view: { board_id: boardId, visibility: 'shared', config },
        })
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
    const viewsAfterDeniedWrite = await tenantRuntime.db
      .selectFrom('board_view_config')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .execute()
    expect(viewsAfterDeniedWrite.map((view) => view.id)).toEqual(
      defaultViewsBefore.map((view) => view.id)
    )

    await expect(
      foreignRuntime.db.transaction().execute((trx) =>
        views.createViewWithinTransaction(trx, {
          tenantId: foreignTenantId,
          boardId,
          principal: { ...principal, id: randomUUID() },
          view: { board_id: boardId, visibility: 'private', config },
        })
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
  })

  it('rolls back schema, Board projections, saved view, record, typed values, and audit together', async () => {
    const typeKey = key('m11_rollback')
    const typeFieldKey = key('amount')
    const artifact: {
      typeId?: string
      boardId?: string
      fieldId?: string
      viewId?: string
      recordId?: string
      objectRefId?: string
    } = {}
    const intentionalRollback = new Error('M11 caller transaction rollback sentinel')

    let transactionFailure: unknown
    try {
      await tenantRuntime.db.transaction().execute(async (trx: Transaction<Database>) => {
        const createdType = await schemas.createEntityTypeWithinTransaction(
          trx,
          tenantId,
          {
            key: typeKey,
            name_singular: 'Atomic record',
            name_plural: 'Atomic records',
          },
          actor
        )
        artifact.typeId = createdType.entity_type.id
        const fieldResult = await schemas.createFieldWithinTransaction(
          trx,
          tenantId,
          {
            entity_type_id: createdType.entity_type.id,
            expected_schema_version: createdType.entity_type.schema_version,
            key: typeFieldKey,
            name: 'Amount',
            field_type: 'number',
            scope: 'object',
          },
          actor
        )
        const field = fieldResult.fields.find(
          (candidate) => candidate.name === 'Amount' && candidate.field_type === 'number'
        )
        expect(field).toBeDefined()
        expect(field!.key).toBe(typeFieldKey)
        artifact.fieldId = field!.id

        artifact.boardId = await boards.createWithinTransaction(trx, {
          tenantId,
          name: `M11 atomic ${randomUUID().slice(0, 8)}`,
          primaryEntityTypeId: createdType.entity_type.id,
        })
        const savedView = await views.createViewWithinTransaction(trx, {
          tenantId,
          boardId: artifact.boardId,
          principal: { id: principalId, tenantRole: 'user', isPlatformAdmin: false },
          view: {
            board_id: artifact.boardId,
            visibility: 'private',
            config: viewConfig(
              artifact.boardId,
              typeKey,
              field!.key,
              fieldResult.entity_type.schema_version
            ),
          },
        })
        artifact.viewId = savedView.id
        const createdRecord = await values.createRecordWithinTransaction(
          trx,
          tenantId,
          {
            entity_type_id: createdType.entity_type.id,
            title: 'Atomic amount',
            board_id: artifact.boardId,
            expected_schema_version: fieldResult.entity_type.schema_version,
            initial_values: [
              {
                field: { scope: 'object', field_id: field!.id },
                value: { number: 41 },
              },
            ],
          },
          actor
        )
        artifact.recordId = createdRecord.record.id
        artifact.objectRefId = createdRecord.object_ref_id ?? undefined
        expect(artifact.objectRefId).toBeDefined()
        expect(createdRecord.initial?.values).toHaveLength(1)
        expect(createdRecord.initial?.membership).toMatchObject({ board_id: artifact.boardId })
        throw intentionalRollback
      })
    } catch (error) {
      transactionFailure = error
    }
    if (transactionFailure !== intentionalRollback) throw transactionFailure
    expect(transactionFailure).toBe(intentionalRollback)

    expect(artifact.typeId).toBeDefined()
    expect(artifact.boardId).toBeDefined()
    expect(artifact.fieldId).toBeDefined()
    expect(artifact.viewId).toBeDefined()
    expect(artifact.recordId).toBeDefined()
    expect(artifact.objectRefId).toBeDefined()
    expect(await countById('entity_type_definition', artifact.typeId!)).toBe(0)
    expect(await countById('task_board', artifact.boardId!)).toBe(0)
    expect(await countById('board_view_config', artifact.viewId!)).toBe(0)
    expect(
      await admin
        .selectFrom('board_view_config')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('board_id', '=', artifact.boardId!)
        .execute()
    ).toHaveLength(0)
    expect(await countById('entity_field_definition', artifact.fieldId!)).toBe(0)
    expect(await countById('custom_entity_record', artifact.recordId!)).toBe(0)
    expect(await countById('object_ref', artifact.objectRefId!)).toBe(0)
    expect(
      await admin
        .selectFrom('entity_field_definition')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('entity_type_id', '=', artifact.typeId!)
        .execute()
    ).toHaveLength(0)
    expect(
      await admin
        .selectFrom('board_view')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('board_id', '=', artifact.boardId!)
        .execute()
    ).toHaveLength(0)
    expect(
      await admin
        .selectFrom('board_membership')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('board_id', '=', artifact.boardId!)
        .execute()
    ).toHaveLength(0)
    expect(
      await admin
        .selectFrom('entity_field_value')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('object_ref_id', '=', artifact.objectRefId!)
        .execute()
    ).toHaveLength(0)
    const audit = await admin
      .selectFrom('audit_activity')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('entity_id', '=', artifact.recordId!)
      .execute()
    expect(audit).toHaveLength(0)
    expect(await countByTenantAndKey('entity_type_definition', typeKey)).toBe(0)
  })
})
