import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { readRankedKnowledgePage } from '../../db/repositories/knowledgeCandidateRead'
import {
  buildKnowledgeReadEpoch, publishKnowledgeReadEpoch, type KnowledgeReadScope,
} from './KnowledgeReadProjection'
import { KnowledgeAtomicReadGateway, type KnowledgeAtomicReadInput } from './KnowledgeAtomicReadGateway'
import { getAtomicContextProfileContract } from '../atomic-units/AtomicContextProfileContract'

const tenantId = '55555555-5555-4555-8555-555555555551'
const userId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
const ownerTenant = '00000000-0000-4000-8000-000000000001'
const ownerWorkspace = '00000000-0000-0000-0000-000000000000'
const hiddenMarkerIdsSha256 = '42c458a10a9f567c12c7762b6639434c7ecbff65e68ae63f5ecae2d5cb8b2f30'
const admin = createTestDb()
const db = createTenantContextTestDb()

function hash(value: string) {
  return createHash('sha256').update(value)
}

beforeAll(async () => {
  if (!process.env.GENERAL_ENCRYPTION_KEYRING_FILE && process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE !== 'true') {
    process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE = 'true'
    process.env.ENCRYPTION_KEY ??= 'sara-visibility-integration-' + randomUUID()
  }
  await ensureTenant(admin, tenantId)
  const email = userId + '@example.test'
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${email},'x','{}','{}',now(),now())
    ON CONFLICT (id) DO NOTHING`.execute(admin)
  await sql`INSERT INTO public.user_profiles(id,user_id,email,full_name,tenant_id,role)
    VALUES(${userId}::uuid,${userId}::uuid,${email},'TEST S83 visibility',${tenantId}::uuid,'admin')
    ON CONFLICT (id) DO NOTHING`.execute(admin)
  await sql`INSERT INTO public.user_roles(user_id,tenant_id,role)
    VALUES(${userId}::uuid,${tenantId}::uuid,'admin') ON CONFLICT DO NOTHING`.execute(admin)
  // The exact-subject read goes through the governed Atomic Context capability
  // fence. Activate only this isolated fixture tenant/profile decision.
  const profile = getAtomicContextProfileContract('current')
  const rolloutEvidence = {
    schema: 'sara.toolbroker.rollout-decision-evidence.v1',
    transition: {
      operator_activation_opt_in: true,
      operator_activation_allowed: true,
      operator_activation_scorecard_required: false,
      target_scorecard_required: false,
      legal_transition: true,
      operator_activation_target_stage: 'default',
    },
  }
  await sql`INSERT INTO public.tool_broker_capability_rollout_decision
    (tenant_id, capability_id, capability_version, idempotency_key, to_stage, decision, reason,
     evidence_json, decision_hash)
    VALUES (${tenantId}::uuid, ${profile.rolloutCapabilityId}, ${profile.rolloutCapabilityVersion},
      ${randomUUID()}, 'default', 'applied', 'S83 isolated visibility fixture',
      ${JSON.stringify(rolloutEvidence)}::jsonb, ${'c'.repeat(64)})`.execute(admin)
})
afterAll(async () => { await Promise.all([db.destroy(), admin.destroy()]) })

async function conversation(title: string) {
  const threadId = randomUUID()
  const subjectRef = randomUUID()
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

async function seedFact(threadId: string, subjectRef: string, value: string,
  labelKey = 'chat.source_fact', labelSchemaVersion = 2) {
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
    unit_type: 'fact', label_key: labelKey, label_schema_version: labelSchemaVersion, value_type: 'structured',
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
    label_key: labelKey, label_semantic_major_version: labelSchemaVersion, cardinality_key: unitId,
    head_key_hash: headHash, current_unit_id: unitId, current_assessment_id: assessmentId,
    exposure_state: 'active', head_version: 1, winning_operation_id: operationId } as never).execute()
  return { messageId, sourceRef, unitId, headId }
}

async function hide(unitId: string) {
  await sql`INSERT INTO public.atomic_unit_sara_hidden_v1 (tenant_id, workspace_key, unit_id, reason)
    VALUES (${tenantId}::uuid, ${ownerWorkspace}::uuid, ${unitId}::uuid, 'S83 isolated test marker')
    ON CONFLICT DO NOTHING`.execute(admin)
}

it('installs the exact 6.846-unit marker with tenant-scoped RLS and no marker on complete entries', async () => {
  const metadata = (await sql<{ owner: string; rls: boolean; force: boolean; n: number;
    sha: string }>`SELECT pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls,
      c.relforcerowsecurity AS force, (SELECT count(*)::int FROM public.atomic_unit_sara_hidden_v1) AS n,
      (SELECT encode(sha256(convert_to(string_agg(unit_id::text, E'\\n' ORDER BY unit_id), 'UTF8')), 'hex')
        FROM public.atomic_unit_sara_hidden_v1) AS sha
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname='atomic_unit_sara_hidden_v1'`.execute(admin)).rows[0]!
  expect(metadata).toMatchObject({ owner: 'sara_migration_admin', rls: true, force: true, n: 6846 })
  expect(metadata.sha).toBe(hiddenMarkerIdsSha256)
  const tenants = (await sql<{ tenant: string; workspace: string }>`
    SELECT DISTINCT tenant_id::text AS tenant, workspace_key::text AS workspace
    FROM public.atomic_unit_sara_hidden_v1`.execute(admin)).rows
  expect(tenants).toEqual([{ tenant: ownerTenant, workspace: ownerWorkspace }])
  const policies = (await sql<{ polname: string; qual: string }>`
    SELECT polname, coalesce(pg_get_expr(polqual,polrelid),'') AS qual
    FROM pg_policy WHERE polrelid='public.atomic_unit_sara_hidden_v1'::regclass ORDER BY polname`.execute(admin)).rows
  expect(policies.map(row => row.polname)).toEqual(['reader', 'writer'])
  expect(policies.find(row => row.polname === 'reader')!.qual).toContain('app_current_tenant_id')
  // The new table's own tenant-scoped policy is additive; existing RLS functions are untouched.
  const existing = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_proc
    WHERE pronamespace='public'::regnamespace AND proname='atomic_unit_visible_v1'`.execute(admin)).rows[0]!
  expect(existing.n).toBe(1)
})

