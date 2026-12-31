import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { automationRoutes } from '../../routes/automations'
import { workflowBuilderRoutes } from '../../routes/workflow-builder'
import { admin, insert, newApp, newPerson, newTenant, type Person, type Tenant } from './work-fixture'

/** What a routine read and wrote is for its signoff person; that it exists and ran is for the workspace. */
let http: Awaited<ReturnType<typeof newApp>>
let tenant: Tenant
let signoff: Person
let maker: Person
let colleague: Person
const routine = { id: randomUUID(), run: randomUUID() }
const workflow = { id: randomUUID(), run: randomUUID() }
const byOther = { id: randomUUID(), run: randomUUID() }
const SECRET = `secret-${randomUUID()}`

async function ran(target: { id: string; run: string }, people: Record<string, unknown>, startedBy: Person) {
  const own = { tenant_id: tenant.tenantId }
  const trace = randomUUID()
  await insert('automation', { ...own, id: target.id, name: 'TEST routine', is_enabled: true, ...people })
  await insert('automation_trigger', { automation_id: target.id, trigger_type: 'schedule', schedule_cron: '0 7 * * *' })
  await insert('automation_run', { ...own, id: target.run, automation_id: target.id, trace_id: trace, status: 'success', user_id: startedBy.userId,
    run_kind: 'vorbereitung', planned_at: new Date(), finished_at: new Date(), error: JSON.stringify({ message: SECRET }),
    inputs_snapshot: JSON.stringify({ trigger: 'schedule', trigger_context: { misfire_summary: SECRET } }) })
  const run = { ...own, automation_run_id: target.run }
  await insert('automation_trace_event', { ...run, trace_id: trace, node_id: 'n', event_type: 'step', payload: JSON.stringify({ text: SECRET }) })
  await insert('workflow_result_artifact', { ...run, artifact_type: 'text', summary_text: SECRET, content_json: JSON.stringify({ text: SECRET }) })
  await insert('automation_run_result_snapshot', { ...run, automation_id: target.id, trace_id: trace, status: 'success',
    result_json: JSON.stringify({ text: SECRET }) })
}

beforeAll(async () => {
  tenant = await newTenant('TEST Routine content')
  colleague = tenant
  signoff = tenant.member
  maker = await newPerson(tenant.tenantId, 'Test Maker', 'user')
  // The list of routines makes the standard ones first; they need this employee.
  await insert('agent', { tenant_id: tenant.tenantId, name: 'SARA', display_name: 'SARA', role: 'project', status: 'active',
    agent_key: 'sara_chief_of_staff' })
  await ran(routine, { signoff_user_id: signoff.userId, created_by: maker.userId }, signoff)
  await ran(workflow, { created_by: maker.userId }, maker)
  await ran(byOther, { created_by: maker.userId }, colleague)
  http = await newApp(async (app) => {
    await app.register(automationRoutes, { prefix: '/api/automations' })
    await app.register(workflowBuilderRoutes)
  })
})
afterAll(async () => { await http?.app.close(); await closeDatabase(); await admin.end() })

async function read(person: Person, path: string) {
  const answer = await http.app.inject({ method: 'GET', url: `/api/${path}`, headers: person.headers })
  expect(answer.statusCode, `${path} ${answer.body}`).toBe(200)
  return answer
}
const paths = ({ id, run }: typeof routine) => [
  `automation-runs/${run}`, `automations/runs/${run}`, `automations/runs/${run}/trace`,
  `automations/${id}`, `automations/${id}/runs`, `automations/${id}/runs?limit=10&offset=0`,
]

it('gives a colleague and the maker of a signed-off routine no content, but the routine and its runs', async () => {
  for (const person of [colleague, maker]) {
    for (const path of paths(routine)) expect((await read(person, path)).body, path).not.toContain(SECRET)
  }
  for (const path of [...paths(workflow), 'automations']) {
    expect((await read(colleague, path)).body, path).not.toContain(SECRET)
  }
  expect((await read(colleague, `automation-runs/${routine.run}`)).json()).toMatchObject({
    content_hidden: true, items: [], trace_events: [], run: { id: routine.run, status: 'success' } })
  // Somebody else started this one: it worked with his rights, so the maker does not read it.
  for (const path of paths(byOther)) expect((await read(maker, path)).body, path).not.toContain(SECRET)
  const list = (await read(colleague, 'automations')).json()
  expect(list.find((row: { id: string }) => row.id === routine.id)).toMatchObject({
    name: 'TEST routine', is_enabled: true, cycle_status: 'vorbereitet', preparation_summary: null,
    last_run: { id: routine.run, status: 'success' } })
  const page = (await read(colleague, `automations/${routine.id}/runs?limit=10&offset=0`)).json()
  expect(page.items).toMatchObject([{ id: routine.run, status: 'success', trigger: 'schedule' }])
})

it('gives the signoff person all of it, and the maker his workflow without a signoff person', async () => {
  for (const path of paths(routine)) expect((await read(signoff, path)).body, path).toContain(SECRET)
  for (const path of paths(workflow)) expect((await read(maker, path)).body, path).toContain(SECRET)
  const list = (await read(signoff, 'automations')).json()
  expect(list.find((row: { id: string }) => row.id === routine.id).preparation_summary).toBe(SECRET)
})

