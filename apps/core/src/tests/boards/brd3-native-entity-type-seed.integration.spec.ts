/**
 * Isolated-PostgreSQL proof of the lazy native entity type seed.
 *
 * Runs against the disposable Schema V1 clone built by `pnpm test-db run --mode schema-v1`, where
 * Flyway has already applied every migration. The tenant under test is inserted by this spec, so
 * it is by construction a tenant created AFTER the BRD3 migrations and starts with no native
 * entity types -- the exact state this seed exists for.
 *
 * The seed itself runs as `sara_app` under the tenant context, through a real Kysely over a real
 * pool, which is what makes RLS, grants, constraints and the deferred epoch trigger part of the
 * evidence rather than assumptions.
 *
 * "Exactly the migrations' rows" is proved by replay, not by restatement: the two committed seed
 * blocks and the Task query seed are read out of the migration files and executed for a second
 * fresh tenant. The BRD3 seed transaction commits before the Contact delta's ALTER TABLE
 * statements. The two tenants' registries are compared row by row and the replay tenant is removed.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The restricted runtime role cannot create audit partitions during a record write. Keep the
// real audit writer and rows while provisioning the current test partitions as the test admin.
vi.mock('../../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => ({ partitionsCreated: 0 }) },
}))

import type { Database } from '../../config/database'
import { BoardMembershipService } from '../../services/BoardMembershipService'
import {
  BOARD_NATIVE_ENTITY_TYPE_SEED_V1,
  BOARD_NATIVE_FIELD_SEED_V1,
  BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1,
  BoardNativeEntityTypeEnsurer,
} from '../../services/BoardNativeEntityTypeSeed'
import { EntitySchemaService } from '../../services/EntitySchemaService'
import { EntityValueService, type CreateRecordInput } from '../../services/EntityValueService'
import { applyBrd3RehearsalSchema } from './brd3RehearsalSchema'

const MIGRATIONS = resolve(
  __dirname,
  '../../../../../database/archive/schema-v1-folded-2026-10-05/migrations'
)

function seedBlock(file: string, tag: string): string {
  const text = readFileSync(resolve(MIGRATIONS, file), 'utf8')
  const match = text.match(new RegExp(`DO \\$${tag}\\$[\\s\\S]*?\\$${tag}\\$;`))
  if (!match) throw new Error(`seed block ${tag} not found in ${file}`)
  return match[0]
}

const REGISTRY_SEED = seedBlock(
  'V20260921190000__brd3_01_entity_registry_v1.sql',
  'brd3_01_native_seed'
)
const FIELD_SEED = seedBlock(
  'V20260921190100__brd3_02_typed_fields_and_values_v1.sql',
  'brd3_02_native_field_seed'
)
const CONTACT_MIGRATION = readFileSync(
  resolve(MIGRATIONS, 'V20260927172648__board_native_contact_entity_type_v1.sql'),
  'utf8'
)

const ACTIVE_MIGRATIONS = resolve(__dirname, '../../../../../database/migrations')
const taskQuerySeedFile = readdirSync(ACTIVE_MIGRATIONS).find((name) =>
  /^V\d+__task_query_fields_seed\.sql$/.test(name)
)
if (!taskQuerySeedFile) throw new Error('Task query field migration not found')
const TASK_QUERY_SEED = readFileSync(resolve(ACTIVE_MIGRATIONS, taskQuerySeedFile), 'utf8')
const FIELD_COUNT = BOARD_NATIVE_FIELD_SEED_V1.length + BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1.length

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 })

const lateTenant = randomUUID()
const replayTenant = randomUUID()

/** A Kysely whose every connection acts as the restricted runtime role inside `tenantId`. */
function runtimeDatabase(tenantId: string): { db: Kysely<Database>; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: adminUrl, max: 2 })
  pool.on('connect', (client) => {
    // Queued on the client in order, so they run before any query the pool hands out.
    void client.query('SET ROLE sara_app')
    void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [tenantId])
    void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
  })
  return { db: new Kysely<Database>({ dialect: new PostgresDialect({ pool }) }), pool }
}

async function insertTenant(client: pg.Pool | pg.PoolClient, id: string): Promise<void> {
  await client.query(
    `INSERT INTO public.tenant (id, name, status, settings)
     VALUES ($1, $2, 'active', '{}'::jsonb)`,
    [id, `Native seed probe ${id.slice(0, 8)}`]
  )
}

