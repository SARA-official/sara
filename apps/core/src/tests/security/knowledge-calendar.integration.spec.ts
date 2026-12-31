import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { env } from '../../config/env'
import { closeDatabase } from '../../config/database'
import { knowledgeRoutes } from '../../routes/knowledge'
import { admin, insert, newApp, newTenant, type Person, type Tenant } from '../work/work-fixture'

let workspace: Tenant
let api: Awaited<ReturnType<typeof newApp>>
const marker = 'CalScopeTest'
const base = '/api/knowledge'
const entity = (id: string) => base + '/entity/calendar_event/' + id
const records: { event: string; id: string; calendar: string }[] = []

beforeAll(async () => {
  expect(env.DATABASE_URL.includes('sara_app')).toBe(true)
  workspace = await newTenant('TEST calendar knowledge')
  const tenant_id = workspace.tenantId
  await admin.query("SELECT set_config('app.tenant_id',$1,false)", [tenant_id])
  // Exercise the real deterministic writer without a provider or outbound requests.
  await insert('tenant_settings', { tenant_id, key: 'ai_runtime',
    value: { knowledge_generation_enabled: false, knowledge_embeddings_enabled: false } })
  await insert('atomic_unit_projection_writer_control', { tenant_id, object_family: 'calendar_event',
    capability_id: 'atomic-units.compatibility.calendar_event', capability_version: '1.0.0', decision_id: randomUUID(), decision_revision: '1', reason: 'Test' })
  for (const person of [workspace, workspace.member]) {
    const own = { tenant_id, user_id: person.userId }
    const account = await insert('integration_account', { ...own, account_label: marker,
      provider: 'google', provider_account_id: randomUUID(), status: 'active' })
    const source = { ...own, source_account_id: account.id, source_provider: 'google' }
    for (const accessRole of ['owner', 'reader']) {
      const calendar = await insert('external_container', { ...source, product: 'calendar', container_type: 'calendar',
        source_container_id: randomUUID(), name: marker, attributes: { accessRole } })
      const event = await insert('calendar_event', { ...source, calendar_container_id: calendar.id,
        source_object_id: randomUUID(), title: marker, start_time: new Date(), end_time: new Date(Date.now() + 3600000) })
      const record = await insert('ai_knowledge_record', { tenant_id, id: randomUUID(), record_type: 'calendar_event_summary',
        generation_mode: 'auto', primary_entity_type: 'calendar_event', primary_entity_id: event.id,
        is_current: true, title: marker, summary_short: marker })
      await insert('ai_knowledge_link', { id: randomUUID(), tenant_id, knowledge_record_id: record.id,
        entity_type: 'calendar_event', entity_id: event.id, is_primary: true, relation_type: 'primary_scope' })
      records.push({ event: event.id, id: record.id, calendar: calendar.id })
    }
  }
  api = await newApp(app => knowledgeRoutes(app))
})

afterAll(async () => { await api?.app.close(); await closeDatabase(); await admin.end() })

async function origins(person: Person) {
  const page = await api.call(person, 'GET', base + '/overview?origin_family=calendar_event')
  return page.record_origins.records.map((r: { id: string }) => r.id).sort()
}

for (const role of ['admin', 'member'] as const) {
  it('lists, counts and retrieves only own and provider-shared events for the ' + role, async () => {
    const person = role === 'admin' ? workspace : workspace.member
    const visible = role === 'admin' ? records.slice(0, 2) : records.slice(2)
    const expected = visible.map(row => row.id).sort()
    expect(await origins(person)).toEqual(expected)
    const { overview } = await api.call(person, 'GET', base + '/overview')
    expect(overview.total_records).toBe(2)
    expect(overview.by_primary_entity_type).toMatchObject([{ key: 'calendar_event', current_records: 2 }])
    const { results } = await api.call(person, 'POST', base + '/retrieve', { query: marker })
    expect(results.map((r: { knowledgeRecordId: string }) => r.knowledgeRecordId).sort()).toEqual(expected)
  })

  it('checks record and entity reads for the ' + role, async () => {
    const person = role === 'admin' ? workspace : workspace.member
    for (const [index, row] of records.entries()) {
      const allowed = (index < 2) === (role === 'admin')
      const detail = await api.call(person, 'GET', base + '/records/' + row.id, undefined, allowed ? 200 : 404)
      if (allowed) expect(detail.record.id).toBe(row.id)
      const list = await api.call(person, 'GET', entity(row.event))
      expect(list.records).toHaveLength(allowed ? 1 : 0)
    }
  })
}

it('rechecks disabled, deleted and NoAI sources after generation', async () => {
  const [own, shared] = records
  await admin.query("UPDATE external_container SET owner_settings='{\"enabled\":false}' WHERE id=$1", [shared!.calendar])
  expect(await origins(workspace)).toEqual([own!.id])
  await admin.query("UPDATE external_container SET owner_settings='{}' WHERE id=$1", [shared!.calendar])
  await admin.query('UPDATE calendar_event SET deleted_at=now() WHERE id=$1', [own!.event])
  expect(await origins(workspace)).toEqual([shared!.id])
  await admin.query(`INSERT INTO object_ref(tenant_id, object_type, object_id, source_hash, no_ai_usage)
    VALUES ($1,'calendar_event',$2,'test',true) ON CONFLICT (tenant_id, object_type, object_id)
    DO UPDATE SET no_ai_usage=true`, [workspace.tenantId, shared!.event])
  expect(await origins(workspace)).toEqual([])
  await admin.query('UPDATE calendar_event SET deleted_at=null WHERE id=$1', [own!.event])
  await admin.query("UPDATE object_ref SET no_ai_usage=false WHERE object_type='calendar_event' AND object_id=$1", [shared!.event])
})

it('allows admin refresh only for a readable calendar', async () => {
  const refresh = (event: string) => api.call(workspace, 'POST', entity(event) + '/refresh', { mode: 'sync' })
  expect((await refresh(records[2]!.event)).skipped).toBe(true)
  const result = await refresh(records[0]!.event)
  expect(result.skipped).toBe(false)
  expect(result.record.primary_entity_id).toBe(records[0]!.event)
})
