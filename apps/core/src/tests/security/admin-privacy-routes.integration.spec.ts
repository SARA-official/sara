import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  const key = () => crypto.randomUUID().replaceAll('-', '').repeat(2)
  Object.assign(process.env, {
    SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE: 'true', API_KEY_ENCRYPTION_KEY: key(),
    ENCRYPTION_KEY: key(), AGENT_RUNTIME_DURABILITY_ENABLED: 'true',
    SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema', SARA_BOARD_MEMBERSHIP_MODE: 'membership',
  })
})

import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { createServer } from '../../server'
import { admin, insert, newPerson, newTenant, type Person, type Tenant } from '../work/work-fixture'
import { id, kindsIn, marks, writeContent } from './member-privacy-fixture'

let app: FastifyInstance
let owner: Tenant
let operator: Person
const block = randomUUID()
const attachmentWord = 'zqattachmentname'
const runtime = '/api/system/agent-runtime'
const routing = '/api/system/routing-workbench/records'

beforeAll(async () => {
  expect(env.DATABASE_URL).toContain('sara_app')
  owner = await newTenant('TEST admin privacy')
  operator = await newPerson(owner.tenantId, 'Test administrator', 'admin')
  await writeContent(owner)
  // The mail search vector indexes the attachment filename. Give that field its own marker
  // so the grant never excuses disclosure of asset text or a separate private file.
  await admin.query('UPDATE email_attachment SET filename = $1 WHERE tenant_id = $2 AND id = $3',
    [attachmentWord + '.txt', owner.tenantId, id.attachment])
  const interaction = await insert('interaction', { tenant_id: owner.tenantId, hat_id: owner.hatId,
    channel: 'email', timestamp_start: new Date() })
  id.followup = (await insert('ai_proposal', { tenant_id: owner.tenantId, hat_id: owner.hatId,
    interaction_id: interaction.id, agent_id: owner.agents.sara, type: 'next_action', status: 'proposed',
    title: 'Quarzhafen ' + marks.mail, original_text: marks.mail,
    performance_metrics: { source_entity_type: 'email_message', source_entity_id: id.mail },
  })).id
  await insert('agent_session_context_block', {
    id: block, tenant_id: owner.tenantId, session_id: id.chatSession,
    block_type: 'transcript_summary', content: marks.chat,
  })
  await admin.query(`UPDATE agent_session_run SET error_json = $1, tool_scope_snapshot_json = $2
    WHERE tenant_id = $3 AND id = $4`, [{ code: 'TEST_ERROR', message: marks.run },
    { tools: [], description: marks.run }, owner.tenantId, id.chatRun])
  await admin.query(`UPDATE agent_session_run SET tool_scope_snapshot_json = $1 WHERE tenant_id = $2 AND id = $3`,
    [{ run_principal: { user_id: owner.userId } }, owner.tenantId, id.taskRun])
  for (const [table, run] of [['tool_broker_run', id.brokerRun], ['workplanner_run', id.planRun]]) {
    await admin.query(`UPDATE ${table} SET status_message = $1, metrics_json = $2, coverage_json = $3
      WHERE tenant_id = $4 AND id = $5`, [marks.run, { duration_ms: 123, detail: marks.run },
      { query: marks.run, count: 7 }, owner.tenantId, run])
  }
  const progress = { tenant_id: owner.tenantId, category: 'terminal', event_type: 'completed',
    status: 'completed', safe_detail_json: { text: marks.run }, coverage_json: { label: marks.run } }
  await insert('workplanner_event', { ...progress, run_id: id.planRun })
  await insert('tool_broker_progress_event', { ...progress, broker_run_id: id.brokerRun })
  await insert('evidence_research_event', { tenant_id: owner.tenantId, run_id: id.researchRun,
    event_type: 'completed', status: 'completed', label: marks.run, detail: marks.run, payload_json: { text: marks.run } })
  app = await createServer()
  await app.ready()
}, 120_000)

afterAll(async () => {
  await app?.close()
  await closeDatabase()
  await admin.end()
})

async function read(person: Person, url: string, payload?: object) {
  const response = await app.inject({ method: payload ? 'POST' : 'GET', url, headers: person.headers, payload })
  expect(response.statusCode, url).toBe(200)
  if (person === operator) {
    expect(kindsIn(response.body), url).toEqual([])
    expect(response.body, url).not.toContain(attachmentWord)
  }
  return response.json()
}

