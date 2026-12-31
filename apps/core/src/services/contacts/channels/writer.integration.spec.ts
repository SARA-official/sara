import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database, ContactTable } from '../../../config/database'

/**
 * The channel writer against a real database (contacts W02-A1 step 5, C011/C012).
 *
 * `writer.spec.ts` proves the decisions on a fake database and every statement this writer
 * compiles was PREPAREd against Postgres — but a PREPARE proves only that a statement parses and
 * type-checks. What it cannot prove is what the writes actually do: that the demote of the old
 * primary and the insert of the new one pass the partial unique index over current rows inside one
 * transaction, that ending a value keeps its row as history, that the legacy `person.contacts`
 * document stays in step with the canonical rows, that each change leaves a `manual` observation
 * under the version the update produced, and that a refusal writes nothing at all. That is what
 * this file executes.
 *
 * Runs only under the integration runner against the governed Schema V1 test database:
 *   pnpm --filter @sara/core test:integration -- src/services/contacts/channels
 * Undo needs migration V20260919230400; the test reads whether this database has it
 * (`channelUndoReady`) and asserts the behaviour that database is entitled to, so it is correct
 * before and after the migration is applied.
 */
const holder = vi.hoisted(() => ({ db: null as Kysely<Database> | null }))
vi.mock('../../../config/database', () => ({
  // Module singletons call getDatabase() at import, before beforeAll creates the pool.
  getDatabase: () =>
    new Proxy(
      {},
      {
        get: (_target, property) => {
          if (!holder.db) throw new Error('test database not initialised')
          const value = (holder.db as any)[property]
          return typeof value === 'function' ? value.bind(holder.db) : value
        },
      }
    ),
}))
vi.mock('../../../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('../../prepared-metadata/PreparedObjectRegistrationService', () => ({
  preparedObjectRegistrationService: { registerContactById: async () => undefined },
}))
/**
 * The audit service itself is real here -- the entries below are read back from the database. Only
 * the partition job in front of it is not, and for a reason that belongs to the governed test
 * database rather than to this code: `public.create_monthly_partition` is SECURITY DEFINER and
 * owned by `postgres`, and in this database `postgres` has no CREATE on schema `public`
 * (measured: `has_schema_privilege('postgres','public','CREATE')` is false, `public` is owned by
 * `pg_database_owner`). `CREATE TABLE IF NOT EXISTS` checks that privilege before it checks
 * existence, so the call fails even though the partition is already there. `beforeAll` creates the
 * month's partitions as the test administrator, which is allowed, and the audit write then lands
 * in them exactly as it does in production.
 */
vi.mock('../../../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => ({ partitionsCreated: 0 }) },
}))

import {
  cleanupTenant,
  createTestDb,
  ensureTenant,
  id,
} from '../../../tests/heartbeat/test-fixtures'
import { ChannelWriteError, contactChannelWriter, type ChannelWriteContext } from './writer'
import { channelUndoReady, resetChannelUndoSchemaCache } from './undo-schema'

let db: Kysely<Database>
let tenantId: string
let principalId: string
let ctx: ChannelWriteContext
let undoReady = false

interface LinkRow {
  id: string
  type: string
  value_raw: string
  value_norm: string
  label: string | null
  is_primary: boolean
  valid_from: Date
  valid_to: Date | null
}

interface AddressRow {
  id: string
  value_raw: string
  line_1: string | null
  locality: string | null
  postal_code: string | null
  country_code: string | null
  label: string | null
  is_primary: boolean
  valid_to: Date | null
}

interface ObservationRow {
  field_path: string
  source_type: string
  source_ref: string
  source_version: string
  presence: string
  value_raw: unknown
  value_norm: string | null
  authority: string
  confirmation: string
  channel_link_id: string | null
  postal_address_id: string | null
}

