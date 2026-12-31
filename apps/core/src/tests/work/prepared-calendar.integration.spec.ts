import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { preparedObjectsRoutes } from '../../routes/prepared-objects'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { PreparedObjectReadService, resolvePreparedObjectMailboxAccess } from '../../services/prepared-metadata/PreparedObjectReadService'
import { admin, insert, newApp, newTenant, type Person, type Tenant } from './work-fixture'

/** A prepared calendar event is read by the member whose calendar it is in, by nobody else. */
let http: Awaited<ReturnType<typeof newApp>>
let tenant: Tenant
let owner: Person
let colleague: Person
const eventRef = randomUUID()
const taskRef = randomUUID()
const eventId = randomUUID()
const SECRET = `secret-${randomUUID()}`

beforeAll(async () => {
  tenant = await newTenant('TEST Prepared calendar')
  owner = tenant.member
  colleague = tenant
  const account = randomUUID()
  const client = await admin.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant.tenantId])
    await client.query(
      `INSERT INTO integration_account (id, tenant_id, user_id, provider, provider_account_id, account_label, status, enabled_products, capabilities)
       VALUES ($1, $2, $3, 'google', $4, 'TEST', 'active', '{}', '{}')`, [account, tenant.tenantId, owner.userId, account])
    await client.query(
      `INSERT INTO calendar_event (id, tenant_id, user_id, source_provider, source_account_id, source_object_id, title, start_time, end_time)
       VALUES ($1, $2, $3, 'google', $4, $5, $6, now(), now())`, [eventId, tenant.tenantId, owner.userId, account, eventId, SECRET])
    await client.query('COMMIT')
  } finally {
    client.release()
  }
  for (const [id, type, objectId, title] of [
    [eventRef, 'calendar_event', eventId, SECRET], [taskRef, 'task', randomUUID(), 'Shared task'],
  ] as const) {
    const own = { tenant_id: tenant.tenantId, object_type: type, object_id: objectId, source_hash: 'h' }
    // Registering the event may already have written its reference.
    await admin.query('DELETE FROM object_ref WHERE tenant_id = $1 AND object_type = $2 AND object_id = $3', [tenant.tenantId, type, objectId])
    await insert('object_ref', { ...own, id, source_kind: 'user_created', source_version: 1, visibility_scope: 'tenant',
      privacy_flags: '{}', no_ai_usage: false, ai_enrichment_state: 'partial' })
    await insert('prepared_object_metadata', { ...own, object_ref_id: id, processing_status: 'partial', title })
    await insert('prepared_object_projection', { tenant_id: tenant.tenantId, object_ref_id: id, projection_key: 'agent_context_v1',
      source_hash: 'h', status: 'active', projection_payload: JSON.stringify({ title }) })
  }
  http = await newApp(async (app) => { await app.register(preparedObjectsRoutes) })
})
afterAll(async () => { await http?.app.close(); await closeDatabase(); await admin.end() })

const get = (person: Person, path: string) =>
  http.app.inject({ method: 'GET', url: `/api/prepared-objects/${path}`, headers: person.headers })
const LIST = 'admin/workbench/objects?object_type=calendar_event'
const DETAILS = [`admin/workbench/objects/${eventRef}`, eventRef, `${eventRef}/projection`]

it('refuses a colleague the event of another member, in the list and in every detail', async () => {
  const list = await get(colleague, LIST)
  expect(list.statusCode, list.body).toBe(200)
  expect(list.body).not.toContain(eventRef)
  expect(list.body).not.toContain(SECRET)
  for (const path of DETAILS) {
    const answer = await get(colleague, path)
    expect(answer.body, path).not.toContain(SECRET)
    expect(answer.body, path).not.toContain(eventId)
  }
})

it('still gives the owner his event, without any mailbox needed, and everybody the shared task', async () => {
  const list = await get(owner, LIST)
  expect(list.body).toContain(eventRef)
  for (const path of DETAILS) {
    const answer = await get(owner, path)
    expect(answer.statusCode, `${path} ${answer.body}`).toBe(200)
    expect(answer.body, path).toContain(eventId)
  }
  for (const person of [owner, colleague]) expect((await get(person, taskRef)).statusCode).toBe(200)
})

it('follows the same rule in the reads of SARA', async () => {
  const lookup = (person: Person) =>
    runWithDatabaseTenantContext({ tenantId: tenant.tenantId, userId: person.userId, tenantRole: 'user' }, async () => {
      const db = getDatabase()
      return new PreparedObjectReadService(db, true).lookupOne(
        tenant.tenantId, { objectType: 'calendar_event', objectId: eventId },
        { mailboxAccess: await resolvePreparedObjectMailboxAccess(db, { tenantId: tenant.tenantId, userId: person.userId }) }
      )
    })
  expect(await lookup(owner)).toBeTruthy()
  expect(await lookup(colleague)).toBeFalsy()
})
