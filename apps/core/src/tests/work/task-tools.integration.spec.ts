import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { getAtomicContextProfileContract } from '../../services/atomic-units/AtomicContextProfileContract'
import { readTaskContactIds } from '../../db/repositories/taskContacts'
import { admin, insert, newApp, newTenant, writeExample, type Tenant } from './work-fixture'

/**
 * SARA's own tools on an ordinary task, run against the real schema: change, move, delete, with what
 * was agreed about the task and every contact it is linked to. A mocked database cannot show that
 * a statement names a column the table does not have.
 */
let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
let beta: Tenant

const asUser = <T>(tenant: Tenant, work: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: tenant.tenantId, userId: tenant.userId, tenantRole: 'admin', isPlatformAdmin: false }, work)

beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST Task tools')
  beta = await newTenant('TEST Task tools foreign')
  const { policyService } = await import('../../services/PolicyService')
  for (const tenant of [alpha, beta]) await asUser(tenant, () => policyService.ensureDefaultPolicy(tenant.tenantId))
  // Agreements are read through the governed Atomic Context capability; open it for this tenant.
  const profile = getAtomicContextProfileContract('current')
  await insert('tool_broker_capability_rollout_decision', {
    tenant_id: alpha.tenantId, capability_id: profile.rolloutCapabilityId, capability_version: profile.rolloutCapabilityVersion,
    idempotency_key: randomUUID(), to_stage: 'default', decision: 'applied', reason: 'TEST task tools', decision_hash: 'c'.repeat(64),
    evidence_json: { schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: {
      operator_activation_opt_in: true, operator_activation_allowed: true, operator_activation_scorecard_required: false,
      target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } },
  })
})
afterAll(async () => {
  await http.app.close()
  await closeDatabase()
  await admin.end()
})

const sha = (value: string) => createHash('sha256').update(value).digest()

async function objectRef(tenant: Tenant, type: string, id: string, content = id): Promise<string> {
  await admin.query(
    `INSERT INTO object_ref (id, tenant_id, object_type, object_id, source_kind, source_hash, no_ai_usage)
     VALUES ($1, $2, $3, $4, 'user_created', $5, false) ON CONFLICT (tenant_id, object_type, object_id) DO NOTHING`,
    [randomUUID(), tenant.tenantId, type, id, sha(content).toString('hex')])
  return (await admin.query('SELECT id FROM object_ref WHERE tenant_id = $1 AND object_type = $2 AND object_id = $3',
    [tenant.tenantId, type, id])).rows[0].id
}

/** One confirmed agreement about an object, as the rows the knowledge read serves. */
async function agreement(tenant: Tenant, type: 'task' | 'contact', id: string, wording: string) {
  const subject = await objectRef(tenant, type, id)
  const own = { tenant_id: tenant.tenantId }
  const unit = randomUUID(), assessment = randomUUID(), message = randomUUID(), hash = sha(unit)
  const scope = { subject_object_ref_id: subject, primary_scope_object_ref_id: subject }
  const label = { label_key: 'chat.confirmed_decision' }
  const thread = await insert('chat_threads', { ...own, owner_user_id: tenant.userId, visibility: 'private', title: 'Agreed' })
  await insert('chat_messages', { id: message, thread_id: thread.id, role: 'user', content: wording, ai_context_enabled: true })
  const source = await objectRef(tenant, 'chat_message', message, wording)
  await insert('atomic_unit', {
    ...own, ...scope, ...label, id: unit, unit_type: 'decision', label_schema_version: 2, value_type: 'structured',
    value_json: { type: 'structured', schema_id: 'decision.v1', fields: { summary: wording } },
    qualifiers_json: { schema_id: 'agreement.v1', schema_version: 1, fields: { confirmation: 'confirmed', confirmed_by_class: 'owner' } },
    qualifier_schema_version: 1, observed_at: new Date(), semantic_fingerprint: hash, canonical_meaning_hash: hash,
    fingerprint_contract_version: 1, creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(),
    creation_operation_id: randomUUID(), sensitivity: 'internal', retention_class: 'tenant_memory',
  })
  await insert('atomic_unit_assessment', {
    ...own, id: assessment, unit_id: unit, support_state: 'supported', confirmation_state: 'user_confirmed',
    resolved_authority_class: 'user_confirmed', confidence_kind: 'deterministic', source_set_hash: hash, evidence_set_hash: hash,
    authority_policy_version: 'isolated-v1', label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1',
    assessment_operation_id: randomUUID(),
  })
  await insert('atomic_unit_derivation_source', {
    ...own, id: randomUUID(), unit_id: unit, source_object_ref_id: source, source_version: '1', source_hash: sha(wording),
    consumption_role: 'origin', observed_at: new Date(), sensitivity: 'internal', origin_operation_id: randomUUID(),
    canonical_address_hash: hash,
  })
  const transition = { ...own, unit_id: unit, actor_type: 'system', effective_at: new Date() }
  await insert('atomic_unit_transition', {
    ...transition, id: randomUUID(), unit_sequence: 1, next_state: 'inactive', transition_type: 'materialized',
    reason_code: 'isolated_source_fixture', transition_operation_id: randomUUID(),
  })
  const operation = randomUUID()
  await insert('atomic_unit_transition', {
    ...transition, id: randomUUID(), unit_sequence: 2, previous_state: 'inactive', next_state: 'active', transition_type: 'activate',
    reason_code: 'isolated_source_fixture', affected_head_key: hash, new_head_unit_id: unit, new_head_assessment_id: assessment,
    new_head_exposure_state: 'active', expected_head_version: 0, resulting_head_version: 1, transition_operation_id: operation,
  })
  await insert('atomic_unit_head', {
    ...own, ...scope, ...label, id: randomUUID(), label_semantic_major_version: 2, cardinality_key: unit, head_key_hash: hash,
    current_unit_id: unit, current_assessment_id: assessment, exposure_state: 'active', head_version: 1, winning_operation_id: operation,
  })
}