async function createContact(contacts: Record<string, unknown> = {}): Promise<string> {
  const contactId = id()
  await sql`
    INSERT INTO public.contact (id, tenant_id, first_name, last_name, contacts)
    VALUES (${contactId}::uuid, ${tenantId}::uuid, 'Ada', 'Lovelace',
      ${JSON.stringify(contacts)}::jsonb)
  `.execute(db)
  return contactId
}

async function links(contactId: string): Promise<LinkRow[]> {
  const result = await sql<LinkRow>`
    SELECT l.id, l.type, l.value_raw, p.value_norm, l.label, l.is_primary, l.valid_from, l.valid_to
    FROM public.contact_channel_link l
    JOIN public.contact_point p ON p.id = l.contact_point_id
    WHERE l.tenant_id = ${tenantId}::uuid AND l.person_id = ${contactId}::uuid
    ORDER BY l.created_at, l.id
  `.execute(db)
  return result.rows
}

async function addressRows(contactId: string): Promise<AddressRow[]> {
  const result = await sql<AddressRow>`
    SELECT id, value_raw, line_1, locality, postal_code, country_code, label, is_primary, valid_to
    FROM public.contact_postal_address
    WHERE tenant_id = ${tenantId}::uuid AND person_id = ${contactId}::uuid
    ORDER BY created_at, id
  `.execute(db)
  return result.rows
}

async function observations(contactId: string): Promise<ObservationRow[]> {
  const result = await sql<ObservationRow>`
    SELECT field_path, source_type, source_ref, source_version, presence, value_raw, value_norm,
      authority, confirmation, channel_link_id::text, postal_address_id::text
    FROM public.contact_field_observation
    WHERE tenant_id = ${tenantId}::uuid AND person_id = ${contactId}::uuid
    ORDER BY captured_at, id
  `.execute(db)
  return result.rows
}

async function person(contactId: string) {
  const result = await sql<{ record_version: number; contacts: Record<string, unknown> }>`
    SELECT record_version, contacts FROM public.contact
    WHERE tenant_id = ${tenantId}::uuid AND id = ${contactId}::uuid
  `.execute(db)
  return result.rows[0]
}

async function auditRevisions(contactId: string) {
  const result = await sql<{ table_name: string; op: string; record_pk: string }>`
    SELECT r.table_name, r.op, r.record_pk
    FROM public.audit_revisions r
    JOIN public.audit_activity a ON a.id = r.activity_id AND a.created_at = r.activity_created_at
    WHERE a.tenant_id = ${tenantId}::uuid AND a.entity_type = 'contact'
      AND a.entity_id = ${contactId}
    ORDER BY a.created_at, r.table_name
  `.execute(db)
  return result.rows
}

/** This month's audit partitions, created as the test administrator (see the mock above). */
async function ensureAuditPartitions(): Promise<void> {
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
      .execute(db)
  }
}

async function refusal(write: Promise<unknown>): Promise<ChannelWriteError> {
  const error = await write.then(
    () => null,
    (thrown: unknown) => thrown
  )
  expect(error).toBeInstanceOf(ChannelWriteError)
  return error as ChannelWriteError
}

const active = (rows: LinkRow[]) => rows.filter((row) => row.valid_to === null)

