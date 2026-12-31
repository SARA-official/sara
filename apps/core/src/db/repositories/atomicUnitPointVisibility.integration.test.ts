import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { notSaraHiddenUnit } from './atomicUnitSaraVisibility'
import { withPointVisibility } from './knowledgeRead'

// The chat writer reads one named row at a time (point mode). RLS must admit exactly the rows it
// admits when it lists every unit of the tenant, also for rows that only touch a blocked source
// through a predecessor, a conflict, an assessment or their evidence.
const tenantId = randomUUID(), foreignTenantId = randomUUID(), userId = randomUUID(), otherUserId = randomUUID()
const admin = createTestDb()
const db = createTenantContextTestDb()
const digest = (value: string) => createHash('sha256').update(value).digest()
const tables = ['atomic_unit', 'atomic_unit_head', 'atomic_unit_assessment', 'atomic_unit_transition', 'atomic_unit_evidence',
  'atomic_unit_derivation_source', 'atomic_unit_object_link', 'atomic_unit_candidate', 'atomic_unit_materialization_operation'] as const
const units: Record<string, { unitId: string; assessmentId: string; headKey: Buffer }> = {}

async function ref(type = 'chat_message', tenant = tenantId, objectId: string = randomUUID()) {
  const id = randomUUID()
  await admin.insertInto('object_ref').values({ id, tenant_id: tenant, object_type: type, object_id: objectId,
    source_kind: 'user_created', source_hash: digest(id).toString('hex'), no_ai_usage: false } as never).execute()
  return id
}
async function thread(owner: string) {
  const id = randomUUID()
  await admin.insertInto('chat_threads').values({ id, tenant_id: tenantId, owner_user_id: owner, visibility: 'private', title: 'TEST point' } as never).execute()
  return ref('chat_thread', tenantId, id)
}
const transition = (unitId: string, sequence: number, previous: string | null, next: string, type: string, reason: string, extra: Record<string, unknown> = {}) =>
  admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId, unit_id: unitId, unit_sequence: sequence, previous_state: previous,
    next_state: next, transition_type: type, reason_code: reason, actor_type: 'system', transition_operation_id: randomUUID(), effective_at: new Date(), ...extra } as never).execute()
const head = (subject: string, key: Buffer, operation: string, extra: Record<string, unknown>) =>
  admin.insertInto('atomic_unit_head').values({ id: randomUUID(), tenant_id: tenantId, subject_object_ref_id: subject, primary_scope_object_ref_id: subject,
    label_key: 'chat.source_fact', label_semantic_major_version: 3, cardinality_key: key.toString('hex'), head_key_hash: key, head_version: 1,
    winning_operation_id: operation, ...extra } as never).execute()
