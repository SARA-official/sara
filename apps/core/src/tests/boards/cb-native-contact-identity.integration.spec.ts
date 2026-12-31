import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ContactsV2ListItemSchema, ContactsV2ListOverviewResponseSchema } from '@sara/contracts'
import type { Database } from '../../config/database'
import { EntityValueService } from '../../services/EntityValueService'
import { ContactListReadService } from '../../services/contacts/read/list/ContactListReadService'
import { testFastifyRequest } from '../../services/contacts/read/test-helpers'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 })
const tenant = randomUUID()
const otherTenant = randomUUID()
const actorId = randomUUID()
const contactId = randomUUID()
const contactRefId = randomUUID()
const noRefContactId = randomUUID()
const trashedId = randomUUID()
const trashedRefId = randomUUID()
const mergedId = randomUUID()
const mergedRefId = randomUUID()
const missingId = randomUUID()
const missingRefId = randomUUID()
const foreignId = randomUUID()
const foreignRefId = randomUUID()
const sourceTypeId = randomUUID()
const relationFieldId = randomUUID()
const contactValueFieldId = randomUUID()
const valueContactId = randomUUID()
const valueContactRefId = randomUUID()
const raceContactId = randomUUID()
const raceContactRefId = randomUUID()

function runtimeDatabase(tenantId: string): Kysely<Database> {
  const pool = new pg.Pool({ connectionString: adminUrl, max: 2 })
  pool.on('connect', (client) => {
    void client.query('SET ROLE sara_app')
    void client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, false)", [tenantId])
    void client.query("SELECT pg_catalog.set_config('app.is_platform_admin', 'false', false)")
  })
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
}

const runtime = runtimeDatabase(tenant)
const otherRuntime = runtimeDatabase(otherTenant)
const values = new EntityValueService(runtime, 'schema')
const actor = { type: 'user', id: actorId } as const
let sourceRefId = ''

// Keep audit writes real while avoiding partition DDL through the restricted runtime role. The
// isolated test administrator creates the current and near-future partitions before the cases run.
vi.mock('../../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => ({ partitionsCreated: 0 }) },
}))

async function insertContact(id: string, tenantId: string, name: string, deleted = false) {
  await adminPool.query(
    `INSERT INTO public.contact
      (id, tenant_id, first_name, last_name, deleted_at, deleted_by, purge_at)
     VALUES ($1, $2, $3, 'Contact', $4, $5, $4::timestamptz + interval '720 hours')`,
    [id, tenantId, name, deleted ? new Date() : null, deleted ? actorId : null]
  )
}

async function insertRef(id: string, tenantId: string, personId: string) {
  await adminPool.query(
    `INSERT INTO public.object_ref (id, tenant_id, object_type, object_id, source_hash)
     VALUES ($1, $2, 'contact', $3, $4)`,
    [id, tenantId, personId, `cb-native-${id}`]
  )
}

async function edgeCount(): Promise<number> {
  const result = await adminPool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM public.object_relationship WHERE tenant_id = $1',
    [tenant]
  )
  return Number(result.rows[0].count)
}

async function ensureAuditPartitions(): Promise<void> {
  const now = new Date()
  for (let monthOffset = 0; monthOffset <= 2; monthOffset += 1) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + monthOffset, 1))
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
    const suffix = `y${start.getUTCFullYear()}m${String(start.getUTCMonth() + 1).padStart(2, '0')}`
    for (const table of ['audit_activity', 'audit_revisions']) {
      await adminPool.query(
        `CREATE TABLE IF NOT EXISTS public.${table}_${suffix} PARTITION OF public.${table} ` +
          `FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`
      )
    }
  }
}

async function rejected(target: string): Promise<string> {
  const before = await edgeCount()
  let code = ''
  try {
    await values.setRelation(
      tenant,
      {
        source_object_ref_id: sourceRefId,
        field_id: relationFieldId,
        target_object_ref_ids: [target],
      },
      actor
    )
  } catch (error) {
    code = (error as { message: string }).message
  }
  expect(await edgeCount()).toBe(before)
  return code
}

