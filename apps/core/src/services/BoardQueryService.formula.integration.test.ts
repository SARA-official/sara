import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { BoardQuerySchema, type BoardQuery } from '@sara/contracts'

// Preserve the canonical audit writer while pre-creating its partitions with the isolated admin
// fixture; the test app role cannot create partitions in public.
vi.mock('../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => ({ partitionsCreated: 0 }) },
}))

import type { Database } from '../config/database'
import { NOOP_NATIVE_ENTITY_TYPE_ENSURER } from '../tests/boards/brd3-native-entity-type-seed-fake-db'
import { BoardQueryService } from './BoardQueryService'
import { EntitySchemaService } from './EntitySchemaService'
import { EntityValueService } from './EntityValueService'

const ids = {
  tenant: randomUUID(),
  otherTenant: randomUUID(),
  hat: randomUUID(),
  otherHat: randomUUID(),
  entityType: randomUUID(),
  otherEntityType: randomUUID(),
  targetEntityType: randomUUID(),
  otherTargetEntityType: randomUUID(),
  targetTitle: randomUUID(),
  otherTargetTitle: randomUUID(),
  targetAmount: randomUUID(),
  amount: randomUUID(),
  related: randomUUID(),
  intermediate: randomUUID(),
  total: randomUUID(),
  relatedCount: randomUUID(),
  relatedAmountSum: randomUUID(),
  relatedAmountAvg: randomUUID(),
  relatedAmountMin: randomUUID(),
  relatedAmountMax: randomUUID(),
  declaredDrift: randomUUID(),
  inputDrift: randomUUID(),
  cycleA: randomUUID(),
  cycleB: randomUUID(),
  foreignTenantFormula: randomUUID(),
  foreignTenantAmount: randomUUID(),
  foreignBoardFormula: randomUUID(),
  foreignBoardAmount: randomUUID(),
  board: randomUUID(),
  otherBoard: randomUUID(),
  boardMembership: randomUUID(),
  boardOrigin: randomUUID(),
  otherBoardMembership: randomUUID(),
  otherBoardOrigin: randomUUID(),
  task: randomUUID(),
  taskRef: randomUUID(),
  target: randomUUID(),
  secondTarget: randomUUID(),
  foreignTarget: randomUUID(),
  nullTask: randomUUID(),
  nullRef: randomUUID(),
  foreignTask: randomUUID(),
  foreignRef: randomUUID(),
}

const adminDatabaseUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL
if (!adminDatabaseUrl) {
  throw new Error('BRD9 formula integration requires the isolated SARA_TEST_ADMIN_DATABASE_URL.')
}
const runtimeDatabaseUrl = process.env.DATABASE_URL
if (!runtimeDatabaseUrl) {
  throw new Error('BRD9 formula integration requires the isolated runtime DATABASE_URL.')
}

const adminDb = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: adminDatabaseUrl, max: 2 }),
  }),
})
const scopedRuntimeUrl = new URL(runtimeDatabaseUrl)
scopedRuntimeUrl.searchParams.set(
  'options',
  `${scopedRuntimeUrl.searchParams.get('options') ?? '-c role=sara_app'} -c app.tenant_id=${ids.tenant}`
)
const runtimeDb = new Kysely<Database>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: scopedRuntimeUrl.toString(), max: 2 }),
  }),
})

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
        .execute(adminDb)
    }
  }
}

const service = new BoardQueryService(runtimeDb, 'read_only', {
  cursorSecret: () => Buffer.alloc(32, 9),
  nativeEntityTypes: NOOP_NATIVE_ENTITY_TYPE_ENSURER,
})

function query(
  projection: readonly { field_id: string; scope?: 'object' | 'board_membership' }[],
  boardId: string | null = null
): BoardQuery {
  return {
    scope: { entity_type_key: 'task', board_id: boardId },
    filter: null,
    sort: [],
    projection: {
      row_mode: 'projected',
      fields: projection.map(({ field_id, scope = 'object' }) => ({ scope, field_id })),
    },
  }
}

function runQuery(
  boardQuery: BoardQuery,
  page?: { readonly limit?: number; readonly cursor?: string | null },
  principalId = randomUUID()
) {
  return service.runQuery({
    tenantId: ids.tenant,
    principal: {
      id: principalId,
      tenantRole: 'user',
      isPlatformAdmin: false,
      requesterKind: 'human',
    },
    query: boardQuery,
    page,
  })
}