it('shares creator-run results with the chosen signer without handing over the routine', async () => {
  const members = (await read(maker, 'automations/routines/signers')).json()
  expect(members.map((member: { user_id: string }) => member.user_id)).toEqual(
    expect.arrayContaining([maker.userId, signoff.userId, colleague.userId]))
  const payload = { name: 'TEST delegated', text: 'TEST routine', cadence: { kind: 'hourly' }, is_enabled: false }
  const url = '/api/automations/routines'
  const created = await http.app.inject({ method: 'POST', url, headers: maker.headers,
    payload: { ...payload, signoff_user_id: signoff.userId } })
  expect(created.statusCode, created.body).toBe(201)
  expect(created.json()).toMatchObject({ created_by: maker.userId, signoff_user_id: signoff.userId })
  const base = `/api/automations/${created.json().id}`
  const edited = await http.app.inject({ method: 'PATCH', url: base + '/routine', headers: maker.headers,
    payload: { text: 'TEST changed' } })
  expect(edited.statusCode, edited.body).toBe(200)
  expect(edited.json()).toMatchObject({ created_by: maker.userId, signoff_user_id: signoff.userId })
  for (const [method, path, body] of [['PATCH', 'routine', { text: 'TEST' }], ['POST', 'compile', {}],
    ['POST', 'publish', {}], ['POST', 'run', {}]] as const) {
    const reply = await http.app.inject({ method, url: base + '/' + path, headers: signoff.headers, payload: body })
    expect(reply.statusCode, reply.body).toBe(404)
  }
  const delegated = { id: randomUUID(), run: randomUUID() }
  await ran(delegated, { signoff_user_id: signoff.userId, created_by: maker.userId }, maker)
  for (const path of paths(delegated)) {
    expect((await read(signoff, path)).body, path).toContain(SECRET)
    expect((await read(colleague, path)).body, path).not.toContain(SECRET)
  }
})

it('allows self-signing and editing, never another member changing the graph or running it', async () => {
  const payload = { name: 'TEST self-signing', text: 'TEST routine', cadence: { kind: 'hourly' }, is_enabled: false }
  const url = '/api/automations/routines'
  const own = await http.app.inject({ method: 'POST', url, headers: signoff.headers, payload })
  expect(own.statusCode, own.body).toBe(201)
  expect(own.json()).toMatchObject({ created_by: signoff.userId, signoff_user_id: signoff.userId })
  const base = `/api/automations/${own.json().id}`
  const changed = await http.app.inject({ method: 'PATCH', url: base + '/routine', headers: signoff.headers,
    payload: { text: 'TEST updated' } })
  expect(changed.statusCode, changed.body).toBe(200)
  const graph = (await read(signoff, base.slice(5) + '/graph')).json().graph
  const overwrite = await http.app.inject({ method: 'PUT', url: base + '/graph', headers: maker.headers, payload: { graph } })
  expect(overwrite.statusCode, overwrite.body).toBe(404)
  for (const path of ['compile', 'publish', 'run']) {
    const reply = await http.app.inject({ method: 'POST', url: base + '/' + path, headers: maker.headers, payload: {} })
    expect(reply.statusCode, reply.body).toBe(404)
  }
})

it('stops a signed schedule after its creator leaves without running, rewriting or deleting it', async () => {
  // The creator still has a profile in another workspace, but no membership here.
  const former = await newTenant('TEST Former home')
  const other = await newPerson(tenant.tenantId, 'Test Peer', 'user')
  const next = new Date('2027-01-03T08:00:00.000Z')
  for (const person of [tenant, signoff]) {
    for (const [method, suffix] of [
      ['POST', '/disable'], ['PATCH', ''], ['POST', '/publish'], ['PATCH', '/routine'],
    ] as const) {
      const target = { id: randomUUID(), run: randomUUID() }
      await ran(target, { created_by: former.userId, signoff_user_id: signoff.userId }, former)
      await admin.query('update automation_trigger set cadence = $1, next_run_at = $2 where automation_id = $3',
        [{ kind: 'hourly' }, next, target.id])
      const base = '/api/automations/' + target.id
      const before = await http.call(person, 'GET', base)
      expect(before).toMatchObject({ can_disable: true, is_enabled: true, trigger: { next_run_at: next.toISOString() } })
      expect(JSON.stringify(before).includes(SECRET)).toBe(person === signoff)
      await http.call(other, 'POST', base + '/publish', { is_enabled: false }, 404)
      await http.call(person, 'PATCH', base + '/routine', { is_deleted: true }, 404)
      await http.call(person, 'PATCH', base + '/routine', { is_enabled: false, text: 'TEST rewrite' }, 404)
      await http.call(person, 'POST', base + '/publish', { is_enabled: false, enable_writes: true }, 404)
      const payload = suffix === '/disable' ? undefined : suffix === '/publish'
        ? { is_enabled: false, dry_run_only: true, enable_writes: false } : { is_enabled: false }
      const result = await http.call(person, method, base + suffix, payload)
      if (person === tenant) expect(JSON.stringify(result)).not.toContain(SECRET)
      await http.call(person, 'POST', base + '/publish', { is_enabled: true }, 404)
      await http.call(person, 'POST', base + '/run', {}, 404)
      const after = await http.call(person, 'GET', base)
      expect(after).toMatchObject({ is_enabled: false, created_by: former.userId, signoff_user_id: signoff.userId,
        name: before.name, trigger: before.trigger, dry_run_only: true, enable_writes: false, is_deleted: false })
      expect(after.recent_runs).toEqual(before.recent_runs)
    }
  }
})
