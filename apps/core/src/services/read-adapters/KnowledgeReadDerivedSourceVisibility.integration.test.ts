import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { KnowledgeAtomicReadGateway } from './KnowledgeAtomicReadGateway'
import { buildKnowledgeReadEpoch, publishKnowledgeReadEpoch, type KnowledgeReadScope } from './KnowledgeReadProjection'
import { getAtomicContextProfileContract } from '../atomic-units/AtomicContextProfileContract'
import { ChatNoteService } from '../atomic-units/ChatNoteService'

const tenantId = '66666666-6666-4666-8666-666666666666'
const userId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
const admin = createTestDb()
const db = createTenantContextTestDb()

function hash(value: string) { return createHash('sha256').update(value) }

beforeAll(async () => {
  if (!process.env.GENERAL_ENCRYPTION_KEYRING_FILE && process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE !== 'true') {
    process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE = 'true'
    process.env.ENCRYPTION_KEY ??= 'sara-derived-source-integration-' + randomUUID()
  }
  await ensureTenant(admin, tenantId)
  const email = userId + '@example.test'
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${email},'x','{}','{}',now(),now())
    ON CONFLICT (id) DO NOTHING`.execute(admin)
  await sql`INSERT INTO public.user_profiles(id,user_id,email,full_name,tenant_id,role)
    VALUES(${userId}::uuid,${userId}::uuid,${email},'TEST derived source visibility',${tenantId}::uuid,'admin')
    ON CONFLICT (id) DO NOTHING`.execute(admin)
  await sql`INSERT INTO public.user_roles(user_id,tenant_id,role)
    VALUES(${userId}::uuid,${tenantId}::uuid,'admin') ON CONFLICT DO NOTHING`.execute(admin)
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
      ${randomUUID()}, 'default', 'applied', 'derived source visibility fixture',
      ${JSON.stringify(rolloutEvidence)}::jsonb, ${'e'.repeat(64)})`.execute(admin)
})

afterAll(async () => {
  await sql`DELETE FROM public.atomic_unit_sara_hidden_v1 WHERE tenant_id = ${tenantId}::uuid`.execute(admin)
  await Promise.all([db.destroy(), admin.destroy()])
})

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

async function ref(objectType: 'chat_message' | 'chat_turn' | 'chat_run', objectId: string, seed: string) {
  const id = randomUUID()
  const sourceHash = hash(seed).digest()
  await admin.insertInto('object_ref').values({ id, tenant_id: tenantId, object_type: objectType,
    object_id: objectId, source_kind: 'user_created', source_hash: sourceHash.toString('hex'),
    no_ai_usage: false } as never).execute()
  return { id, sourceHash, sourceVersion: '1' }
}

async function message(threadId: string, role: 'user' | 'assistant', content: string, createdAt: Date) {
  const id = randomUUID()
  await admin.insertInto('chat_messages').values({ id, thread_id: threadId, role, content,
    ai_context_enabled: true, created_at: createdAt } as never).execute()
  return ref('chat_message', id, content)
}

async function seedUnit(input: {
  subjectRef: string
  labelKey: string
  labelSchemaVersion: number
  unitType: string
  value: string
  observedAt: Date
  derivation: readonly { id: string; sourceHash: Buffer; sourceVersion: string; role: string }[]
  evidence?: readonly { id: string; sourceHash: Buffer; sourceVersion: string; role: string; trustTier?: string }[]
}) {
  const unitId = randomUUID()
  await admin.insertInto('atomic_unit').values({ id: unitId, tenant_id: tenantId,
    subject_object_ref_id: input.subjectRef, primary_scope_object_ref_id: input.subjectRef,
    unit_type: input.unitType, label_key: input.labelKey, label_schema_version: input.labelSchemaVersion,
    value_type: 'string', value_json: { type: 'string', value: input.value },
    qualifiers_json: {}, qualifier_schema_version: 1, observed_at: input.observedAt,
    semantic_fingerprint: hash(unitId).digest(), canonical_meaning_hash: hash(unitId).digest(),
    fingerprint_contract_version: 1, creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(),
    creation_operation_id: randomUUID(), sensitivity: 'internal', retention_class: 'tenant_memory' } as never).execute()
  const assessmentId = randomUUID(), headId = randomUUID(), operationId = randomUUID()
  const headHash = hash(unitId).digest()
  await admin.insertInto('atomic_unit_assessment').values({ id: assessmentId, tenant_id: tenantId,
    unit_id: unitId, support_state: 'supported', confirmation_state: 'user_confirmed',
    resolved_authority_class: input.labelKey === 'sara.chat_note' ? 'model_inferred' : 'source_explicit',
    confidence_kind: input.labelKey === 'sara.chat_note' ? 'model_self_assessment' : 'deterministic',
    source_set_hash: headHash, evidence_set_hash: headHash, authority_policy_version: 'isolated-v1',
    label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1',
    assessment_operation_id: randomUUID() } as never).execute()
  for (const source of input.derivation) {
    await admin.insertInto('atomic_unit_derivation_source').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, source_object_ref_id: source.id, source_version: source.sourceVersion,
      source_hash: source.sourceHash, consumption_role: source.role, observed_at: input.observedAt,
      sensitivity: 'internal', origin_operation_id: randomUUID(), canonical_address_hash: headHash } as never).execute()
  }
  for (const source of input.evidence ?? []) {
    await admin.insertInto('atomic_unit_evidence').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, evidence_object_ref_id: source.id, source_version: source.sourceVersion,
      source_hash: source.sourceHash, locator_type: 'whole_object', locator_json: {},
      evidence_role: source.role, visibility_scope: 'scope', sensitivity: 'internal',
      trust_tier: source.trustTier ?? 'source_explicit', observed_at: input.observedAt,
      policy_snapshot_json: {}, canonical_address_hash: headHash,
      origin_operation_id: randomUUID() } as never).execute()
  }
  await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, unit_sequence: 1, previous_state: null, next_state: 'inactive', transition_type: 'materialized',
    reason_code: 'isolated_source_fixture', actor_type: 'system', transition_operation_id: randomUUID(),
    effective_at: input.observedAt } as never).execute()
  await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, unit_sequence: 2, previous_state: 'inactive', next_state: 'active', transition_type: 'activate',
    reason_code: 'isolated_source_fixture', actor_type: 'system', affected_head_key: headHash,
    new_head_unit_id: unitId, new_head_assessment_id: assessmentId, new_head_exposure_state: 'active',
    expected_head_version: 0, resulting_head_version: 1, transition_operation_id: operationId,
    effective_at: input.observedAt } as never).execute()
  await admin.insertInto('atomic_unit_head').values({ id: headId, tenant_id: tenantId,
    subject_object_ref_id: input.subjectRef, primary_scope_object_ref_id: input.subjectRef,
    label_key: input.labelKey, label_semantic_major_version: input.labelSchemaVersion,
    cardinality_key: unitId, head_key_hash: headHash, current_unit_id: unitId,
    current_assessment_id: assessmentId, exposure_state: 'active', head_version: 1,
    winning_operation_id: operationId } as never).execute()
  return { unitId, headId }
}