async function epochOf(tenantId: string): Promise<bigint> {
  const result = await adminPool.query<{ epoch: string }>(
    'SELECT epoch FROM public.board_query_epoch WHERE tenant_id = $1',
    [tenantId]
  )
  expect(result.rows).toHaveLength(1)
  return BigInt(result.rows[0].epoch)
}

interface RegistrySnapshot {
  types: Record<string, Record<string, unknown>>
  fields: Record<string, Record<string, unknown>>
}

/** Every column that describes a row, with identities replaced by the stable keys they point at. */
async function snapshot(
  client: pg.Pool | pg.PoolClient,
  tenantId: string
): Promise<RegistrySnapshot> {
  const types = await client.query(
    `SELECT t.key, t.name_singular, t.name_plural, t.description, t.icon, t.color, t.entity_kind,
            t.backing_type, t.backing_object_type, t.backing_table, t.schema_version, t.status,
            t.archived_at, title.key AS title_field_key
     FROM public.entity_type_definition AS t
     LEFT JOIN public.entity_field_definition AS title
       ON title.tenant_id = t.tenant_id AND title.id = t.title_field_id
     WHERE t.tenant_id = $1
     ORDER BY t.key`,
    [tenantId]
  )
  const fields = await client.query(
    `SELECT t.key AS entity_type_key, f.board_id, f.key, f.name, f.description, f.field_type,
            f.scope, f.is_system, f.native_column, f.is_required, f.is_unique, f.default_value,
            f.validation_json, f.config_json, f.sort_order, f.introduced_in_schema_version,
            f.retired_in_schema_version, f.archived_at
     FROM public.entity_field_definition AS f
     JOIN public.entity_type_definition AS t
       ON t.tenant_id = f.tenant_id AND t.id = f.entity_type_id
     WHERE f.tenant_id = $1
     ORDER BY t.key, f.key`,
    [tenantId]
  )
  return {
    types: Object.fromEntries(types.rows.map((row) => [row.key, row])),
    fields: Object.fromEntries(
      fields.rows.map((row) => [`${row.entity_type_key}.${row.key}`, row])
    ),
  }
}

async function rowStamps(tenantId: string): Promise<string[]> {
  const result = await adminPool.query<{ stamp: string }>(
    `SELECT id::text || '@' || updated_at::text AS stamp FROM public.entity_type_definition
      WHERE tenant_id = $1
     UNION ALL
     SELECT id::text || '@' || updated_at::text FROM public.entity_field_definition
      WHERE tenant_id = $1
     ORDER BY 1`,
    [tenantId]
  )
  return result.rows.map((row) => row.stamp)
}

const runtime = runtimeDatabase(lateTenant)

async function ensureCurrentAuditPartitions(): Promise<void> {
  const start = new Date()
  start.setUTCDate(1)
  start.setUTCHours(0, 0, 0, 0)
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
  const suffix = `y${start.getUTCFullYear()}m${String(start.getUTCMonth() + 1).padStart(2, '0')}`
  for (const table of ['audit_activity', 'audit_revisions']) {
    await adminPool.query(
      `CREATE TABLE IF NOT EXISTS public.${table}_${suffix} PARTITION OF public.${table} ` +
        `FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`
    )
  }
}

beforeAll(async () => {
  expect(adminUrl, 'SARA_TEST_ADMIN_DATABASE_URL must point at the disposable test clone').not.toBe(
    ''
  )
  await ensureCurrentAuditPartitions()
  await insertTenant(adminPool, lateTenant)
})

afterAll(async () => {
  await runtime.db.destroy()
  await adminPool
    .query('DELETE FROM public.tenant WHERE id = $1', [lateTenant])
    .catch(() => undefined)
  await adminPool.end()
})

