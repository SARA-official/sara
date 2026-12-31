import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { contactHatCandidateRoutes } from '../../routes/contact-candidates-hats'
import { hatRoutes } from '../../routes/hats'
import { admin, insert, newApp, newTenant, type Person, type Tenant } from './work-fixture'

/** People found in one member's sent mail are shown to him, and only he decides about them. */
let http: Awaited<ReturnType<typeof newApp>>
let tenant: Tenant
const candidate = randomUUID()
const email = `secret-${randomUUID()}@example.invalid`

beforeAll(async () => {
  tenant = await newTenant('TEST Sent contacts')
  await insert('contact_candidate', { id: candidate, tenant_id: tenant.tenantId, user_id: tenant.member.userId, hat_id: tenant.hatId,
    email_norm: email, display_name: 'TEST Person' })
  http = await newApp(async (app) => {
    await app.register(hatRoutes, { prefix: '/api/hats' })
    await app.register(contactHatCandidateRoutes)
  })
})
afterAll(async () => { await http?.app.close(); await closeDatabase(); await admin.end() })

const base = () => `/api/hats/${tenant.hatId}/sent-contact-candidates`
const list = (person: Person) => http.app.inject({ method: 'GET', url: base(), headers: person.headers })
const reject = (person: Person) =>
  http.app.inject({ method: 'POST', url: `${base()}/${candidate}/reject`, headers: person.headers, payload: {} })
const status = async () => (await admin.query('SELECT status FROM contact_candidate WHERE id = $1', [candidate])).rows[0].status

it('hides the candidate from a colleague, who cannot decide about it either', async () => {
  const answer = await list(tenant)
  expect(answer.statusCode, answer.body).toBe(200)
  expect(answer.body).not.toContain(email)
  await reject(tenant)
  expect(await status()).toBe('pending')
})

it('shows it to the member whose mail it came from, and he decides', async () => {
  expect((await list(tenant.member)).body).toContain(email)
  expect((await reject(tenant.member)).statusCode).toBe(200)
  expect(await status()).toBe('rejected')
})

it('follows the same rule in the list over all hats', async () => {
  const all = (person: Person) =>
    http.app.inject({ method: 'GET', url: '/api/contacts/hat-candidates?status=rejected', headers: person.headers })
  const foreign = await all(tenant)
  expect(foreign.statusCode, foreign.body).toBe(200)
  expect(foreign.body).not.toContain(email)
  expect((await all(tenant.member)).body).toContain(email)
})
