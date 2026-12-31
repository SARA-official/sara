import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { hatRoutes } from '../../routes/hats'
import { contactRoutes } from '../../routes/contacts'
import { contactImportRoutes } from '../../routes/contact-import'
import { admin, insert, newApp, newPerson, newTenant, type Person, type Tenant } from './work-fixture'

/** One candidate per member with mail at the address, one contact per workspace. */
let http: Awaited<ReturnType<typeof newApp>>
let tenant: Tenant
let stranger: Person
const SECRET = `secret-${randomUUID()}`
const email = `client-${randomUUID()}@example.invalid`
const mailboxes = new Map<string, string>()
const candidate = randomUUID()
const colleagueCandidate = randomUUID()
const concurrent = `client-${randomUUID()}@example.invalid`
const concurrentIds = [randomUUID(), randomUUID()] as const
const known = `client-${randomUUID()}@example.invalid`
const knownIds = [randomUUID(), randomUUID()] as const

beforeAll(async () => {
  tenant = await newTenant('TEST Contact import')
  stranger = await newPerson(tenant.tenantId, 'Test Stranger', 'user')
  const messages: string[] = []
  const client = await admin.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant.tenantId])
    for (const person of [tenant.member, tenant]) {
      const [box, thread, mail] = [randomUUID(), randomUUID(), randomUUID()]
      messages.push(mail)
      mailboxes.set(person.userId, box)
      const own = [tenant.tenantId, person.userId, box]
      await client.query(`INSERT INTO integration_account (tenant_id, user_id, id, provider, provider_account_id, account_label, status, enabled_products, capabilities, heartbeat_sync_enabled)
        VALUES ($1, $2, $3, 'imap', $4, 'TEST', 'active', '{}', '{}', true)`, [...own, box])
      await client.query(`INSERT INTO email_thread (tenant_id, user_id, source_account_id, id, source_provider, source_object_id, last_message_at)
        VALUES ($1, $2, $3, $4, 'imap', $5, now())`, [...own, thread, thread])
      await client.query(`INSERT INTO email_message (tenant_id, user_id, source_account_id, id, source_provider, source_object_id, thread_id, subject)
        VALUES ($1, $2, $3, $4, 'imap', $5, $6, 'TEST')`, [...own, mail, mail, thread])
      for (const address of [email, concurrent, known]) {
        await client.query(`INSERT INTO thread_participant (id, thread_id, email_norm, role) VALUES ($1, $2, $3, 'from')`, [randomUUID(), thread, address])
      }
    }
    await client.query('COMMIT')
  } finally {
    client.release()
  }
  await insert('contact_email_import_candidate', { id: candidate, tenant_id: tenant.tenantId, user_id: tenant.member.userId,
    email_norm: email, last_subject: SECRET, last_snippet: SECRET, last_email_message_id: messages[0] })
  await insert('contact_email_import_candidate', { id: colleagueCandidate, tenant_id: tenant.tenantId, user_id: tenant.userId,
    email_norm: email, last_email_message_id: messages[1] })
  for (const [index, person] of [tenant.member, tenant].entries()) {
    for (const [address, ids] of [[concurrent, concurrentIds], [known, knownIds]] as const) {
      await insert('contact_email_import_candidate', {
        id: ids[index], tenant_id: tenant.tenantId, user_id: person.userId, email_norm: address,
        first_name: 'Test', last_name: 'Candidate', source_json: { name_parse: { source: 'manual' } },
        last_email_message_id: messages[index],
      })
    }
  }
  http = await newApp(async (app) => {
    await app.register(contactImportRoutes)
    await app.register(hatRoutes, { prefix: '/api/hats' })
    await app.register(contactRoutes, { prefix: '/api/contacts' })
  })
})
afterAll(async () => { await http?.app.close(); await closeDatabase(); await admin.end() })

const list = (person: Person) => http.app.inject({ method: 'GET', url: '/api/contacts/import/email/candidates', headers: person.headers })