describe('BRD3 native entity type seed on Schema V1', () => {
  it('a tenant created after the migrations starts with no native entity types', async () => {
    const empty = await snapshot(adminPool, lateTenant)
    expect(Object.keys(empty.types)).toEqual([])
    expect(await epochOf(lateTenant)).toBe(1n)
  })

  it('the first read seeds exactly the migration rows as sara_app, advancing the epoch once', async () => {
    const ensurer = new BoardNativeEntityTypeEnsurer({ warn: () => undefined })
    const epochBefore = await epochOf(lateTenant)

    const result = await ensurer.ensure(runtime.db, lateTenant)

    expect(result).toEqual({
      status: 'seeded',
      inserted_types: 12,
      inserted_fields: FIELD_COUNT,
      titled_types: 12,
      shadowed_keys: [],
    })
    expect(await epochOf(lateTenant)).toBe(epochBefore + 1n)

    const seeded = await snapshot(adminPool, lateTenant)
    expect(Object.keys(seeded.types)).toEqual(
      BOARD_NATIVE_ENTITY_TYPE_SEED_V1.map((row) => row.key).sort()
    )
    expect(Object.keys(seeded.fields)).toHaveLength(FIELD_COUNT)

    // Replay the committed migration seed blocks for a second fresh tenant and compare.
    const client = await adminPool.connect()
    let replayTenantCommitted = false
    try {
      await client.query('BEGIN')
      await insertTenant(client, replayTenant)
      await client.query(REGISTRY_SEED)
      await client.query(FIELD_SEED)
      await client.query('COMMIT')
      replayTenantCommitted = true

      // The registry inserts have deferred trigger events. Finish that transaction before
      // Contact's FORCE RLS DDL, as Flyway does when it advances to the next migration.
      await client.query('BEGIN')
      await client.query(CONTACT_MIGRATION)
      await client.query(TASK_QUERY_SEED)
      const rls = await client.query<{ table_count: string; forced: boolean }>(
        `SELECT count(*)::text AS table_count, bool_and(relforcerowsecurity) AS forced
         FROM pg_catalog.pg_class
         WHERE oid IN ('public.tenant'::regclass,
                       'public.entity_type_definition'::regclass,
                       'public.entity_field_definition'::regclass)`
      )
      expect(rls.rows[0]).toEqual({ table_count: '3', forced: true })
      const replayed = await snapshot(client, replayTenant)
      const lateInSameSnapshot = await snapshot(client, lateTenant)
      expect(Object.keys(replayed.types)).toHaveLength(12)
      expect(seeded).toEqual(replayed)
      // The replay's own DO UPDATE converged the seeded tenant's rows onto identical values.
      expect(lateInSameSnapshot).toEqual(replayed)
    } finally {
      await client.query('ROLLBACK')
      if (replayTenantCommitted) {
        await client.query('DELETE FROM public.tenant WHERE id = $1', [replayTenant])
      }
      client.release()
    }
  })

  it('a second read writes nothing and leaves the epoch unchanged', async () => {
    const epochBefore = await epochOf(lateTenant)
    const stampsBefore = await rowStamps(lateTenant)

    const freshProcess = new BoardNativeEntityTypeEnsurer({ warn: () => undefined })
    await expect(freshProcess.ensure(runtime.db, lateTenant)).resolves.toMatchObject({
      status: 'complete',
      inserted_types: 0,
      inserted_fields: 0,
    })
    await expect(freshProcess.ensure(runtime.db, lateTenant)).resolves.toMatchObject({
      status: 'cached',
    })

    expect(await epochOf(lateTenant)).toBe(epochBefore)
    expect(await rowStamps(lateTenant)).toEqual(stampsBefore)
  })

  it('cannot seed another tenant from this tenant context', async () => {
    const otherTenant = randomUUID()
    await insertTenant(adminPool, otherTenant)
    try {
      const warnings: unknown[] = []
      const ensurer = new BoardNativeEntityTypeEnsurer({ warn: (_m, f) => warnings.push(f) })
      const result = await ensurer.ensure(runtime.db, otherTenant)
      expect(result.status).toBe('failed')
      expect((await snapshot(adminPool, otherTenant)).types).toEqual({})
      expect(warnings).toEqual([
        { tenant_id: otherTenant, error_code: '42501', error_name: expect.any(String) },
      ])
    } finally {
      await adminPool.query('DELETE FROM public.tenant WHERE id = $1', [otherTenant])
    }
  })
})
/**
 * BRD-M03 `criterion:edd5570a-75fc-4a88-920a-a139c77541b4` against real PostgreSQL.
 *
 * The in-memory suite (`brd3-atomic-record-create.spec.ts`) restores a snapshot on a thrown
 * transaction; that is a model of a rollback, not one. This file runs `createRecord` on a
 * disposable Schema V1 database — through the real `custom_entity_record_maintain_object_ref`
 * trigger, the real composite keys, the real unique and membership triggers — and asserts that a
 * refusal at any point after the record insert leaves no record, no `object_ref`, no value, no edge
 * and no membership behind.
 *
 * Run it only against a disposable database: `pnpm test-db run --mode schema-v1 -- pnpm --filter
 * @sara/core test:integration -- src/tests/boards/brd3-native-entity-type-seed.integration.spec.ts`.
 * It connects as the admin role, like `BoardQueryCompiler.integration.test.ts`, so row-level
 * security is not what is being measured here.
 */