async function seedConversationWithNote(input: {
  title: string
  messageValue: string
  noteValue: string
  includeDerivedSource: boolean
}) {
  const { threadId, subjectRef } = await conversation(input.title)
  const base = new Date(Date.now() - 60_000)
  const userMessage = await message(threadId, 'user', input.messageValue, new Date(base.getTime()))
  const replyMessage = await message(threadId, 'assistant', input.noteValue, new Date(base.getTime() + 1_000))
  const turn = await ref('chat_turn', randomUUID(), 'turn-' + threadId)
  const run = await ref('chat_run', randomUUID(), 'run-' + threadId)
  const sourceFact = await seedUnit({ subjectRef, labelKey: 'chat.source_fact', labelSchemaVersion: 3,
    unitType: 'fact', value: input.messageValue, observedAt: new Date(base.getTime() + 2_000),
    derivation: [], evidence: [{ id: userMessage.id, sourceHash: userMessage.sourceHash,
      sourceVersion: userMessage.sourceVersion, role: 'supporting' }] })
  const note = await seedUnit({ subjectRef, labelKey: 'sara.chat_note', labelSchemaVersion: 1,
    unitType: 'observation', value: input.noteValue, observedAt: new Date(base.getTime() + 2_000),
    derivation: [
      { id: turn.id, sourceHash: turn.sourceHash, sourceVersion: turn.sourceVersion, role: 'derivation' },
      { id: replyMessage.id, sourceHash: replyMessage.sourceHash, sourceVersion: replyMessage.sourceVersion, role: 'derivation' },
      { id: run.id, sourceHash: run.sourceHash, sourceVersion: run.sourceVersion, role: 'derivation' },
    ],
    evidence: [{ id: replyMessage.id, sourceHash: replyMessage.sourceHash,
      sourceVersion: replyMessage.sourceVersion, role: 'contextual' }] })
  return { threadId, subjectRef, userMessage, replyMessage, sourceFact, note, includeDerivedSource: input.includeDerivedSource }
}

function scopeFor(threadId: string, question: string): KnowledgeReadScope {
  return { tenantId, userId, mode: 'chat', receiver: 'test', threadId, question, sourceState: 'active',
    model: { provider: 'test', model: 'test', dimensions: 3 } }
}

async function readSurfaces(threadId: string) {
  return runWithDatabaseTenantContext(actor, async () => {
    const gateway = new KnowledgeAtomicReadGateway(db)
    const notebook = await new ChatNoteService(db).readCurrent({ tenantId, userId, threadId })
    const exact = await gateway.readExactSubject({ tenantId, userId,
      subject: { type: 'chat_thread', id: threadId }, label: 'sara.chat_note', sourceState: 'active' })
    return {
      notebookIds: notebook.notes.map(note => note.unit_id),
      notebookOmitted: notebook.omitted_count,
      notebookLimitations: notebook.limitations,
      exactIds: exact?.records.map(record => String(record.ref)) ?? [],
    }
  })
}

