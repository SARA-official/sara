import { randomUUID } from 'node:crypto'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTestDb, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { bytes, emptyJsonObject, insertAtomicUnit, insertFencedHead, jsonText, seedObjectRef
} from '../services/atomic-units/__tests__/atomicObjectContextIntegrationFixtures'
import { readChatInstructionRevision } from './RuntimeConfigurationRevision'

// Which writes advance the counters behind a chat's instruction revision (V20261224193000, V20261225040000).
// Every measured write runs as sara_app and every trigger as its owner, both under forced RLS.
const db = createTestDb()
const tenantId = randomUUID()
const syntheticUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
type Trx = Transaction<Database>
class Undo extends Error {}

beforeAll(() => ensureTenant(db, tenantId))
afterAll(async () => {
  await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
  await db.destroy()
})

/** Counter movement of one write. Everything is rolled back, including the setup. */
async function moves<T>(scope: 'config' | 'user' | 'instruction', prepare: (trx: Trx) => Promise<T>,
  write: (trx: Trx, prepared: T) => Promise<unknown>): Promise<number> {
  let moved = Number.NaN
  await db.transaction().execute(async trx => {
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true),
      set_config('app.user_id', ${syntheticUserId}, true)`.execute(trx)
    const prepared = await prepare(trx)
    await sql`SET LOCAL ROLE sara_app`.execute(trx)
    const total = async () => {
      const { rows } = await sql<{ actor: string; epoch: string }>`SELECT current_user::text AS actor,
        coalesce((SELECT sum(epoch) FROM public.runtime_configuration_epoch
          WHERE scope_key = ${`${scope}:${tenantId}`}), 0)::text AS epoch`.execute(trx)
      expect(rows[0]!.actor).toBe('sara_app')
      return Number(rows[0]!.epoch)
    }
    // A counter moves once per transaction. Clear that guard after the setup writes.
    await sql`SELECT set_config(${`sara_runtime_epoch.${scope}_${tenantId.replaceAll('-', '')}`}, '', true)`.execute(trx)
    const before = await total()
    await write(trx, prepared)
    moved = await total() - before
    throw new Undo()
  }).catch(error => { if (!(error instanceof Undo)) throw error })
  return moved
}
const ref = (trx: Trx, objectType: string) =>
  seedObjectRef(trx, { tenantId, objectType }).then(row => row.objectRefId)

describe('writes that advance the instruction revision', () => {
  it('runs its triggers as an owner that forced RLS applies to, as on Demo', async () => {
    const { rows } = await sql<{ name: string; owner: string; exempt: boolean }>`
      SELECT p.proname AS name, r.rolname AS owner, r.rolsuper OR r.rolbypassrls AS exempt
      FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
      WHERE p.proname LIKE 'runtime_configuration_epoch%'`.execute(db)
    expect(rows.length).toBeGreaterThan(5)
    for (const row of rows) expect(row).toMatchObject({ owner: 'sara_migration_admin', exempt: false })
    const forced = await sql<{ forced: boolean }>`SELECT bool_and(relrowsecurity AND relforcerowsecurity) AS forced
      FROM pg_class WHERE oid IN ('public.atomic_unit'::regclass, 'public.atomic_unit_head'::regclass,
        'public.atomic_unit_transition'::regclass, 'public.object_ref'::regclass)`.execute(db)
    expect(forced.rows[0]!.forced).toBe(true)
  })

  it.each([
    ['user', 'user.communication_preference', 1],
    ['tenant', 'sara.working_note', 1],
    ['chat_thread', 'chat.stable_constraint', 1],
    ['chat_thread', 'chat.source_fact', 1],
    ['chat_thread', 'chat.open_question', 0],
    ['initiative', 'initiative.integration_probe', 0],
  ] as const)('a unit about %s with %s', async (objectType, labelKey, expected) => {
    expect(await moves('user', trx => ref(trx, objectType),
      (trx, objectRefId) => insertAtomicUnit(trx, { tenantId, objectRefId, labelKey }))).toBe(expected)
  })

  it.each([
    ['initiative', 'initiative.integration_probe', 0],
    ['user', 'user.communication_preference', 1],
  ] as const)('a partitioned candidate about %s', async (objectType, label_key, expected) => {
    // Rolled back before the deferred completeness check, so no candidate children are needed.
    expect(await moves('user', trx => ref(trx, objectType), (trx, subject) =>
      trx.insertInto('atomic_unit_candidate').values({
        id: randomUUID(), tenant_id: tenantId, subject_object_ref_id: subject, primary_scope_object_ref_id: subject,
        unit_type: 'observation', label_key, label_schema_version: 1, value_type: 'string',
        value_json: jsonText('probe') as never, qualifier_schema_version: 1, qualifiers_json: emptyJsonObject as never,
        extractor_kind: 'deterministic', extractor_version: 'epoch-sources-v1', support_proposal: 'supported',
        persistence_intent: 'object_scoped', proposal_reason_code: 'EPOCH_SOURCES', sensitivity: 'internal',
        trust_tier: 'source_explicit', semantic_fingerprint: bytes(), canonical_meaning_hash: bytes(),
        fingerprint_contract_version: 1, producer_idempotency_key: bytes(), source_set_hash: bytes(),
        evidence_set_hash: bytes(), expected_source_count: 1, expected_evidence_count: 0,
        expires_at: new Date(Date.now() + 86_400_000),
      }).execute())).toBe(expected)
  })

  it.each([
    ['user', 'user.communication_preference', 1],
    ['chat_thread', 'chat.stable_constraint', 1],
    ['chat_thread', 'chat.open_question', 0],
  ] as const)('a transition without a head write on a unit about %s with %s', async (objectType, labelKey, expected) => {
    expect(await moves('user', async trx => insertAtomicUnit(trx, { tenantId, objectRefId: await ref(trx, objectType), labelKey }),
      (trx, unit_id) => trx.insertInto('atomic_unit_transition').values({
        tenant_id: tenantId, unit_id, unit_sequence: 1, next_state: 'inactive', transition_type: 'created',
        reason_code: 'EPOCH_SOURCES', actor_type: 'system', transition_operation_id: randomUUID(), effective_at: new Date(),
      } as never).execute())).toBe(expected)
  })

  it.each([
    ['chat_thread', 'chat.stable_constraint', 1],
    ['chat_thread', 'chat.open_question', 0],
  ] as const)('a new head about %s with %s', async (objectType, labelKey, expected) => {
    expect(await moves('user', trx => ref(trx, objectType), (trx, objectRefId) =>
      insertFencedHead(trx, { tenantId, objectRefId, labelKey, exposureState: 'active', cardinalityKey: 'singleton' })
    )).toBe(expected)
  })

  it.each([
    ['no_ai_usage = true', 1],
    ['deleted_at = now()', 1],
    [`privacy_flags = jsonb_set(privacy_flags, '{ai_context_enabled}', 'false')`, 1],
    [`visibility_scope = 'user'`, 1],
    ['updated_at = now()', 0],
    [`source_version = source_version`, 0],
  ] as const)('a source message with %s', async (change, expected) => {
    expect(await moves('user', trx => ref(trx, 'chat_message'), async (trx, source) => {
      const done = await sql`UPDATE public.object_ref SET ${sql.raw(change)}
        WHERE tenant_id = ${tenantId}::uuid AND id = ${source}::uuid`.execute(trx)
      expect(Number(done.numAffectedRows)).toBe(1)
    })).toBe(expected)
  })

  it.each([[`visibility = 'private'`, 1], [`title = 'renamed'`, 0]] as const)(
    'a shared thread with %s', async (change, expected) => {
      expect(await moves('user', async trx => (await sql<{ id: string }>`INSERT INTO public.chat_threads
        (tenant_id, owner_user_id, visibility) VALUES (${tenantId}::uuid, ${syntheticUserId}::uuid, 'tenant')
        RETURNING id`.execute(trx)).rows[0]!.id, async (trx, thread) => {
        const done = await sql`UPDATE public.chat_threads SET ${sql.raw(change)} WHERE id = ${thread}::uuid`.execute(trx)
        expect(Number(done.numAffectedRows)).toBe(1)
      })).toBe(expected)
    })

  it('a trashed unit that has no head', async () => {
    expect(await moves('user', async trx => insertAtomicUnit(trx, { tenantId,
      objectRefId: await ref(trx, 'user'), labelKey: 'user.communication_preference' }), (trx, unitId) => sql`
      INSERT INTO public.atomic_unit_trash (tenant_id, workspace_key, unit_id, deleted_at, deleted_by, purge_at,
        operation_id, heads_json, lifecycle_changed)
      VALUES (${tenantId}::uuid, '00000000-0000-0000-0000-000000000000', ${unitId}::uuid, now(), ${syntheticUserId}::uuid,
        now() + interval '30 days', ${randomUUID()}::uuid, '[]'::jsonb, false)`.execute(trx))).toBe(1)
  })

  it.each([['work.session_report', 0], ['ai_runtime', 1]] as const)('the tenant setting %s', async (key, expected) => {
    expect(await moves('config', async () => undefined, trx => sql`INSERT INTO public.tenant_settings (tenant_id, key, value)
      VALUES (${tenantId}::uuid, ${key}, '{}'::jsonb)`.execute(trx))).toBe(expected)
  })
})

describe('the counter a chat compares its rules by', () => {
  type Write = (trx: Trx, objectRefId: string, labelKey: string) => Promise<unknown>
  const writes: Record<string, { prepare?: Write; write: Write }> = {
    unit: { write: (trx, objectRefId, labelKey) => insertAtomicUnit(trx, { tenantId, objectRefId, labelKey }) },
    head: { write: (trx, objectRefId, labelKey) =>
      insertFencedHead(trx, { tenantId, objectRefId, labelKey, exposureState: 'active', cardinalityKey: 'singleton' }) },
    transition: { prepare: (trx, objectRefId, labelKey) => insertAtomicUnit(trx, { tenantId, objectRefId, labelKey }),
      write: (trx, unit_id) => trx.insertInto('atomic_unit_transition').values({
        tenant_id: tenantId, unit_id, unit_sequence: 1, next_state: 'inactive', transition_type: 'created',
        reason_code: 'EPOCH_SOURCES', actor_type: 'system', transition_operation_id: randomUUID(), effective_at: new Date(),
      } as never).execute() },
  }
  // Facts are the knowledge that grows with every chat. Only those about the user or the tenant can still
  // decide whether its preferences were read completely.
  const subjects = [
    ['chat_thread', 'chat.source_fact', 0], ['contact', 'chat.source_fact', 0], ['user', 'chat.source_fact', 1],
    ['chat_thread', 'chat.stable_constraint', 1], ['chat_thread', 'chat.terminology', 1],
    ['user', 'user.terminology_preference', 1], ['user', 'user.communication_preference', 1], ['tenant', 'sara.working_note', 1],
  ] as const
  it.each(Object.keys(writes).flatMap(kind => subjects.map(subject => [kind, ...subject] as const)))(
    'a %s about %s with %s moves it %i times', async (kind, objectType, labelKey, expected) => {
      const { prepare, write } = writes[kind]!
      const setup = async (trx: Trx) => {
        const subject = await ref(trx, objectType)
        return prepare ? await prepare(trx, subject, labelKey) as string : subject
      }
      expect(await moves('instruction', setup, (trx, target) => write(trx, target, labelKey))).toBe(expected)
      // Other readers cache facts by the counter "user", which keeps moving for all of them.
      expect(await moves('user', setup, (trx, target) => write(trx, target, labelKey))).toBe(1)
    })

  it.each([
    ['no_ai_usage = true', 1], ['deleted_at = now()', 1], [`visibility_scope = 'user'`, 1], ['updated_at = now()', 0],
  ] as const)('a source with %s', async (change, expected) => {
    expect(await moves('instruction', trx => ref(trx, 'chat_message'), (trx, source) => sql`UPDATE public.object_ref
      SET ${sql.raw(change)} WHERE tenant_id = ${tenantId}::uuid AND id = ${source}::uuid`.execute(trx))).toBe(expected)
  })

  it('a changed role, and a shared chat made private again', async () => {
    expect(await moves('instruction', async () => undefined, trx => sql`INSERT INTO public.user_roles (tenant_id, user_id, role)
      VALUES (${tenantId}::uuid, ${syntheticUserId}::uuid, 'user')`.execute(trx))).toBe(1)
    expect(await moves('instruction', async trx => (await sql<{ id: string }>`INSERT INTO public.chat_threads
      (tenant_id, owner_user_id, visibility) VALUES (${tenantId}::uuid, ${syntheticUserId}::uuid, 'tenant')
      RETURNING id`.execute(trx)).rows[0]!.id, (trx, thread) =>
      sql`UPDATE public.chat_threads SET visibility = 'private' WHERE id = ${thread}::uuid`.execute(trx))).toBe(1)
  })
})

describe('a known revision', () => {
  /** One dated preference of the reading user whose source is a chat message, read as sara_app. */
  async function withPreference(validUntil: Date,
    check: (trx: Trx, source: string, known: string, read: (known?: string) => Promise<string>, unitId: string) => Promise<void>) {
    let checked = false
    await runWithDatabaseTenantContext({ tenantId, userId: syntheticUserId, tenantRole: 'user', isPlatformAdmin: false },
      () => db.transaction().execute(async trx => {
        await sql`SELECT set_config('app.tenant_id', ${tenantId}, true),
          set_config('app.user_id', ${syntheticUserId}, true)`.execute(trx)
        const { id: subject } = await trx.insertInto('object_ref').values({ tenant_id: tenantId, object_type: 'user',
          object_id: syntheticUserId, source_kind: 'user_created', source_hash: 'a'.repeat(64),
          visibility_scope: 'tenant' } as never).returning('id').executeTakeFirstOrThrow()
        const source = await ref(trx, 'chat_message')
        const { unitId } = await insertFencedHead(trx, { tenantId, objectRefId: subject, validUntil,
          labelKey: 'user.communication_preference', exposureState: 'active', cardinalityKey: 'singleton' })
        await trx.insertInto('atomic_unit_derivation_source').values({ tenant_id: tenantId, unit_id: unitId,
          source_object_ref_id: source, source_version: '1', source_hash: bytes(), canonical_address_hash: bytes(),
          consumption_role: 'origin', observed_at: new Date(Date.now() - 60_000), policy_snapshot_json: jsonText({ no_ai_usage: false }),
          sensitivity: 'internal', origin_operation_id: randomUUID() } as never).execute()
        await sql`SET LOCAL ROLE sara_app`.execute(trx)
        for (const counter of ['user', 'instruction'])
          await sql`SELECT set_config(${`sara_runtime_epoch.${counter}_${tenantId.replaceAll('-', '')}`}, '', true)`.execute(trx)
        const read = (known?: string) => readChatInstructionRevision(trx, tenantId, known)
        const known = await read()
        expect(known.endsWith(`:${validUntil.getTime()}`)).toBe(true)
        expect(await read(known)).toBe(known)
        await check(trx, source, known, read, unitId)
        checked = true
        throw new Undo()
      }).catch(error => { if (!(error instanceof Undo)) throw error }))
    expect(checked).toBe(true)
  }

  // Check 1: new knowledge about another topic does not make the chat read its rules again.
  it('stays the same while facts about other chats are stored', async () => {
    await withPreference(new Date(Date.now() + 3_600_000), async (trx, source, known, read) => {
      const counter = async () => Number((await sql<{ epoch: string }>`SELECT coalesce(sum(epoch), 0)::text AS epoch
        FROM public.runtime_configuration_epoch WHERE scope_key = ${`user:${tenantId}`}`.execute(trx)).rows[0]!.epoch)
      const before = await counter()
      const { unitId } = await insertFencedHead(trx, { tenantId, objectRefId: await ref(trx, 'chat_thread'),
        labelKey: 'chat.source_fact', exposureState: 'active', cardinalityKey: 'singleton' })
      await trx.insertInto('atomic_unit_derivation_source').values({ tenant_id: tenantId, unit_id: unitId,
        source_object_ref_id: source, source_version: '1', source_hash: bytes(), canonical_address_hash: bytes(),
        consumption_role: 'origin', observed_at: new Date(Date.now() - 60_000), policy_snapshot_json: jsonText({ no_ai_usage: false }),
        sensitivity: 'internal', origin_operation_id: randomUUID() } as never).execute()
      expect(await counter()).toBe(before + 1)
      expect(await read(known)).toBe(known)
      // The full read agrees, so the short answer hides nothing.
      expect(await read()).toBe(known)
    })
  })

  // Check 2: the next round finds a new revision, and the rule itself can no longer be read.
  it.each(['no_ai_usage = true', 'deleted_at = now()'])('ends when the source of a dated preference gets %s', async change => {
    await withPreference(new Date(Date.now() + 3_600_000), async (trx, source, known, read, unitId) => {
      const readable = async () => (await trx.selectFrom('atomic_unit').select('id').where('id', '=', unitId).execute()).length
      expect(await readable()).toBe(1)
      await sql`UPDATE public.object_ref SET ${sql.raw(change)} WHERE id = ${source}::uuid`.execute(trx)
      expect(await readable()).toBe(0)
      const live = await read()
      // The preference is unreadable now, so its expiry no longer bounds the revision.
      expect(live.split(':').at(-1)).not.toBe(known.split(':').at(-1))
      expect(await read(known)).toBe(live)
    })
  })

  it('ends when the preference expires without any write', async () => {
    await withPreference(new Date(Date.now() + 4_000), async (trx, _source, known, read) => {
      await sql`SELECT pg_sleep(4.5)`.execute(trx)
      expect(await read(known)).toBe(await read())
      expect(await read(known)).not.toBe(known)
    })
  })
})
