/** Record CAS and restore against a disposable, fully migrated Schema V1 PostgreSQL instance. */
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// The governed test DB's app role cannot run the partition DDL in the maintenance helper.
// Keep the real audit writer and rows; provision only this month's test partitions as admin.
vi.mock('../../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => ({ partitionsCreated: 0 }) },
}))

import type { Database } from '../../config/database'
import { BoardMembershipService } from '../../services/BoardMembershipService'
import {
  BoardRecordVersionConflictError,
  EntityValueService,
} from '../../services/EntityValueService'
import { OperationError } from '../../utils/errors'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''

beforeAll(async () => {
  expect(adminUrl, 'Use only the disposable Schema V1 test database').not.toBe('')
  const admin = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: adminUrl, max: 1 }) }),
  })
  try {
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
  } finally {
    await admin.destroy()
  }
})
const ids = {
  tenant: randomUUID(),
  otherTenant: randomUUID(),
  entityType: randomUUID(),
  board: randomUUID(),
  otherBoard: randomUUID(),
  field: randomUUID(),
  objectCellField: randomUUID(),
  membershipCellField: randomUUID(),
  userA: randomUUID(),
  userB: randomUUID(),
}

async function failure<T>(promise: Promise<T>): Promise<OperationError> {
  try {
    await promise
    throw new Error('Expected a record write to fail')
  } catch (error) {
    if (error instanceof OperationError) return error
    throw error
  }
}

