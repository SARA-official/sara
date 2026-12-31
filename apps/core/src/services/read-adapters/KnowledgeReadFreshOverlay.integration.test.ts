import { createHash, randomUUID } from 'node:crypto'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { createIntegrationAccount, createTenantContextTestDb, createTestDb, ensureTenant, scopedFixtureWrite } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { readRankedKnowledgePage } from '../../db/repositories/knowledgeCandidateRead'
import { buildKnowledgeReadEpoch, publishKnowledgeReadDelta, publishKnowledgeReadEpoch, readReadyKnowledgeEpoch,
  refreshKnowledgeReadKeys, type KnowledgeReadScope } from './KnowledgeReadProjection'
import { KnowledgeAtomicReadGateway, type KnowledgeAtomicReadInput } from './KnowledgeAtomicReadGateway'
import { prepareCalendarPage } from './CalendarPreparation'
import { readKnowledgeOrigins } from './knowledgeOrigins'
import { contextReaders, readSubjectContext } from './subjectContext'

const tenantId = '44444444-4444-4444-8444-444444444444'
const userId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const otherUser = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
const admin = createTestDb()
const db = createTenantContextTestDb()
afterAll(async () => { await Promise.all([db.destroy(), admin.destroy()]) })

beforeAll(async () => {
  if (!process.env.GENERAL_ENCRYPTION_KEYRING_FILE && process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE !== 'true') {
    process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE = 'true'
    process.env.ENCRYPTION_KEY ??= 'fresh-overlay-integration-' + randomUUID()
  }
  await ensureTenant(admin, tenantId)
  const email = userId + '@example.test'
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${email},'x','{}','{}',now(),now())
    ON CONFLICT (id) DO NOTHING`.execute(admin)
  await sql`INSERT INTO public.user_profiles(id,user_id,email,full_name,tenant_id,role)
    VALUES(${userId}::uuid,${userId}::uuid,${email},'TEST fresh overlay',${tenantId}::uuid,'admin')
    ON CONFLICT (id) DO NOTHING`.execute(admin)
  await sql`INSERT INTO public.user_roles(user_id,tenant_id,role)
    VALUES(${userId}::uuid,${tenantId}::uuid,'admin') ON CONFLICT DO NOTHING`.execute(admin)
  // The foreign actor is a real auth user without a membership in this tenant.
  const otherEmail = otherUser + '@example.test'
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${otherUser}::uuid,'authenticated','authenticated',${otherEmail},'x','{}','{}',now(),now())
    ON CONFLICT (id) DO NOTHING`.execute(admin)
})

function hash(value: string) {
  return createHash('sha256').update(value)
}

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