const ids = {
  tenant: randomUUID(),
  otherTenant: randomUUID(),
  board: randomUUID(),
  entityType: randomUUID(),
  targetType: randomUUID(),
  otherEntityType: randomUUID(),
  textField: randomUUID(),
  selectField: randomUUID(),
  uniqueField: randomUUID(),
  relationField: randomUUID(),
  nonContactRelationField: randomUUID(),
  requiredField: randomUUID(),
  localField: randomUUID(),
  foreignField: randomUUID(),
  requiredType: randomUUID(),
}

const userId = randomUUID()
const actor = { type: 'user', id: userId } as const

const pool = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 })
pool.on('connect', (client) => {
  // The epoch bump is SECURITY DEFINER but still requires the caller's tenant context. Keep the
  // fixture connection administrative for setup while giving service calls the same tenant
  // authority that Core establishes for a request.
  void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [ids.tenant])
  void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
})

const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })

const service = new EntityValueService(
  db,
  'schema',
  Date.now,
  new BoardMembershipService(db, 'membership')
)

let targetRefId = ''

afterAll(async () => {
  await db.destroy()
})

async function census(tenantId: string = ids.tenant): Promise<Record<string, number>> {
  const tables = [
    'custom_entity_record',
    'object_ref',
    'entity_field_value',
    'entity_field_value_option',
    'object_relationship',
    'board_membership',
    'board_membership_origin',
    'board_membership_field_value',
    'audit_activity',
    'audit_revisions',
  ] as const
  const counts: Record<string, number> = {}
  for (const table of tables) {
    const row = await sql<{ n: number }>`
      SELECT count(*)::int AS n FROM ${sql.table(`public.${table}`)} WHERE tenant_id = ${tenantId}
    `.execute(db)
    counts[table] = row.rows[0]?.n ?? -1
  }
  return counts
}

async function rejection(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise
  } catch (error) {
    const failure = error as { code?: string; message?: string }
    return { code: String(failure.code), message: failure.message ?? '' }
  }
  throw new Error('expected a rejection')
}

function field(
  id: string,
  overrides: Partial<Record<string, unknown>> & { key: string }
): Record<string, unknown> {
  return {
    id,
    tenant_id: ids.tenant,
    entity_type_id: ids.entityType,
    board_id: null,
    name: overrides.key,
    field_type: 'text',
    scope: 'object',
    is_system: false,
    native_column: null,
    is_required: false,
    is_unique: false,
    default_value: null,
    validation_json: sql`'{}'::jsonb`,
    config_json: sql`'{}'::jsonb`,
    sort_order: 0,
    introduced_in_schema_version: 1,
    ...overrides,
  }
}

function create(overrides: Partial<CreateRecordInput> = {}): CreateRecordInput {
  return {
    entity_type_id: ids.entityType,
    title: `Invoice ${randomUUID().slice(0, 6)}`,
    ...overrides,
  }
}

