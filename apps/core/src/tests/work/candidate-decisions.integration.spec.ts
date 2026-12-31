import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// Which words of a name are the person is judged by a model; here every word is.
vi.mock('../../services/contacts/DisplayNameRoleJudgment', () => ({
  judgeDisplayNameRoles: async ({ displayName }: { displayName: string }) =>
    [...displayName.matchAll(/\S+/g)].map((match) => ({
      word: match[0], start: match.index, end: match.index + match[0].length, role: 'person',
    })),
}))

import { closeDatabase } from '../../config/database'
import { hatRoutes } from '../../routes/hats'
import { admin, insert, newApp, newTenant, type Person, type Tenant } from './work-fixture'

/** Accepting and merging a person found in sent mail, with the real tables: the owner can, a colleague cannot. */
let http: Awaited<ReturnType<typeof newApp>>
let tenant: Tenant
const accepted = randomUUID()
const merged = randomUUID()
const target = randomUUID()
const address = (id: string) => `person-${id}@example.invalid`

beforeAll(async () => {
  tenant = await newTenant('TEST Candidate decisions')
  await insert('contact', { id: target, tenant_id: tenant.tenantId, first_name: 'Test', last_name: 'Target', contacts: '{}' })
  for (const id of [accepted, merged]) {
    await insert('contact_candidate', { id, tenant_id: tenant.tenantId, user_id: tenant.member.userId, hat_id: tenant.hatId,
      email_norm: address(id), display_name: 'Test Quarzhafen' })
  }
  http = await newApp(async (app) => { await app.register(hatRoutes, { prefix: '/api/hats' }) })
})
afterAll(async () => { await http?.app.close(); await closeDatabase(); await admin.end() })

const decide = (person: Person, id: string, step: 'accept' | 'merge', payload: object = {}) =>
  http.app.inject({ method: 'POST', url: `/api/hats/${tenant.hatId}/sent-contact-candidates/${id}/${step}`, headers: person.headers, payload })
const row = async (id: string) =>
  (await admin.query('SELECT status, suggested_contact_id FROM contact_candidate WHERE id = $1', [id])).rows[0]
const contacts = async () =>
  (await admin.query('SELECT id, contacts::text AS contacts FROM contact WHERE tenant_id = $1 ORDER BY id', [tenant.tenantId])).rows

it('refuses a colleague both, and changes nothing', async () => {
  const before = await contacts()
  const answers = [await decide(tenant, accepted, 'accept'), await decide(tenant, merged, 'merge', { target_contact_id: target })]
  for (const answer of answers) {
    expect(answer.statusCode, answer.body).toBeGreaterThanOrEqual(400)
    expect(answer.body).not.toContain('@example.invalid')
  }
  for (const id of [accepted, merged]) expect(await row(id)).toEqual({ status: 'pending', suggested_contact_id: null })
  expect(await contacts()).toEqual(before)
})

it('lets the owner accept one and merge the other', async () => {
  const accept = await decide(tenant.member, accepted, 'accept')
  expect(accept.statusCode, accept.body).toBe(200)
  const made = await row(accepted)
  expect(made.status, accept.body).toBe('accepted')
  expect((await contacts()).find((contact) => contact.id === made.suggested_contact_id)?.contacts).toContain(address(accepted))
  const merge = await decide(tenant.member, merged, 'merge', { target_contact_id: target })
  expect(merge.statusCode, merge.body).toBe(200)
  expect(await row(merged)).toEqual({ status: 'merged', suggested_contact_id: target })
  expect((await contacts()).find((contact) => contact.id === target)?.contacts).toContain(address(merged))
})
