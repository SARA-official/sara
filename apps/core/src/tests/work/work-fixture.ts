import { createHash, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify'
import * as jwt from 'jsonwebtoken'
import pg from 'pg'
import { expect } from 'vitest'

import { env } from '../../config/env'
import { registerDatabaseTenantRouteScope } from '../../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../../middleware/request-context'
import { boardRoutes } from '../../routes/boards'
import { taskRoutes } from '../../routes/tasks'
import { workRoutes } from '../../routes/work'
import { newGuestKey } from '../../services/guestAccess/guestKey'

/** Real routes, real login check, real roles: only the people and the first rows are synthetic. */
export const admin = new pg.Pool({
  connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL ?? process.env.TEST_DATABASE_URL,
  max: 2,
})

export interface Person {
  tenantId: string
  userId: string
  headers: Record<string, string>
}
export interface Tenant extends Person {
  hatId: string
  member: Person
  agents: { astra: string; claude: string; sara: string }
}

export async function insert(table: string, row: Record<string, unknown>): Promise<{ id: string } & Record<string, any>> {
  const keys = Object.keys(row)
  const { rows } = await admin.query(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING *`,
    Object.values(row)
  )
  return rows[0]
}

export async function newPerson(tenantId: string, name: string, role: 'admin' | 'user'): Promise<Person> {
  const userId = randomUUID()
  const email = `work-${userId}@tenant-isolation.invalid`
  await admin.query(
    `INSERT INTO auth.users (id, aud, role, email, confirmed_at) VALUES ($1, 'authenticated', 'authenticated', $2, now())`,
    [userId, email]
  )
  await admin.query(
    `INSERT INTO user_profiles (id, user_id, email, tenant_id, role, full_name) VALUES ($1, $1, $2, $3, $4, $5)
     ON CONFLICT (user_id) DO UPDATE SET tenant_id = excluded.tenant_id, role = excluded.role, full_name = excluded.full_name`,
    [userId, email, tenantId, role, name]
  )
  await admin.query('INSERT INTO user_roles (user_id, tenant_id, role) VALUES ($1, $2, $3)', [userId, tenantId, role])
  const token = jwt.sign(
    { sub: userId, aud: 'authenticated', role: 'authenticated', email, app_metadata: { tenant_id: tenantId } },
    env.SUPABASE_JWT_SECRET!,
    { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )
  return { tenantId, userId, headers: { authorization: `Bearer ${token}`, 'x-sara-tenant-id': tenantId } }
}

/** A session as the auth server signs it. */
export function signedIn(person: Person, claims: object = {}): Person {
  const token = jwt.sign(
    { sub: person.userId, aud: 'authenticated', role: 'authenticated', email: `work-${person.userId}@tenant-isolation.invalid`,
      app_metadata: { tenant_id: person.tenantId }, ...claims },
    env.SUPABASE_JWT_SECRET!, { expiresIn: '1h', issuer: env.SUPABASE_JWT_ISSUER }
  )
  return { ...person, headers: { ...person.headers, authorization: `Bearer ${token}` } }
}
export const byKey = (at = Math.floor(Date.now() / 1000)) => ({ amr: [{ method: 'otp', timestamp: at }], session_id: randomUUID() })

/** An employee with an account of his own that acts for the owner of the tenant. */
export async function newGuest(tenant: Tenant, agentId: string, access: Record<string, unknown> = {}): Promise<Person & { accessId: string }> {
  const account = await newPerson(tenant.tenantId, 'Gastkonto', 'user')
  await admin.query('DELETE FROM guest_access WHERE tenant_id = $1 AND agent_id = $2', [tenant.tenantId, agentId])
  const row = await insert('guest_access', {
    tenant_id: tenant.tenantId, account_user_id: account.userId, main_user_id: tenant.userId, agent_id: agentId, name: 'Astra',
    sees: 'main_user', sessions_valid_from: new Date(Date.now() - 60_000), ...access,
  })
  return { ...signedIn(account, byKey()), accessId: row.id }
}

/** The guest key of an employee in the file `sara-auftrag` reads: `<folder>/<name>`. */
export async function newKeyFile(
  tenant: Tenant, agentId: string, name: string, folder: string, url: string, access: Record<string, unknown> = {}
): Promise<{ key: string; accessId: string }> {
  const { key, sha256 } = newGuestKey()
  const { accessId } = await newGuest(tenant, agentId, { name, key_sha256: sha256, key_created_at: new Date(), ...access })
  writeFileSync(join(folder, name), `SARA_BASE_URL="${url}"\nSARA_GUEST_KEY="${key}"\n`, { mode: 0o600 })
  return { key, accessId }
}

export async function newTenant(name: string): Promise<Tenant> {
  const tenantId = randomUUID()
  await insert('tenant', { id: tenantId, name: `${name} ${tenantId}` })
  const hat = await insert('hats', { tenant_id: tenantId, name: 'Fallback' })
  const owner = await newPerson(tenantId, 'Test Owner', 'admin')
  const member = await newPerson(tenantId, 'Test Member', 'user')
  const agents = {} as Tenant['agents']
  for (const [key, harness] of [['astra', 'codex'], ['claude', 'claude'], ['sara', 'sara']] as const) {
    const row = await insert('agent', {
      tenant_id: tenantId, name: key, display_name: key[0]!.toUpperCase() + key.slice(1), role: 'project',
      agent_key: `test_${key}`, harness,
    })
    agents[key] = row.id
  }
  return { ...owner, hatId: hat.id, member, agents }
}

/** The real example of DATENMODELL.md, as rows. */
export async function writeExample(w: Tenant) {
  const own = { tenant_id: w.tenantId }
  const project = await insert('initiative', {
    ...own, hat_id: w.hatId, name: 'SARA entwickeln', type: 'ongoing', order_rules: true, order_prefix: 'SARA',
    owner_user_profile_id: w.userId,
  })
  const board = await insert('task_board', { ...own, name: 'SARA entwickeln', owner_type: 'initiative', initiative_id: project.id })
  const topic = (name: string, more = {}) => insert('work_topic', { ...own, name, ...more })
  const ui = await topic('UI', { label: 'Hauptkategorie', sort_order: 1 })
  const iphone = await topic('iPhone', { sort_order: 2 })
  const chat = await topic('Chat', { sort_order: 3 })
  const nav = await topic('Mobile Navigation', {
    label: 'Thema', goal: 'Mit einem Tippen überall hin', responsible_agent_id: w.agents.astra,
  })
  for (const parent of [ui, iphone]) {
    await admin.query(
      'INSERT INTO work_topic_link (tenant_id, parent_topic_id, child_topic_id) VALUES ($1, $2, $3)',
      [w.tenantId, parent.id, nav.id]
    )
  }
  const milestone = await insert('initiative_deliverable', {
    ...own, initiative_id: project.id, work_topic_id: nav.id, title: 'Jede Hauptseite mit einem Tippen erreichbar',
    target_text: '5 von 5', current_text: '3 von 5', current_at: new Date(), current_by_agent_id: w.agents.astra,
  })
  const order = (title: string, more = {}) => insert('task', {
    ...own, hat_id: w.hatId, initiative_id: project.id, board_id: board.id, title, status: 'todo', ...more,
  })
  const one = await order('Fußleiste auf allen Seiten', { milestone_id: milestone.id, order_rank: 1, why: 'Fabian sucht' })
  const two = await order('Zurück bleibt im Bereich', { milestone_id: milestone.id, order_rank: 2, status: 'review' })
  const three = await order('Suche in der Fußleiste', { milestone_id: milestone.id, order_rank: 3 })
  const incident = await order('Menü öffnet nicht', { work_topic_id: nav.id, is_incident: true, assigned_agent_id: w.agents.astra })
  const faulty = await order('Wischgeste', {
    milestone_id: milestone.id, status: 'cancelled', outcome: 'faulty', closed_at: new Date(), closed_reason: 'Falscher Weg',
  })
  const proposal = await order('Vorschlag aus dem Archiv', {
    work_topic_id: chat.id, status: 'backlog', created_by_agent_id: w.agents.claude, review_state: 'not_reviewed',
    origin_kind: 'other', origin_ref: 'Unklar, ob das noch gilt.',
  })
  const loose = await order('Ohne Thema')
  await insert('task_acceptance_criterion', { ...own, task_id: one.id, text: 'Auf dem iPhone sichtbar', sort_order: 0, met: true, evidence_text: 'Bild' })
  await insert('task_acceptance_criterion', { ...own, task_id: one.id, text: 'Auch dunkel', sort_order: 1 })
  await admin.query(
    `INSERT INTO task_link (tenant_id, task_id, kind, other_task_id) VALUES ($1, $2, 'after', $3)`,
    [w.tenantId, three.id, two.id]
  )
  const tag = await insert('tag', { ...own, name: 'iPhone' })
  await admin.query('INSERT INTO task_tag (tenant_id, task_id, tag_id) VALUES ($1, $2, $3)', [w.tenantId, one.id, tag.id])
  for (const [version, body] of [[1, 'Begonnen.'], [2, 'Auf 3 von 5 Seiten.']] as const) {
    await insert('work_topic_stand', { ...own, work_topic_id: nav.id, version, body, written_by_agent_id: w.agents.astra })
  }
  // An ordinary task of the same tenant must not appear anywhere.
  const ordinary = await insert('task', { ...own, hat_id: w.hatId, title: 'Ordinary task', status: 'todo' })
  return { project, board, topics: { ui, iphone, chat, nav }, milestone, tag, ordinary,
    orders: { one, two, three, incident, faulty, proposal, loose } }
}

/** What a unit comes from. The knowledge read shows a unit only to somebody who may read its source. */
export interface Source { ref: string; hash: Buffer }

export async function sourceRef(tenant: Tenant, objectType: string, objectId: string, content = objectId): Promise<Source> {
  const hash = createHash('sha256').update(content).digest()
  const { id } = await insert('object_ref', { tenant_id: tenant.tenantId, object_type: objectType, object_id: objectId,
    source_kind: 'user_created', source_hash: hash.toString('hex'), no_ai_usage: false })
  return { ref: id, hash }
}

/**
 * A rule or decision SARA knows, as she stores it. Without a named source it comes from a task, which the whole tenant reads.
 * `head`: also filed as the current one of its kind; without that the knowledge read only names it.
 * `about`: what it is about, when that is not its source; then it is stored as its plain words, as the basis of an order reads it.
 */
export async function unit(tenant: Tenant, type: 'constraint' | 'decision', wording: string, source?: Source, head = false, about?: Source): Promise<string> {
  const own = { tenant_id: tenant.tenantId }
  const [id, hash] = [randomUUID(), createHash('sha256').update(randomUUID()).digest()]
  const from = source ?? await sourceRef(tenant, 'task', (await insert('task', { ...own, hat_id: tenant.hatId, title: 'Source', status: 'todo' })).id)
  const subject = { id: (about ?? from).ref }
  await insert('atomic_unit', {
    ...own, id, subject_object_ref_id: subject.id, primary_scope_object_ref_id: subject.id, unit_type: type,
    label_key: type === 'decision' ? 'chat.confirmed_decision' : 'chat.stable_constraint', label_schema_version: 1,
    ...(type === 'decision' && !about ? { value_type: 'structured', value_json: { type: 'structured', schema_id: 'decision.v1', fields: { summary: wording } } }
      : { value_type: 'string', value_json: { type: 'string', value: wording } }),
    qualifiers_json: { schema_id: 'empty.v1', schema_version: 1, fields: {} }, qualifier_schema_version: 1, observed_at: new Date(), semantic_fingerprint: hash,
    canonical_meaning_hash: hash, fingerprint_contract_version: 1, creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(), creation_operation_id: randomUUID(),
    sensitivity: 'internal', retention_class: 'tenant_memory',
  })
  await insert('atomic_unit_derivation_source', {
    ...own, id: randomUUID(), unit_id: id, source_object_ref_id: from.ref, source_version: '1', source_hash: from.hash,
    consumption_role: 'origin', observed_at: new Date(), sensitivity: 'internal', origin_operation_id: randomUUID(), canonical_address_hash: hash,
  })
  await step(tenant, id, 1, null, 'inactive', 'created')
  if (head) await fileAsCurrent(tenant, id, subject.id, type === 'decision' ? 'chat.confirmed_decision' : 'chat.stable_constraint', hash)
  else await step(tenant, id, 2, 'inactive', 'active', 'head_activated')
  return id
}
/** The activation with its assessment and head, which the database accepts only together. */
async function fileAsCurrent(tenant: Tenant, unitId: string, subject: string, labelKey: string, hash: Buffer) {
  const own = { tenant_id: tenant.tenantId }
  const [assessment, operation] = [randomUUID(), randomUUID()]
  await insert('atomic_unit_assessment', { ...own, id: assessment, unit_id: unitId, support_state: 'supported',
    confirmation_state: 'user_confirmed', resolved_authority_class: 'user_confirmed', confidence_kind: 'deterministic',
    source_set_hash: hash, evidence_set_hash: hash, authority_policy_version: 'isolated-v1', label_policy_version: '1',
    assessor_kind: 'canonical', assessor_version: '1', assessment_operation_id: randomUUID() })
  await insert('atomic_unit_transition', { ...own, id: randomUUID(), unit_id: unitId, unit_sequence: 2, previous_state: 'inactive', next_state: 'active',
    transition_type: 'activate', reason_code: 'test', actor_type: 'system', affected_head_key: hash, new_head_unit_id: unitId,
    new_head_assessment_id: assessment, new_head_exposure_state: 'active', expected_head_version: 0, resulting_head_version: 1,
    transition_operation_id: operation, effective_at: new Date() })
  await insert('atomic_unit_head', { ...own, id: randomUUID(), subject_object_ref_id: subject, primary_scope_object_ref_id: subject,
    label_key: labelKey, label_semantic_major_version: 1, cardinality_key: unitId, head_key_hash: hash, current_unit_id: unitId,
    current_assessment_id: assessment, exposure_state: 'active', head_version: 1, winning_operation_id: operation })
}
export const step = (tenant: Tenant, unitId: string, sequence: number, from: string | null, to: string, type: string, successor: string | null = null) => insert('atomic_unit_transition', {
  tenant_id: tenant.tenantId, id: randomUUID(), unit_id: unitId, unit_sequence: sequence, previous_state: from, next_state: to, transition_type: type, reason_code: 'test',
  actor_type: 'system', superseding_unit_id: successor, transition_operation_id: randomUUID(), effective_at: new Date(),
})

export async function newApp(more: (app: FastifyInstance) => Promise<unknown> = async () => undefined) {
  const app = Fastify()
  registerRequestContextHooks(app)
  registerDatabaseTenantRouteScope(app)
  await more(app)
  await app.register(boardRoutes, { prefix: '/api/boards' })
  await app.register(taskRoutes, { prefix: '/api/tasks' })
  await app.register(workRoutes, { prefix: '/api/work' })
  await app.ready()

  async function call<T = any>(
    person: Person | null,
    method: NonNullable<InjectOptions['method']>,
    url: string,
    payload?: object,
    expected = 200
  ): Promise<T> {
    const response = await app.inject({ method, url, payload, headers: person?.headers })
    expect(response.statusCode, `${String(method)} ${url}: ${response.body}`).toBe(expected)
    return (response.body ? response.json() : undefined) as T
  }
  /** Expects a refusal and returns its code. */
  async function refused(
    person: Person | null, method: NonNullable<InjectOptions['method']>, url: string, payload: object | undefined, expected: number
  ): Promise<string> {
    const body = await call<{ error: { code: string } }>(person, method, url, payload, expected)
    return body.error.code
  }
  return { app, call, refused }
}