async function unit(name: string, input: { subject: string; scope?: string; value?: string; evidence?: string; source?: string; tenant?: string; label?: string; head?: boolean }) {
  const tenant = input.tenant ?? tenantId, unitId = randomUUID(), assessmentId = randomUUID(), headKey = digest(unitId), at = new Date(Date.now() - 60_000)
  const base = { tenant_id: tenant, unit_id: unitId }
  await admin.insertInto('atomic_unit').values({ id: unitId, tenant_id: tenant, subject_object_ref_id: input.subject,
    primary_scope_object_ref_id: input.scope ?? input.subject, unit_type: 'fact', label_key: input.label ?? 'chat.source_fact', label_schema_version: 3,
    ...(input.value ? { value_type: 'object_ref', value_object_ref_id: input.value } : { value_type: 'string', value_json: { type: 'string', value: name } }),
    qualifiers_json: {}, qualifier_schema_version: 1, observed_at: at, semantic_fingerprint: headKey, canonical_meaning_hash: headKey,
    fingerprint_contract_version: 1, creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(), creation_operation_id: randomUUID(),
    sensitivity: 'internal', retention_class: 'tenant_memory' } as never).execute()
  await admin.insertInto('atomic_unit_assessment').values({ ...base, id: assessmentId, support_state: 'supported', confirmation_state: 'user_confirmed',
    resolved_authority_class: 'source_explicit', confidence_kind: 'deterministic', source_set_hash: headKey, evidence_set_hash: headKey,
    authority_policy_version: 'isolated-v1', label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1',
    assessment_operation_id: randomUUID() } as never).execute()
  if (input.source) await admin.insertInto('atomic_unit_derivation_source').values({ ...base, id: randomUUID(), source_object_ref_id: input.source,
    source_version: '1', source_hash: headKey, consumption_role: 'derivation', observed_at: at, sensitivity: 'internal',
    origin_operation_id: randomUUID(), canonical_address_hash: headKey } as never).execute()
  await admin.insertInto('atomic_unit_evidence').values({ ...base, id: randomUUID(), evidence_object_ref_id: input.evidence ?? await ref('chat_message', tenant),
    source_version: '1', source_hash: headKey, locator_type: 'whole_object', locator_json: {}, evidence_role: 'supporting', visibility_scope: 'scope',
    sensitivity: 'internal', trust_tier: 'source_explicit', observed_at: at, policy_snapshot_json: {}, canonical_address_hash: headKey,
    origin_operation_id: randomUUID() } as never).execute()
  await transition(unitId, 1, null, 'inactive', 'materialized', 'isolated', { tenant_id: tenant })
  await admin.insertInto('atomic_unit_object_link').values({ id: randomUUID(), tenant_id: tenant, unit_id: unitId, object_ref_id: input.subject,
    role: 'about', origin: 'chat', operation_id: randomUUID() } as never).execute()
  if (input.head !== false) {
    const operation = randomUUID()
    await transition(unitId, 2, 'inactive', 'active', 'activate', 'activated', { tenant_id: tenant, transition_operation_id: operation, affected_head_key: headKey,
      new_head_unit_id: unitId, new_head_assessment_id: assessmentId, new_head_exposure_state: 'active', expected_head_version: 0, resulting_head_version: 1 })
    await head(input.subject, headKey, operation, { tenant_id: tenant, primary_scope_object_ref_id: input.scope ?? input.subject,
      label_key: input.label ?? 'chat.source_fact', current_unit_id: unitId, current_assessment_id: assessmentId, exposure_state: 'active' })
  }
  units[name] = { unitId, assessmentId, headKey }
}
/** `from` was replaced by `to`: both rows name a second unit that may become unreadable. */
async function superseded(from: string, to: string) {
  const old = units[from]!, next = units[to]!
  await transition(next.unitId, 3, 'active', 'active', 'head_reaffirmed', `prior ${from}`, { affected_head_key: next.headKey,
    prior_head_unit_id: old.unitId, prior_head_assessment_id: old.assessmentId, prior_head_exposure_state: 'active', new_head_unit_id: next.unitId,
    new_head_assessment_id: next.assessmentId, new_head_exposure_state: 'active', expected_head_version: 1, resulting_head_version: 2 })
  await transition(old.unitId, 3, 'active', 'superseded', 'superseded', `by ${to}`, { superseding_unit_id: next.unitId })
}
async function contested(a: string, b: string, subject: string) {
  const group = randomUUID(), key = digest(group), operation = randomUUID()
  await transition(units[a]!.unitId, 2, 'inactive', 'contradicted', 'contradicted', `conflict ${a}/${b}`, { contradiction_group_id: group,
    transition_operation_id: operation, affected_head_key: key, new_head_contradiction_group_id: group, new_head_exposure_state: 'contested',
    expected_head_version: 0, resulting_head_version: 1 })
  await transition(units[b]!.unitId, 2, 'inactive', 'contradicted', 'contradicted', `conflict ${a}/${b}`, { contradiction_group_id: group })
  await head(subject, key, operation, { current_unit_id: null, current_assessment_id: null, contradiction_group_id: group, exposure_state: 'contested' })
}