function admission(threadId: string, question: string): KnowledgeAtomicReadInput {
  return { tenantId, userId, rankQuestion: false, sourceState: 'active', memoryThreadId: threadId,
    memoryReceiver: 'test', question }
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

async function readyEpoch(scope: KnowledgeReadScope) {
  const epoch = await publishKnowledgeReadEpoch(db, scope)
  expect(epoch).toBeTruthy()
  const ready = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
  expect(ready?.epoch).toBe(epoch!)
  return ready!
}

it('keeps a ready epoch readable after a change and drops the changed unit from the stored order', async () => {
  const { threadId, subjectRef } = await conversation('Fictional fresh overlay order conversation')
  const kept = await seedFact(threadId, subjectRef, 'Fictional anchor stays.')
  const changed = await seedFact(threadId, subjectRef, 'Fictional milestone changes.')
  const scope = scopeFor(threadId, 'Fictional fresh overlay order')
  await runWithDatabaseTenantContext(actor, async () => {
    const ready = await readyEpoch(scope)
    expect(ready.changed_ids).toEqual([])
    await addSource(threadId, subjectRef, changed.unitId, 'Fictional milestone changed after the build.')
    // The chain policy keeps the epoch readable; the tracked set names the key.
    const after = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(after?.epoch).toBe(ready.epoch)
    expect(after!.changed_ids).toContain(changed.unitId)
    const page = await db.transaction().execute(trx => readRankedKnowledgePage(trx, scope,
      { question: 'Fictional fresh overlay order' }, undefined, { size: 50 }))
    const ids = page.rows.map(row => row.id)
    expect(ids).not.toContain(changed.unitId)
    expect(ids).toContain(kept.unitId)
    expect(page.fresh).toContain(changed.unitId)
    console.info('knowledge_read_fresh_overlay', { case: 'order-exclusion', rows: page.rows.length,
      fresh: page.fresh.length })
  })
})

it('publishes pending keys in place into the ready epoch without rebuilding or copying', async () => {
  const { threadId, subjectRef } = await conversation('Fictional delta publish conversation')
  const kept = await seedFact(threadId, subjectRef, 'Fictional anchor stays.')
  const changed = await seedFact(threadId, subjectRef, 'Fictional milestone changes.')
  const scope = scopeFor(threadId, 'Fictional milestone changes')
  await runWithDatabaseTenantContext(actor, async () => {
    const ready = await readyEpoch(scope)
    const placement = async () => (await sql<{ unit_id: string; d: string }>`
      SELECT unit_id::text AS unit_id,d::text AS d FROM public.knowledge_read_member_v1
      WHERE epoch=${ready.epoch}::uuid`.execute(admin)).rows
    const before = await placement()
    const countEpochs = async () => (await sql<{ n: number }>`SELECT count(*)::int AS n
      FROM public.knowledge_read_epoch_v1 WHERE tenant_id=${tenantId}::uuid`.execute(admin)).rows[0]!.n
    const epochCountBefore = await countEpochs()
    const keptBefore = before.find(row => row.unit_id === kept.unitId)!
    const changedBefore = before.find(row => row.unit_id === changed.unitId)!
    await addSource(threadId, subjectRef, changed.unitId, 'Fictional milestone changed after build.')
    const after = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(after?.epoch).toBe(ready.epoch)
    expect(after!.changed_ids).toContain(changed.unitId)
    const epoch = await refreshKnowledgeReadKeys(db, scope)
    expect(epoch).toBe(ready.epoch)
    const updated = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(updated?.epoch).toBe(ready.epoch)
    expect(Number(updated!.content_revision)).toBe(Number(ready.content_revision) + 1)
    expect(updated!.changed_ids).toEqual([])
    const afterPlacement = await placement()
    expect(afterPlacement.find(row => row.unit_id === kept.unitId)?.d).toBe(keptBefore.d)
    expect(Number(afterPlacement.find(row => row.unit_id === changed.unitId)?.d))
      .toBeGreaterThan(Number(changedBefore.d))
    const page = await db.transaction().execute(trx => readRankedKnowledgePage(trx, scope,
      { question: 'Fictional milestone changes' }, undefined, { size: 50 }))
    expect(page.rows.map(row => row.id)).toContain(changed.unitId)
    expect(page.rows.map(row => row.id)).toContain(kept.unitId)
    expect(await countEpochs()).toBe(epochCountBefore)
    console.info('knowledge_read_delta_publish', { case: 'in-place', epoch, members: afterPlacement.length })
  })
})

it('reads every change key live in its newest version, and no trash, NoAI or foreign actor', async () => {
  const { threadId, subjectRef } = await conversation('Fictional fresh overlay admission conversation')
  const fact = await seedFact(threadId, subjectRef, 'Fictional fresh milestone.')
  const scope = scopeFor(threadId, 'TEST 1.119 fresh overlay admission')
  const gateway = new KnowledgeAtomicReadGateway(db)
  await runWithDatabaseTenantContext(actor, async () => {
    await readyEpoch(scope)
    await addSource(threadId, subjectRef, fact.unitId, 'Fictional fresh milestone, newest version.')
    const input = admission(threadId, 'TEST 1.119 fresh milestone')
    const read = () => db.transaction().execute(trx => gateway.projectEpoch(trx, input, [fact.unitId]))
    const fresh = await read()
    expect(fresh.admitted.map(row => row.candidate.id)).toContain(fact.unitId)
    const newest = fresh.admitted.find(row => row.candidate.id === fact.unitId)!
    expect(JSON.stringify(newest.record.value)).toContain('newest version')
    // Trash: the row is no longer admitted, the fresh read names nothing.
    await sql`INSERT INTO public.atomic_unit_trash
        (tenant_id,workspace_key,unit_id,deleted_at,deleted_by,purge_at,operation_id,heads_json,lifecycle_changed)
      VALUES (${tenantId}::uuid,'00000000-0000-0000-0000-000000000000'::uuid,${fact.unitId}::uuid,
        now(),${userId}::uuid,now()+interval '30 days',${randomUUID()}::uuid,
        ${JSON.stringify([{ head_id: fact.headId, head_version: 1 }])}::jsonb,true)`.execute(admin)
    expect((await read()).admitted.map(row => row.candidate.id)).not.toContain(fact.unitId)
    await admin.deleteFrom('atomic_unit_trash').where('tenant_id', '=', tenantId)
      .where('unit_id', '=', fact.unitId).execute()
    // NoAI on the subject reference and off again.
    await admin.updateTable('object_ref').set({ no_ai_usage: true } as never).where('id', '=', subjectRef).execute()
    expect((await read()).admitted.map(row => row.candidate.id)).not.toContain(fact.unitId)
    await admin.updateTable('object_ref').set({ no_ai_usage: false } as never).where('id', '=', subjectRef).execute()
    expect((await read()).admitted.map(row => row.candidate.id)).toContain(fact.unitId)
    console.info('knowledge_read_fresh_overlay', { case: 'admission', unit: fact.unitId })
    // A foreign actor never sees the row of this tenant.
    await expect(runWithDatabaseTenantContext({ ...actor, userId: otherUser }, () =>
      db.transaction().execute(trx => gateway.projectEpoch(trx, { ...input, userId: otherUser }, [fact.unitId]))))
      .rejects.toThrow()
  })
})

it('shows no NoAI knowledge beside a calendar event', async () => {
  const { threadId, subjectRef } = await conversation('Fictional calendar preparation conversation')
  const value = 'Open points for the Alphaville kickoff: the price is missing.'
  const fact = await seedFact(threadId, subjectRef, value)
  const eventId = randomUUID()
  await scopedFixtureWrite(admin, tenantId, async trx => {
    const account = await createIntegrationAccount(trx, { tenantId, userId, provider: 'google' as never })
    await sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,title,start_time,end_time,created_at)
      VALUES (${eventId}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${eventId},'Alphaville kickoff',now()+interval '1 day',now()+interval '1 day 1 hour','2023-06-01T08:00:00Z')`.execute(trx)
    await sql`INSERT INTO calendar_attendee(calendar_event_id,email,name) VALUES (${eventId}::uuid,'ada@example.com','Ada Muster')`.execute(trx)
  })
  const ref = 'calendar_event:' + eventId
  const page = { records: [{ ref, title: 'Alphaville kickoff', starts_at: new Date(Date.now() + 86_400_000).toISOString() }], meta: { source_refs: [ref], coverage: {} } }
  const gateway = new KnowledgeAtomicReadGateway(db)
  await runWithDatabaseTenantContext(actor, async () => {
    // The search itself needs a model. Its admission of every record is the real one.
    const admitted = async () => {
      const { admitted: rows } = await db.transaction().execute(trx => gateway.projectEpoch(trx, admission(threadId, 'Alphaville kickoff'), [fact.unitId]))
      return { records: rows.map(row => ({ ref: 'atomic_unit:' + row.candidate.id, title: 'Knowledge entry', value: JSON.stringify(row.record.value), observed_at: '2024-01-01T00:00:00Z' })),
        meta: { source_refs: [], coverage: { has_more: false } } }
    }
    const prepare = () => prepareCalendarPage(db as never, page as never, { tenantId, userId, domain: 'calendar', readMode: 'next', answerContract: 'list', count: 5,
      filters: { intent: 'preparation' }, contextAccess: { knowledge: true } } as never, async child => {
      expect(child).toMatchObject({ domain: 'knowledge', tenantId, userId })
      return await admitted() as never
    })
    expect(JSON.stringify(await prepare())).toContain('the price is missing')
    await admin.updateTable('object_ref').set({ no_ai_usage: true } as never).where('id', '=', subjectRef).execute()
    const hidden = await prepare()
    expect(JSON.stringify(hidden)).not.toContain('the price is missing')
    expect(hidden.meta.source_refs).toEqual([ref])
    await admin.updateTable('object_ref').set({ no_ai_usage: false } as never).where('id', '=', subjectRef).execute()
    expect(JSON.stringify(await prepare())).toContain('the price is missing')
  })
})

it('leaves test material out beside a calendar event and calls an earlier SARA answer what it is', async () => {
  const said = await conversation('Fictional kickoff conversation'), tested = await conversation('TEST Fictional kickoff conversation')
  const own = await seedFact(said.threadId, said.subjectRef, 'Alphaville kickoff: the owner said the price is missing.')
  const note = await seedFact(said.threadId, said.subjectRef, 'Alphaville kickoff: SARA found no agenda.')
  await admin.updateTable('atomic_unit').set({ label_key: 'sara.chat_note', label_schema_version: 1 } as never).where('id', '=', note.unitId).execute()
  const test = await seedFact(tested.threadId, tested.subjectRef, 'Alphaville kickoff: made up by a test.')
  await runWithDatabaseTenantContext(actor, async () => {
    const origins = await db.transaction().execute(trx => readKnowledgeOrigins(trx as never, { tenantId, userId }, [own.unitId, note.unitId, test.unitId]))
    expect(Object.fromEntries(origins)).toEqual({ [own.unitId]: { test: false, saraNote: false }, [note.unitId]: { test: false, saraNote: true }, [test.unitId]: { test: true, saraNote: false } })
    const entry = (unitId: string, value: string) => ({ ref: 'atomic_unit:' + unitId, title: 'Knowledge entry · x', value, observed_at: '2024-01-01T00:00:00Z' })
    const records = [entry(own.unitId, 'Alphaville kickoff: price'), entry(note.unitId, 'Alphaville kickoff: agenda'), entry(test.unitId, 'Alphaville kickoff: made up')]
    const subject = { id: randomUUID(), title: 'Alphaville kickoff', names: [], people: [], since: '2023-01-01T00:00:00.000Z' }
    const found = async (rows: object[]) => {
      const readers = contextReaders({ tenantId, userId, contextAccess: { knowledge: true } }, async () => ({ records: rows, meta: { source_refs: [], coverage: { has_more: false } } }) as never)
      return { context: (await readSubjectContext(db as never, [subject], ['x'], readers)).get(subject.id)!, failed: readers.failed }
    }
    const { context, failed } = await found(records)
    expect(context.items.map(item => [item.record.ref, item.record.kind])).toEqual([['atomic_unit:' + own.unitId, undefined], ['atomic_unit:' + note.unitId, 'chat_note']])
    expect([context.more.knowledge, context.more.test_knowledge, context.older!.knowledge, failed]).toEqual([0, 1, 0, []])
    // An entry whose origin cannot be read is not shown.
    expect((await found([entry(randomUUID(), 'Alphaville kickoff: unknown')])).context.items).toEqual([])
  })
})

it('names the units of a changed object_ref as keys, including linked units', async () => {
  const { threadId, subjectRef } = await conversation('Fictional fresh overlay reference conversation')
  const fact = await seedFact(threadId, subjectRef, 'Fictional reference milestone.')
  const scope = scopeFor(threadId, 'TEST 1.119 fresh overlay reference')
  await runWithDatabaseTenantContext(actor, async () => {
    const ready = await readyEpoch(scope)
    await admin.updateTable('object_ref').set({ no_ai_usage: true } as never).where('id', '=', subjectRef).execute()
    const after = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(after?.epoch).toBe(ready.epoch)
    expect(after!.changed_ids).toContain(fact.unitId)
    expect(after!.changed_ids.length).toBeGreaterThan(0)
    console.info('knowledge_read_fresh_overlay', { case: 'object-ref-keys', keys: after!.changed_ids.length })
  })
})

/** Publish the stored order of one ready epoch from inside the calling transaction. */
async function orderHeader(trx: Transaction<Database>, epoch: string) {
  const { rows } = await sql<{ scope: string; members: string }>`
    SELECT encode(scope_digest,'hex') AS scope,
      (SELECT count(*) FROM public.knowledge_read_member_v1 m WHERE m.epoch=${epoch}::uuid)::text AS members
    FROM public.knowledge_read_epoch_v1 WHERE epoch=${epoch}::uuid`.execute(trx)
  return { scope: rows[0]!.scope, members: Number(rows[0]!.members) }
}

async function publishOrder(trx: Transaction<Database>, epoch: string, key: string, scopeDigest: string) {
  await sql`SELECT set_config('app.knowledge_scope_hash',${scopeDigest},true),
    set_config('app.knowledge_request_hash',${key},true)`.execute(trx)
  const { rows } = await sql<{ ok: boolean }>`
    SELECT public.publish_knowledge_read_order(${epoch}::uuid,decode(${key},'hex'),'search',
      (SELECT array_agg(m.d ORDER BY m.d) FROM public.knowledge_read_member_v1 m WHERE m.epoch=${epoch}::uuid),
      (SELECT count(*) FROM public.knowledge_read_member_v1 m WHERE m.epoch=${epoch}::uuid),0::bigint,0::bigint,
      (SELECT count(*) FROM public.knowledge_read_member_v1 m WHERE m.epoch=${epoch}::uuid),0::bigint) AS ok`.execute(trx)
  return rows[0]!.ok
}

it('serves a search read as a page instead of throwing the reuse import error', async () => {
  const { threadId, subjectRef } = await conversation('Fictional search page conversation')
  await seedFact(threadId, subjectRef, 'Fictional search page milestone.')
  const gateway = new KnowledgeAtomicReadGateway(db)
  await runWithDatabaseTenantContext(actor, async () => {
    const result = await gateway.read({ tenantId, userId, question: 'Fictional search page milestone',
      rankQuestion: true, sourceState: 'auto', knowledgePage: { offset: 0, size: 50 } })
    expect(result).not.toBeNull()
    expect(Array.isArray(result!.records)).toBe(true)
    console.info('knowledge_read_order_without_lock', { case: 'search-page', records: result!.records.length })
  })
})

it('publishes the order after a tracked write committed behind a repeatable-read snapshot', async () => {
  const { threadId, subjectRef } = await conversation('Fictional order without lock conversation')
  const fact = await seedFact(threadId, subjectRef, 'Fictional order without lock milestone.')
  const scope = scopeFor(threadId, 'TEST 1.119 order without lock')
  await runWithDatabaseTenantContext(actor, async () => {
    const ready = await readyEpoch(scope)
    const key = hash(randomUUID()).digest('hex')
    const published = await db.transaction().setIsolationLevel('repeatable read').execute(async trx => {
      const header = await orderHeader(trx, ready.epoch)
      // The tracked write commits behind this snapshot: the revision row moves on,
      // the snapshot still sees epoch and revision written together by the trigger.
      await addSource(threadId, subjectRef, fact.unitId, 'Fictional order without lock, written after the snapshot.')
      return { ok: await publishOrder(trx, ready.epoch, key, header.scope), members: header.members }
    })
    expect(published.ok).toBe(true)
    const stored = await sql<{ n: string }>`SELECT count(*)::text AS n FROM public.knowledge_read_order_v1
      WHERE epoch=${ready.epoch}::uuid AND request_digest=decode(${key},'hex') AND branch='search'`.execute(admin)
    expect(Number(stored.rows[0]!.n)).toBe(published.members)
    console.info('knowledge_read_order_without_lock', { case: 'snapshot-publish', members: published.members })
  })
})

it('refuses the same publication for a foreign actor, a viewer and a foreign tenant', async () => {
  const { threadId, subjectRef } = await conversation('Fictional order refusal conversation')
  await seedFact(threadId, subjectRef, 'Fictional refusal milestone.')
  const scope = scopeFor(threadId, 'TEST 1.119 order refusal')
  await runWithDatabaseTenantContext(actor, async () => {
    const ready = await readyEpoch(scope)
    const attempt = (context: typeof actor) => runWithDatabaseTenantContext(context, () =>
      db.transaction().execute(async trx => publishOrder(trx, ready.epoch,
        hash(randomUUID()).digest('hex'), (await orderHeader(trx, ready.epoch)).scope)))
    expect(await attempt({ ...actor, userId: otherUser })).toBe(false)
    expect(await attempt({ ...actor, tenantRole: 'viewer' })).toBe(false)
    expect(await attempt({ tenantId: '55555555-5555-4555-8555-555555555555', userId, tenantRole: 'admin' }))
      .toBe(false)
    console.info('knowledge_read_order_without_lock', { case: 'refusal', epoch: ready.epoch })
  })
})

it('runs a delta without holding the delivery revision lock and keeps changed keys when the revision moves', async () => {
  const { threadId, subjectRef } = await conversation('Fictional delta lock fence conversation')
  const kept = await seedFact(threadId, subjectRef, 'Fictional lock fence anchor stays.')
  const changed = await seedFact(threadId, subjectRef, 'Fictional lock fence changes.')
  const scope = scopeFor(threadId, 'Fictional lock fence changes')
  await runWithDatabaseTenantContext(actor, async () => {
    const ready = await readyEpoch(scope)
    const epochCountBefore = (await sql<{ n: string }>`SELECT count(*)::text AS n
      FROM public.knowledge_read_epoch_v1 WHERE tenant_id=${tenantId}::uuid`.execute(admin)).rows[0]!.n
    await addSource(threadId, subjectRef, changed.unitId, 'Fictional lock fence changed before delta.')
    const before = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(before?.epoch).toBe(ready.epoch)
    expect(before!.changed_ids).toContain(changed.unitId)
    let deltaOpen!: () => void
    let releaseDelta!: () => void
    const opened = new Promise<void>(resolve => { deltaOpen = resolve })
    const release = new Promise<void>(resolve => { releaseDelta = resolve })
    const deltaPromise = publishKnowledgeReadDelta(db, scope, undefined, {
      afterStart: async () => { deltaOpen(); await release },
    })
    await opened
    // The delta transaction is still open and has already run start (its old
    // FOR SHARE lock would block this tracked writer until commit).
    const concurrentThread = randomUUID()
    const insertStarted = Date.now()
    await admin.insertInto('chat_threads').values({ id: concurrentThread, tenant_id: tenantId,
      owner_user_id: userId, visibility: 'private', title: 'Fictional concurrent thread' } as never).execute()
    const insertWaitMs = Date.now() - insertStarted
    expect(insertWaitMs).toBeLessThan(2000)
    // A concurrent tracked write on the pending key moves the revision while
    // the delta transaction is still open.
    await addSource(threadId, subjectRef, changed.unitId, 'Fictional lock fence changed during delta.')
    releaseDelta()
    const result = await deltaPromise
    expect(result).toEqual({ epoch: ready.epoch, outcome: 'retryable' })
    const stale = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(stale?.epoch).toBe(ready.epoch)
    // Never clear keys on a moved revision: readers stay on the live overlay.
    expect(stale!.changed_ids).toContain(changed.unitId)
    expect(Number(stale!.content_revision)).toBe(Number(ready.content_revision) + 1)
    const members = async () => (await sql<{ total: string; distinct_units: string; changed: string }>`
      SELECT count(*)::text AS total,count(DISTINCT unit_id)::text AS distinct_units,
        count(*) FILTER(WHERE unit_id=${changed.unitId}::uuid)::text AS changed
      FROM public.knowledge_read_member_v1 WHERE epoch=${ready.epoch}::uuid`.execute(admin)).rows[0]!
    const afterStaleMembers = await members()
    expect(afterStaleMembers.total).toBe(afterStaleMembers.distinct_units)
    expect(Number(afterStaleMembers.changed)).toBe(1)
    const stalePage = await db.transaction().execute(trx => readRankedKnowledgePage(trx, scope,
      { question: 'Fictional lock fence changes' }, undefined, { size: 50 }))
    expect(new Set(stalePage.rows.map(row => row.id)).size).toBe(stalePage.rows.length)
    expect(stalePage.rows.map(row => row.id)).not.toContain(changed.unitId)
    expect(stalePage.fresh).toContain(changed.unitId)
    // Explicit caller handling: one later quiet refresh publishes the retained
    // keys and clears them; it does not loop inside the stale call.
    const epoch = await refreshKnowledgeReadKeys(db, scope)
    expect(epoch).toBe(ready.epoch)
    const cleared = await db.transaction().execute(trx => readReadyKnowledgeEpoch(trx, scope))
    expect(cleared!.changed_ids).toEqual([])
    expect(Number(cleared!.content_revision)).toBe(Number(stale!.content_revision) + 1)
    const afterClearMembers = await members()
    expect(afterClearMembers.total).toBe(afterClearMembers.distinct_units)
    expect(Number(afterClearMembers.changed)).toBe(1)
    const page = await db.transaction().execute(trx => readRankedKnowledgePage(trx, scope,
      { question: 'Fictional lock fence changes' }, undefined, { size: 50 }))
    const ids = page.rows.map(row => row.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain(changed.unitId)
    expect(ids).toContain(kept.unitId)
    expect((await sql<{ n: string }>`SELECT count(*)::text AS n
      FROM public.knowledge_read_epoch_v1 WHERE tenant_id=${tenantId}::uuid`.execute(admin)).rows[0]!.n).toBe(epochCountBefore)
    console.info('knowledge_read_delta_lock', { case: 'chat-threads-insert-and-moved-revision',
      insert_wait_ms: insertWaitMs, outcome: result?.outcome, retained_keys: stale!.changed_ids.length,
      cleared_keys: cleared!.changed_ids.length, content_revision: cleared!.content_revision })
  })
})