describe('boards.records.create is atomic on PostgreSQL', () => {
  beforeAll(async () => {
    await applyBrd3RehearsalSchema(db)

    await db
      .insertInto('tenant')
      .values([
        { id: ids.tenant, name: `brd-m03-${ids.tenant.slice(0, 8)}` },
        { id: ids.otherTenant, name: `brd-m03-${ids.otherTenant.slice(0, 8)}` },
      ] as never)
      .execute()
    await db
      .insertInto('task_board')
      .values({
        id: ids.board,
        tenant_id: ids.tenant,
        name: 'BRD-M03',
        owner_type: 'none',
      } as never)
      .execute()

    const type = (id: string, key: string, tenantId = ids.tenant) => ({
      id,
      tenant_id: tenantId,
      key,
      name_singular: key,
      name_plural: `${key}s`,
      entity_kind: 'custom',
      backing_type: 'generic_record',
    })
    await db
      .insertInto('entity_type_definition')
      .values([
        type(ids.entityType, 'invoice'),
        type(ids.targetType, 'contact'),
        type(ids.requiredType, 'contract'),
        type(ids.otherEntityType, 'invoice', ids.otherTenant),
      ] as never)
      .execute()
    // The membership guard treats an unbound legacy Board as Task-only. This fixture's successful
    // custom-record membership therefore needs the Board bound to the record's custom type.
    await db
      .updateTable('task_board')
      .set({ primary_entity_type_id: ids.entityType })
      .where('tenant_id', '=', ids.tenant)
      .where('id', '=', ids.board)
      .execute()

    await db
      .insertInto('entity_field_definition')
      .values([
        field(ids.textField, { key: 'account_name' }),
        field(ids.selectField, { key: 'status', field_type: 'select' }),
        field(ids.uniqueField, { key: 'invoice_number', is_unique: true }),
        field(ids.relationField, {
          key: 'contact',
          field_type: 'relation',
          config_json: sql`'{"target_entity_type_keys":["contact"]}'::jsonb`,
        }),
        field(ids.nonContactRelationField, {
          key: 'related_invoice',
          field_type: 'relation',
          config_json: sql`'{"target_entity_type_keys":["invoice"]}'::jsonb`,
        }),
        field(ids.localField, { key: 'lane', scope: 'board_membership', board_id: ids.board }),
        field(ids.requiredField, {
          key: 'signed_on',
          entity_type_id: ids.requiredType,
          field_type: 'date',
          is_required: true,
        }),
        field(ids.foreignField, {
          key: 'account_name',
          tenant_id: ids.otherTenant,
          entity_type_id: ids.otherEntityType,
        }),
      ] as never)
      .execute()
    await db
      .insertInto('entity_field_option')
      .values({
        tenant_id: ids.tenant,
        field_definition_id: ids.selectField,
        key: 'open',
        label: 'Open',
        sort_order: 0,
      } as never)
      .execute()

    const target = await service.createRecord(
      ids.tenant,
      { entity_type_id: ids.targetType, title: 'Ada' },
      actor
    )
    targetRefId = target.object_ref_id ?? ''
    expect(targetRefId).not.toBe('')
  })

  it('commits record, trigger-made object_ref, typed values and relation edge together', async () => {
    const before = await census()
    const result = await service.createRecord(
      ids.tenant,
      create({
        initial_values: [
          { field: { scope: 'object', field_id: ids.textField }, value: { text: 'ACME' } },
          { field: { scope: 'object', field_id: ids.selectField }, value: { option_key: 'open' } },
        ],
        initial_relations: [
          {
            field: { scope: 'object', field_id: ids.relationField },
            target_object_ref_ids: [targetRefId],
          },
        ],
      }),
      actor
    )
    expect(result.object_ref_present).toBe(true)
    expect(result.initial?.values.map((value) => value.outcome)).toEqual(['set', 'set'])
    expect(result.initial?.relations[0]).toMatchObject({ added: 1 })
    expect(await census()).toEqual({
      ...before,
      custom_entity_record: before.custom_entity_record + 1,
      object_ref: before.object_ref + 1,
      entity_field_value: before.entity_field_value + 2,
      object_relationship: before.object_relationship + 1,
      audit_activity: before.audit_activity + 4,
      audit_revisions: before.audit_revisions + 4,
    })
    const ref = await db
      .selectFrom('object_ref')
      .select(['object_id', 'entity_type_definition_id'])
      .where('id', '=', result.object_ref_id as string)
      .executeTakeFirstOrThrow()
    expect(ref).toEqual({ object_id: result.record.id, entity_type_definition_id: ids.entityType })
  })

  it('leaves no residue when a value is refused after the record and its ref exist', async () => {
    const before = await census()
    const failure = await rejection(
      service.createRecord(
        ids.tenant,
        create({
          initial_values: [
            { field: { scope: 'object', field_id: ids.textField }, value: { text: 'ACME' } },
            {
              field: { scope: 'object', field_id: ids.selectField },
              value: { option_key: 'gone' },
            },
          ],
        }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(await census()).toEqual(before)
  })

  it('does not disclose identity when a Contact relation receives a wrong-type target', async () => {
    const before = await census()
    const self = await service.createRecord(ids.tenant, create(), actor)
    const afterSelf = await census()
    const failure = await rejection(
      service.createRecord(
        ids.tenant,
        create({
          initial_values: [
            { field: { scope: 'object', field_id: ids.textField }, value: { text: 'x' } },
          ],
          initial_relations: [
            {
              field: { scope: 'object', field_id: ids.relationField },
              target_object_ref_ids: [self.object_ref_id as string],
            },
          ],
        }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(failure.message).toContain('relation_target_not_in_tenant')
    expect(await census()).toEqual(afterSelf)
    expect(afterSelf.custom_entity_record).toBe(before.custom_entity_record + 1)
  })

  it('rejects a wrong-type target for a non-Contact relation without leaving residue', async () => {
    const before = await census()
    const failure = await rejection(
      service.createRecord(
        ids.tenant,
        create({
          initial_values: [
            { field: { scope: 'object', field_id: ids.textField }, value: { text: 'x' } },
          ],
          initial_relations: [
            {
              field: { scope: 'object', field_id: ids.nonContactRelationField },
              target_object_ref_ids: [targetRefId],
            },
          ],
        }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(failure.message).toContain('relation_target_entity_type_not_allowed')
    expect(await census()).toEqual(before)
  })

  it('leaves no residue when a unique value is already taken', async () => {
    await service.createRecord(
      ids.tenant,
      create({
        initial_values: [
          { field: { scope: 'object', field_id: ids.uniqueField }, value: { text: 'INV-1' } },
        ],
      }),
      actor
    )
    const before = await census()
    const failure = await rejection(
      service.createRecord(
        ids.tenant,
        create({
          initial_values: [
            { field: { scope: 'object', field_id: ids.textField }, value: { text: 'ACME' } },
            { field: { scope: 'object', field_id: ids.uniqueField }, value: { text: ' inv-1 ' } },
          ],
        }),
        actor
      )
    )
    expect(failure.message).toContain('unique_value_already_used')
    expect(await census()).toEqual(before)
  })

  it('refuses a missing required value before writing, and commits once it is named', async () => {
    const before = await census()
    const failure = await rejection(
      service.createRecord(
        ids.tenant,
        create({ entity_type_id: ids.requiredType, initial_values: [] }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_REQUIRED_FIELD_MISSING')
    expect(await census()).toEqual(before)

    const created = await service.createRecord(
      ids.tenant,
      create({
        entity_type_id: ids.requiredType,
        initial_values: [
          {
            field: { scope: 'object', field_id: ids.requiredField },
            value: { date: '2026-09-25' },
          },
        ],
      }),
      actor
    )
    expect(created.initial?.values[0]).toMatchObject({ field_key: 'signed_on', outcome: 'set' })
  })

  it('answers a cross-tenant field and Board with NOT_FOUND and leaves nothing', async () => {
    const before = await census()
    expect(
      (
        await rejection(
          service.createRecord(
            ids.tenant,
            create({
              initial_values: [
                { field: { scope: 'object', field_id: ids.foreignField }, value: { text: 'x' } },
              ],
            }),
            actor
          )
        )
      ).code
    ).toBe('NOT_FOUND')
    const foreignBoard = randomUUID()
    await db
      .insertInto('task_board')
      .values({
        id: foreignBoard,
        tenant_id: ids.otherTenant,
        name: 'Foreign',
        owner_type: 'none',
      } as never)
      .execute()
    expect(
      (await rejection(service.createRecord(ids.tenant, create({ board_id: foreignBoard }), actor)))
        .code
    ).toBe('NOT_FOUND')
    expect(await census()).toEqual(before)
  })

  /**
   * Review F1: `createEntityType` mints a required `text` title field with no default. A bare create
   * on such a type must succeed — `title` is that field's value — and write only the record row.
   */
  it('creates a bare record on a type authored by createEntityType', async () => {
    const schema = new EntitySchemaService(db, 'schema')
    const created = await schema.createEntityType(
      ids.tenant,
      { key: `deal_${randomUUID().slice(0, 6)}`, name_singular: 'Deal', name_plural: 'Deals' },
      actor
    )
    const typeId = created.entity_type.id
    const typeRow = await db
      .selectFrom('entity_type_definition')
      .select(['title_field_id'])
      .where('id', '=', typeId)
      .executeTakeFirstOrThrow()
    const titleField = await db
      .selectFrom('entity_field_definition')
      .select(['is_required', 'default_value'])
      .where('id', '=', typeRow.title_field_id as string)
      .executeTakeFirstOrThrow()
    expect(titleField).toEqual({ is_required: true, default_value: null })

    const before = await census()
    const result = await service.createRecord(
      ids.tenant,
      { entity_type_id: typeId, title: 'Big deal' },
      actor
    )
    expect('initial' in result).toBe(false)
    expect(await census()).toEqual({
      ...before,
      custom_entity_record: before.custom_entity_record + 1,
      object_ref: before.object_ref + 1,
      audit_activity: before.audit_activity + 1,
      audit_revisions: before.audit_revisions + 1,
    })

    const named = await rejection(
      service.createRecord(
        ids.tenant,
        {
          entity_type_id: typeId,
          title: 'Other deal',
          initial_values: [
            {
              field: { scope: 'object', field_id: typeRow.title_field_id as string },
              value: { text: 'x' },
            },
          ],
        },
        actor
      )
    )
    expect(named.code).toBe('VALIDATION_ERROR')
  })

  it('answers a create without the new members with the unchanged response shape', async () => {
    const result = await service.createRecord(ids.tenant, create(), actor)
    expect(Object.keys(result)).toEqual([
      'record',
      'object_ref_present',
      'object_ref_id',
      'storage_present',
      'mode',
    ])
  })
})

/**
 * The membership half uses the migrated validator directly. The real `ensureMembership` /
 * explicit-origin write, resolve trigger, Board-local composite keys and transaction rollback
 * are exercised together on the disposable Schema V1 database.
 */
describe('boards.records.create with a Board membership (migrated validator)', () => {
  it('writes as sara_app for the tenant, checks the schema version, and rolls back a bad local value', async () => {
    const app = runtimeDatabase(ids.tenant)
    const appService = new EntityValueService(
      app.db,
      'schema',
      Date.now,
      new BoardMembershipService(app.db, 'membership')
    )
    try {
      const before = await census()
      const created = await appService.createRecord(
        ids.tenant,
        create({
          board_id: ids.board,
          expected_schema_version: 1,
          initial_values: [
            {
              field: { scope: 'board_membership', field_id: ids.localField },
              value: { text: 'Ready' },
            },
          ],
        }),
        actor
      )
      expect(created.initial?.membership).toMatchObject({ board_id: ids.board, is_active: true })
      const afterSuccess = await census()
      expect(afterSuccess.custom_entity_record).toBe(before.custom_entity_record + 1)
      expect(afterSuccess.board_membership).toBe(before.board_membership + 1)
      expect(afterSuccess.board_membership_field_value).toBe(
        before.board_membership_field_value + 1
      )

      const stale = await rejection(
        appService.createRecord(
          ids.tenant,
          create({ board_id: ids.board, expected_schema_version: 2 }),
          actor
        )
      )
      expect(stale.code).toBe('CONFLICT')
      expect(await census()).toEqual(afterSuccess)

      const invalid = await rejection(
        appService.createRecord(
          ids.tenant,
          create({
            board_id: ids.board,
            expected_schema_version: 1,
            initial_values: [
              {
                field: { scope: 'board_membership', field_id: ids.localField },
                value: { number: 1 },
              },
            ],
          }),
          actor
        )
      )
      expect(invalid.code).toBe('BOARD_VALUE_RULE_VIOLATION')
      expect(await census()).toEqual(afterSuccess)
    } finally {
      await app.db.destroy()
    }
  })

  it('keeps the validator invoker-owned by migration admin with the reviewed search path', async () => {
    const result = await sql<{
      owner: string
      security_definer: boolean
      search_path: string[]
      has_sara_app_execute: boolean
      has_public_execute: boolean
    }>`
      SELECT pg_get_userbyid(p.proowner)::text AS owner,
             p.prosecdef AS security_definer,
             p.proconfig AS search_path,
             has_function_privilege('sara_app', p.oid, 'EXECUTE') AS has_sara_app_execute,
             EXISTS (
               SELECT 1
               FROM pg_catalog.aclexplode(p.proacl) AS grant_entry
               WHERE grant_entry.grantee = 0
                 AND grant_entry.privilege_type = 'EXECUTE'
             ) AS has_public_execute
      FROM pg_proc AS p
      WHERE p.oid = 'public.board_membership_validate_object_ref_v1()'::regprocedure
    `.execute(db)
    expect(result.rows).toEqual([
      {
        owner: 'sara_migration_admin',
        security_definer: false,
        search_path: ['search_path=public, pg_temp'],
        has_sara_app_execute: true,
        has_public_execute: false,
      },
    ])
  })

  it('accepts live Task and custom refs, but rejects foreign, deleted and other types', async () => {
    const client = await adminPool.connect()
    try {
      await client.query('BEGIN')
      const newRef = async (
        tenantId: string,
        objectType: string,
        deleted = false
      ): Promise<string> => {
        const result = await client.query<{ id: string }>(
          `
          INSERT INTO public.object_ref
            (tenant_id, object_type, object_id, source_hash, entity_type_definition_id, deleted_at)
          VALUES ($1, $2, gen_random_uuid(), 'train-10-validator-probe', $3, $4)
          RETURNING id
        `,
          [
            tenantId,
            objectType,
            objectType === 'custom_entity_record' ? ids.entityType : null,
            deleted ? new Date() : null,
          ]
        )
        return result.rows[0]!.id
      }
      const task = await newRef(ids.tenant, 'task')
      const custom = await newRef(ids.tenant, 'custom_entity_record')
      const contact = await newRef(ids.tenant, 'contact')
      const deletedCustom = await newRef(ids.tenant, 'custom_entity_record', true)
      const foreignTask = await newRef(ids.otherTenant, 'task')
      const insertMembership = (refId: string) =>
        client.query(
          `
        INSERT INTO public.board_membership (tenant_id, board_id, object_ref_id)
        VALUES ($1, $2, $3)
      `,
          [ids.tenant, ids.board, refId]
        )

      await insertMembership(task)
      await insertMembership(custom)
      for (const refId of [contact, deletedCustom, foreignTask]) {
        await client.query('SAVEPOINT rejected_ref')
        try {
          await expect(insertMembership(refId)).rejects.toMatchObject({ code: '23514' })
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT rejected_ref')
        }
      }
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('commits record, membership (resolved active) and Board-local value together', async () => {
    const before = await census()
    const result = await service.createRecord(
      ids.tenant,
      create({
        board_id: ids.board,
        initial_values: [
          { field: { scope: 'object', field_id: ids.textField }, value: { text: 'ACME' } },
          {
            field: { scope: 'board_membership', field_id: ids.localField },
            value: { text: 'Now' },
          },
        ],
      }),
      actor
    )
    expect(result.initial?.membership).toMatchObject({ board_id: ids.board, is_active: true })
    expect(await census()).toEqual({
      ...before,
      custom_entity_record: before.custom_entity_record + 1,
      object_ref: before.object_ref + 1,
      entity_field_value: before.entity_field_value + 1,
      board_membership: before.board_membership + 1,
      board_membership_origin: before.board_membership_origin + 1,
      board_membership_field_value: before.board_membership_field_value + 1,
      audit_activity: before.audit_activity + 3,
      audit_revisions: before.audit_revisions + 3,
    })
  })

  it('rolls the membership back with everything else when a later Board-local value fails', async () => {
    const before = await census()
    const failure = await rejection(
      service.createRecord(
        ids.tenant,
        create({
          board_id: ids.board,
          initial_values: [
            { field: { scope: 'object', field_id: ids.textField }, value: { text: 'ACME' } },
            {
              field: { scope: 'board_membership', field_id: ids.localField },
              value: { number: 1 },
            },
          ],
        }),
        actor
      )
    )
    expect(failure.code).toBe('BOARD_VALUE_RULE_VIOLATION')
    expect(await census()).toEqual(before)
  })
})
