import { createHash, randomUUID } from 'node:crypto'

import { ATOMIC_CONTEXT_READ_PROFILES, getAtomicContextProfileContract } from '../../services/atomic-units/AtomicContextProfileContract'
import { OBJECT_WIKI_PROJECTION_CAPABILITY_ID, OBJECT_WIKI_PROJECTION_CAPABILITY_VERSION } from '../../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { admin, insert, unit, writeExample, type Tenant } from '../work/work-fixture'

/** One word per kind that occurs nowhere else, and one word to search for that is no marker: routes repeat the question. */
export const marks = { record: 'zqrecordmarke', comment: 'zqcommentmarke', mail: 'zqmailmarke', chat: 'zqchatmarke', event: 'zqterminmarke', file: 'zqdateimarke', knowledge: 'zqwissenmarke', run: 'zqlaufmarke' }
export type Kind = keyof typeof marks
const text = (kind: Kind) => `Quarzhafen ${marks[kind]}`
export const kindsIn = (body: string) => (Object.keys(marks) as Kind[]).filter(kind => body.toLowerCase().includes(marks[kind]))

/** The IDs of Anna's things by name. */
export const id: Record<string, string> = {}
let anna: Tenant

async function ref(type: string, objectId: string, scope: 'tenant' | 'scope' = 'tenant') {
  const hash = createHash('sha256').update(objectId).digest()
  const { rows } = await admin.query(
    `INSERT INTO object_ref (tenant_id, object_type, object_id, source_kind, source_hash, no_ai_usage, owner_user_id, visibility_scope, source_provider, source_account_id)
     VALUES ($1, $2, $3, 'user_created', $4, false, $5, $6, $7, $8) ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET source_hash = excluded.source_hash,
     owner_user_id = excluded.owner_user_id, visibility_scope = excluded.visibility_scope RETURNING id`,
    [anna.tenantId, type, objectId, hash.toString('hex'), anna.userId, scope, ...(/^email|^calendar/u.test(type) ? ['google', id.account] : [null, null])])
  return { ref: rows[0].id as string, hash }
}