it('withholds a derived sara.chat_note after its user message becomes NoAI, without hiding a normal note', async () => {
  const affected = await seedConversationWithNote({ title: 'NoAI retrograde source',
    messageValue: 'SENSITIVE-NOAI-4411', noteValue: 'Notiz SENSITIVE-NOAI-4411 aus dem Gespräch' })
  const normal = await seedConversationWithNote({ title: 'Normal source',
    messageValue: 'harmloser Inhalt', noteValue: 'harmlose Notiz aus normalem Gespräch' })
  const before = await readSurfaces(affected.threadId)
  expect(before.notebookIds).toContain(affected.note.unitId)
  await sql`UPDATE public.object_ref SET no_ai_usage = true WHERE tenant_id = ${tenantId}::uuid AND id = ${affected.userMessage.id}::uuid`.execute(admin)
  const after = await readSurfaces(affected.threadId)
  expect(after.notebookIds).not.toContain(affected.note.unitId)
  expect(after.notebookIds).toEqual([])
  expect(after.notebookOmitted).toBeGreaterThan(0)
  expect(after.exactIds).not.toContain(`atomic_unit:${affected.note.unitId}`)
  const control = await readSurfaces(normal.threadId)
  expect(control.notebookIds).toContain(normal.note.unitId)
}, 180_000)

it('withholds a derived sara.chat_note after its source message is deleted', async () => {
  const affected = await seedConversationWithNote({ title: 'Deleted source',
    messageValue: 'SENSITIVE-DELETED-5522', noteValue: 'Notiz SENSITIVE-DELETED-5522 aus dem Gespräch' })
  await sql`UPDATE public.object_ref SET deleted_at = now() WHERE tenant_id = ${tenantId}::uuid AND id = ${affected.userMessage.id}::uuid`.execute(admin)
  const after = await readSurfaces(affected.threadId)
  expect(after.notebookIds).not.toContain(affected.note.unitId)
  expect(after.exactIds).not.toContain(`atomic_unit:${affected.note.unitId}`)
  const nativeDeleted = await seedConversationWithNote({ title: 'Deleted native source message',
    messageValue: 'SENSITIVE-DELETED-NATIVE-5523', noteValue: 'Notiz SENSITIVE-DELETED-NATIVE-5523 aus dem Gespräch' })
  await sql`UPDATE public.chat_messages SET deleted_at = now() WHERE thread_id = ${nativeDeleted.threadId}::uuid AND role = 'user'`.execute(admin)
  const nativeAfter = await readSurfaces(nativeDeleted.threadId)
  expect(nativeAfter.notebookIds).not.toContain(nativeDeleted.note.unitId)
  expect(nativeAfter.exactIds).not.toContain(`atomic_unit:${nativeDeleted.note.unitId}`)
}, 180_000)

it('withholds a derived sara.chat_note after its source unit is hidden by S83', async () => {
  const affected = await seedConversationWithNote({ title: 'S83 hidden source unit',
    messageValue: 'SENSITIVE-S83-6633', noteValue: 'Notiz SENSITIVE-S83-6633 aus dem Gespräch' })
  const normal = await seedConversationWithNote({ title: 'S83 normal control',
    messageValue: 'harmloser Inhalt', noteValue: 'harmlose Notiz aus normalem Gespräch' })
  await sql`INSERT INTO public.atomic_unit_sara_hidden_v1 (tenant_id, workspace_key, unit_id, reason)
    VALUES (${tenantId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid, ${affected.sourceFact.unitId}::uuid, 'S83 derived source test')
    ON CONFLICT DO NOTHING`.execute(admin)
  const after = await readSurfaces(affected.threadId)
  expect(after.notebookIds).not.toContain(affected.note.unitId)
  expect(after.exactIds).not.toContain(`atomic_unit:${affected.note.unitId}`)
  const control = await readSurfaces(normal.threadId)
  expect(control.notebookIds).toContain(normal.note.unitId)
}, 180_000)


it('withholds a derived sara.chat_note from an already published retrieval epoch after retroactive NoAI', async () => {
  const affected = await seedConversationWithNote({ title: 'Cached epoch NoAI source',
    messageValue: 'SENSITIVE-CACHED-7744', noteValue: 'Notiz SENSITIVE-CACHED-7744 aus dem Gespräch' })
  await runWithDatabaseTenantContext(actor, async () => {
    const scope = scopeFor(affected.threadId, 'Cached epoch derived note source')
    const projection = await buildKnowledgeReadEpoch(db, scope)
    expect(projection.admitted.map(row => row.candidate.id)).toContain(affected.note.unitId)
    await publishKnowledgeReadEpoch(db, projection)
  })
  await sql`UPDATE public.object_ref SET no_ai_usage = true WHERE tenant_id = ${tenantId}::uuid AND id = ${affected.userMessage.id}::uuid`.execute(admin)
  const object = await runWithDatabaseTenantContext(actor, async () => {
    const gateway = new KnowledgeAtomicReadGateway(db)
    return gateway.read({ tenantId, userId, objectType: 'chat_thread', objectId: affected.threadId,
      sourceState: 'active' })
  })
  expect(object?.records.map(record => String(record.ref))).not.toContain(`atomic_unit:${affected.note.unitId}`)
}, 300_000)