const contact = async (tenant: Tenant, name: string, more = {}) =>
  (await insert('contact', { tenant_id: tenant.tenantId, first_name: name, last_name: 'TEST', ...more })).id

/** A task with a contact wakes triggers that want the tenant named, also for the administrator. */
async function taskWithPerson(tenant: Tenant, personId: string): Promise<string> {
  const client = await admin.connect()
  try {
    await client.query('BEGIN')
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.tenantId])
    const { rows } = await client.query(
      `INSERT INTO task (tenant_id, hat_id, title, status, person_id, created_by_user_profile_id)
       VALUES ($1, $2, 'Ordinary task', 'todo', $3, $4) RETURNING id`,
      [tenant.tenantId, tenant.hatId, personId, tenant.userId])
    await client.query('COMMIT')
    return rows[0].id
  } finally {
    client.release(true)
  }
}

/** A task of the user with his contact and two more, related in the two link stores. */
async function linkedTask(tenant: Tenant) {
  const own = { tenant_id: tenant.tenantId }
  const person = await contact(tenant, 'Direct')
  const related = await contact(tenant, 'Related')
  const linked = await contact(tenant, 'Linked')
  const at = new Date()
  const gone = await contact(tenant, 'Gone', { deleted_at: at, deleted_by: tenant.userId, purge_at: new Date(at.getTime() + 720 * 3_600_000) })
  const task = await taskWithPerson(tenant, person)
  const taskRef = await objectRef(tenant, 'task', task)
  const type = (await admin.query('SELECT relationship_type FROM relationship_type_definition ORDER BY 1 LIMIT 1')).rows[0].relationship_type
  for (const id of [related, gone]) {
    await insert('object_relationship', {
      ...own, source_object_ref_id: await objectRef(tenant, 'contact', id), target_object_ref_id: taskRef,
      relationship_type: type, direction: 'outbound', source_method: 'user_created', confidence: 'high',
    })
  }
  // Both stores may name the same contact; it is read once.
  for (const id of [linked, person]) {
    await insert('object_relationships', {
      ...own, workspace_id: tenant.tenantId, source_object_type: 'task', source_object_id: task, relationship_type: 'relates_to',
      target_object_type: 'contact', target_object_id: id, source: 'user_action', created_by_actor_type: 'human_user',
    })
  }
  return { task, contacts: [person, related, linked].sort(), person, related, linked }
}