describe('BRD9 computed projected rows against isolated PostgreSQL', () => {
  beforeAll(async () => {
    await ensureAuditPartitions()
    await adminDb
      .insertInto('tenant')
      .values([
        { id: ids.tenant, name: `brd9-formula-${ids.tenant.slice(0, 8)}` },
        { id: ids.otherTenant, name: `brd9-other-${ids.otherTenant.slice(0, 8)}` },
      ] as never)
      .execute()
    await adminDb
      .insertInto('hats')
      .values([
        { id: ids.hat, tenant_id: ids.tenant, name: 'BRD9 formula fixture' },
        { id: ids.otherHat, tenant_id: ids.otherTenant, name: 'BRD9 foreign fixture' },
      ] as never)
      .execute()
    await adminDb
      .insertInto('entity_type_definition')
      .values([
        {
          id: ids.entityType,
          tenant_id: ids.tenant,
          key: 'task',
          name_singular: 'Task',
          name_plural: 'Tasks',
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
          backing_table: 'task',
        },
        {
          id: ids.otherEntityType,
          tenant_id: ids.otherTenant,
          key: 'task',
          name_singular: 'Task',
          name_plural: 'Tasks',
          entity_kind: 'system',
          backing_type: 'native_table',
          backing_object_type: 'task',
          backing_table: 'task',
        },
        {
          id: ids.targetEntityType,
          tenant_id: ids.tenant,
          key: 'qa_relation_target',
          name_singular: 'QA target',
          name_plural: 'QA targets',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        },
        {
          id: ids.otherTargetEntityType,
          tenant_id: ids.otherTenant,
          key: 'qa_relation_target',
          name_singular: 'Foreign QA target',
          name_plural: 'Foreign QA targets',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: null,
          backing_table: null,
        },
      ] as never)
      .execute()
    await adminDb
      .insertInto('task_board')
      .values([
        { id: ids.board, tenant_id: ids.tenant, name: 'Formula board', owner_type: 'none' },
        {
          id: ids.otherBoard,
          tenant_id: ids.tenant,
          name: 'Foreign formula board',
          owner_type: 'none',
        },
      ] as never)
      .execute()
    await adminDb
      .insertInto('entity_field_definition')
      .values([
        {
          id: ids.amount,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'amount',
          name: 'Amount',
          field_type: 'number',
          scope: 'object',
          is_system: false,
          config_json: { numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
        },
        {
          id: ids.related,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'related_tasks',
          name: 'Related tasks',
          field_type: 'relation',
          scope: 'object',
          is_system: false,
          config_json: { target_entity_type_keys: ['qa_relation_target'] },
        },
        {
          id: ids.intermediate,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'intermediate_amount',
          name: 'Intermediate amount',
          field_type: 'formula',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: {
              kind: 'add',
              left: { kind: 'field', key: 'amount' },
              right: {
                kind: 'literal',
                literal: {
                  type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
                  value: '1',
                },
              },
            },
            result_type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
          },
        },
        {
          id: ids.total,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'total_amount',
          name: 'Total amount',
          field_type: 'formula',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: {
              kind: 'add',
              left: { kind: 'field', key: 'intermediate_amount' },
              right: {
                kind: 'literal',
                literal: {
                  type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
                  value: '1',
                },
              },
            },
            result_type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
          },
        },
        {
          id: ids.declaredDrift,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'declared_type_drift',
          name: 'Declared type drift',
          field_type: 'formula',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: {
              kind: 'literal',
              literal: { type: { kind: 'scalar' }, value: '1' },
            },
            result_type: { kind: 'text' },
          },
        },
        {
          id: ids.inputDrift,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'input_type_drift',
          name: 'Input type drift',
          field_type: 'formula',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: {
              kind: 'add',
              left: { kind: 'field', key: 'amount' },
              right: {
                kind: 'literal',
                literal: { type: { kind: 'scalar' }, value: '1' },
              },
            },
            result_type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
          },
        },
        {
          id: ids.cycleA,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'cycle_a',
          name: 'Cycle A',
          field_type: 'formula',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: { kind: 'field', key: 'cycle_b' },
            result_type: { kind: 'scalar' },
          },
        },
        {
          id: ids.cycleB,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'cycle_b',
          name: 'Cycle B',
          field_type: 'formula',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: { kind: 'field', key: 'cycle_a' },
            result_type: { kind: 'scalar' },
          },
        },
        {
          id: ids.foreignTenantFormula,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'foreign_tenant_probe',
          name: 'Foreign tenant probe',
          field_type: 'formula',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: { kind: 'field', key: 'foreign_only_amount' },
            result_type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
          },
        },
        {
          id: ids.foreignBoardFormula,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: ids.board,
          key: 'foreign_board_probe',
          name: 'Foreign Board probe',
          field_type: 'formula',
          scope: 'board_membership',
          is_system: false,
          config_json: {
            expression: { kind: 'field', key: 'other_board_secret' },
            result_type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
          },
        },
        {
          id: ids.foreignBoardAmount,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: ids.otherBoard,
          key: 'other_board_secret',
          name: 'Other Board secret',
          field_type: 'number',
          scope: 'board_membership',
          is_system: false,
          config_json: { numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
        },
        {
          id: ids.foreignTenantAmount,
          tenant_id: ids.otherTenant,
          entity_type_id: ids.otherEntityType,
          board_id: null,
          key: 'foreign_only_amount',
          name: 'Foreign tenant only amount',
          field_type: 'number',
          scope: 'object',
          is_system: false,
          config_json: { numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
        },
        {
          id: ids.relatedCount,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'related_task_count',
          name: 'Related task count',
          field_type: 'rollup',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: { kind: 'rollup', relation: 'related_tasks', op: 'count' },
            result_type: { kind: 'scalar' },
          },
        },
        {
          id: ids.relatedAmountSum,
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key: 'related_amount_sum',
          name: 'Related amount sum',
          field_type: 'rollup',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: {
              kind: 'rollup',
              relation: 'related_tasks',
              op: 'sum',
              field: 'amount',
            },
            result_type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
          },
        },
        ...(
          [
            ['relatedAmountAvg', 'related_amount_avg', 'avg'],
            ['relatedAmountMin', 'related_amount_min', 'min'],
            ['relatedAmountMax', 'related_amount_max', 'max'],
          ] as const
        ).map(([idKey, key, op]) => ({
          id: ids[idKey],
          tenant_id: ids.tenant,
          entity_type_id: ids.entityType,
          board_id: null,
          key,
          name: key,
          field_type: 'rollup',
          scope: 'object',
          is_system: false,
          config_json: {
            expression: { kind: 'rollup', relation: 'related_tasks', op, field: 'amount' },
            result_type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
          },
        })),
        {
          id: ids.targetTitle,
          tenant_id: ids.tenant,
          entity_type_id: ids.targetEntityType,
          board_id: null,
          key: 'name',
          name: 'Name',
          field_type: 'text',
          scope: 'object',
          is_system: false,
        },
        {
          id: ids.otherTargetTitle,
          tenant_id: ids.otherTenant,
          entity_type_id: ids.otherTargetEntityType,
          board_id: null,
          key: 'name',
          name: 'Name',
          field_type: 'text',
          scope: 'object',
          is_system: false,
        },
        {
          id: ids.targetAmount,
          tenant_id: ids.tenant,
          entity_type_id: ids.targetEntityType,
          board_id: null,
          key: 'amount',
          name: 'Amount',
          field_type: 'number',
          scope: 'object',
          is_system: false,
          config_json: { numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
        },
      ] as never)
      .execute()
    await adminDb
      .updateTable('entity_type_definition')
      .set({ title_field_id: ids.targetTitle })
      .where('id', '=', ids.targetEntityType)
      .execute()
    await adminDb
      .updateTable('entity_type_definition')
      .set({ title_field_id: ids.otherTargetTitle })
      .where('id', '=', ids.otherTargetEntityType)
      .execute()
    await adminDb
      .insertInto('task')
      .values([
        {
          id: ids.task,
          tenant_id: ids.tenant,
          hat_id: ids.hat,
          title: 'Formula source',
          status: 'todo',
          priority: 'medium',
        },
        {
          id: ids.nullTask,
          tenant_id: ids.tenant,
          hat_id: ids.hat,
          title: 'Null formula source',
          status: 'todo',
          priority: 'medium',
        },
        {
          id: ids.foreignTask,
          tenant_id: ids.otherTenant,
          hat_id: ids.otherHat,
          title: 'Foreign tenant task',
          status: 'todo',
          priority: 'medium',
        },
      ] as never)
      .execute()
    await adminDb
      .insertInto('object_ref')
      .values([
        {
          id: ids.taskRef,
          tenant_id: ids.tenant,
          object_type: 'task',
          object_id: ids.task,
          source_hash: `brd9-${ids.task}`,
        },
        {
          id: ids.nullRef,
          tenant_id: ids.tenant,
          object_type: 'task',
          object_id: ids.nullTask,
          source_hash: `brd9-${ids.nullTask}`,
        },
        {
          id: ids.foreignRef,
          tenant_id: ids.otherTenant,
          object_type: 'task',
          object_id: ids.foreignTask,
          source_hash: `brd9-${ids.foreignTask}`,
        },
      ] as never)
      .execute()
    await adminDb
      .insertInto('custom_entity_record')
      .values([
        {
          id: ids.target,
          tenant_id: ids.tenant,
          entity_type_id: ids.targetEntityType,
          entity_kind: 'custom',
          title: 'Target one',
          created_by_type: 'system',
        },
        {
          id: ids.secondTarget,
          tenant_id: ids.tenant,
          entity_type_id: ids.targetEntityType,
          entity_kind: 'custom',
          title: 'Target two',
          created_by_type: 'system',
        },
        {
          id: ids.foreignTarget,
          tenant_id: ids.otherTenant,
          entity_type_id: ids.otherTargetEntityType,
          entity_kind: 'custom',
          title: 'Foreign target must not leak',
          created_by_type: 'system',
        },
      ] as never)
      .execute()
    const targetRefs = await adminDb
      .selectFrom('object_ref')
      .select(['id', 'object_id'])
      .where('tenant_id', '=', ids.tenant)
      .where('object_type', '=', 'custom_entity_record')
      .where('object_id', 'in', [ids.target, ids.secondTarget])
      .execute()
    const targetRefById = new Map(targetRefs.map((row) => [row.object_id, row.id]))
    const targetRef = targetRefById.get(ids.target)
    const secondTargetRef = targetRefById.get(ids.secondTarget)
    if (targetRef === undefined || secondTargetRef === undefined) {
      throw new Error('The custom target fixture did not create its canonical object references.')
    }
    await adminDb
      .insertInto('entity_field_value')
      .values([
        {
          tenant_id: ids.tenant,
          object_ref_id: ids.taskRef,
          field_definition_id: ids.amount,
          field_type: 'number',
          field_scope: 'object',
          field_is_system: false,
          value_number: '90071992547409931234',
        },
        {
          tenant_id: ids.tenant,
          object_ref_id: targetRef,
          field_definition_id: ids.targetAmount,
          field_type: 'number',
          field_scope: 'object',
          field_is_system: false,
          value_number: '90071992547409931234',
        },
        {
          tenant_id: ids.tenant,
          object_ref_id: secondTargetRef,
          field_definition_id: ids.targetAmount,
          field_type: 'number',
          field_scope: 'object',
          field_is_system: false,
          value_number: '7',
        },
      ] as never)
      .execute()
    const evidenceRef = {
      object: { tenant_id: ids.tenant, object_type: 'task', object_id: ids.task },
      locator: { type: 'whole_object' },
      role: 'contextual',
      visibility_scope: 'tenant',
      sensitivity: 'normal',
      trust_tier: 'tenant_internal',
      allowed_use: ['context'],
    }
    await adminDb
      .insertInto('object_relationship')
      .values([
        {
          id: randomUUID(),
          tenant_id: ids.tenant,
          source_object_ref_id: ids.taskRef,
          target_object_ref_id: targetRef,
          relationship_type: 'board_field_relation',
          relationship_label: 'Related task',
          direction: 'outbound',
          source_method: 'user_created',
          confidence: 'high',
          confidence_score: 100,
          evidence_refs: sql<unknown[]>`${JSON.stringify([evidenceRef])}::jsonb`,
          verified_snippet_ids: [],
          is_active: true,
          valid_from: new Date('2026-10-04T00:00:00.000Z'),
          valid_to: null,
          entity_field_definition_id: ids.related,
        },
        {
          id: randomUUID(),
          tenant_id: ids.tenant,
          source_object_ref_id: ids.taskRef,
          target_object_ref_id: secondTargetRef,
          relationship_type: 'board_field_relation',
          relationship_label: 'Related task',
          direction: 'outbound',
          source_method: 'user_created',
          confidence: 'high',
          confidence_score: 100,
          evidence_refs: sql<unknown[]>`${JSON.stringify([evidenceRef])}::jsonb`,
          verified_snippet_ids: [],
          is_active: true,
          valid_from: new Date('2026-10-04T00:00:00.000Z'),
          valid_to: null,
          entity_field_definition_id: ids.related,
        },
      ] as never)
      .execute()
    await adminDb
      .insertInto('board_membership')
      .values([
        {
          id: ids.boardMembership,
          tenant_id: ids.tenant,
          board_id: ids.board,
          object_ref_id: ids.taskRef,
          is_active: false,
          resolved_effect: 'none',
        },
        {
          id: ids.otherBoardMembership,
          tenant_id: ids.tenant,
          board_id: ids.otherBoard,
          object_ref_id: ids.taskRef,
          is_active: false,
          resolved_effect: 'none',
        },
      ] as never)
      .execute()
    await adminDb
      .insertInto('board_membership_origin')
      .values([
        {
          id: ids.boardOrigin,
          tenant_id: ids.tenant,
          board_id: ids.board,
          membership_id: ids.boardMembership,
          origin_kind: 'explicit',
          effect: 'include',
          origin_key: 'explicit',
        },
        {
          id: ids.otherBoardOrigin,
          tenant_id: ids.tenant,
          board_id: ids.otherBoard,
          membership_id: ids.otherBoardMembership,
          origin_kind: 'explicit',
          effect: 'include',
          origin_key: 'explicit',
        },
      ] as never)
      .execute()
    await adminDb
      .updateTable('board_membership')
      .set({
        is_active: true,
        resolved_effect: 'include',
        winning_origin_kind: 'explicit',
        winning_origin_id: ids.boardOrigin,
      } as never)
      .where('id', '=', ids.boardMembership)
      .execute()
    await adminDb
      .updateTable('board_membership')
      .set({
        is_active: true,
        resolved_effect: 'include',
        winning_origin_kind: 'explicit',
        winning_origin_id: ids.otherBoardOrigin,
      } as never)
      .where('id', '=', ids.otherBoardMembership)
      .execute()
    await adminDb
      .insertInto('board_membership_field_value')
      .values({
        id: randomUUID(),
        tenant_id: ids.tenant,
        board_id: ids.otherBoard,
        board_membership_id: ids.otherBoardMembership,
        field_definition_id: ids.foreignBoardAmount,
        field_type: 'number',
        field_scope: 'board_membership',
        field_board_id: ids.otherBoard,
        value_number: '7654321',
      } as never)
      .execute()
  })

  afterAll(async () => {
    const tenants = [ids.tenant, ids.otherTenant]
    await adminDb.deleteFrom('object_relationship').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('board_membership_origin').where('tenant_id', 'in', tenants).execute()
    await adminDb
      .deleteFrom('board_membership_field_value')
      .where('tenant_id', 'in', tenants)
      .execute()
    await adminDb.deleteFrom('board_membership').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('entity_field_value').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('custom_entity_record').where('tenant_id', 'in', tenants).execute()
    await adminDb
      .updateTable('entity_type_definition')
      .set({ title_field_id: null })
      .where('id', 'in', [ids.targetEntityType, ids.otherTargetEntityType])
      .execute()
    await adminDb.deleteFrom('entity_field_definition').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('task').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('task_board').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('object_ref').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('entity_type_definition').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('hats').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('board_query_epoch').where('tenant_id', 'in', tenants).execute()
    await adminDb.deleteFrom('tenant').where('id', 'in', tenants).execute()
    await runtimeDb.destroy()
    await adminDb.destroy()
  })

  it('queries a custom object type without a Board and preserves tenant-scoped cursor paging', async () => {
    const boardlessQuery: BoardQuery = {
      scope: { entity_type_key: 'qa_relation_target', board_id: null },
      filter: null,
      sort: [],
      projection: {
        row_mode: 'projected',
        fields: [{ scope: 'object', field_id: ids.targetTitle }],
      },
    }
    const expectedRows = await adminDb
      .selectFrom('object_ref')
      .select(['id'])
      .where('tenant_id', '=', ids.tenant)
      .where('object_type', '=', 'custom_entity_record')
      .where('object_id', 'in', [ids.target, ids.secondTarget])
      .execute()
    const principalId = randomUUID()

    const firstPage = await runQuery(boardlessQuery, { limit: 1 }, principalId)
    expect(firstPage.board_id).toBeNull()
    expect(firstPage.rows).toHaveLength(1)
    expect(firstPage.has_more).toBe(true)
    expect(firstPage.next_cursor).toEqual(expect.any(String))

    const secondPage = await runQuery(
      boardlessQuery,
      {
        limit: 1,
        cursor: firstPage.next_cursor,
      },
      principalId
    )
    expect(secondPage.rows).toHaveLength(1)
    expect(secondPage.has_more).toBe(false)
    expect(secondPage.next_cursor).toBeNull()

    const returnedRefIds = [...firstPage.rows, ...secondPage.rows].map((row) => row.object_ref_id)
    expect(returnedRefIds.sort()).toEqual(expectedRows.map((row) => row.id).sort())
    expect(new Set(returnedRefIds).size).toBe(2)
  })

  it('projects exact hidden values and complete cross-entity count and numeric rollups', async () => {
    const response = await runQuery(
      query([
        { field_id: ids.total },
        { field_id: ids.relatedCount },
        { field_id: ids.relatedAmountSum },
        { field_id: ids.relatedAmountAvg },
        { field_id: ids.relatedAmountMin },
        { field_id: ids.relatedAmountMax },
      ])
    )
    const rows = response.rows as Record<string, unknown>[]
    const source = rows.find((row) => row.object_ref_id === ids.taskRef)
    const nullSource = rows.find((row) => row.object_ref_id === ids.nullRef)
    expect(source?.cells).toEqual({
      [ids.total]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: '90071992547409931236',
      },
      [ids.relatedCount]: { state: 'available', type: { kind: 'scalar' }, value: '2' },
      [ids.relatedAmountSum]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: '90071992547409931241',
      },
      [ids.relatedAmountAvg]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: '45035996273704965621',
      },
      [ids.relatedAmountMin]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: '7',
      },
      [ids.relatedAmountMax]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: '90071992547409931234',
      },
    })
    expect((source?.cells as Record<string, unknown>)[ids.amount]).toBeUndefined()
    expect((source?.cells as Record<string, unknown>)[ids.intermediate]).toBeUndefined()
    expect(nullSource?.cells).toEqual({
      [ids.total]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: null,
      },
      [ids.relatedCount]: { state: 'available', type: { kind: 'scalar' }, value: '0' },
      [ids.relatedAmountSum]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: null,
      },
      [ids.relatedAmountAvg]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: null,
      },
      [ids.relatedAmountMin]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: null,
      },
      [ids.relatedAmountMax]: {
        state: 'available',
        type: { kind: 'minor_units', currency: 'EUR', scale: 2 },
        value: null,
      },
    })
    expect(rows.some((row) => row.object_ref_id === ids.foreignRef)).toBe(false)
  })

  it('refuses result-compatible computed filter and sort fields', async () => {
    const filterQuery = {
      ...query([{ field_id: ids.total }]),
      filter: {
        kind: 'condition' as const,
        field_key: 'total_amount',
        field_type: 'number' as const,
        operator: 'is_empty' as const,
      },
    }
    const sortQuery = {
      ...query([{ field_id: ids.relatedCount }]),
      sort: [
        {
          field_key: 'related_count',
          field_type: 'number' as const,
          direction: 'asc' as const,
          nulls: 'last' as const,
        },
      ],
    }

    expect(BoardQuerySchema.safeParse(filterQuery).success).toBe(true)
    expect(BoardQuerySchema.safeParse(sortQuery).success).toBe(true)
    await expect(runQuery(filterQuery)).rejects.toMatchObject({ code: 'unknown_field' })
    await expect(runQuery(sortQuery)).rejects.toMatchObject({ code: 'unknown_field' })
  })

  it('does not turn an unavailable configured relation target type into a complete zero count', async () => {
    const projection = query([{ field_id: ids.relatedCount }])
    const before = await runQuery(projection)
    const beforeRows = before.rows as Record<string, unknown>[]
    expect(
      (
        beforeRows.find((row) => row.object_ref_id === ids.taskRef)?.cells as Record<
          string,
          unknown
        >
      )[ids.relatedCount]
    ).toEqual({ state: 'available', type: { kind: 'scalar' }, value: '2' })
    expect(
      (
        beforeRows.find((row) => row.object_ref_id === ids.nullRef)?.cells as Record<
          string,
          unknown
        >
      )[ids.relatedCount]
    ).toEqual({ state: 'available', type: { kind: 'scalar' }, value: '0' })

    try {
      await adminDb
        .updateTable('entity_type_definition')
        .set({ status: 'archived', archived_at: new Date() })
        .where('id', '=', ids.targetEntityType)
        .execute()
      const after = await runQuery(projection)
      const source = (after.rows as Record<string, unknown>[]).find(
        (row) => row.object_ref_id === ids.taskRef
      )
      expect((source?.cells as Record<string, unknown>)[ids.relatedCount]).toEqual({
        state: 'unavailable',
        reason: 'dependency_unavailable',
      })
    } finally {
      await adminDb
        .updateTable('entity_type_definition')
        .set({ status: 'active', archived_at: null })
        .where('id', '=', ids.targetEntityType)
        .execute()
    }
  })

  it('recomputes a projected formula after an isolated source-value change', async () => {
    const projection = query([{ field_id: ids.total }])
    const before = await runQuery(projection)
    const beforeRow = (before.rows as Record<string, unknown>[]).find(
      (row) => row.object_ref_id === ids.taskRef
    )
    expect(
      (beforeRow?.cells as Record<string, { value?: unknown }> | undefined)?.[ids.total]?.value
    ).toBe('90071992547409931236')

    try {
      const updated = await adminDb
        .updateTable('entity_field_value')
        .set({ value_number: '40' })
        .where('tenant_id', '=', ids.tenant)
        .where('object_ref_id', '=', ids.taskRef)
        .where('field_definition_id', '=', ids.amount)
        .execute()
      expect(updated[0]?.numUpdatedRows).toBe(1n)

      const after = await runQuery(projection)
      const afterRow = (after.rows as Record<string, unknown>[]).find(
        (row) => row.object_ref_id === ids.taskRef
      )
      expect(
        (afterRow?.cells as Record<string, { value?: unknown }> | undefined)?.[ids.total]?.value
      ).toBe('42')
    } finally {
      await adminDb
        .updateTable('entity_field_value')
        .set({ value_number: '90071992547409931234' })
        .where('tenant_id', '=', ids.tenant)
        .where('object_ref_id', '=', ids.taskRef)
        .where('field_definition_id', '=', ids.amount)
        .execute()
    }
  })

  it('recomputes a projected rollup after a canonical CAS-protected source write', async () => {
    const projection = query([{ field_id: ids.relatedAmountSum }])
    const principalId = randomUUID()
    const before = await runQuery(projection, undefined, principalId)
    const beforeRow = (before.rows as Record<string, unknown>[]).find(
      (row) => row.object_ref_id === ids.taskRef
    )
    expect(
      (beforeRow?.cells as Record<string, { value?: unknown }> | undefined)?.[ids.relatedAmountSum]
        ?.value
    ).toBe('90071992547409931241')

    const schema = await new EntitySchemaService(
      runtimeDb,
      'schema',
      NOOP_NATIVE_ENTITY_TYPE_ENSURER
    ).readSchema({ tenantId: ids.tenant, entityTypeIds: [ids.targetEntityType] })
    const targetType = schema.entity_types.find(
      (entry) => entry.entity_type.id === ids.targetEntityType
    )?.entity_type
    expect(targetType).toBeDefined()

    // The isolated fixture seed is the reader for this service-level CAS proof. Production callers
    // obtain the same value id/revision from the canonical projected-cell token.
    const targetRef = await adminDb
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', ids.tenant)
      .where('object_type', '=', 'custom_entity_record')
      .where('object_id', '=', ids.target)
      .executeTakeFirstOrThrow()
    const seededValue = await adminDb
      .selectFrom('entity_field_value')
      .select(['id', 'value_revision'])
      .where('tenant_id', '=', ids.tenant)
      .where('object_ref_id', '=', targetRef.id)
      .where('field_definition_id', '=', ids.targetAmount)
      .executeTakeFirstOrThrow()
    const expected = {
      value_id: seededValue.id,
      value_revision: String(seededValue.value_revision),
    }
    const writer = new EntityValueService(runtimeDb, 'schema')
    const actor = { type: 'user' as const, id: principalId }
    const write = {
      object_ref_id: targetRef.id,
      field_id: ids.targetAmount,
      value: { number: 40 },
      expected,
      expected_schema_version: targetType!.schema_version,
    } as const

    try {
      const result = await writer.setObjectValue(ids.tenant, write, actor)
      expect(result).toMatchObject({
        field_id: ids.targetAmount,
        outcome: 'set',
      })
      const auditRows = await adminDb
        .selectFrom('audit_activity')
        .select('id')
        .where('tenant_id', '=', ids.tenant)
        .where('entity_type', '=', 'custom_entity_record')
        .where('entity_id', '=', ids.target)
        .where('source', '=', 'entity_value_service.custom_record.user')
        .where('action', '=', 'update')
        .execute()
      expect(auditRows).toHaveLength(1)

      await expect(
        writer.setObjectValue(ids.tenant, { ...write, value: { number: 99 } }, actor)
      ).rejects.toThrow('The object field changed; reload before writing')

      const after = await runQuery(projection, undefined, principalId)
      const afterRow = (after.rows as Record<string, unknown>[]).find(
        (row) => row.object_ref_id === ids.taskRef
      )
      expect(
        (afterRow?.cells as Record<string, { value?: unknown }> | undefined)?.[ids.relatedAmountSum]
          ?.value
      ).toBe('47')
    } finally {
      await adminDb
        .updateTable('entity_field_value')
        .set({ value_number: '90071992547409931234' })
        .where('tenant_id', '=', ids.tenant)
        .where('object_ref_id', '=', targetRef.id)
        .where('field_definition_id', '=', ids.targetAmount)
        .execute()
    }
  })

  it('fails closed on declared result and formula input type drift', async () => {
    const declaredResponse = await runQuery(query([{ field_id: ids.declaredDrift }]))
    const declaredRow = (declaredResponse.rows as Record<string, unknown>[]).find(
      (row) => row.object_ref_id === ids.taskRef
    )
    expect((declaredRow?.cells as Record<string, unknown>)[ids.declaredDrift]).toEqual({
      state: 'unavailable',
      reason: 'type_mismatch',
    })

    const inputResponse = await runQuery(query([{ field_id: ids.inputDrift }]))
    const inputRow = (inputResponse.rows as Record<string, unknown>[]).find(
      (row) => row.object_ref_id === ids.taskRef
    )
    expect((inputRow?.cells as Record<string, unknown>)[ids.inputDrift]).toEqual({
      state: 'unavailable',
      reason: 'type_mismatch',
    })
  })

  it('returns an explicit unavailable cell for a formula dependency cycle', async () => {
    const response = await runQuery(query([{ field_id: ids.cycleA }]))
    const row = (response.rows as Record<string, unknown>[]).find(
      (candidate) => candidate.object_ref_id === ids.taskRef
    )
    expect((row?.cells as Record<string, unknown>)[ids.cycleA]).toEqual({
      state: 'unavailable',
      reason: 'dependency_cycle',
    })
  })

  it('does not resolve a same-named source from another tenant', async () => {
    const response = await runQuery(query([{ field_id: ids.foreignTenantFormula }]))
    const rows = response.rows as Record<string, unknown>[]
    const row = rows.find((candidate) => candidate.object_ref_id === ids.taskRef)
    expect((row?.cells as Record<string, unknown>)[ids.foreignTenantFormula]).toEqual({
      state: 'unavailable',
      reason: 'dependency_unavailable',
    })
    expect(rows.some((candidate) => candidate.object_ref_id === ids.foreignRef)).toBe(false)
  })

  it('does not read a value stored on a different Board membership', async () => {
    const response = await runQuery(
      query([{ field_id: ids.foreignBoardFormula, scope: 'board_membership' }], ids.board)
    )
    const rows = response.rows as Record<string, unknown>[]
    expect(rows).toHaveLength(1)
    expect(rows[0]?.object_ref_id).toBe(ids.taskRef)
    expect((rows[0]?.cells as Record<string, unknown>)[ids.foreignBoardFormula]).toEqual({
      state: 'unavailable',
      reason: 'dependency_unavailable',
    })
    expect((rows[0]?.cells as Record<string, unknown>)[ids.foreignBoardAmount]).toBeUndefined()
  })
})