beforeAll(async () => {
  expect(adminUrl, 'Use an isolated pnpm test-db clone').not.toBe('')
  await ensureAuditPartitions()
  await adminPool.query(
    `INSERT INTO public.tenant (id, name, status, settings) VALUES
      ($1, 'CB Native identity A', 'active', '{}'::jsonb),
      ($2, 'CB Native identity B', 'active', '{}'::jsonb)`,
    [tenant, otherTenant]
  )
  await adminPool.query(
    `INSERT INTO public.entity_type_definition
      (id, tenant_id, key, name_singular, name_plural, entity_kind, backing_type,
       backing_object_type, backing_table)
     VALUES ($1, $2, 'invoice', 'Invoice', 'Invoices', 'custom', 'generic_record', NULL, NULL),
            (gen_random_uuid(), $2, 'contact', 'Contact', 'Contacts', 'system',
             'native_table', 'contact', 'contact')`,
    [sourceTypeId, tenant]
  )
  await adminPool.query(
    `INSERT INTO public.entity_field_definition
      (id, tenant_id, entity_type_id, key, name, field_type, scope, is_system,
       config_json, sort_order, introduced_in_schema_version)
     VALUES ($1, $2, $3, 'contact', 'Contact', 'relation', 'object', false,
       '{"target_entity_type_keys":["contact"]}'::jsonb, 0, 1)`,
    [relationFieldId, tenant, sourceTypeId]
  )
  await adminPool.query(
    `INSERT INTO public.entity_field_definition
      (id, tenant_id, entity_type_id, key, name, field_type, scope, is_system,
       config_json, sort_order, introduced_in_schema_version)
     SELECT $1, $2, id, 'board_note', 'Board note', 'text', 'object', false,
       '{}'::jsonb, 1, 1
     FROM public.entity_type_definition WHERE tenant_id = $2 AND key = 'contact'`,
    [contactValueFieldId, tenant]
  )
  await insertContact(contactId, tenant, 'Ada')
  await insertContact(valueContactId, tenant, 'Value')
  await insertContact(raceContactId, tenant, 'Race')
  await insertContact(noRefContactId, tenant, 'No ref')
  await insertContact(trashedId, tenant, 'Trashed', true)
  await insertContact(mergedId, tenant, 'Merged')
  await insertContact(missingId, tenant, 'Missing')
  await insertContact(foreignId, otherTenant, 'Foreign')
  await insertRef(contactRefId, tenant, contactId)
  await insertRef(valueContactRefId, tenant, valueContactId)
  await insertRef(raceContactRefId, tenant, raceContactId)
  await insertRef(trashedRefId, tenant, trashedId)
  await insertRef(mergedRefId, tenant, mergedId)
  await insertRef(missingRefId, tenant, missingId)
  await insertRef(foreignRefId, otherTenant, foreignId)
  await adminPool.query(
    `INSERT INTO public.contact_merge_operation
      (id, tenant_id, actor_id, request_key, request_hash, result)
     VALUES ($1, $2, $3, 'cb-native-merge', 'cb-native-merge', '{}'::jsonb)`,
    [randomUUID(), tenant, actorId]
  )
  await adminPool.query(
    `INSERT INTO public.contact_merge_redirect
      (tenant_id, source_id, target_id, operation_id, source_version, target_version)
     SELECT $1, $2, $3, id, 1, 1 FROM public.contact_merge_operation
     WHERE tenant_id = $1 AND request_key = 'cb-native-merge'`,
    [tenant, mergedId, contactId]
  )
  await adminPool.query('DELETE FROM public.contact WHERE id = $1', [missingId])
  const created = await values.createRecord(
    tenant,
    { entity_type_id: sourceTypeId, title: 'Invoice' },
    actor
  )
  sourceRefId = created.object_ref_id ?? ''
  expect(sourceRefId).not.toBe('')
})