it('bumps the affected delivery revision once and invalidates existing epochs on apply', async () => {
  const client = new pg.Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
  await client.connect()
  try {
    await client.query('BEGIN')
    await client.query('DROP TABLE public.atomic_unit_sara_hidden_v1')
    await client.query(`INSERT INTO public.knowledge_delivery_revision
      (tenant_id, workspace_key, source_revision, policy_revision, index_revision, format_version, next_validity_change_at)
      VALUES ($1,$2,100,10,100,1,now()+interval '1 day')
      ON CONFLICT (tenant_id,workspace_key) DO UPDATE SET
        source_revision=100, policy_revision=10, index_revision=100, format_version=1,
        next_validity_change_at=now()+interval '1 day'`, [ownerTenant, ownerWorkspace])
    const before = (await client.query(`SELECT source_revision::bigint AS source, index_revision::bigint AS index,
      policy_revision::bigint AS policy FROM public.knowledge_delivery_revision
      WHERE tenant_id=$1 AND workspace_key=$2`, [ownerTenant, ownerWorkspace])).rows[0]
    const migration = readFileSync(resolve(__dirname,
      '../../../../../database/migrations/V20261219234500__s83_sara_hidden_units_v1.sql'), 'utf8')
    await client.query(migration)
    const after = (await client.query(`SELECT source_revision::bigint AS source, index_revision::bigint AS index,
      policy_revision::bigint AS policy FROM public.knowledge_delivery_revision
      WHERE tenant_id=$1 AND workspace_key=$2`, [ownerTenant, ownerWorkspace])).rows[0]
    expect(Number(after.source)).toBe(Number(before.source) + 1)
    expect(Number(after.index)).toBe(Number(before.index) + 1)
    expect(Number(after.policy)).toBe(Number(before.policy) + 1)
    const rows = (await client.query('SELECT count(*)::int AS n FROM public.atomic_unit_sara_hidden_v1')).rows[0]
    expect(rows.n).toBe(6846)
  } finally {
    await client.query('ROLLBACK')
    await client.end()
  }
})