describe('the contact channel writer against a real database', () => {
  beforeAll(async () => {
    db = createTestDb()
    holder.db = db
    tenantId = id()
    principalId = id()
    ctx = {
      tenantId,
      principalId,
      actor: {
        traceId: id(),
        actorType: 'user',
        actorId: principalId,
        source: 'integration-test',
      },
    }
    await ensureTenant(db, tenantId)
    await ensureAuditPartitions()
    resetChannelUndoSchemaCache()
    undoReady = await channelUndoReady(db)
  })

  afterEach(async () => {
    // Every test creates its own contact; the tenant's rows go together at the end of each one so
    // a failure leaves the next test a clean database.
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
    await sql`DELETE FROM public.audit_revisions WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await sql`DELETE FROM public.audit_activity WHERE tenant_id = ${tenantId}::uuid`.execute(db)
    await sql`DELETE FROM public.contact WHERE tenant_id = ${tenantId}::uuid`.execute(db)
  })

  afterAll(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
    holder.db = null
  })

  it('adds the first email as the primary, mirrors it and records a manual observation', async () => {
    const contactId = await createContact()

    const result = await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: '  Ada@Example.COM  ',
      label: ' work ',
      expected_version: 1,
    })

    expect(result.state).toBe('added')
    expect(result.contact_id).toBe(contactId)
    expect(result.record_version).toBe(2)

    const rows = await links(contactId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: result.id,
      type: 'email',
      value_raw: 'Ada@Example.COM',
      value_norm: 'ada@example.com',
      label: 'work',
      is_primary: true,
      valid_to: null,
    })

    // The legacy document every older reader still reads carries the new primary.
    const record = await person(contactId)
    expect(record?.record_version).toBe(2)
    expect(record?.contacts.email).toBe('Ada@Example.COM')

    const evidence = await observations(contactId)
    expect(evidence).toHaveLength(1)
    expect(evidence[0]).toMatchObject({
      field_path: `channels.${result.id}`,
      source_type: 'manual',
      source_ref: `user:${principalId}`,
      // The version the update produced, not the one the caller read.
      source_version: '2',
      presence: 'value',
      value_raw: 'Ada@Example.COM',
      value_norm: 'ada@example.com',
      authority: 'user_confirmed',
      confirmation: 'confirmed',
      channel_link_id: result.id,
      postal_address_id: null,
    })

    const revisions = await auditRevisions(contactId)
    expect(revisions).toEqual(
      expect.arrayContaining([
        { table_name: 'contact_channel_link', op: 'I', record_pk: result.id },
        { table_name: 'contact', op: 'U', record_pk: contactId },
      ])
    )
  })

  it('adds a second value beside the primary and demotes it only when asked', async () => {
    const contactId = await createContact()
    const first = await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'first@example.com',
      expected_version: 1,
    })

    const second = await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'second@example.com',
      expected_version: 2,
    })
    let rows = await links(contactId)
    expect(rows.find((row) => row.id === first.id)?.is_primary).toBe(true)
    expect(rows.find((row) => row.id === second.id)?.is_primary).toBe(false)
    let record = await person(contactId)
    expect(record?.contacts.email).toBe('first@example.com')
    expect(JSON.stringify(record?.contacts.emails)).toContain('second@example.com')

    // The demote of the old primary and the insert of the new one have to pass
    // contact_channel_link_active_primary_key inside one transaction; a fake database cannot
    // refuse that index, a real one can.
    const third = await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'third@example.com',
      primary: true,
      expected_version: 3,
    })

    rows = await links(contactId)
    expect(rows).toHaveLength(3)
    expect(
      active(rows)
        .filter((row) => row.is_primary)
        .map((row) => row.id)
    ).toEqual([third.id])
    record = await person(contactId)
    expect(record?.record_version).toBe(4)
    expect(record?.contacts.email).toBe('third@example.com')
    const list = JSON.stringify(record?.contacts.emails)
    expect(list).toContain('first@example.com')
    expect(list).toContain('second@example.com')
  })

  it('refuses a value the contact already carries, and writes nothing', async () => {
    const contactId = await createContact()
    await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'ada@example.com',
      expected_version: 1,
    })
    const before = await person(contactId)

    const error = await refusal(
      contactChannelWriter.addChannel(ctx, contactId, {
        type: 'email',
        // Normalization decides sameness, so the different spelling is the same value.
        value_raw: 'ADA@example.com',
        expected_version: 2,
      })
    )

    expect(error.code).toBe('already_linked')
    expect(error.extra.channel_id).toBeDefined()
    expect(await links(contactId)).toHaveLength(1)
    expect((await person(contactId))?.record_version).toBe(before?.record_version)
    expect(await observations(contactId)).toHaveLength(1)
  })

  it('refuses a write against a version that has moved on', async () => {
    const contactId = await createContact()
    await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'ada@example.com',
      expected_version: 1,
    })

    const error = await refusal(
      contactChannelWriter.addChannel(ctx, contactId, {
        type: 'phone',
        value_raw: '+43 1 234',
        expected_version: 1,
      })
    )

    expect(error.code).toBe('stale')
    expect(await links(contactId)).toHaveLength(1)
  })

  it('ends a value, keeps its row as history and refuses to end it twice', async () => {
    const contactId = await createContact()
    const added = await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'ada@example.com',
      expected_version: 1,
    })

    const ended = await contactChannelWriter.endChannel(ctx, contactId, added.id!, 2)

    expect(ended.state).toBe('ended')
    const rows = await links(contactId)
    expect(rows).toHaveLength(1)
    expect(rows[0].valid_to).not.toBeNull()
    expect(rows[0].valid_to!.getTime()).toBeGreaterThan(rows[0].valid_from.getTime())
    // The mail this address was used in still resolves; the record no longer offers it.
    expect((await person(contactId))?.contacts.email).toBeNull()
    expect((await observations(contactId)).map((row) => row.field_path)).toContain(
      `channels.${added.id}.valid_to`
    )

    const error = await refusal(contactChannelWriter.endChannel(ctx, contactId, added.id!, 3))
    expect(error.code).toBe('channel_ended')
  })

  it('promotes an existing value and ends the one it replaces when identity changes the email', async () => {
    const contactId = await createContact()
    const first = await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'first@example.com',
      expected_version: 1,
    })
    const second = await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'second@example.com',
      expected_version: 2,
    })

    // What the identity PATCH does: the channel changes, the person update and the observations
    // under the version that update produced, all in its own transaction.
    await db.transaction().execute(async (trx) => {
      const locked = (
        await sql<Pick<ContactTable, 'id' | 'tenant_id' | 'contacts' | 'metadata'>>`
          SELECT id, tenant_id, contacts, metadata FROM public.contact
          WHERE tenant_id = ${tenantId}::uuid AND id = ${contactId}::uuid FOR UPDATE
        `.execute(trx)
      ).rows[0]!
      const change = await contactChannelWriter.identityChanges(trx, ctx, locked, {
        email: 'second@example.com',
      })
      const updated = (
        await sql<{ record_version: number }>`
          UPDATE public.contact SET contacts = ${JSON.stringify(change.contacts)}::jsonb,
            updated_at = now()
          WHERE tenant_id = ${tenantId}::uuid AND id = ${contactId}::uuid
          RETURNING record_version
        `.execute(trx)
      ).rows[0]!
      await contactChannelWriter.recordIdentityChanges(
        trx,
        ctx,
        contactId,
        updated.record_version,
        change
      )
    })

    const rows = await links(contactId)
    expect(rows.find((row) => row.id === first.id)?.valid_to).not.toBeNull()
    const promoted = rows.find((row) => row.id === second.id)
    expect(promoted).toMatchObject({ is_primary: true, valid_to: null })
    expect(active(rows).filter((row) => row.is_primary)).toHaveLength(1)
    const record = await person(contactId)
    expect(record?.contacts.email).toBe('second@example.com')
    expect(record?.record_version).toBe(4)
    const evidence = await observations(contactId)
    expect(evidence.filter((row) => row.source_version === '4')).not.toHaveLength(0)
  })

  it('adds postal addresses composed from their parts and keeps one primary', async () => {
    const contactId = await createContact()

    const home = await contactChannelWriter.addAddress(ctx, contactId, {
      line_1: 'Kärntner Ring 12',
      postal_code: '1010',
      locality: 'Wien',
      country_code: 'AT',
      label: 'home',
      expected_version: 1,
    })
    const office = await contactChannelWriter.addAddress(ctx, contactId, {
      value_raw: 'Mariahilfer Straße 1, 1060 Wien',
      primary: true,
      expected_version: 2,
    })

    const rows = await addressRows(contactId)
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.id === home.id)).toMatchObject({
      value_raw: 'Kärntner Ring 12\n1010 Wien\nAT',
      line_1: 'Kärntner Ring 12',
      locality: 'Wien',
      postal_code: '1010',
      country_code: 'AT',
      label: 'home',
      is_primary: false,
      valid_to: null,
    })
    expect(rows.find((row) => row.id === office.id)?.is_primary).toBe(true)
    expect(rows.filter((row) => row.valid_to === null && row.is_primary)).toHaveLength(1)

    const record = await person(contactId)
    const addresses = record?.contacts.addresses as Array<Record<string, unknown>>
    expect(addresses).toHaveLength(2)
    expect(addresses.filter((entry) => entry.primary === true)).toHaveLength(1)
    const evidence = await observations(contactId)
    expect(evidence.every((row) => row.source_type === 'manual')).toBe(true)
    expect(evidence.some((row) => row.postal_address_id === office.id)).toBe(true)
  })

  it('removes a value typed in by mistake for good — or refuses while the policies are missing', async () => {
    const contactId = await createContact()
    const typo = await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'adaa@example.com',
      expected_version: 1,
    })

    if (!undoReady) {
      const error = await refusal(contactChannelWriter.undoChannel(ctx, contactId, typo.id!, 2))
      expect(error.code).toBe('undo_not_allowed')
      expect(error.extra.reason).toBe('schema_pending')
      expect(await links(contactId)).toHaveLength(1)
      return
    }

    const removed = await contactChannelWriter.undoChannel(ctx, contactId, typo.id!, 2)

    expect(removed.state).toBe('removed')
    expect(removed.id).toBeNull()
    expect(await links(contactId)).toHaveLength(0)
    // The evidence of the mistake goes with it. What stays is the removal itself, recorded as a
    // rejected observation of a value that is no longer there -- the contact's history says the
    // value was taken back, not that it never existed.
    const evidence = await observations(contactId)
    expect(evidence).toHaveLength(1)
    expect(evidence[0]).toMatchObject({
      field_path: `channels.${typo.id}`,
      presence: 'missing',
      confirmation: 'rejected',
      value_raw: null,
      channel_link_id: null,
    })
    expect((await person(contactId))?.contacts.email).toBeNull()
    expect(await auditRevisions(contactId)).toEqual(
      expect.arrayContaining([{ table_name: 'contact_channel_link', op: 'D', record_pk: typo.id }])
    )
  })

  it('refuses to remove a value another source reported, and keeps it', async () => {
    const contactId = await createContact()
    const added = await contactChannelWriter.addChannel(ctx, contactId, {
      type: 'email',
      value_raw: 'ada@example.com',
      expected_version: 1,
    })
    // A provider reported the same value: it is no longer only what a user typed.
    await sql`
      INSERT INTO public.contact_field_observation
        (tenant_id, person_id, channel_link_id, field_path, source_type, source_ref,
         source_version, presence, value_raw, authority, confirmation)
      VALUES (${tenantId}::uuid, ${contactId}::uuid, ${added.id}::uuid,
        ${`channels.${added.id}`}, 'provider', 'google:contact-1', '1', 'value',
        ${JSON.stringify('ada@example.com')}::jsonb, 'imported', 'unknown')
    `.execute(db)

    const error = await refusal(contactChannelWriter.undoChannel(ctx, contactId, added.id!, 2))

    expect(error.code).toBe('undo_not_allowed')
    expect(error.extra.reason).toBe(undoReady ? 'not_hand_added' : 'schema_pending')
    expect(await links(contactId)).toHaveLength(1)
    expect(await observations(contactId)).toHaveLength(2)
  })
})