afterAll(async () => {
  await runtime.destroy()
  await otherRuntime.destroy()
  await adminPool
    .query('DELETE FROM public.tenant WHERE id IN ($1, $2)', [tenant, otherTenant])
    .catch(() => undefined)
  await adminPool.end()
})

describe('CB-NATIVE Contact identity and relation authorization on Schema V1', () => {
  it('maps person id to its distinct tenant-owned object_ref, with null for a legacy missing ref', async () => {
    const response = await new ContactListReadService(runtime).read(
      testFastifyRequest(tenant, actorId),
      { page_size: 25 }
    )
    const parsed = ContactsV2ListOverviewResponseSchema.parse(response)
    if (parsed.data === null) throw new Error('Contact overview returned no page')
    const byId = new Map(parsed.data.items.map((item) => [item.id, item]))
    expect(byId.get(contactId)?.object_ref_id).toBe(contactRefId)
    expect(contactRefId).not.toBe(contactId)
    expect(
      ContactsV2ListItemSchema.safeParse({ ...byId.get(contactId), object_ref_id: undefined })
        .success
    ).toBe(true)
    expect(byId.get(noRefContactId)?.object_ref_id).toBeNull()
    expect(byId.has(foreignId)).toBe(false)
    expect(byId.has(trashedId)).toBe(false)
    expect(byId.has(mergedId)).toBe(false)
    const foreignRead = await new ContactListReadService(otherRuntime).read(
      testFastifyRequest(otherTenant, actorId),
      { page_size: 25 }
    )
    if (foreignRead.data === null) throw new Error('Foreign Contact overview returned no page')
    expect(foreignRead.data.items.map((item) => item.id)).toContain(foreignId)
    expect(foreignRead.data.items.map((item) => item.id)).not.toContain(contactId)
  })

  it('accepts only the active Contact ref and refuses legacy, inactive, foreign and wrong-type targets without writing', async () => {
    expect(await rejected(contactId)).toContain('relation_target_not_in_tenant')
    expect(await rejected(trashedRefId)).toContain('relation_target_not_in_tenant')
    expect(await rejected(mergedRefId)).toContain('relation_target_not_in_tenant')
    expect(await rejected(missingRefId)).toContain('relation_target_not_in_tenant')
    expect(await rejected(foreignRefId)).toContain('relation_target_not_in_tenant')
    expect(await rejected(sourceRefId)).toContain('relation_target_not_in_tenant')
    expect(await edgeCount()).toBe(0)
    await values.setRelation(
      tenant,
      {
        source_object_ref_id: sourceRefId,
        field_id: relationFieldId,
        target_object_ref_ids: [contactRefId],
      },
      actor
    )
    expect(await edgeCount()).toBe(1)
  })

  it('searches relation targets in a read-only transaction with tenant and Contact lifecycle bounds', async () => {
    await expect(
      values.searchRelationTargets({
        tenantId: tenant,
        fieldId: relationFieldId,
        sourceObjectRefId: sourceRefId,
        query: 'Ada',
        limit: 10,
      })
    ).resolves.toEqual([
      {
        object_ref_id: contactRefId,
        entity_type_key: 'contact',
        object_type: 'contact',
        object_id: contactId,
        label: 'Ada Contact',
      },
    ])
    await expect(
      values.searchRelationTargets({
        tenantId: tenant,
        fieldId: relationFieldId,
        sourceObjectRefId: sourceRefId,
        query: 'Foreign',
        limit: 10,
      })
    ).resolves.toEqual([])
  })

  it('rolls back createRecord initial values and relation on a rejected Contact target', async () => {
    const before = await edgeCount()
    await expect(
      values.createRecord(
        tenant,
        {
          entity_type_id: sourceTypeId,
          title: 'Rejected Invoice',
          initial_relations: [
            {
              field: { scope: 'object', field_id: relationFieldId },
              target_object_ref_ids: [mergedRefId],
            },
          ],
        },
        actor
      )
    ).rejects.toThrow('relation_target_not_in_tenant')
    expect(await edgeCount()).toBe(before)
    const records = await sql<{ count: number }>`select count(*)::int as count
      from public.custom_entity_record where tenant_id = ${tenant}::uuid
        and title = 'Rejected Invoice'`.execute(runtime)
    expect(records.rows[0].count).toBe(0)
  })

  it('rechecks the active domain after waiting for a canonical person update', async () => {
    const client = await adminPool.connect()
    const before = await edgeCount()
    let pending: Promise<unknown> | null = null
    try {
      await client.query('BEGIN')
      await client.query('SELECT id FROM public.contact WHERE id = $1 FOR UPDATE', [raceContactId])
      pending = values.setRelation(
        tenant,
        {
          source_object_ref_id: sourceRefId,
          field_id: relationFieldId,
          target_object_ref_ids: [raceContactRefId],
        },
        actor
      )
      let waiting = false
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const state = await adminPool.query<{ waiting: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query ILIKE '%from public.contact p%for share%') AS waiting`
        )
        waiting = state.rows[0].waiting
        if (waiting) break
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(waiting).toBe(true)
      const deletedAt = new Date()
      await client.query(
        `UPDATE public.contact SET deleted_at = $2, deleted_by = $3,
           purge_at = $2::timestamptz + interval '720 hours'
         WHERE id = $1`,
        [raceContactId, deletedAt, actorId]
      )
      await client.query('COMMIT')
      await expect(pending).rejects.toThrow('relation_target_not_in_tenant')
      expect(await edgeCount()).toBe(before)
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
      await pending?.catch(() => undefined)
    }
  }, 15_000)

  it('keeps Contact object values inside one lifecycle snapshot and refuses writes after trash or merge', async () => {
    await values.setObjectValue(
      tenant,
      { object_ref_id: valueContactRefId, field_id: contactValueFieldId, value: { text: 'VIP' } },
      actor
    )
    const live = await values.readObjectValues({ tenantId: tenant, objectRefId: valueContactRefId })
    expect(live.values).toEqual([expect.objectContaining({ field_key: 'board_note' })])
    const deletedAt = new Date()
    await adminPool.query(
      `UPDATE public.contact SET deleted_at = $2, deleted_by = $3,
         purge_at = $2::timestamptz + interval '720 hours'
       WHERE id = $1`,
      [valueContactId, deletedAt, actorId]
    )
    const trashed = await values.readObjectValues({
      tenantId: tenant,
      objectRefId: valueContactRefId,
    })
    expect(trashed).toMatchObject({
      values: [],
      disclosure: { unavailable_reason: 'subject_not_found' },
    })
    await expect(
      values.setObjectValue(
        tenant,
        {
          object_ref_id: valueContactRefId,
          field_id: contactValueFieldId,
          value: { text: 'changed' },
        },
        actor
      )
    ).rejects.toThrow('relation_target_not_in_tenant')
    const merged = await values.readObjectValues({ tenantId: tenant, objectRefId: mergedRefId })
    expect(merged).toMatchObject({
      values: [],
      disclosure: { unavailable_reason: 'subject_not_found' },
    })
    await expect(
      values.setObjectValue(
        tenant,
        { object_ref_id: mergedRefId, field_id: contactValueFieldId, value: { text: 'changed' } },
        actor
      )
    ).rejects.toThrow('relation_target_not_in_tenant')
    const stored = await adminPool.query<{ value_text: string }>(
      `SELECT value_text FROM public.entity_field_value
       WHERE tenant_id = $1 AND object_ref_id = $2 AND field_definition_id = $3`,
      [tenant, valueContactRefId, contactValueFieldId]
    )
    expect(stored.rows.map((row) => row.value_text)).toEqual(['VIP'])
  })
})
