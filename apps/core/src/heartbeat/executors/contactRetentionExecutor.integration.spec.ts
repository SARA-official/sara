import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { AVATAR_RESIDUE_SCHEMA_PENDING, executeContactPurge } from './contactRetentionExecutor'
import { avatarResidueReady, resetAvatarResidueSchemaCache } from './avatarResidueSchema'
import { physicalContactTableOid } from '../../services/contacts/merge/reference-inventory'

/**
 * The contact purge against a real database (W06-A1, C041) — the rehearsal
 * `src/services/contacts/lifecycle/purge-plan.md` demands before
 * `HEARTBEAT_CONTACT_RETENTION_ENABLED` may be turned on: "An isolated Schema V1 rehearsal is
 * required before activation; this inventory alone does not prove a live schema matches it."
 *
 * A fake database cannot refuse a delete. What is proven here is exactly what only Postgres can
 * answer: that after the executor's explicit deletes no foreign key is left holding the contact
 * row, that the rows which must survive do survive (the task, its proposal, the label itself, the
 * shared contact point, the tombstone), and that the catalog's cascades from `public.contact` are
 * still the reviewed ones.
 *
 * Runs only under the integration runner against the governed Schema V1 test database:
 *   pnpm --filter @sara/core test:integration -- src/heartbeat/executors
 */

/**
 * What the executor is allowed to meet when it deletes the contact row. Mirrors
 * `SAFE_CASCADE_TABLES` and the explicit statements in `contactRetentionExecutor.ts`; a foreign
 * key to `public.contact` that is in neither list would either be silently cascaded into a shared
 * record or block the delete the first time such a row exists, so the test names it instead.
 */
const CASCADED_AWAY = new Set([
  'email_contact_link',
  'initiative_stakeholder',
  'interaction_participant',
  'person_company',
  'person_hats',
  'person_project',
  'person_relation',
  'contact_company',
  'contact_hats',
  'contact_project',
  'contact_relation',
  'contact_label_membership',
  'contact_favourite',
  'contact_group_membership',
])
const DELETED_BY_EXECUTOR = new Set([
  'contact_field_observation',
  'contact_channel_link',
  'contact_postal_address',
  'contact_source_link',
  'contact_waiting_assessment',
  'contact_snapshot',
  'contact_waiting_assessment_run',
])
const DETACHED_BY_EXECUTOR = new Set(['task', 'ai_proposal', 'initiative'])

let db: Kysely<Database>
let tenantId: string
let contactId: string
let hatId: string
let labelId: string
let taskId: string
let pointId: string
const workerId = 'integration-test-worker'

interface ContactReference {
  table_name: string
  column_name: string
  on_delete: string
}

async function contactReferences(): Promise<ContactReference[]> {
  const result = await sql<ContactReference>`
    SELECT child.relname AS table_name, attribute.attname AS column_name,
      fk.confdeltype::text AS on_delete
    FROM pg_constraint fk
    JOIN pg_class child ON child.oid = fk.conrelid
    JOIN pg_namespace namespace ON namespace.oid = child.relnamespace
    JOIN LATERAL unnest(fk.conkey) AS key(attnum) ON true
    JOIN pg_attribute attribute
      ON attribute.attrelid = child.oid AND attribute.attnum = key.attnum
    WHERE fk.contype = 'f' AND fk.confrelid = ${physicalContactTableOid}
      AND namespace.nspname = 'public'
      AND attribute.attname <> 'tenant_id'
    ORDER BY 1, 2
  `.execute(db)
  return result.rows
}