beforeAll(async () => {
  for (const tenant of [tenantId, foreignTenantId]) await ensureTenant(admin, tenant)
  for (const user of [userId, otherUserId]) await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${user}::uuid,'authenticated','authenticated',${user + '@example.test'},'x','{}','{}',now(),now())`.execute(admin)
  const subject = await ref('contact'), noAi: string[] = [], deleted: string[] = []
  const blocked = async (list: string[], type?: string) => { const id = await ref(type); list.push(id); return id }
  await unit('visible', { subject })
  for (const [state, list] of [['noai', noAi], ['deleted', deleted]] as const) {
    await unit(`${state} subject`, { subject: await blocked(list, 'contact') })
    await unit(`${state} scope`, { subject, scope: await blocked(list, 'contact') })
    await unit(`${state} value`, { subject, value: await blocked(list, 'contact') })
    await unit(`${state} evidence`, { subject, evidence: await blocked(list) })
    await unit(`${state} source`, { subject, source: await blocked(list) })
    await unit(`after ${state}`, { subject })
    await superseded(`${state} evidence`, `after ${state}`)
    await unit(`replaced by ${state}`, { subject })
    await unit(`${state} replacement`, { subject, source: await blocked(list) })
    await superseded(`replaced by ${state}`, `${state} replacement`)
    await unit(`conflict ${state} visible`, { subject, head: false })
    await unit(`conflict ${state} blocked`, { subject, head: false, evidence: await blocked(list) })
    await contested(`conflict ${state} visible`, `conflict ${state} blocked`, subject)
  }
  await unit('own note', { subject: await thread(userId), label: 'sara.chat_note' })
  await unit('foreign note', { subject: await thread(otherUserId), label: 'sara.chat_note' })
  await unit('foreign tenant', { subject: await ref('contact', foreignTenantId), tenant: foreignTenantId })
  await unit('s83 hidden', { subject })
  await sql`INSERT INTO public.atomic_unit_sara_hidden_v1 (tenant_id, workspace_key, unit_id, reason)
    VALUES (${tenantId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid, ${units['s83 hidden']!.unitId}::uuid, 'S83 point test')`.execute(admin)
  // Block after writing, as a user does: no writer may have refused these rows at intake.
  await admin.updateTable('object_ref').set({ no_ai_usage: true }).where('id', 'in', noAi).execute()
  await admin.updateTable('object_ref').set({ deleted_at: new Date() }).where('id', 'in', deleted).execute()
}, 300_000)
afterAll(async () => { await Promise.all([db.destroy(), admin.destroy()]) })

const within = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)
async function visible(trx: Kysely<Database>) {
  const rows: Record<string, string[]> = {}
  for (const table of tables)
    rows[table] = (await sql<{ id: string }>`SELECT id::text FROM ${sql.table(table)} ORDER BY id`.execute(trx)).rows.map(row => row.id)
  // S83 is no RLS rule. Its application predicate must answer the same in every mode.
  rows.sara = (await sql<{ id: string }>`SELECT unit.id::text FROM atomic_unit unit WHERE ${notSaraHiddenUnit('unit')} ORDER BY unit.id`.execute(trx)).rows.map(row => row.id)
  return rows
}
const mode = (trx: Kysely<Database>) => sql<{ mode: string | null }>`SELECT current_setting('app.atomic_unit_visibility_mode', true) AS mode`
  .execute(trx).then(result => result.rows[0]!.mode)

it('admits the same rows in point mode as in list mode and none that touch a blocked source', () => within(() => db.transaction().execute(async trx => {
  const listed = await visible(trx)
  await sql`SELECT set_config('app.atomic_unit_visibility_mode', 'bulk', true)`.execute(trx)
  const bulk = await visible(trx)
  const point = await withPointVisibility(trx, async () => { expect(await mode(trx)).toBe('point'); return visible(trx) })
  expect(await mode(trx)).toBe('bulk')
  expect(bulk).toEqual(listed)
  expect(point).toEqual(listed)

  const seen = Object.entries(units).filter(([, { unitId }]) => point.atomic_unit!.includes(unitId)).map(([name]) => name).sort()
  expect(seen).toEqual(['after deleted', 'after noai', 'conflict deleted visible', 'conflict noai visible', 'own note',
    'replaced by deleted', 'replaced by noai', 's83 hidden', 'visible'])
  expect(point.sara).not.toContain(units['s83 hidden']!.unitId)
  expect(point.sara).toContain(units.visible!.unitId)
  // A visible unit does not disclose its blocked predecessor or successor.
  const reasons = (await withPointVisibility(trx, () => sql<{ reason_code: string }>`SELECT reason_code FROM atomic_unit_transition`.execute(trx))).rows.map(row => row.reason_code)
  for (const state of ['noai', 'deleted']) {
    expect(reasons).not.toContain(`prior ${state} evidence`)
    expect(reasons).not.toContain(`by ${state} replacement`)
    expect(reasons.filter(reason => reason.startsWith(`conflict conflict ${state}`))).toHaveLength(1)
  }
})), 300_000)

it('restores the callers mode when the write inside fails', () => within(async () => {
  await db.transaction().execute(async trx => {
    await expect(withPointVisibility(trx, async () => { throw new Error('writer refused') })).rejects.toThrow('writer refused')
    expect(await mode(trx)).not.toBe('point')
    await sql`SAVEPOINT entry`.execute(trx)
    const failure = await withPointVisibility(trx, () => sql`SELECT 1/0`.execute(trx)).catch(error => error)
    expect(failure.code).toBe('22012')
    await sql`ROLLBACK TO SAVEPOINT entry`.execute(trx)
    expect(await mode(trx)).not.toBe('point')
  })
}))