/** Reading knowledge is a capability a workspace is opened for. */
async function openKnowledge() {
  const capabilities = new Map(ATOMIC_CONTEXT_READ_PROFILES.map(name => getAtomicContextProfileContract(name)).map(profile => [profile.rolloutCapabilityId, profile.rolloutCapabilityVersion as string]))
  capabilities.set(OBJECT_WIKI_PROJECTION_CAPABILITY_ID, OBJECT_WIKI_PROJECTION_CAPABILITY_VERSION)
  for (const [capability, version] of capabilities) {
    await insert('tool_broker_capability_rollout_decision', {
      tenant_id: anna.tenantId, capability_id: capability, capability_version: version, idempotency_key: randomUUID(), to_stage: 'default', decision: 'applied',
      reason: 'TEST member privacy', decision_hash: createHash('sha256').update(randomUUID()).digest('hex'), evidence_json: { schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: {
        operator_activation_opt_in: true, operator_activation_allowed: true, operator_activation_scorecard_required: false,
        target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default' } },
    })
  }
}

/** SARA's stored work on an object: a session with a run and one tool call whose result is the content. */
async function saraRun(kind: 'chat_thread' | 'task', about: string, content: string) {
  const own = { tenant_id: anna.tenantId }
  const [session, run, step] = [randomUUID(), randomUUID(), randomUUID()]
  await insert('agent_session', { ...own, id: session, session_type: kind === 'task' ? 'task' : 'chat', source_entity_type: kind, source_entity_id: about, agent_id: anna.agents.sara })
  await insert('agent_session_run', { ...own, id: run, session_id: session, started_at: new Date(), finished_at: new Date() })
  await insert('agent_session_step', { ...own, id: step, session_id: session, run_id: run, step_index: 1, tool_call_id: 'call-1', tool_key: 'workspace_read',
    handler_kind: 'read', input_json: { question: content }, normalized_input_json: { question: content }, result_json: { tool_result: JSON.stringify({ records: [{ text: content }] }) }, result_status: 'success' })
  return { session, run, step }
}

export async function writeContent(owner: Tenant) {
  anna = owner
  // Triggers of the mail and contact tables ask for the workspace of the connection.
  const connections = await Promise.all([admin.connect(), admin.connect()])
  for (const connection of connections) {
    await connection.query(`SELECT set_config('app.tenant_id', $1, false), set_config('app.user_id', $2, false)`, [anna.tenantId, anna.userId])
    connection.release()
  }
  const own = { tenant_id: anna.tenantId }, mine = { ...own, user_id: anna.userId }, now = new Date()
  await openKnowledge()
  id.tenant = anna.tenantId
  id.user = anna.userId
  id.hat = anna.hatId
  id.agent = anna.agents.sara
  id.account = (await insert('integration_account', { ...mine, account_label: 'Anna', provider: 'google', provider_account_id: randomUUID(), status: 'active',
    enabled_products: { mail: true, calendar: true, contacts: true } })).id
  const google = { source_provider: 'google', source_account_id: id.account }

  id.mailThread = (await insert('email_thread', { ...mine, ...google, source_object_id: randomUUID(), last_message_at: now, subject_canonical: text('mail'), ai_summary: text('mail') })).id
  id.mail = (await insert('email_message', { ...mine, ...google, source_object_id: randomUUID(), thread_id: id.mailThread, subject: text('mail'), subject_raw: text('mail'),
    subject_normalized: text('mail'), snippet: text('mail'), body_text: text('mail'), body_clean_text: text('mail'), ai_summary: text('mail'), from_name: 'Quarzhafen',
    from_email_norm: 'post@quarzhafen.invalid', from_addr: { email: 'post@quarzhafen.invalid' }, direction: 'inbound', sent_at: now, received_at: now, message_kind: 'received' })).id
  const group = { ...own, thread_ids: JSON.stringify([id.mailThread]), thread_count: 1, message_count: 1 }
  id.cohort = (await insert('communication_cohort', { ...group, cohort_key: text('mail'), cohort_type: 'person', first_seen_at: now, last_seen_at: now, dominant_topics: JSON.stringify([text('mail')]) })).id
  id.workstream = (await insert('communication_workstream', { ...group, workstream_key: text('mail'), title: text('mail'), last_activity_at: now })).id
  await insert('participant_graph_edge', { ...own, node_a_type: 'email', node_a_id: `${marks.mail}@quarzhafen.invalid`, node_b_type: 'internal_user', node_b_id: anna.userId,
    first_interaction_at: now, last_interaction_at: now, message_count: 1, thread_count: 1 })
  await insert('thread_participant', { id: randomUUID(), thread_id: id.mailThread, email_norm: 'post@quarzhafen.invalid', role: 'from' })
  id.asset = (await insert('assets', { ...own, owner_id: anna.userId, original_filename: `${text('file')}.txt`, title: text('file'), mime: 'text/plain', current_version: 1, status: 'ready' })).id
  id.version = (await insert('asset_versions', { asset_id: id.asset, version_number: 1, storage_path: `x/${id.asset}`, filename: `${text('file')}.txt`, mime: 'text/plain', created_by: anna.userId })).id
  await insert('asset_text', { asset_version_id: id.version, text_plain: text('file'), text_source: 'txt' })
  id.attachment = (await insert('email_attachment', { ...mine, ...google, email_message_id: id.mail, source_object_id: randomUUID(), filename: `${text('file')}.txt`, asset_id: id.asset, asset_version_id: id.version })).id
  await insert('asset_sources', { asset_id: id.asset, source_provider: 'google', source_account_id: id.account, source_object_id: randomUUID(), source_parent_type: 'email_message', source_parent_id: id.mail })

  id.calendar = (await insert('external_container', { ...mine, ...google, product: 'calendar', container_type: 'calendar', source_container_id: randomUUID(), name: text('event') })).id
  id.event = (await insert('calendar_event', { ...mine, ...google, calendar_container_id: id.calendar, source_object_id: randomUUID(), title: text('event'), description: text('event'),
    start_time: new Date(now.getTime() + 3_600_000), end_time: new Date(now.getTime() + 7_200_000) })).id

  id.contact = (await insert('contact', { ...own, first_name: 'Quarzhafen', last_name: 'Kontakt', contacts: { email: 'post@quarzhafen.invalid' } })).id
  id.company = (await insert('company', { ...own, name: 'Quarzhafen' })).id
  id.initiative = (await insert('initiative', { ...own, hat_id: anna.hatId, name: 'Quarzhafen', owner_user_profile_id: anna.userId })).id
  id.board = (await insert('task_board', { ...own, name: 'Quarzhafen', owner_type: 'initiative', initiative_id: id.initiative })).id
  id.task = (await insert('task', { ...own, hat_id: anna.hatId, board_id: id.board, title: 'Quarzhafen', status: 'todo', assigned_agent_id: anna.agents.sara })).id
  // Projects and orders are shared, so they carry no marker.
  const work = await writeExample(anna)
  Object.assign(id, { project: work.project.id, topic: work.topics.nav.id, milestone: work.milestone.id, order: work.orders.one.id })
  await insert('contact_candidate', { ...mine, hat_id: anna.hatId, email_norm: `${marks.mail}@quarzhafen.invalid`, display_name: text('mail') })

  id.importCandidate = (await insert('contact_email_import_candidate', { ...mine, email_norm: 'post@quarzhafen.invalid', last_email_message_id: id.mail, last_subject: text('mail'), last_snippet: text('mail') })).id

  id.chat = (await insert('chat_threads', { ...own, owner_user_id: anna.userId, visibility: 'private', title: text('chat') })).id
  id.message = (await insert('chat_messages', { thread_id: id.chat, role: 'user', content: text('chat'), ai_context_enabled: true })).id
  await insert('chat_messages', { thread_id: id.chat, role: 'assistant', content: text('chat'), ai_context_enabled: true })
  const chat = await saraRun('chat_thread', id.chat, text('run'))
  Object.assign(id, { chatSession: chat.session, chatRun: chat.run, chatStep: chat.step })
  const done = await saraRun('task', id.task, `${text('run')} ${text('mail')}`)
  Object.assign(id, { taskSession: done.session, taskRun: done.run, taskStep: done.step })

  // Knowledge from the private chat, about the chat and about Anna.
  const message = await ref('chat_message', id.message, 'scope'), thread = await ref('chat_thread', id.chat, 'scope'), self = await ref('user', anna.userId, 'scope')
  Object.assign(id, { chatRef: thread.ref, userRef: self.ref, messageRef: message.ref })
  id.unit = await unit(anna, 'decision', text('knowledge'), message, true, thread)
  id.userUnit = await unit(anna, 'constraint', text('knowledge'), message, true, self)
  const about = { primary_entity_type: 'email_message', primary_entity_id: id.mail, is_current: true }
  await insert('atomic_unit_projection_writer_control', { ...own, object_family: 'email_message', capability_id: 'test', capability_version: '1', decision_id: randomUUID(), decision_revision: '1', reason: 'Test' })
  id.record = (await insert('ai_knowledge_record', { ...own, id: randomUUID(), ...about, record_type: 'email_summary', generation_mode: 'auto', title: text('knowledge'), summary_short: text('knowledge') })).id

  // What was prepared from mail and calendar.
  for (const [type, objectId, kind] of [['email_message', id.mail, 'mail'], ['email_thread', id.mailThread, 'mail'], ['calendar_event', id.event, 'event'], ['asset', id.asset, 'file']] as const) {
    const object = await ref(type, objectId)
    id[`${type}Ref`] = object.ref
    const prepared = { ...own, object_ref_id: object.ref, source_hash: object.hash.toString('hex') }
    await admin.query('DELETE FROM prepared_object_projection WHERE object_ref_id = $1', [object.ref])
    await admin.query('DELETE FROM prepared_object_metadata WHERE object_ref_id = $1', [object.ref])
    await insert('prepared_object_metadata', { ...prepared, object_type: type, object_id: objectId, title: text(kind), short_summary: text(kind), agentic_summary: text(kind) })
    await insert('prepared_object_projection', { ...prepared, projection_key: 'agent_context_v1', projection_payload: { title: text(kind), summary_short: text(kind) } })
  }

  // A routine of Anna with the result of one run.
  id.automation = (await insert('automation', { ...own, name: 'Quarzhafen', created_by: anna.userId, signoff_user_id: anna.userId })).id
  await insert('automation_trigger', { automation_id: id.automation, trigger_type: 'manual' })
  const trace = randomUUID()
  id.automationRun = (await insert('automation_run', { ...own, automation_id: id.automation, trace_id: trace, status: 'success', user_id: anna.userId, started_at: now, finished_at: now })).id
  await insert('workflow_result_artifact', { ...own, automation_run_id: id.automationRun, artifact_type: 'summary', summary_text: text('run'), content_json: { text: text('run') } })
  await insert('automation_run_result_snapshot', { ...own, automation_id: id.automation, automation_run_id: id.automationRun, trace_id: trace, status: 'success', result_json: { summary: text('run') } })
  await insert('action_log', { ...own, hat_id: anna.hatId, trace_id: trace, source: 'automation', actor_type: 'user', actor_id: anna.userId, intent_json: {}, result_json: { text: text('run') }, status: 'success' })

  id.brokerRun = (await insert('tool_broker_run', { ...own, idempotency_key: randomUUID(), capability_id: 'workspace.read', capability_version: '2.0.0', normalized_schema_version: '1',
    requested_by: anna.userId, status: 'completed', result_json: { records: [{ text: text('run') }] } })).id
  await insert('tool_broker_run', { ...own, idempotency_key: randomUUID(), capability_id: 'workspace.read', capability_version: '2.0.0', normalized_schema_version: '1', surface: 'task',
    requested_by: anna.userId, agent_session_id: id.taskSession, agent_session_run_id: id.taskRun, status: 'completed', result_json: { records: [{ text: text('run') }] } })
  id.planRun = (await insert('workplanner_run', { ...own, requested_by: anna.userId, idempotency_key: randomUUID(), capability_id: 'test', capability_version: '1', plan_version: '1', status: 'completed',
    final_result_json: { text: text('run') } })).id
  id.agenticRun = (await insert('agent_runs', { ...own, created_by: anna.userId, goal: text('run') })).id
  id.buildRun = (await insert('agent_runs', { ...own, created_by: anna.userId, goal: text('run'), run_type: 'capability_build', outputs_summary: { failure_message: text('run') } })).id
  id.send = (await insert('outbound_send', { ...mine, source_account_id: id.account, provider: 'google', from_addr: { email: 'anna@quarzhafen.invalid' }, subject: text('mail') })).id
  id.artifact = (await insert('artifact_instance', { ...own, owner_user_id: anna.userId, public_id: `test-${randomUUID()}`, artifact_type: 'document', title: text('file') })).id
  id.researchRun = (await insert('evidence_research_run', { ...mine, idempotency_key: randomUUID(), question: text('run'), status: 'completed' })).id
  id.dossier = (await insert('evidence_dossier', { ...own, dossier_key: randomUUID(), dossier_version: '1', case_type: 'test', goal: text('run'), requested_by: anna.userId })).id
  id.notification = (await insert('user_notification', { ...mine, type: 'test', severity: 'info', title: text('chat'), body: text('chat'), dedupe_key: randomUUID() })).id
  id.draft = (await insert('outbound_draft', { ...mine, body_text: text('mail'), subject: text('mail') })).id
  id.capture = (await insert('work_capture', { ...own, owner_user_id: anna.userId, client_request_id: randomUUID(), raw_text: text('file') })).id
}