/** A contact whose deadline has passed, claimed by this worker, with rows in every table. */
async function seedDeletedContact(hoursSinceDelete: number): Promise<void> {
  contactId = id()
  await sql`
    INSERT INTO public.contact (id, tenant_id, first_name, last_name, deleted_at, deleted_by,
      purge_at, purge_claim_owner, purge_claim_until)
    VALUES (${contactId}::uuid, ${tenantId}::uuid, 'Ada', 'Lovelace',
      now() - make_interval(hours => ${hoursSinceDelete}), ${id()}::uuid,
      now() - make_interval(hours => ${hoursSinceDelete}) + interval '720 hours',
      ${workerId}, now() + interval '5 minutes')
  `.execute(db)
  await sql`
    INSERT INTO public.contact_lifecycle_tombstone (tenant_id, contact_id, deleted_at)
    VALUES (${tenantId}::uuid, ${contactId}::uuid, now() - make_interval(hours => ${hoursSinceDelete}))
  `.execute(db)

  // Contact-owned rows the executor removes explicitly.
  pointId = (
    await sql<{ id: string }>`
      INSERT INTO public.contact_point (tenant_id, type, value_norm, value_raw)
      VALUES (${tenantId}::uuid, 'email', 'ada@example.com', 'ada@example.com')
      RETURNING id
    `.execute(db)
  ).rows[0]!.id
  const linkId = (
    await sql<{ id: string }>`
      INSERT INTO public.contact_channel_link
        (tenant_id, person_id, contact_point_id, type, value_raw)
      VALUES (${tenantId}::uuid, ${contactId}::uuid, ${pointId}::uuid, 'email', 'ada@example.com')
      RETURNING id
    `.execute(db)
  ).rows[0]!.id
  await sql`
    INSERT INTO public.contact_field_observation
      (tenant_id, person_id, channel_link_id, field_path, source_type, source_ref, source_version,
       presence, value_raw, authority, confirmation)
    VALUES (${tenantId}::uuid, ${contactId}::uuid, ${linkId}::uuid, 'channels.email', 'manual',
      'user:test', '1', 'value', ${JSON.stringify('ada@example.com')}::jsonb, 'user_confirmed',
      'confirmed')
  `.execute(db)
  await sql`
    INSERT INTO public.contact_postal_address (tenant_id, person_id, value_raw)
    VALUES (${tenantId}::uuid, ${contactId}::uuid, 'Kärntner Ring 12')
  `.execute(db)
  await sql`
    INSERT INTO public.contact_snapshot (tenant_id, contact_id, summary)
    VALUES (${tenantId}::uuid, ${contactId}::uuid, 'a summary')
  `.execute(db)

  // Rows the database cascades away with the contact, and whose own records stay.
  await sql`
    INSERT INTO public.contact_label_membership (tenant_id, contact_id, label_id, source, actor_id)
    VALUES (${tenantId}::uuid, ${contactId}::uuid, ${labelId}::uuid, 'manual', ${id()}::uuid)
  `.execute(db)
  await sql`
    INSERT INTO public.contact_favourite (tenant_id, user_id, contact_id, is_favourite)
    VALUES (${tenantId}::uuid, ${id()}::uuid, ${contactId}::uuid, true)
  `.execute(db)

  // A record with its own lifecycle: only its pointer at the contact is detached.
  taskId = id()
  await sql`
    INSERT INTO public.task (id, tenant_id, hat_id, person_id, title)
    VALUES (${taskId}::uuid, ${tenantId}::uuid, ${hatId}::uuid, ${contactId}::uuid, 'Call Ada')
  `.execute(db)
}

async function count(table: string, column: string): Promise<number> {
  const result = await sql<{ total: number }>`
    SELECT count(*)::int AS total FROM ${sql.raw(`public.${table}`)}
    WHERE tenant_id = ${tenantId}::uuid AND ${sql.raw(column)} = ${contactId}::uuid
  `.execute(db)
  return result.rows[0]!.total
}