it('keeps state in search and bulk, never searches private fields and honors a mailbox grant', async () => {
  for (const [elementType, key, marker] of [['email', 'mail', marks.mail], ['calendar_event', 'event', marks.event],
    ['proposal', 'followup', marks.mail]] as const) {
    const url = `${routing}/search?elementType=${elementType}`
    const payload = { elementType, ids: [id[key]] }
    expect(JSON.stringify(await read(owner, url))).toContain(marker)
    expect(JSON.stringify(await read(owner, routing + '/bulk', payload))).toContain(marker)
    const result = await read(operator, url)
    expect(result.items[0]).toMatchObject({ id: id[key], content_restricted: true })
    expect((await read(operator, url + '&q=Quarzhafen')).items).toEqual([])
    const bulk = await read(operator, routing + '/bulk', payload)
    expect(bulk.items[0]).toMatchObject({ id: id[key], content_restricted: true })
    expect(bulk.items[0].record_json).toHaveProperty(elementType === 'email' ? 'received_at' : 'status')
  }
  expect((await read(operator, routing + '/bulk', { elementType: 'task', ids: [id.task] })).items[0].record_json.title).toBe('Quarzhafen')
  await insert('tenant_settings', { tenant_id: owner.tenantId, key: 'mailbox_read_grants',
    value: { owners: { [owner.userId]: [operator.userId] } } })
  try {
    for (const [url, payload] of [[routing + '/search?elementType=email&q=Quarzhafen', undefined],
      [routing + '/bulk', { elementType: 'email', ids: [id.mail] }],
      [routing + '/bulk', { elementType: 'proposal', ids: [id.followup] }]] as const) {
      const response = await app.inject({ method: payload ? 'POST' : 'GET', url, headers: operator.headers, payload })
      expect(response.statusCode).toBe(200)
      expect(kindsIn(response.body), url).toEqual(['mail'])
      if (payload?.elementType === 'email') {
        expect(response.json().items[0].record_json.search_vector).toContain(attachmentWord)
      } else {
        expect(response.body, url).not.toContain(attachmentWord)
      }
    }
  } finally {
    await admin.query("DELETE FROM tenant_settings WHERE tenant_id = $1 AND key = 'mailbox_read_grants'", [owner.tenantId])
  }
})

it('preserves session, run, error kind and step state without private titles, notes, snapshots or tool data', async () => {
  const trace = `${runtime}/trace/${id.chatSession}`
  const query = `?sessionId=${id.chatSession}`
  for (const [url, marker] of [[trace, marks.run], [trace + '?contextBlockId=' + block, marks.chat],
    [runtime + '/session-preview', marks.chat], [runtime + '/steps' + query, marks.run],
    [runtime + '/runs' + query, marks.run], [runtime + '/tool-registry' + query, marks.run],
    [runtime + '/steps?sessionId=' + id.taskSession, marks.mail]] as const) {
    expect(JSON.stringify(await read(owner, url)), url).toContain(marker)
    await read(operator, url)
  }
  const runs = await read(operator, runtime + '/runs')
  expect(runs.runs.find((run: { id: string }) => run.id === id.chatRun)).toMatchObject({
    source_href: null, content_restricted: true, status: 'failed',
  })
  const result = await read(operator, trace)
  expect(result.session.status).toBeTruthy()
  expect(result.runs[0].error_json.code).toBe('TEST_ERROR')
  expect(result.steps[0].result_status).toBe('success')
  expect(result.context_blocks_total).toBe(1)
})

it('keeps research state without the question or an export of the private report', async () => {
  const url = '/api/evidence-research/runs/' + id.researchRun
  expect((await read(owner, url)).question).toContain(marks.run)
  expect(await read(operator, url)).toMatchObject({ status: 'completed', content_restricted: true })
  expect(await read(operator, url + '/events')).toHaveProperty('events')
  const response = await app.inject({ method: 'POST', url: url + '/exports', headers: operator.headers, payload: {} })
  expect(response.statusCode).toBe(403)
})

it.each([['tool-broker', 'brokerRun'], ['workplanner', 'planRun']])(
  'retains %s timing and counts without status text or nested content', async (surface, key) => {
    const url = `/api/${surface}/runs/${id[key]}`
    expect((await read(owner, url)).status_message).toBe(marks.run)
    expect(await read(operator, url)).toMatchObject({ status: 'completed', content_restricted: true,
      metrics: { duration_ms: 123 }, coverage: { count: 7 } })
    if (surface === 'workplanner') expect(await read(operator, url + '/events')).toHaveProperty('events')
  }
)