it('excludes marked units from chat/search epochs, fresh overlay, ranked pages and direct object/exact reads while keeping unmarked units', async () => {
  const { threadId, subjectRef } = await conversation('S83 isolated visibility conversation')
  const hidden = await seedFact(threadId, subjectRef, 'S83 hidden legacy disturbance')
  const visible = await seedFact(threadId, subjectRef, 'S83 visible complete disturbance')
  await hide(hidden.unitId)
  const ownTenantVisible = await admin.transaction().execute(async trx => {
    await sql`SET LOCAL ROLE sara_app`.execute(trx)
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true),
      set_config('app.user_id', ${userId}, true), set_config('app.tenant_role', 'admin', true),
      set_config('app.is_platform_admin', 'false', true)`.execute(trx)
    return (await sql<{ n: number }>`SELECT count(*)::int AS n FROM public.atomic_unit_sara_hidden_v1`.execute(trx)).rows[0]!.n
  })
  expect(ownTenantVisible).toBe(1)
  const scope = scopeFor(threadId, 'S83 visibility probe')
  const gateway = new KnowledgeAtomicReadGateway(db)
  await runWithDatabaseTenantContext(actor, async () => {
    const chatProjection = await buildKnowledgeReadEpoch(db, scope)
    const chatIds = chatProjection.admitted.map(row => row.candidate.id)
    expect(chatIds).toContain(visible.unitId)
    expect(chatIds).not.toContain(hidden.unitId)

    const searchScope: KnowledgeReadScope = { tenantId, userId, mode: 'search', sourceState: 'active',
      model: { provider: 'test', model: 'test', dimensions: 3 } }
    const searchProjection = await buildKnowledgeReadEpoch(db, searchScope)
    const searchIds = searchProjection.admitted.map(row => row.candidate.id)
    expect(searchIds).toContain(visible.unitId)
    expect(searchIds).not.toContain(hidden.unitId)

    const epoch = await publishKnowledgeReadEpoch(db, chatProjection)
    expect(epoch).toBeTruthy()
    const page = await db.transaction().execute(trx => readRankedKnowledgePage(trx, scope,
      { question: 'S83 visibility probe' }, undefined, { size: 50 }))
    expect(page.rows.map(row => row.id)).toContain(visible.unitId)
    expect(page.rows.map(row => row.id)).not.toContain(hidden.unitId)

    // Fresh overlay / explicit delta rebuild path: only the visible unit is admitted.
    const fresh = await db.transaction().execute(trx => gateway.projectEpoch(trx,
      admission(threadId, 'S83 visibility probe'), [hidden.unitId, visible.unitId]))
    const freshIds = fresh.admitted.map(row => row.candidate.id)
    expect(freshIds).toContain(visible.unitId)
    expect(freshIds).not.toContain(hidden.unitId)

    // Direct object path through the candidate reader.
    const objectRead = await gateway.read({ tenantId, userId, objectType: 'chat_thread',
      objectId: threadId, sourceState: 'active' })
    const objectIds = objectRead?.records.map(record => String(record.ref)) ?? []
    expect(objectIds).toContain(`atomic_unit:${visible.unitId}`)
    expect(objectIds).not.toContain(`atomic_unit:${hidden.unitId}`)

    // Direct exact-subject path (head/context reader).
    const exact = await gateway.readExactSubject({ tenantId, userId,
      subject: { type: 'chat_thread', id: threadId }, label: 'chat.source_fact', sourceState: 'active' })
    const exactIds = exact?.records.map(record => String(record.ref)) ?? []
    expect(exactIds).toContain(`atomic_unit:${visible.unitId}`)
    expect(exactIds).not.toContain(`atomic_unit:${hidden.unitId}`)
  })
})
