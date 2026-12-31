import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { CompiledQuery, DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../config/database'
import { createTestDb, createTenantContextTestDb, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { PreparedObjectMetadataService } from '../services/prepared-metadata/PreparedObjectMetadataService'
import { bytes, jsonText, emptyJsonObject, insertAtomicUnitAssessment,
  cleanupAtomicObjectContextFixture } from '../services/atomic-units/__tests__/atomicObjectContextIntegrationFixtures'
import { ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS, ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL } from '../services/atomic-units/policies/AtomicUnitAuthorityPolicy'
import { loadRuntimeConfigurationRevision } from './RuntimeConfigurationRevision'

// Canonical Schema V1 integration guard owns database identity. Synthetic tenant only;
// helper imports seed rows, never import/reset another integration suite or change indexes.
const admin = createTestDb(), runtime = createTenantContextTestDb()
const tenantId = randomUUID(), userId = randomUUID()
const workspace = '00000000-0000-0000-0000-000000000000'
const labels = [ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS[0], ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL]
const groupId = randomUUID(), unitIds = Array.from({ length: 4 }, () => randomUUID())
const observed = new Date(Date.now() - 60_000)
const asActor = <T>(work: () => T) => runWithDatabaseTenantContext({ tenantId, userId,
  tenantRole: 'user', isPlatformAdmin: false }, work)

beforeAll(async () => {
  await ensureTenant(admin, tenantId)
  await admin.transaction().execute(async trx => {
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
    const email = `memory-plan-${userId}@example.test`
    await sql`INSERT INTO auth.users (id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
      VALUES (${userId},'authenticated','authenticated',${email},'',${JSON.stringify({ tenant_id: tenantId })}::jsonb,
        ${JSON.stringify({ tenant_id: tenantId, full_name: 'Synthetic memory plan' })}::jsonb,NOW(),NOW())`.execute(trx)
    await trx.insertInto('user_profiles').values({ id: userId, user_id: userId, tenant_id: tenantId,
      email, full_name: 'Synthetic memory plan', role: 'user' } as never)
      .onConflict(oc => oc.column('user_id').doUpdateSet({ tenant_id: tenantId, role: 'user' })).execute()
    await trx.insertInto('user_roles').values({ id: randomUUID(), user_id: userId, tenant_id: tenantId, role: 'user' } as never)
      .onConflict(oc => oc.columns(['user_id', 'tenant_id']).doUpdateSet({ role: 'user' })).execute()
    const refs = new PreparedObjectMetadataService(trx)
    const subjectUser = await refs.registerObjectRef({ tenantId, objectType: 'user', objectId: userId,
      sourceKind: 'user_created', ownerUserId: userId, creatorUserId: userId, sourcePayload: { fixture: 'actor subject' } })
    const subjectTenant = await refs.registerObjectRef({ tenantId, objectType: 'tenant', objectId: tenantId,
      sourceKind: 'user_created', ownerUserId: userId, creatorUserId: userId, sourcePayload: { fixture: 'tenant subject' } })
    const source = await refs.registerObjectRef({ tenantId, objectType: 'document', objectId: randomUUID(),
      sourceKind: 'user_created', ownerUserId: userId, creatorUserId: userId,
      sourcePayload: { content: 'Entire synthetic readable memory evidence.' }, noAiUsage: false })
    const assessments: string[] = []
    for (const [index, id] of unitIds.entries()) {
      const subject = index === 1 || index === 2 ? subjectTenant : subjectUser
      await trx.insertInto('atomic_unit').values({ id, tenant_id: tenantId, workspace_key: workspace,
        subject_object_ref_id: subject.id, primary_scope_object_ref_id: subject.id,
        unit_type: index === 0 || index === 3 ? 'preference' : 'observation',
        label_key: index === 0 || index === 3 ? labels[0] : labels[1], label_schema_version: 1,
        value_type: 'string', value_json: jsonText(`Synthetic memory assertion ${index}`),
        qualifier_schema_version: 1, qualifiers_json: emptyJsonObject, observed_at: observed,
        semantic_fingerprint: bytes(), canonical_meaning_hash: bytes(), fingerprint_contract_version: 1,
        creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(), creation_operation_id: randomUUID(),
        sensitivity: 'internal', retention_class: 'tenant_memory' } as never).execute()
      assessments.push(await insertAtomicUnitAssessment(trx, { tenantId, unitId: id }))
      const exactHash = Buffer.from(source.source_hash, 'hex')
      await trx.insertInto('atomic_unit_derivation_source').values({ tenant_id: tenantId, workspace_key: workspace,
        unit_id: id, source_object_ref_id: source.id, source_version: String(source.source_version), source_hash: exactHash,
        canonical_address_hash: bytes(), consumption_role: 'origin', observed_at: observed,
        policy_snapshot_json: jsonText({ no_ai_usage: false }), sensitivity: 'internal', origin_operation_id: randomUUID() } as never).execute()
      await trx.insertInto('atomic_unit_evidence').values({ tenant_id: tenantId, workspace_key: workspace,
        unit_id: id, evidence_object_ref_id: source.id, source_version: String(source.source_version), source_hash: exactHash,
        canonical_address_hash: bytes(), locator_type: 'whole_object', locator_json: emptyJsonObject,
        evidence_role: 'supporting', visibility_scope: 'tenant', sensitivity: 'internal', trust_tier: 'source_explicit',
        observed_at: observed, policy_snapshot_json: jsonText({ no_ai_usage: false }), origin_operation_id: randomUUID() } as never).execute()
      await trx.insertInto('atomic_unit_transition').values({ tenant_id: tenantId, workspace_key: workspace,
        unit_id: id, unit_sequence: 1, next_state: 'inactive', transition_type: 'created',
        reason_code: 'SYNTHETIC_MEMORY_PLAN', actor_type: 'system', transition_operation_id: randomUUID(), effective_at: observed } as never).execute()
    }
    // Match the canonical immutable transition -> fenced head order, with real labels.
    for (const index of [0, 1]) {
      const active = index === 0, subject = active ? subjectUser : subjectTenant
      const key = bytes(), operation = randomUUID()
      await trx.insertInto('atomic_unit_transition').values({ tenant_id: tenantId, workspace_key: workspace,
        unit_id: unitIds[index], unit_sequence: 2, previous_state: 'inactive', next_state: active ? 'active' : 'contradicted',
        transition_type: active ? 'head_activated' : 'head_contested', reason_code: 'SYNTHETIC_MEMORY_PLAN', actor_type: 'system',
        contradiction_group_id: active ? null : groupId, transition_operation_id: operation,
        affected_head_key: key, expected_head_version: 0, resulting_head_version: 1,
        new_head_unit_id: active ? unitIds[index] : null, new_head_assessment_id: active ? assessments[index] : null,
        new_head_contradiction_group_id: active ? null : groupId, new_head_exposure_state: active ? 'active' : 'contested',
        effective_at: observed } as never).execute()
      await trx.insertInto('atomic_unit_head').values({ tenant_id: tenantId, workspace_key: workspace,
        subject_object_ref_id: subject.id, primary_scope_object_ref_id: subject.id, label_key: labels[index],
        label_semantic_major_version: 1, cardinality_key: 'singleton', head_key_hash: key,
        current_unit_id: active ? unitIds[index] : null, current_assessment_id: active ? assessments[index] : null,
        contradiction_group_id: active ? null : groupId, exposure_state: active ? 'active' : 'contested',
        head_version: 1, winning_operation_id: operation } as never).execute()
    }
    await trx.insertInto('atomic_unit_transition').values({ tenant_id: tenantId, workspace_key: workspace,
      unit_id: unitIds[2], unit_sequence: 2, previous_state: 'inactive', next_state: 'contradicted', transition_type: 'contradicted',
      contradiction_group_id: groupId, reason_code: 'SYNTHETIC_MEMORY_PLAN', actor_type: 'system',
      transition_operation_id: randomUUID(), effective_at: observed } as never).execute()
    await trx.insertInto('atomic_unit_transition').values({ tenant_id: tenantId, workspace_key: workspace,
      unit_id: unitIds[3], unit_sequence: 2, previous_state: 'inactive', next_state: 'active', transition_type: 'activated',
      reason_code: 'SYNTHETIC_MEMORY_PLAN', actor_type: 'system', transition_operation_id: randomUUID(), effective_at: observed } as never).execute()
    await trx.insertInto('atomic_unit_transition').values({ tenant_id: tenantId, workspace_key: workspace,
      unit_id: unitIds[3], unit_sequence: 3, previous_state: 'active', next_state: 'superseded', transition_type: 'superseded_by_unit',
      superseding_unit_id: unitIds[0], reason_code: 'SYNTHETIC_MEMORY_PLAN', actor_type: 'system',
      transition_operation_id: randomUUID(), effective_at: observed } as never).execute()
  })
})
afterAll(async () => {
  try {
    await cleanupAtomicObjectContextFixture(admin, tenantId)
    await admin.transaction().execute(async trx => {
      // Profile deletion invokes the canonical tenant-scoped contact invalidation trigger.
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
      await trx.deleteFrom('user_roles').where('tenant_id', '=', tenantId).where('user_id', '=', userId).execute()
      await trx.deleteFrom('user_profiles').where('tenant_id', '=', tenantId).where('user_id', '=', userId).execute()
      await sql`DELETE FROM auth.users WHERE id = ${userId}`.execute(trx)
      await trx.deleteFrom('tenant').where('id', '=', tenantId).execute()
    })
  } finally { await Promise.all([admin.destroy(), runtime.destroy()]) }
})

describe('actual nonempty user-memory revision plan under runtime RLS', () => {
  it('proves visible current, contested and reverse closure before explaining the complete production query', async () => {
    await asActor(async () => {
      const identity = (await sql<{ actor: string; tenant: string; user_id: string; platform_admin: string; database: string }>`
        SELECT current_user AS actor, current_setting('app.tenant_id',true) AS tenant,
          current_setting('app.user_id',true) AS user_id, current_setting('app.is_platform_admin',true) AS platform_admin,
          current_database() AS database`.execute(runtime)).rows[0]!
      expect(identity).toMatchObject({ actor: 'sara_app', tenant: tenantId, user_id: userId, platform_admin: 'false' })
      const counts = (await sql<Record<string, number>>`WITH subjects AS (
        SELECT id FROM public.object_ref WHERE tenant_id=${tenantId}::uuid AND
          ((object_type='user' AND object_id=${userId}::uuid) OR (object_type='tenant' AND object_id=${tenantId}::uuid))
      ), heads AS (
        SELECT * FROM public.atomic_unit_head WHERE tenant_id=${tenantId}::uuid AND workspace_key=${workspace}::uuid
          AND subject_object_ref_id IN (SELECT id FROM subjects) AND label_key IN (${sql.join(labels)})
          AND exposure_state IN ('active','contested')
      ), participants AS (
        SELECT current_unit_id AS id FROM heads WHERE current_unit_id IS NOT NULL UNION
        SELECT unit_id FROM public.atomic_unit_transition WHERE tenant_id=${tenantId}::uuid AND workspace_key=${workspace}::uuid
          AND contradiction_group_id IN (SELECT contradiction_group_id FROM heads WHERE contradiction_group_id IS NOT NULL)
      ), relations AS (
        SELECT * FROM public.atomic_unit_transition WHERE tenant_id=${tenantId}::uuid AND workspace_key=${workspace}::uuid
          AND (unit_id IN (SELECT id FROM participants) OR superseding_unit_id IN (SELECT id FROM participants))
      ), units AS (
        SELECT id FROM public.atomic_unit WHERE tenant_id=${tenantId}::uuid AND workspace_key=${workspace}::uuid
          AND id IN (SELECT id FROM participants UNION SELECT unit_id FROM relations)
      ) SELECT (SELECT count(*)::int FROM subjects) AS subjects,
        (SELECT count(*)::int FROM heads) AS heads, (SELECT count(*)::int FROM participants) AS participants,
        (SELECT count(*)::int FROM units) AS units,
        (SELECT count(*)::int FROM relations WHERE superseding_unit_id IN (SELECT id FROM participants)
          AND unit_id NOT IN (SELECT id FROM participants)) AS reverse_relations,
        (SELECT count(*)::int FROM public.atomic_unit_assessment WHERE tenant_id=${tenantId}::uuid) AS assessments,
        (SELECT count(*)::int FROM public.atomic_unit_derivation_source WHERE tenant_id=${tenantId}::uuid) AS derivations,
        (SELECT count(*)::int FROM public.atomic_unit_evidence WHERE tenant_id=${tenantId}::uuid) AS evidence,
        (SELECT count(*)::int FROM public.atomic_unit_transition WHERE tenant_id=${tenantId}::uuid) AS transitions`.execute(runtime)).rows[0]!
      expect(counts).toEqual({ subjects: 2, heads: 2, participants: 3, units: 4, reverse_relations: 1,
        assessments: 4, derivations: 4, evidence: 4, transitions: 9 })
      let compiled: CompiledQuery | undefined
      const driver = new DummyDriver()
      driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
        compiled = query; return { rows: [{ revision: 'synthetic-config', user_revision: 'synthetic-user' }] }
      } }) as never
      const compiler = new Kysely<Database>({ dialect: {
        createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
        createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
      } })
      try { await loadRuntimeConfigurationRevision(compiler, tenantId, 'chat_user_context') } finally { await compiler.destroy() }
      expect(compiled).toBeDefined()
      const explained = await runtime.executeQuery(CompiledQuery.raw(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${compiled!.sql}`, [...compiled!.parameters]))
      const plan = (explained.rows[0] as Record<string, unknown>)['QUERY PLAN']
      expect(Array.isArray(plan)).toBe(true)
      const directory = '/srv/sara/evidence/w3a-kern2/2026-10-24/530-522-prebuild'
      mkdirSync(directory, { recursive: true })
      writeFileSync(`${directory}/full-memory-plan.safe.json`, JSON.stringify({
        scope: 'actual synthetic Schema V1 fixture, complete combined production revision SQL',
        identity, counts, plan, limit: 'Four synthetic units, no pending sealed candidate; not a production-scale throughput claim.',
      }, null, 2))
    })
  })
})