describe('Board record-version CAS on Schema V1', () => {
  it('has one winner, isolates Boards, and rolls back restore on retired fields and archived targets', async () => {
    expect(adminUrl, 'Use only the disposable Schema V1 test database').not.toBe('')
    const pool = new pg.Pool({ connectionString: adminUrl, max: 4 })
    pool.on('connect', (client) => {
      void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [ids.tenant])
      void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
    })
    const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
    const memberships = new BoardMembershipService(db, 'membership')
    const service = new EntityValueService(db, 'schema', Date.now, memberships)
    const actorA = { type: 'user', id: ids.userA } as const
    const actorB = { type: 'user', id: ids.userB } as const
    try {
      await db
        .insertInto('tenant')
        .values({ id: ids.tenant, name: `board-cas-${ids.tenant.slice(0, 8)}` } as never)
        .execute()
      await db
        .insertInto('entity_type_definition')
        .values({
          id: ids.entityType,
          tenant_id: ids.tenant,
          key: `board_cas_${ids.entityType.replaceAll('-', '').slice(0, 12)}`,
          name_singular: 'Versioned record',
          name_plural: 'Versioned records',
          entity_kind: 'custom',
          backing_type: 'generic_record',
        } as never)
        .execute()
      await db
        .insertInto('task_board')
        .values([
          {
            id: ids.board,
            tenant_id: ids.tenant,
            name: 'CAS Board',
            owner_type: 'none',
            primary_entity_type_id: ids.entityType,
          },
          {
            id: ids.otherBoard,
            tenant_id: ids.tenant,
            name: 'Other Board',
            owner_type: 'none',
            primary_entity_type_id: ids.entityType,
          },
        ] as never)
        .execute()
      await db
        .insertInto('entity_field_definition')
        .values([
          {
            id: ids.objectCellField,
            tenant_id: ids.tenant,
            entity_type_id: ids.entityType,
            board_id: null,
            key: 'detail_object_note',
            name: 'Object note',
            field_type: 'text',
            scope: 'object',
            is_system: false,
            native_column: null,
            is_required: false,
            is_unique: false,
            validation_json: sql`'{}'::jsonb`,
            config_json: sql`'{}'::jsonb`,
            sort_order: 0,
            introduced_in_schema_version: 1,
          },
          {
            id: ids.membershipCellField,
            tenant_id: ids.tenant,
            entity_type_id: ids.entityType,
            board_id: ids.board,
            key: 'detail_board_note',
            name: 'Board note',
            field_type: 'text',
            scope: 'board_membership',
            is_system: false,
            native_column: null,
            is_required: false,
            is_unique: false,
            validation_json: sql`'{}'::jsonb`,
            config_json: sql`'{}'::jsonb`,
            sort_order: 1,
            introduced_in_schema_version: 1,
          },
        ] as never)
        .execute()

      const created = await service.createRecord(
        ids.tenant,
        {
          entity_type_id: ids.entityType,
          board_id: ids.board,
          title: 'Invoice',
          initial_values: [],
        },
        actorA
      )
      expect(created.record.record_version).toBe('1')
      const recordId = created.record.id
      const detail = await service.readBoardRecord({
        tenantId: ids.tenant,
        boardId: ids.board,
        recordId,
      })
      expect(detail.record.record_version).toBe('1')
      expect(detail.history).toBeUndefined()
      expect(
        (
          await service.readBoardRecord({
            tenantId: ids.tenant,
            boardId: ids.board,
            recordId,
            includeHistory: true,
          })
        ).history?.entries
      ).toMatchObject([{ kind: 'created', actor: 'user', field_label: null }])
      const failingAudit = new EntityValueService(db, 'schema', Date.now, memberships, {
        logMutation: async () => {
          throw new Error('audit write refused')
        },
      })
      await expect(
        failingAudit.updateRecord(
          ids.tenant,
          {
            board_id: ids.board,
            record_id: recordId,
            expected_record_version: '1',
            title: 'Must roll back',
          },
          actorA
        )
      ).rejects.toThrow('audit write refused')
      expect(
        (
          await service.readBoardRecord({
            tenantId: ids.tenant,
            boardId: ids.board,
            recordId,
            includeHistory: true,
          })
        ).record
      ).toMatchObject({
        title: 'Invoice',
        record_version: '1',
      })
      const emptyCells = await service.readBoardRecord({
        tenantId: ids.tenant,
        boardId: ids.board,
        recordId,
        requesterKind: 'human',
      })
      expect(emptyCells.editable_cells).toEqual([
        {
          field_id: ids.objectCellField,
          scope: 'object',
          field_type: 'text',
          value: null,
          token: null,
        },
        {
          field_id: ids.membershipCellField,
          scope: 'board_membership',
          field_type: 'text',
          value: null,
          token: null,
        },
      ])
      await expect(
        failingAudit.writeCellValue(
          ids.tenant,
          {
            board_id: ids.board,
            board_membership_id: detail.board_membership_id,
            field: { scope: 'object', field_id: ids.objectCellField },
            expected: null,
            value: { text: 'Must roll back' },
          },
          actorA
        )
      ).rejects.toThrow('audit write refused')
      expect(
        (
          await service.readBoardRecord({
            tenantId: ids.tenant,
            boardId: ids.board,
            recordId,
            requesterKind: 'human',
          })
        ).editable_cells?.[0]?.token
      ).toBeNull()
      expect(
        (
          await service.readBoardRecord({
            tenantId: ids.tenant,
            boardId: ids.board,
            recordId,
            requesterKind: 'agent',
          })
        ).editable_cells
      ).toBeUndefined()
      const writtenCell = await service.writeCellValue(
        ids.tenant,
        {
          board_id: ids.board,
          board_membership_id: detail.board_membership_id,
          field: { scope: 'object', field_id: ids.objectCellField },
          expected: null,
          value: { text: 'sensitive-customer-token' },
        },
        actorA
      )
      const filledCells = await service.readBoardRecord({
        tenantId: ids.tenant,
        boardId: ids.board,
        recordId,
        requesterKind: 'human',
      })
      expect(filledCells.editable_cells).toEqual(
        expect.arrayContaining([
          {
            field_id: ids.objectCellField,
            scope: 'object',
            field_type: 'text',
            value: { text: 'sensitive-customer-token' },
            token: writtenCell.cell?.token,
          },
        ])
      )
      const afterCell = await service.readBoardRecord({
        tenantId: ids.tenant,
        boardId: ids.board,
        recordId,
        includeHistory: true,
      })
      expect(afterCell.history?.entries[0]).toMatchObject({
        kind: 'field_set',
        actor: 'user',
        field_label: 'Object note',
      })
      expect(JSON.stringify(afterCell.history)).not.toContain('sensitive-customer-token')
      const auditPayload = await db
        .selectFrom('audit_revisions as revision')
        .innerJoin('audit_activity as activity', 'activity.id', 'revision.activity_id')
        .select(['revision.patch', 'revision.before', 'revision.after'])
        .where('activity.tenant_id', '=', ids.tenant)
        .where('activity.entity_type', '=', 'custom_entity_record')
        .where('activity.entity_id', '=', recordId)
        .execute()
      expect(JSON.stringify(auditPayload)).not.toContain('sensitive-customer-token')
      expect(
        await failure(
          service.readBoardRecord({
            tenantId: ids.tenant,
            boardId: ids.otherBoard,
            recordId,
            includeHistory: true,
          })
        )
      ).toMatchObject({ code: 'NOT_FOUND' })
      expect(
        await failure(
          service.readBoardRecord({
            tenantId: ids.otherTenant,
            boardId: ids.board,
            recordId,
            includeHistory: true,
          })
        )
      ).toMatchObject({ code: 'NOT_FOUND' })
      expect(
        await failure(
          service.updateRecord(
            ids.tenant,
            {
              board_id: ids.otherBoard,
              record_id: recordId,
              expected_record_version: '1',
              title: 'Wrong Board',
            },
            actorB
          )
        )
      ).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
      expect(
        await failure(
          service.updateRecord(
            ids.otherTenant,
            {
              board_id: ids.board,
              record_id: recordId,
              expected_record_version: '1',
              title: 'Wrong tenant',
            },
            actorB
          )
        )
      ).toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })

      const [a, b] = await Promise.allSettled([
        service.updateRecord(
          ids.tenant,
          {
            board_id: ids.board,
            record_id: recordId,
            expected_record_version: '1',
            title: 'Alice',
          },
          actorA
        ),
        service.updateRecord(
          ids.tenant,
          { board_id: ids.board, record_id: recordId, expected_record_version: '1', title: 'Bob' },
          actorB
        ),
      ])
      expect([a, b].filter((entry) => entry.status === 'fulfilled')).toHaveLength(1)
      const loser = [a, b].find((entry) => entry.status === 'rejected') as PromiseRejectedResult
      expect(loser.reason).toBeInstanceOf(BoardRecordVersionConflictError)
      expect(loser.reason).toMatchObject({
        code: 'BOARD_RECORD_VERSION_CONFLICT',
        statusCode: 409,
        current_record_version: '2',
      })
      const titleAudits = await db
        .selectFrom('audit_activity')
        .select('id')
        .where('tenant_id', '=', ids.tenant)
        .where('entity_type', '=', 'custom_entity_record')
        .where('entity_id', '=', recordId)
        .where('action', '=', 'update')
        .execute()
      expect(titleAudits).toHaveLength(2) // one cell, one winning title; the loser rolled back
      for (const type of ['agent', 'system', 'automation', 'import'] as const) {
        await service.setObjectValue(
          ids.tenant,
          {
            object_ref_id: created.object_ref_id!,
            field_id: ids.objectCellField,
            value: { text: `actor-${type}` },
          },
          { type, id: randomUUID() }
        )
      }
      const actorHistory = await service.readBoardRecord({
        tenantId: ids.tenant,
        boardId: ids.board,
        recordId,
        includeHistory: true,
      })
      expect(actorHistory.history?.entries.slice(0, 4).map((entry) => entry.actor)).toEqual([
        'import',
        'automation',
        'system',
        'agent',
      ])
      const actorRows = await db
        .selectFrom('audit_activity')
        .select(['actor_type', 'source'])
        .where('tenant_id', '=', ids.tenant)
        .where('entity_id', '=', recordId)
        .where('source', 'like', 'entity_value_service.custom_record.%')
        .execute()
      expect(actorRows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            actor_type: 'ai_employee',
            source: 'entity_value_service.custom_record.agent',
          }),
          expect.objectContaining({
            actor_type: 'system',
            source: 'entity_value_service.custom_record.automation',
          }),
          expect.objectContaining({
            actor_type: 'system',
            source: 'entity_value_service.custom_record.import',
          }),
        ])
      )
      for (let index = 0; index < 22; index++) {
        await service.setObjectValue(
          ids.tenant,
          {
            object_ref_id: created.object_ref_id!,
            field_id: ids.objectCellField,
            value: { text: `page-${index}` },
          },
          actorA
        )
      }
      const firstPage = (
        await service.readBoardRecord({
          tenantId: ids.tenant,
          boardId: ids.board,
          recordId,
          includeHistory: true,
        })
      ).history!
      expect(firstPage.entries).toHaveLength(25)
      expect(firstPage.next_cursor).not.toBeNull()
      const secondPage = (
        await service.readBoardRecord({
          tenantId: ids.tenant,
          boardId: ids.board,
          recordId,
          includeHistory: true,
          historyCursor: firstPage.next_cursor!,
        })
      ).history!
      expect(secondPage.entries.length).toBeGreaterThan(0)
      expect(secondPage.next_cursor).toBeNull()
      expect(
        new Set([...firstPage.entries, ...secondPage.entries].map((entry) => entry.id)).size
      ).toBe(firstPage.entries.length + secondPage.entries.length)
      const current = await service.readBoardRecord({
        tenantId: ids.tenant,
        boardId: ids.board,
        recordId,
      })
      expect(current.record.record_version).toBe('2')
      expect(['Alice', 'Bob']).toContain(current.record.title)

      const archived = await service.archiveRecord(
        ids.tenant,
        {
          board_id: ids.board,
          record_id: recordId,
          expected_record_version: '2',
        },
        actorA
      )
      expect(archived.record.record_version).toBe('3')
      expect(archived.record.archived_at).not.toBeNull()
      const archivedRef = await db
        .selectFrom('object_ref')
        .select('deleted_at')
        .where('id', '=', created.object_ref_id!)
        .executeTakeFirstOrThrow()
      expect(archivedRef.deleted_at).not.toBeNull()
      const archivedMembership = await db
        .selectFrom('board_membership')
        .select('is_active')
        .where('board_id', '=', ids.board)
        .where('object_ref_id', '=', created.object_ref_id!)
        .executeTakeFirstOrThrow()
      expect(archivedMembership.is_active).toBe(true)
      expect(
        await failure(
          service.readBoardRecord({ tenantId: ids.tenant, boardId: ids.board, recordId })
        )
      ).toMatchObject({ code: 'NOT_FOUND' })
      const recovery = await service.readBoardRecord({
        tenantId: ids.tenant,
        boardId: ids.board,
        recordId,
        includeArchived: true,
        includeHistory: true,
      })
      expect(recovery.record).toMatchObject({ record_version: '3', title: current.record.title })
      expect(recovery.record.archived_at).not.toBeNull()
      expect(recovery.editable_cells).toBeUndefined()
      expect(recovery.history?.entries[0]?.kind).toBe('archived')
      expect(
        await failure(
          service.readBoardRecord({
            tenantId: ids.tenant,
            boardId: ids.otherBoard,
            recordId,
            includeArchived: true,
          })
        )
      ).toMatchObject({ code: 'NOT_FOUND' })
      expect(
        await failure(
          service.readBoardRecord({
            tenantId: ids.otherTenant,
            boardId: ids.board,
            recordId,
            includeArchived: true,
          })
        )
      ).toMatchObject({ code: 'NOT_FOUND' })
      expect(
        await failure(
          service.restoreRecord(
            ids.tenant,
            { board_id: ids.board, record_id: recordId, expected_record_version: '2' },
            actorB
          )
        )
      ).toMatchObject({
        code: 'BOARD_RECORD_VERSION_CONFLICT',
        statusCode: 409,
        current_record_version: '3',
      })

      const restored = await service.restoreRecord(
        ids.tenant,
        {
          board_id: ids.board,
          record_id: recordId,
          expected_record_version: '3',
        },
        actorB
      )
      expect(restored.record).toMatchObject({ record_version: '4', archived_at: null })
      const restoredRef = await db
        .selectFrom('object_ref')
        .select('deleted_at')
        .where('id', '=', created.object_ref_id!)
        .executeTakeFirstOrThrow()
      expect(restoredRef.deleted_at).toBeNull()

      await db
        .insertInto('entity_field_definition')
        .values({
          id: ids.field,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'linked_invoice',
          name: 'Linked invoice',
          field_type: 'relation',
          scope: 'object',
          is_system: false,
          native_column: null,
          is_required: false,
          is_unique: false,
          validation_json: sql`'{}'::jsonb`,
          config_json: sql`'{}'::jsonb`,
          sort_order: 0,
          introduced_in_schema_version: 1,
        } as never)
        .execute()
      const target = await service.createRecord(
        ids.tenant,
        {
          entity_type_id: ids.entityType,
          board_id: ids.board,
          title: 'Target',
          initial_values: [],
        },
        actorA
      )
      await service.setRelation(
        ids.tenant,
        {
          source_object_ref_id: created.object_ref_id!,
          field_id: ids.field,
          target_object_ref_ids: [target.object_ref_id!],
        },
        actorA
      )
      const relationHistory = (
        await service.readBoardRecord({
          tenantId: ids.tenant,
          boardId: ids.board,
          recordId,
          includeHistory: true,
        })
      ).history!
      expect(relationHistory.entries[0]).toMatchObject({
        kind: 'relation_changed',
        field_label: 'Linked invoice',
      })
      expect(JSON.stringify(relationHistory)).not.toContain(target.object_ref_id)
      const archivedAgain = await service.archiveRecord(
        ids.tenant,
        {
          board_id: ids.board,
          record_id: recordId,
          expected_record_version: '4',
        },
        actorA
      )
      expect(archivedAgain.record.record_version).toBe('5')

      await db
        .updateTable('entity_field_definition')
        .set({ retired_in_schema_version: 2, archived_at: new Date() })
        .where('id', '=', ids.field)
        .execute()
      expect(
        await failure(
          service.restoreRecord(
            ids.tenant,
            {
              board_id: ids.board,
              record_id: recordId,
              expected_record_version: '5',
            },
            actorB
          )
        )
      ).toMatchObject({ code: 'BOARD_RECORD_RESTORE_INVALID', statusCode: 409 })
      await db
        .updateTable('entity_field_definition')
        .set({ retired_in_schema_version: null, archived_at: null })
        .where('id', '=', ids.field)
        .execute()
      await service.archiveRecord(
        ids.tenant,
        {
          board_id: ids.board,
          record_id: target.record.id,
          expected_record_version: '1',
        },
        actorA
      )
      expect(
        await failure(
          service.restoreRecord(
            ids.tenant,
            {
              board_id: ids.board,
              record_id: recordId,
              expected_record_version: '5',
            },
            actorB
          )
        )
      ).toMatchObject({ code: 'BOARD_RECORD_RESTORE_INVALID', statusCode: 409 })
      const stillArchived = await db
        .selectFrom('custom_entity_record')
        .select(['record_version', 'archived_at'])
        .where('id', '=', recordId)
        .executeTakeFirstOrThrow()
      expect(stillArchived.record_version).toBe('5')
      expect(stillArchived.archived_at).not.toBeNull()
      const stillDeleted = await db
        .selectFrom('object_ref')
        .select('deleted_at')
        .where('id', '=', created.object_ref_id!)
        .executeTakeFirstOrThrow()
      expect(stillDeleted.deleted_at).not.toBeNull()
      const afterFailedRestore = await service.readBoardRecord({
        tenantId: ids.tenant,
        boardId: ids.board,
        recordId,
        includeArchived: true,
        includeHistory: true,
      })
      expect(afterFailedRestore.history?.entries[0]?.kind).toBe('archived')
    } finally {
      await db.destroy()
    }
  })
})