it('keeps the write proposal state but only its requester sees the preview and target', async () => {
  const tenant_id = owner.tenantId
  const hash = 'a'.repeat(64)
  const snapshot = await insert('tool_broker_capability_graph_snapshot', {
    tenant_id, schema_version: '1', source_fingerprint: hash, graph_hash: hash, manifest_hash: hash,
  })
  const connection = await insert('uconnector_connection', {
    tenant_id, display_name: 'Test', base_url: 'https://test.invalid', auth_mode: 'bearer',
  })
  const now = new Date().toISOString()
  const proposal = await insert('tool_broker_write_proposal', {
    tenant_id, created_by_type: 'agent', created_by_id: owner.agents.sara,
    origin_json: { requested_by_user_id: owner.userId }, origin_hash: hash,
    capability_id: 'test.create', capability_version: '1', capability_graph_snapshot_id: snapshot.id,
    capability_graph_hash: hash, provider_key: marks.mail, connection_id: connection.id, resource_key: 'records',
    action_key: 'record.create', risk_class: 'external', confirmation_policy_json: {
      hash, gate: 'proposal_required', explicit_human_confirmation_required: true,
    },
    policy_hash: hash, idempotency_key: randomUUID(), proposal_hash: hash, parameters_hash: hash,
    preconditions_hash: hash, preview_hash: hash, mechanics_hash: hash, preview_json: { summary: marks.run },
    mechanics_json: { kind: 'uconnector', connection_id: connection.id, activation_id: randomUUID(),
      operation_binding_id: randomUUID(), operation_role: 'create', credential_revision: 0,
      write_authorization_revision: 0, auth_config_fingerprint: null, activation_updated_at: now,
      binding_updated_at: now, provider_payload: {} },
    expires_at: new Date(Date.now() + 600_000),
  })
  const url = '/api/tool-broker/write-proposals/' + proposal.id
  expect((await read(owner, url)).write_proposal).toMatchObject({
    preview: { summary: marks.run }, target: { provider_key: marks.mail },
  })
  expect((await read(operator, url)).write_proposal).toMatchObject({
    status: 'awaiting_confirmation', content_restricted: true,
  })
})

it('matches a shared contact only against the calendar of the Knowledge Lab reader', async () => {
  // The participant trigger requires the tenant on this connection, including after pool turnover.
  await admin.query(`WITH scope AS MATERIALIZED (SELECT set_config('app.tenant_id', $2::uuid::text, true))
    INSERT INTO calendar_attendee (calendar_event_id, email)
    SELECT $1, contacts->>'email' FROM contact CROSS JOIN scope WHERE tenant_id = $2 AND id = $3`,
    [id.event, owner.tenantId, id.contact])
  for (const path of ['inventory', 'source-inventory']) {
    const url = `/api/knowledge-lab/contact/${id.contact}/${path}`
    const calendar = (inventory: { groups: Array<{ key: string }> }) =>
      inventory.groups.find(group => group.key === 'linked_calendar_events')
    const mine = (await read(owner, url)).inventory
    expect(calendar(mine)).toMatchObject({ count: 1, items: [
      { id: id.event, title: expect.stringContaining(marks.event), description: expect.stringContaining(marks.event) },
    ] })
    const other = (await read(operator, url)).inventory
    expect(other.contact.id).toBe(id.contact)
    expect(calendar(other)).toMatchObject({ count: 0, items: [] })
  }
})

it('keeps automation error type, state and times in settings logs without another person’s error text', async () => {
  const error = { code: 'WORKFLOW_AGENT_RUN_FAILED', message: marks.run, detail: { text: marks.mail } }
  await admin.query(`UPDATE automation_run SET status = 'failed', error = $1 WHERE tenant_id = $2 AND id = $3`,
    [error, owner.tenantId, id.automationRun])
  const log = async (viewer: Person) => (await read(viewer, '/api/users/settings/logs')).automation_logs
    .find((entry: { id: string }) => entry.id === id.automationRun)
  const mine = await log(owner)
  expect(mine).toMatchObject({ status: 'failed', error, started_at: expect.any(String), finished_at: expect.any(String) })
  expect(await log(operator)).toMatchObject({
    status: 'failed', started_at: mine.started_at, finished_at: mine.finished_at,
    error: { code: error.code }, content_restricted: true,
  })
})