/** SARA's tool in the user's own chat: a running turn he asked for. */
async function sara(tenant: Tenant, toolName: string, payload: object): Promise<any> {
  const { executeCanonicalAgentTool } = await import('../../ai-employees/canonical/tools/executor')
  const own = { tenant_id: tenant.tenantId }
  const agentId = tenant.agents.sara
  const thread = await insert('chat_threads', { ...own, owner_user_id: tenant.userId, assigned_agent_id: agentId, visibility: 'private', title: 'Ask' })
  const message = await insert('chat_messages', { id: randomUUID(), thread_id: thread.id, role: 'user', content: 'Please do it.' })
  const session = await insert('agent_session', { ...own, id: randomUUID(), agent_id: agentId, session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: thread.id })
  const turn = await insert('chat_turn', { ...own, id: randomUUID(), thread_id: thread.id, user_message_id: message.id, requested_by_user_id: tenant.userId, agent_id: agentId, agent_session_id: session.id, status: 'running' })
  const run = await insert('agent_session_run', { ...own, id: randomUUID(), session_id: session.id, execution_mode: 'live', chat_turn_id: turn.id,
    tool_scope_snapshot_json: { schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat', tools: [{ name: toolName, status: 'available' }], withheld_tools: [] } })
  await admin.query('UPDATE agent_session SET active_run_id = $1 WHERE id = $2', [run.id, session.id])
  await admin.query('UPDATE chat_turn SET active_run_id = $1 WHERE id = $2', [run.id, turn.id])
  const call = randomUUID()
  const answer = await asUser(tenant, () => executeCanonicalAgentTool({
    tenantId: tenant.tenantId, userId: tenant.userId, agentId, toolName, payload,
    runtime: { sessionId: session.id, runId: run.id, toolCallId: call, chatThreadId: thread.id, chatTurnId: turn.id, readSurface: 'chat' },
  } as any, getDatabase()).catch((error: Error) => `THROWN ${error.message}`))
  try { return JSON.parse(answer) } catch { return answer }
}

const row = async (id: string) => (await admin.query(
  `SELECT status, priority, deleted_at, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM task WHERE id = $1`, [id])).rows[0]
const move = async (tenant: Tenant, id: string, status: string) =>
  sara(tenant, 'task_status_move', { task_ids: [id], status, expected_task_updated_at_by_task_id: { [id]: (await row(id)).at } })

describe('SARA changes, moves and deletes an ordinary task on the user\'s word', () => {
  it('changes it and reads what was agreed about the task and each of its contacts', async () => {
    const x = await linkedTask(alpha)
    await agreement(alpha, 'task', x.task, 'Agreed on the task')
    for (const [id, name] of [[x.person, 'direct'], [x.related, 'related'], [x.linked, 'linked']] as const)
      await agreement(alpha, 'contact', id, `Agreed with the ${name} contact`)

    expect(await asUser(alpha, () => readTaskContactIds(getDatabase(), alpha.tenantId, x.task))).toEqual(x.contacts)
    const answer = await sara(alpha, 'task_update', { task_id: x.task, priority: 'high' })

    expect(answer).toMatchObject({ status: 'updated', state_after: { priority: 'high' } })
    expect((await row(x.task)).priority).toBe('high')
    expect(answer.agreement_advice.checks.map((check: any) => check.status)).toEqual(['complete', 'complete', 'complete', 'complete'])
    expect(Object.fromEntries(answer.agreement_advice.records.map((record: any) => [record.subject_ref, record.wording]))).toEqual({
      [`task:${x.task}`]: 'Agreed on the task',
      [`contact:${x.person}`]: 'Agreed with the direct contact',
      [`contact:${x.related}`]: 'Agreed with the related contact',
      [`contact:${x.linked}`]: 'Agreed with the linked contact',
    })
  })

  it('moves it and deletes it', async () => {
    const x = await linkedTask(alpha)
    const moved = await move(alpha, x.task, 'in_progress')
    expect(moved).toMatchObject({ status: 'success', task: { id: x.task, status: 'in_progress' } })
    expect((await row(x.task)).status).toBe('in_progress')
    expect(await sara(alpha, 'task_delete', { task_id: x.task })).toMatchObject({ status: 'deleted', task_id: x.task })
    expect((await row(x.task)).deleted_at).not.toBeNull()
  })

  it('still changes it when the linked contacts cannot be read, and says so', async () => {
    const x = await linkedTask(alpha)
    await admin.query('REVOKE SELECT ON object_relationships FROM sara_app')
    try {
      const answer = await sara(alpha, 'task_update', { task_id: x.task, priority: 'low' })
      expect(answer).toMatchObject({ status: 'updated' })
      expect(answer.agreement_advice.checks).toEqual([
        expect.objectContaining({ scope: 'Task being updated' }), { scope: 'Linked contact', status: 'not_checked' },
      ])
    } finally {
      await admin.query('GRANT SELECT ON object_relationships TO sara_app')
    }
    expect((await row(x.task)).priority).toBe('low')
  })

  it('leaves another tenant nothing to read or change', async () => {
    const x = await linkedTask(alpha)
    const before = await row(x.task)
    expect(await asUser(beta, () => readTaskContactIds(getDatabase(), beta.tenantId, x.task))).toEqual([])
    for (const answer of [
      await sara(beta, 'task_update', { task_id: x.task, priority: 'high' }),
      await sara(beta, 'task_delete', { task_id: x.task }),
      await move(beta, x.task, 'in_progress'),
    ]) expect(JSON.stringify(answer)).toContain('NOT_FOUND')
    expect(await row(x.task)).toEqual(before)
  })
})

describe('an order that waits for somebody\'s decision', () => {
  /** In every state that is not SARA's to end, with everything that could have changed about it. */
  const everything = async (id: string) => (await admin.query('SELECT to_jsonb(t) AS row FROM task t WHERE id = $1', [id])).rows[0].row
  const waits = /waits for (a decision of its owner|the verdict of the employee)/u

  it('is neither changed, moved nor deleted by SARA in a real turn of the owner\'s chat', async () => {
    const x = await writeExample(alpha)
    const order = (title: string, more: object) => insert('task', {
      tenant_id: alpha.tenantId, hat_id: alpha.hatId, initiative_id: x.project.id, board_id: x.board.id, work_topic_id: x.topics.chat.id, title, status: 'review',
      created_by_user_profile_id: alpha.userId, ...more,
    })
    const cases = {
      'Eingang, proposed by an employee': x.orders.proposal.id,
      'Eingang, written by the owner': (await order('Eigener Vorschlag', { status: 'backlog', review_state: 'not_reviewed', origin_kind: 'other' })).id,
      'Bereit zur Abnahme, by the owner': (await order('Er nimmt ab', { assigned_agent_id: alpha.agents.astra })).id,
      'Bereit zur Abnahme, by an employee': (await order('Claude nimmt ab', { assigned_agent_id: alpha.agents.astra, acceptance_by: 'employee', acceptor_agent_id: alpha.agents.claude })).id,
      'Deine Freigabe': (await order('Abgenommen', { status: 'done', outcome: 'accepted', owner_release: 'pending', closed_at: new Date(), completed_at: new Date() })).id,
    }
    for (const [name, id] of Object.entries(cases)) {
      const before = await everything(id)
      const answers: Array<[string, unknown]> = [
        ['update priority', await sara(alpha, 'task_update', { task_id: id, priority: 'low' })],
        ['update title', await sara(alpha, 'task_update', { task_id: id, title: 'Anders' })],
        ['delete', await sara(alpha, 'task_delete', { task_id: id })],
      ]
      for (const status of ['todo', 'in_progress', 'review', 'done', 'cancelled']) {
        if (status !== before.status) answers.push([`move ${status}`, await move(alpha, id, status)])
      }
      for (const [which, answer] of answers) {
        expect(JSON.stringify(answer), `${name}: ${which}`).not.toMatch(/"status":"(updated|deleted|success)"/u)
      }
      // Not refused by accident: the plain ways end at this rule and say so.
      for (const which of ['update priority', 'delete', 'move cancelled']) {
        // What an employee has created is not deleted from the chat anyway; that barrier comes first.
        const earlier = which === 'delete' && name === 'Eingang, proposed by an employee'
        expect(JSON.stringify(answers.find(([key]) => key === which)?.[1]), `${name}: ${which}`).toMatch(earlier ? /task_requester_unverified/u : waits)
      }
      expect(await everything(id), name).toEqual(before)
    }
  }, 180_000)

  it('does not stop SARA at an order that waits for nobody', async () => {
    const x = await linkedOrder()
    expect(await sara(alpha, 'task_update', { task_id: x, priority: 'high' })).toMatchObject({ status: 'updated' })
    expect(await move(alpha, x, 'in_progress')).toMatchObject({ status: 'success' })
  })
  async function linkedOrder(): Promise<string> {
    const { rows } = await admin.query(`SELECT id FROM task WHERE tenant_id = $1 AND order_no IS NOT NULL AND status = 'todo'
      AND NOT EXISTS (SELECT 1 FROM task_link l WHERE l.task_id = task.id) LIMIT 1`, [alpha.tenantId])
    // Released, so beginning needs no decision of the owner.
    const topic = await insert('work_topic', { tenant_id: alpha.tenantId, name: 'Freigegeben', released_at: new Date(), released_by_user_profile_id: alpha.userId })
    await admin.query('UPDATE task SET milestone_id = NULL, work_topic_id = $2 WHERE id = $1', [rows[0].id, topic.id])
    return rows[0].id
  }
})