it('hides the candidate from a member without mail, and its texts from one with other mail', async () => {
  const foreign = await list(stranger)
  expect(foreign.statusCode, foreign.body).toBe(200)
  expect(foreign.body).not.toContain(email)
  const colleague = await list(tenant)
  expect(colleague.body).toContain(email)
  expect(colleague.body).not.toContain(SECRET)
  expect(colleague.body).toContain(colleagueCandidate)
  expect(colleague.body).not.toContain(candidate)
})

it('shows the member whose mail it is everything', async () => {
  expect((await list(tenant.member)).body).toContain(SECRET)
})

const decide = (person: Person, id: string, decision: 'create' | 'ignore') =>
  http.call(person, 'POST', `/api/contacts/unmatched/candidate:${id}/decision`, {
    request_id: randomUUID(), decision, expected_version: 0,
  })
const legacyAccept = (person: Person, id: string) =>
  http.call(person, 'POST', '/api/contacts/import/email/candidates/accept', { candidate_ids: [id] })

it('keeps acceptance, rejection and ignore separate even at the same address', async () => {
  const refused = await legacyAccept(tenant, knownIds[0])
  expect(refused.accepted_count).toBe(0)
  expect(refused.error_count).toBe(1)
  await decide(tenant.member, candidate, 'ignore')
  const result = await http.call(tenant, 'POST', '/api/contacts/import/email/candidates/reject', {
    candidate_ids: [candidate, colleagueCandidate],
  })
  expect(result.candidate_ids).toEqual([colleagueCandidate])
  expect((await admin.query('SELECT user_id FROM contact_candidate_suppression WHERE tenant_id=$1 AND email_norm=$2 AND active',
    [tenant.tenantId, email])).rows).toEqual([{ user_id: tenant.member.userId }])
})

it('removes previously offered addresses from both new queues and links a stale acceptance to the shared contact', async () => {
  const first = await decide(tenant.member, knownIds[0], 'create')
  expect(first.candidate.disposition).toBe('created_contact')
  expect((await list(tenant)).body).not.toContain(knownIds[1])
  const open = await http.call(tenant, 'GET', '/api/contacts/unmatched')
  expect(open.items.map((row: { address: string }) => row.address)).not.toContain(known)
  const linked = await legacyAccept(tenant, knownIds[1])
  expect(linked.accepted[0]).toMatchObject({ status: 'merged', contact_id: first.contact_id })
  for (const person of [tenant.member, tenant]) {
    const details = await http.call({ ...person, headers: { ...person.headers, 'x-contacts-contract': 'sara.contacts.v2' } },
      'GET', `/api/contacts/${first.contact_id}`)
    expect(details.data.id).toBe(first.contact_id)
    const origins = details.data.origin.entries.filter((entry: { code: string }) => entry.code === 'mail_candidate')
    if (person === tenant.member) expect(origins[0].facts.candidate_id).toBe(knownIds[0])
    else expect(origins).toHaveLength(0)
  }
})

it('serializes competing acceptances across both APIs into a single workspace contact', async () => {
  const [legacy, review] = await Promise.all([
    legacyAccept(tenant.member, concurrentIds[0]), decide(tenant, concurrentIds[1], 'create'),
  ])
  expect(legacy.accepted[0].contact_id).toBe(review.contact_id)
  const contacts = await admin.query("SELECT id FROM contact WHERE tenant_id=$1 AND contacts->>'email'=$2",
    [tenant.tenantId, concurrent])
  expect(contacts.rows).toEqual([{ id: review.contact_id }])
})

it('keeps filters and the preferred account independent for two members using the same hat', async () => {
  const url = `/api/hats/${tenant.hatId}`
  for (const [member, topic] of [[tenant, 'one'], [tenant.member, 'two']] as const) {
    await http.call(member, 'PATCH', `${url}/filter-profile`, { subject_include: [topic] })
    await http.call(member, 'PATCH', `${url}/mail-preferences`, {
      prefer_provider_primary: false, preferred_integration_account_id: mailboxes.get(member.userId),
    })
  }
  for (const [member, topic] of [[tenant, 'one'], [tenant.member, 'two']] as const) {
    expect((await http.call(member, 'GET', `${url}/filter-profile`)).profile.subject_include).toEqual([topic])
    expect((await http.call(member, 'GET', `${url}/mail-preferences`)).effective_account_id).toBe(mailboxes.get(member.userId))
  }
})
