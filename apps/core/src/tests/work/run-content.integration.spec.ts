import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { advisorRoutes } from '../../routes/advisor'
import { autonomyRuntimeRoutes } from '../../routes/autonomy-runtime'
import { agenticRoutes } from '../../routes/agentic'
import { capabilityRoutes } from '../../routes/capabilities'
import { chatRunDetailsRoutes } from '../../routes/chat/run-details'
import { admin, insert, newApp, newPerson, newTenant, type Person, type Tenant } from './work-fixture'

/** What a run read is for the member whose rights it used; that it ran is for the workspace. */
let http: Awaited<ReturnType<typeof newApp>>
let tenant: Tenant
const run = randomUUID()
const silentRun = randomUUID()
const agenticRun = randomUUID()
const SECRET = `secret-${randomUUID()}`

beforeAll(async () => {
  tenant = await newTenant('TEST Run content')
  const own = { tenant_id: tenant.tenantId }
  const task = await insert('task', { ...own, hat_id: tenant.hatId, title: 'TEST task', status: 'todo' })
  const session = randomUUID()
  await insert('agent_session', { ...own, id: session, session_type: 'task', source_entity_type: 'task', source_entity_id: task.id,
    agent_id: tenant.agents.sara })
  for (const id of [run, silentRun]) {
    await insert('agent_session_run', { ...own, id, session_id: session, model_id: 'test-model', started_at: new Date(), finished_at: new Date() })
    await insert('agent_session_step', { ...own, id: randomUUID(), session_id: session, run_id: id, step_index: 0, tool_call_id: 'call',
      tool_key: 'workspace_read', handler_kind: 'internal', input_json: JSON.stringify({ query: SECRET }),
      result_json: JSON.stringify({ text: SECRET }) })
  }
  await insert('tool_broker_run', { ...own, idempotency_key: randomUUID(), capability_id: 'workspace.read', capability_version: '2.0.0',
    normalized_schema_version: '1', requested_by: tenant.member.userId, agent_session_id: session, agent_session_run_id: run,
    status: 'completed', surface: 'task' })
  await insert('agent_runs', { ...own, id: agenticRun, created_by: tenant.member.userId, run_type: 'capability_build',
    goal: SECRET, status: 'failed', created_at: new Date('2026-01-01T10:00:00Z'),
    updated_at: new Date('2026-01-01T10:00:03Z'), outputs_summary: { failure_message: SECRET } })
  http = await newApp(async (app) => {
    await app.register(advisorRoutes)
    await app.register(autonomyRuntimeRoutes)
    await app.register(chatRunDetailsRoutes)
    await app.register(agenticRoutes, { prefix: '/api/agentic' })
    await app.register(capabilityRoutes)
  })
})
afterAll(async () => { await http?.app.close(); await closeDatabase(); await admin.end() })

const get = (person: Person, url: string) => http.app.inject({ method: 'GET', url, headers: person.headers })

it('shows a colleague that the task run was there, without what it read', async () => {
  for (const id of [run, silentRun]) {
    const answer = await get(tenant, `/api/chat/runs/${id}/details`)
    expect(answer.statusCode, answer.body).toBe(200)
    expect(answer.body).not.toContain(SECRET)
    expect(answer.json()).toMatchObject({ content_hidden: true, run: { id }, model: { configured_model_id: 'test-model' },
      tools: { executed: [] }, sources: { reads: [] }, knowledge: { reads: [] } })
  }
  const colleague = await newPerson(tenant.tenantId, 'Test Colleague', 'user')
  expect((await get(colleague, `/api/agentic/runs/${agenticRun}/detail`)).statusCode).toBe(404)
  expect((await get(colleague, `/api/capabilities/runs/${agenticRun}/summary`)).statusCode).toBe(404)
})

