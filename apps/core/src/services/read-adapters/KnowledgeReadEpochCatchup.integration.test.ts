import { createHash, randomUUID } from 'node:crypto'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { bindKnowledgeScope } from '../../db/repositories/knowledgeReadIndex'
import type { KnowledgeProjectionRow } from './KnowledgeAtomicReadGateway'
import { buildKnowledgeReadEpoch, knowledgePostingDigest, publishKnowledgeReadEpoch, readReadyKnowledgeEpoch,
  refreshKnowledgeReadKeys, type KnowledgeReadScope } from './KnowledgeReadProjection'

const tenantId = '33333333-3333-4333-8333-333333333333'
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9'
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
const admin = createTestDb()
const db = createTenantContextTestDb()
afterAll(async () => { await Promise.all([db.destroy(), admin.destroy()]) })

beforeAll(async () => {
  if (!process.env.GENERAL_ENCRYPTION_KEYRING_FILE && process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE !== 'true') {
    process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE = 'true'
    process.env.ENCRYPTION_KEY ??= 'epoch-catchup-integration-' + randomUUID()
  }
  await ensureTenant(admin, tenantId)
  const email = userId + '@example.test'
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${email},'x','{}','{}',now(),now())
    ON CONFLICT (id) DO NOTHING`.execute(admin)
  await sql`INSERT INTO public.user_profiles(id,user_id,email,full_name,tenant_id,role)
    VALUES(${userId}::uuid,${userId}::uuid,${email},'TEST epoch catchup',${tenantId}::uuid,'admin')
    ON CONFLICT (id) DO NOTHING`.execute(admin)
  await sql`INSERT INTO public.user_roles(user_id,tenant_id,role)
    VALUES(${userId}::uuid,${tenantId}::uuid,'admin') ON CONFLICT DO NOTHING`.execute(admin)
})

function hash(value: string) {
  return createHash('sha256').update(value)
}

/** One isolated conversation with its own subject reference. */
async function conversation(title: string) {
  const threadId = randomUUID()
  const subjectRef = randomUUID()
  await sql`INSERT INTO public.user_roles (tenant_id,user_id,role) VALUES (${tenantId}::uuid,${userId}::uuid,'admin')
    ON CONFLICT DO NOTHING`.execute(admin)
  await admin.insertInto('chat_threads').values({ id: threadId, tenant_id: tenantId, owner_user_id: userId,
    visibility: 'private', title } as never).execute()
  await admin.insertInto('object_ref').values({ id: subjectRef, tenant_id: tenantId, object_type: 'chat_thread',
    object_id: threadId, source_kind: 'user_created', source_hash: hash(threadId).digest('hex'),
    no_ai_usage: false } as never).execute()
  return { threadId, subjectRef }
}

function scopeFor(threadId: string, question: string): KnowledgeReadScope {
  return { tenantId, userId, mode: 'chat', receiver: 'test', threadId, question, sourceState: 'active',
    model: { provider: 'test', model: 'test', dimensions: 3 } }
}

/** One admitted chat fact with its own source message, head and two transitions. */
async function seedFact(threadId: string, subjectRef: string, value: string) {
  const messageId = randomUUID(), sourceRef = randomUUID(), unitId = randomUUID()
  const assessmentId = randomUUID(), headId = randomUUID(), operationId = randomUUID()
  const sourceHash = hash(value).digest(), headHash = hash(unitId).digest()
  await admin.insertInto('chat_messages').values({ id: messageId, thread_id: threadId, role: 'user',
    content: value, ai_context_enabled: true } as never).execute()
  await admin.insertInto('object_ref').values({ id: sourceRef, tenant_id: tenantId, object_type: 'chat_message',
    object_id: messageId, source_kind: 'user_created', source_hash: sourceHash.toString('hex'),
    no_ai_usage: false } as never).execute()
  await admin.insertInto('atomic_unit').values({ id: unitId, tenant_id: tenantId,
    subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
    unit_type: 'fact', label_key: 'chat.source_fact', label_schema_version: 2, value_type: 'structured',
    value_json: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: value } },
    qualifiers_json: {}, qualifier_schema_version: 1, observed_at: new Date('2024-01-01T00:00:00Z'),
    semantic_fingerprint: headHash, canonical_meaning_hash: headHash, fingerprint_contract_version: 1,
    creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(), creation_operation_id: randomUUID(),
    sensitivity: 'internal', retention_class: 'tenant_memory' } as never).execute()
  await admin.insertInto('atomic_unit_assessment').values({ id: assessmentId, tenant_id: tenantId,
    unit_id: unitId, support_state: 'supported', confirmation_state: 'user_confirmed',
    resolved_authority_class: 'source_explicit', confidence_kind: 'deterministic',
    source_set_hash: headHash, evidence_set_hash: headHash, authority_policy_version: 'isolated-v1',
    label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1',
    assessment_operation_id: randomUUID() } as never).execute()
  await admin.insertInto('atomic_unit_derivation_source').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, source_object_ref_id: sourceRef, source_version: '1', source_hash: sourceHash,
    consumption_role: 'origin', observed_at: new Date('2024-01-01T00:00:00Z'), sensitivity: 'internal',
    origin_operation_id: randomUUID(), canonical_address_hash: headHash } as never).execute()
  await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, unit_sequence: 1, previous_state: null, next_state: 'inactive', transition_type: 'materialized',
    reason_code: 'isolated_source_fixture', actor_type: 'system', transition_operation_id: randomUUID(),
    effective_at: new Date() } as never).execute()
  await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, unit_sequence: 2, previous_state: 'inactive', next_state: 'active', transition_type: 'activate',
    reason_code: 'isolated_source_fixture', actor_type: 'system', affected_head_key: headHash,
    new_head_unit_id: unitId, new_head_assessment_id: assessmentId, new_head_exposure_state: 'active',
    expected_head_version: 0, resulting_head_version: 1, transition_operation_id: operationId,
    effective_at: new Date() } as never).execute()
  await admin.insertInto('atomic_unit_head').values({ id: headId, tenant_id: tenantId,
    subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
    label_key: 'chat.source_fact', label_semantic_major_version: 2, cardinality_key: unitId,
    head_key_hash: headHash, current_unit_id: unitId, current_assessment_id: assessmentId,
    exposure_state: 'active', head_version: 1, winning_operation_id: operationId } as never).execute()
  return { messageId, sourceRef, unitId, headId }
}

/** A keyed change to one admitted unit: a second derivation source changes the
 * version binding without touching the head. */
async function addSource(threadId: string, subjectRef: string, unitId: string, value: string,
  executor: typeof admin | Transaction<Database> = admin) {
  const messageId = randomUUID(), sourceRef = randomUUID()
  const sourceHash = hash(value).digest()
  await executor.insertInto('chat_messages').values({ id: messageId, thread_id: threadId, role: 'user',
    content: value, ai_context_enabled: true } as never).execute()
  await executor.insertInto('object_ref').values({ id: sourceRef, tenant_id: tenantId, object_type: 'chat_message',
    object_id: messageId, source_kind: 'user_created', source_hash: sourceHash.toString('hex'),
    no_ai_usage: false } as never).execute()
  await executor.insertInto('atomic_unit_derivation_source').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, source_object_ref_id: sourceRef, source_version: '1', source_hash: sourceHash,
    consumption_role: 'derivation', observed_at: new Date('2024-01-02T00:00:00Z'), sensitivity: 'internal',
    origin_operation_id: randomUUID(), canonical_address_hash: hash(subjectRef).digest() } as never).execute()
  await executor.updateTable('atomic_unit').set({ value_json: { type: 'structured',
    schema_id: 'source_literal.v1', fields: { quote: value } } } as never)
    .where('id', '=', unitId).where('tenant_id', '=', tenantId).execute()
}

async function storedMembers(epoch: string, digest: string) {
  return db.transaction().execute(async trx => {
    await bindKnowledgeScope(trx, digest)
    return (await sql<{ unit_id: string; tie: string; version_digest: string }>`
      SELECT unit_id::text,tie::text,encode(version_digest,'hex') AS version_digest
      FROM public.knowledge_read_member_v1 WHERE epoch=${epoch}::uuid ORDER BY tie`.execute(trx)).rows
  })
}

/** The version binding of one admitted row, as publishKnowledgeReadEpoch stores it. */
function expectedVersion(digest: string, row: KnowledgeProjectionRow) {
  return knowledgePostingDigest(digest, 'version', JSON.stringify(row.record.question_version ??
    [row.candidate.head_id, row.candidate.head_version, row.candidate.valid_from, row.candidate.valid_until,
      row.sources, row.status]))
}

it('lands a ready epoch when a source write commits between the revision read and the start', async () => {
  const { threadId, subjectRef } = await conversation('Fictional live traffic conversation')
  const kept = await seedFact(threadId, subjectRef, 'Fictional milestone stays.')
  const dropped = await seedFact(threadId, subjectRef, 'Fictional checklist disappears.')
  const scope = scopeFor(threadId, 'TEST 1.119 live traffic')
  await runWithDatabaseTenantContext(actor, async () => {
    const before = await buildKnowledgeReadEpoch(db, scope)
    expect(before.admitted.map(row => row.candidate.id)).toEqual(expect.arrayContaining([kept.unitId, dropped.unitId]))
    let added = kept.unitId
    const epoch = await publishKnowledgeReadEpoch(db, scope, undefined, {
      afterHead: async () => {
        // Changed: a second assessment for the kept unit is a keyed write.
        await admin.insertInto('atomic_unit_assessment').values({ id: randomUUID(), tenant_id: tenantId,
          unit_id: kept.unitId, support_state: 'supported', confirmation_state: 'user_confirmed',
          resolved_authority_class: 'source_explicit', confidence_kind: 'deterministic',
          source_set_hash: hash(kept.unitId).digest(), evidence_set_hash: hash(kept.unitId).digest(),
          authority_policy_version: 'isolated-v1', label_policy_version: '1', assessor_kind: 'canonical',
          assessor_version: '1', assessment_operation_id: randomUUID() } as never).execute()
        // Deleted: removing the head drops the unit from every later admission.
        await admin.deleteFrom('atomic_unit_head').where('id', '=', dropped.headId).execute()
        // New: a fact that did not exist when the revision was read.
        added = (await seedFact(threadId, subjectRef, 'Fictional addition arrives.')).unitId
      },
    })
    expect(epoch).toBeTruthy()
    const ready = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(ready?.epoch).toBe(epoch!)
    const members = await storedMembers(epoch!, before.digest)
    const fresh = await buildKnowledgeReadEpoch(db, scope)
    expect(members.map(row => row.unit_id).sort()).toEqual(fresh.admitted.map(row => row.candidate.id).sort())
    expect(members.map(row => row.unit_id)).toContain(kept.unitId)
    expect(members.map(row => row.unit_id)).toContain(added)
    expect(members.map(row => row.unit_id)).not.toContain(dropped.unitId)
    const storedVersion = new Map(members.map(row => [row.unit_id, row.version_digest]))
    for (const row of fresh.admitted) expect(storedVersion.get(row.candidate.id)).toBe(expectedVersion(fresh.digest, row))
    expect(members.map(row => Number(row.tie))).toEqual(members.map((_, index) => index))
    console.info('knowledge_read_epoch_live_traffic', { case: 'write-before-start', members: members.length,
      changed: 1, deleted: 1, added: 1 })
  })
})

it('lands ready when a writer holds the revision row while finish runs', async () => {
  const { threadId, subjectRef } = await conversation('Fictional revision row race conversation')
  const fact = await seedFact(threadId, subjectRef, 'Fictional race milestone.')
  const scope = scopeFor(threadId, 'TEST 1.119 revision row race')
  await runWithDatabaseTenantContext(actor, async () => {
    let holder: Promise<unknown> | undefined
    const epoch = await publishKnowledgeReadEpoch(db, scope, undefined, {
      afterStart: async () => {
        // Like race.sh: a keyless bump (tenant bookkeeping write) holds the
        // revision row until it commits, long after finish has asked for it.
        let locked!: () => void
        const isLocked = new Promise<void>(resolve => { locked = resolve })
        holder = admin.transaction().execute(async trx => {
          await sql`UPDATE public.tenant SET updated_at=clock_timestamp() WHERE id=${tenantId}::uuid`.execute(trx)
          locked()
          await sql`SELECT pg_sleep(0.6)`.execute(trx)
        })
        await isLocked
      },
    })
    await holder
    expect(epoch).toBeTruthy()
    const ready = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(ready?.epoch).toBe(epoch!)
    const members = await storedMembers(epoch!, ready!.digest)
    expect(members.map(row => row.unit_id)).toContain(fact.unitId)
    const drafts = (await sql<{ n: number }>`SELECT count(*)::int n FROM public.knowledge_read_epoch_v1
      WHERE epoch=${epoch!}::uuid AND NOT ready`.execute(admin)).rows[0]!.n
    expect(drafts).toBe(0)
    console.info('knowledge_read_epoch_live_traffic', { case: 'writer-holds-revision-row', members: members.length })
  })
})

it('carries a unit that changes again after take in its newest version', async () => {
  const { threadId, subjectRef } = await conversation('Fictional take conversation')
  const fact = await seedFact(threadId, subjectRef, 'Fictional take milestone.')
  const scope = scopeFor(threadId, 'TEST 1.119 take')
  await runWithDatabaseTenantContext(actor, async () => {
    const before = await buildKnowledgeReadEpoch(db, scope)
    const first = before.admitted.find(row => row.candidate.id === fact.unitId)
    expect(first).toBeTruthy()
    const epoch = await publishKnowledgeReadEpoch(db, scope, undefined, {
      afterStart: async () => addSource(threadId, subjectRef, fact.unitId, 'Fictional first revision.'),
      afterTake: async () => addSource(threadId, subjectRef, fact.unitId, 'Fictional second revision.'),
    })
    expect(epoch).toBeTruthy()
    const ready = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(ready?.epoch).toBe(epoch!)
    const members = await storedMembers(epoch!, ready!.digest)
    expect(members.filter(row => row.unit_id === fact.unitId)).toHaveLength(1)
    const fresh = await buildKnowledgeReadEpoch(db, scope)
    const newest = fresh.admitted.find(row => row.candidate.id === fact.unitId)
    expect(newest).toBeTruthy()
    const stored = members.find(row => row.unit_id === fact.unitId)!
    expect(stored.version_digest).toBe(expectedVersion(fresh.digest, newest!))
    expect(stored.version_digest).not.toBe(expectedVersion(before.digest, first!))
    expect(members.map(row => Number(row.tie))).toEqual(members.map((_, index) => index))
    console.info('knowledge_read_epoch_live_traffic', { case: 'change-after-take', members: members.length })
  })
})

/** S27: the seal (tie, df, slices) runs before the revision row lock. A paused
 * seal proves the order: a tracked writer with a 1 s lock_timeout commits while
 * the seal is still running; before the change it waited on the FOR SHARE lock
 * of finish (mail ingest 2,089 s on Demo, 18.12.2026). */
it('never holds the revision row while it orders the draft', async () => {
  const { threadId, subjectRef } = await conversation('Fictional seal conversation')
  const fact = await seedFact(threadId, subjectRef, 'Fictional seal milestone.')
  const scope = scopeFor(threadId, 'TEST 1.119 seal')
  await sql`CREATE OR REPLACE FUNCTION public.test_seal_pause() RETURNS trigger
    LANGUAGE plpgsql AS $pause$ BEGIN PERFORM pg_sleep(1.2); RETURN NULL; END $pause$`.execute(admin)
  await sql`CREATE TRIGGER test_seal_pause BEFORE UPDATE ON public.knowledge_read_member_v1
    FOR EACH STATEMENT EXECUTE FUNCTION public.test_seal_pause()`.execute(admin)
  try {
    await runWithDatabaseTenantContext(actor, async () => {
      let writer: Promise<void> | undefined
      const epoch = await publishKnowledgeReadEpoch(db, scope, undefined, {
        afterStart: async () => {
          writer = admin.transaction().execute(async trx => {
            await sql`SET LOCAL lock_timeout='1s'`.execute(trx)
            await sql`SELECT pg_sleep(0.3)`.execute(trx)
            // A keyed change stays in changed_ids of the draft; the S25 reader
            // serves it live.
            await addSource(threadId, subjectRef, fact.unitId, 'Fictional seal revision.', trx)
            // A keyless bump holds the revision row; it must not wait for seal.
            await sql`UPDATE public.tenant SET updated_at=clock_timestamp() WHERE id=${tenantId}::uuid`.execute(trx)
          })
        },
      })
      await writer
      expect(epoch).toBeTruthy()
      const ready = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
      expect(ready?.epoch).toBe(epoch!)
      expect(ready!.changed_ids).toContain(fact.unitId)
      const members = await storedMembers(epoch!, ready!.digest)
      const fresh = await buildKnowledgeReadEpoch(db, scope)
      expect(members.map(row => row.unit_id).sort()).toEqual(fresh.admitted.map(row => row.candidate.id).sort())
      const stored = new Map(members.map(row => [row.unit_id, row.version_digest]))
      for (const row of fresh.admitted) {
        if (row.candidate.id === fact.unitId) continue
        expect(stored.get(row.candidate.id)).toBe(expectedVersion(fresh.digest, row))
      }
      const newest = fresh.admitted.find(row => row.candidate.id === fact.unitId)
      expect(newest).toBeTruthy()
      expect(stored.get(fact.unitId)).not.toBe(expectedVersion(fresh.digest, newest!))
      console.info('knowledge_read_epoch_live_traffic', { case: 'seal-outside-lock', members: members.length,
        changed: ready!.changed_ids.length })
    })
  } finally {
    await sql`DROP TRIGGER IF EXISTS test_seal_pause ON public.knowledge_read_member_v1`.execute(admin)
    await sql`DROP FUNCTION IF EXISTS public.test_seal_pause()`.execute(admin)
  }
})

/** S27: one build per tenant. A second refresh sees the advisory lock taken and
 * answers with the readable epoch instead of doubling the DB time (offline:
 * two concurrent builds 182-183 s against 148-155 s, writer p99 780 against
 * 230 ms). */
it('builds only once per tenant while another build holds the lock', async () => {
  const { threadId, subjectRef } = await conversation('Fictional build lock conversation')
  await seedFact(threadId, subjectRef, 'Fictional lock milestone.')
  const scope = scopeFor(threadId, 'TEST 1.119 build lock')
  const lockKey = `knowledge_read_build:${tenantId}`
  await runWithDatabaseTenantContext(actor, async () => {
    const first = await refreshKnowledgeReadKeys(db, scope)
    expect(first).toBeTruthy()
    // Make a fresh key pending, so the next call would publish it.
    await sql`UPDATE public.knowledge_read_epoch_v1 SET changed_ids=ARRAY[${randomUUID()}::uuid]
      WHERE epoch=${first!}::uuid`.execute(admin)
    const before = (await sql<{ n: number }>`SELECT count(*)::int n FROM public.knowledge_read_epoch_v1
      WHERE tenant_id=${tenantId}::uuid`.execute(admin)).rows[0]!.n
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let logged = false
    try {
      await admin.connection().execute(async connection => {
        const locked = await sql<{ locked: boolean }>`
          SELECT pg_try_advisory_lock(hashtextextended(${lockKey},0)) AS locked`.execute(connection)
        expect(locked.rows[0]!.locked).toBe(true)
        try {
          const second = await refreshKnowledgeReadKeys(db, scope)
          expect(second).toBe(first)
        } finally {
          await sql`SELECT pg_advisory_unlock(hashtextextended(${lockKey},0))`.execute(connection)
        }
      })
      logged = warn.mock.calls.some(([message, detail]) => message === 'knowledge_epoch_lost'
        && (detail as { reason?: string } | undefined)?.reason === 'build_running')
    } finally {
      warn.mockRestore()
    }
    expect(logged).toBe(true)
    const after = (await sql<{ n: number }>`SELECT count(*)::int n FROM public.knowledge_read_epoch_v1
      WHERE tenant_id=${tenantId}::uuid`.execute(admin)).rows[0]!.n
    expect(after).toBe(before)
    console.info('knowledge_read_epoch_live_traffic', { case: 'build-lock', epochs: after })
  })
})