describe('the contact purge against a real database', () => {
  beforeAll(async () => {
    db = createTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
    hatId = (
      await sql<{ id: string }>`
        INSERT INTO public.hats (tenant_id, name) VALUES (${tenantId}::uuid, 'Work') RETURNING id
      `.execute(db)
    ).rows[0]!.id
    labelId = (
      await sql<{ id: string }>`
        INSERT INTO public.contact_label (tenant_id, name, name_norm, color_key, created_by)
        VALUES (${tenantId}::uuid, 'Kunden', 'kunden', 'blue', ${id()}::uuid)
        RETURNING id
      `.execute(db)
    ).rows[0]!.id
  })

  afterEach(async () => {
    if (!contactId) return
    await sql`DELETE FROM public.task WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await sql`DELETE FROM public.contact_favourite WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await sql`DELETE FROM public.contact_label_membership WHERE tenant_id = ${tenantId}::uuid`.execute(
      db
    )
    await sql`DELETE FROM public.contact_snapshot WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await sql`DELETE FROM public.contact_field_observation WHERE tenant_id = ${tenantId}::uuid`.execute(
      db
    )
    await sql`DELETE FROM public.contact_channel_link WHERE tenant_id = ${tenantId}::uuid`.execute(
      db
    )
    await sql`DELETE FROM public.contact_postal_address WHERE tenant_id = ${tenantId}::uuid`.execute(
      db
    )
    await sql`DELETE FROM public.contact_point WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await sql`DELETE FROM public.contact_lifecycle_suppression WHERE tenant_id = ${tenantId}::uuid`.execute(
      db
    )
    await sql`DELETE FROM public.contact_lifecycle_tombstone WHERE tenant_id = ${tenantId}::uuid`.execute(
      db
    )
    await sql`DELETE FROM public.contact WHERE tenant_id = ${tenantId}::uuid`.execute(db)
  })

  afterAll(async () => {
    await sql`DELETE FROM public.contact_label WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await sql`DELETE FROM public.hats WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await sql`DELETE FROM public.tenant WHERE id = ${tenantId}::uuid`.execute(db)
    await db.destroy()
  })

  it('has no reference to a contact that the purge does not already handle', async () => {
    const references = await contactReferences()
    expect(references.length).toBeGreaterThan(0)
    const unhandled = references.filter((reference) => {
      if (reference.on_delete === 'n') return false // the database detaches it
      if (reference.on_delete === 'c') return !CASCADED_AWAY.has(reference.table_name)
      // No action or restrict: the executor has to empty or detach it first, or the delete of the
      // contact row fails the moment such a row exists.
      return !(
        DELETED_BY_EXECUTOR.has(reference.table_name) ||
        DETACHED_BY_EXECUTOR.has(reference.table_name)
      )
    })
    expect(unhandled.map((row) => `${row.table_name}.${row.column_name}:${row.on_delete}`)).toEqual(
      []
    )
  })

  it('removes the contact and everything it owned, and keeps what has its own lifecycle', async () => {
    await seedDeletedContact(721)

    const outcome = await executeContactPurge(db, {
      tenant_id: tenantId,
      id: contactId,
      worker_id: workerId,
    })

    expect(outcome).toBe('purged')
    // The contact row itself is gone -- which means no foreign key was left holding it.
    expect(await count('person', 'id')).toBe(0)
    for (const [table, column] of [
      ['contact_field_observation', 'person_id'],
      ['contact_channel_link', 'person_id'],
      ['contact_postal_address', 'person_id'],
      ['contact_snapshot', 'contact_id'],
      ['contact_label_membership', 'contact_id'],
      ['contact_favourite', 'contact_id'],
    ] as const)
      expect({ table, rows: await count(table, column) }).toEqual({ table, rows: 0 })

    // The task stays and loses only its pointer; the label and the shared point stay whole.
    const task = await sql<{ person_id: string | null }>`
      SELECT person_id FROM public.task WHERE id = ${taskId}::uuid
    `.execute(db)
    expect(task.rows).toHaveLength(1)
    expect(task.rows[0]!.person_id).toBeNull()
    const point = await sql<{ total: number }>`
      SELECT count(*)::int AS total FROM public.contact_point WHERE id = ${pointId}::uuid
    `.execute(db)
    expect(point.rows[0]!.total).toBe(1)
    const label = await sql<{ total: number }>`
      SELECT count(*)::int AS total FROM public.contact_label WHERE id = ${labelId}::uuid
    `.execute(db)
    expect(label.rows[0]!.total).toBe(1)

    // The tombstone survives the purge and records it: an import must stay suppressed.
    const tombstone = await sql<{ purged_at: Date | null }>`
      SELECT purged_at FROM public.contact_lifecycle_tombstone
      WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${contactId}::uuid
    `.execute(db)
    expect(tombstone.rows).toHaveLength(1)
    expect(tombstone.rows[0]!.purged_at).not.toBeNull()
  })

  it('hands the private avatar object over to the tombstone, or refuses to lose it', async () => {
    await seedDeletedContact(721)
    await sql`
      UPDATE public.contact SET avatar_storage_bucket = 'private-avatars',
        avatar_storage_path = ${`tenants/${tenantId}/contacts/${contactId}.png`}
      WHERE tenant_id = ${tenantId}::uuid AND id = ${contactId}::uuid
    `.execute(db)
    resetAvatarResidueSchemaCache()
    const ready = await avatarResidueReady(db)
    const claim = { tenant_id: tenantId, id: contactId, worker_id: workerId }

    if (!ready) {
      // The reference would be lost with the row, so nothing is purged at all.
      await expect(executeContactPurge(db, claim)).rejects.toThrow(AVATAR_RESIDUE_SCHEMA_PENDING)
      expect(await count('person', 'id')).toBe(1)
      expect(await count('contact_channel_link', 'person_id')).toBe(1)
      return
    }

    expect(await executeContactPurge(db, claim)).toBe('purged')
    expect(await count('person', 'id')).toBe(0)
    const tombstone = await sql<{
      avatar_storage_bucket: string | null
      avatar_storage_path: string | null
      avatar_cleanup_done_at: Date | null
      purged_at: Date | null
    }>`
      SELECT avatar_storage_bucket, avatar_storage_path, avatar_cleanup_done_at, purged_at
      FROM public.contact_lifecycle_tombstone
      WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${contactId}::uuid
    `.execute(db)
    expect(tombstone.rows[0]).toMatchObject({
      avatar_storage_bucket: 'private-avatars',
      avatar_storage_path: `tenants/${tenantId}/contacts/${contactId}.png`,
      // The object itself is not removed here: the storage owner clears the worklist and stamps
      // this column, after proving no other record references the object.
      avatar_cleanup_done_at: null,
    })
    expect(tombstone.rows[0]!.purged_at).not.toBeNull()
  })

  it('releases its claim and keeps the contact while the deadline is still ahead', async () => {
    await seedDeletedContact(1)

    const outcome = await executeContactPurge(db, {
      tenant_id: tenantId,
      id: contactId,
      worker_id: workerId,
    })

    expect(outcome).toBe('skipped')
    const row = await sql<{ purge_claim_owner: string | null; purge_claim_until: Date | null }>`
      SELECT purge_claim_owner, purge_claim_until FROM public.contact
      WHERE tenant_id = ${tenantId}::uuid AND id = ${contactId}::uuid
    `.execute(db)
    expect(row.rows).toHaveLength(1)
    expect(row.rows[0]!.purge_claim_owner).toBeNull()
    expect(row.rows[0]!.purge_claim_until).toBeNull()
    expect(await count('contact_channel_link', 'person_id')).toBe(1)
  })

  it('touches nothing when the claim belongs to another worker', async () => {
    await seedDeletedContact(721)

    const outcome = await executeContactPurge(db, {
      tenant_id: tenantId,
      id: contactId,
      worker_id: 'a-different-worker',
    })

    expect(outcome).toBe('skipped')
    expect(await count('person', 'id')).toBe(1)
    expect(await count('contact_channel_link', 'person_id')).toBe(1)
    const row = await sql<{ purge_claim_owner: string | null }>`
      SELECT purge_claim_owner FROM public.contact
      WHERE tenant_id = ${tenantId}::uuid AND id = ${contactId}::uuid
    `.execute(db)
    // The other worker's claim is left alone; only its owner may release it.
    expect(row.rows[0]!.purge_claim_owner).toBe(workerId)
  })
})