it('shows workspace admins the state and duration of a colleague’s run without its contents', async () => {
  const detail = await get(tenant, `/api/agentic/runs/${agenticRun}/detail`)
  const summary = await get(tenant, `/api/capabilities/runs/${agenticRun}/summary`)
  for (const response of [detail, summary]) {
    expect(response.statusCode, response.body).toBe(200)
    expect(response.body).not.toContain(SECRET)
  }
  const times = { content_restricted: true, duration_ms: 3000,
    created_at: '2026-01-01T10:00:00.000Z', updated_at: '2026-01-01T10:00:03.000Z' }
  expect(detail.json().run).toMatchObject({ ...times, id: agenticRun, status: 'failed' })
  expect(summary.json().summary).toMatchObject({ ...times, run_id: agenticRun, run_status: 'failed' })
})

it('shows the member whose rights the run used what it did', async () => {
  const own = await get(tenant.member, `/api/chat/runs/${run}/details`)
  expect(own.statusCode, own.body).toBe(200)
  expect(own.json().content_hidden).toBeUndefined()
  expect(own.json().tools.executed).toHaveLength(1)
  const detail = await get(tenant.member, `/api/agentic/runs/${agenticRun}/detail`)
  expect(detail.statusCode, detail.body).toBe(200)
  expect(detail.body).toContain(SECRET)
  const summary = await get(tenant.member, `/api/capabilities/runs/${agenticRun}/summary`)
  expect(summary.statusCode, summary.body).toBe(200)
  expect(summary.body).toContain(SECRET)
})

it('keeps snapshots, events, consultations and replay personal, including within one workspace', async () => {
  const { id } = await insert('agent_runs', { tenant_id: tenant.tenantId, created_by: tenant.member.userId,
    goal: 'autonomy_tick:TEST', hat_id: tenant.hatId, inputs_snapshot: { candidate_snapshot: [SECRET] } })
  await insert('agent_events', { run_id: id, type: 'tick_started', payload: { title: SECRET } })
  const base = '/api/autonomy/runs'
  expect((await get(tenant, base)).json().runs).toContainEqual(expect.objectContaining({
    id, content_restricted: true, status: 'planning', duration_ms: expect.any(Number),
  }))
  expect((await get(tenant, `${base}/${id}/events`)).json().events).toMatchObject([
    { run_id: id, type: 'tick_started', status: 'pending', content_restricted: true },
  ])
  for (const url of [base, `${base}/${id}/events`]) {
    expect((await get(tenant.member, url)).body).toContain(SECRET)
    expect((await get(tenant, url)).body).not.toContain(SECRET)
  }
  const question = { run_id: id, question: 'TEST' }
  await http.call(tenant, 'POST', '/api/advisor/consult', question, 404)
  const own = await http.call(tenant.member, 'POST', '/api/advisor/consult', question)
  expect(own.recommendation).toContain('Run status:')
  await http.call(tenant, 'POST', `/api/agentic/runs/${id}/process`, {}, 404)
  await http.call(tenant, 'POST', `${base}/${id}/replay`, {}, 404)
  expect(await http.call(tenant.member, 'POST', `${base}/${id}/replay`, {})).toMatchObject({ replay_of_run_id: id })
})

it('keeps the original autonomy proposal text with each feed owner, before pagination', async () => {
  const own = { tenant_id: tenant.tenantId, hat_id: tenant.hatId }
  const texts = new Map<Person, string>()
  for (const person of [tenant.member, tenant]) {
    const interaction = await insert('interaction', {
      ...own, channel: 'email', timestamp_start: new Date(), direction: 'inbound',
    })
    const text = `TEST proposal ${randomUUID()}`
    texts.set(person, text)
    await insert('ai_proposal', {
      ...own, interaction_id: interaction.id, agent_id: tenant.agents.sara, type: 'email_draft',
      status: 'proposed', title: 'TEST', summary: 'TEST', original_text: text, actions: '[]', plan: '{}',
      auto_execute: false, performance_metrics: JSON.stringify({ source_feature: 'autonomy',
        source_route: '/feed', source_user_id: person.userId, source_entity_type: 'task', source_entity_id: randomUUID() }),
    })
  }
  for (const [person, other] of [[tenant.member, tenant], [tenant, tenant.member]] as const) {
    for (const query of ['', '?limit=1']) {
      const result = await get(person, '/api/autonomy/proposals' + query)
      expect(result.statusCode, result.body).toBe(200)
      expect(result.body).toContain(texts.get(person)!)
      expect(result.body).not.toContain(texts.get(other)!)
    }
  }
})
