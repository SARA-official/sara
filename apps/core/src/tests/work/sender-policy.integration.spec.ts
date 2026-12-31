import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { emailTriageSettingsRoutes } from '../../routes/settings-email-triage'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { emailSenderPolicyService } from '../../services/EmailSenderPolicyService'
import { admin, insert, newApp, newTenant, type Person } from './work-fixture'

const root = '/api/users/settings/email-triage'
const senderRules = root + '/sender-policies'
const domainRules = root + '/sender-domain-policies'
const suggestions = root + '/sender-policy-suggestions'
let http: Awaited<ReturnType<typeof newApp>>
let owner: Person
let colleague: Person

beforeAll(async () => {
  const tenant = await newTenant('TEST sender policies')
  owner = tenant.member
  colleague = tenant // Admin and mailbox reader, neither role transfers policy ownership.
  await insert('tenant_settings', {
    tenant_id: tenant.tenantId, key: 'mailbox_read_grants',
    value: JSON.stringify({ owners: { [owner.userId]: [colleague.userId] } }),
  })
  http = await newApp(async app => { await app.register(emailTriageSettingsRoutes) })
})
afterAll(async () => { await http?.app.close(); await closeDatabase(); await admin.end() })

function resolve(person: Person, fromAddr: string) {
  const { tenantId, userId } = person
  return runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'worker' },
    () => emailSenderPolicyService.resolvePolicyForSender({ tenantId, userId, fromAddr }))
}

it('keeps opposite sender and domain decisions independent through reads, changes and removal', async () => {
  const domain = 'policies.example.test'
  const sender_email = 'exact@' + domain
  const domainOnly = 'other@' + domain
  const sender = await http.call(owner, 'POST', senderRules, { sender_email, action: 'allow' })
  const rule = await http.call(owner, 'POST', domainRules, { domain, action: 'deny' })
  for (const url of [senderRules, domainRules]) {
    expect((await http.call(colleague, 'GET', url + '?user_id=' + owner.userId)).policies).toEqual([])
  }
  expect((await resolve(colleague, sender_email)).action).toBeNull()
  await http.call(colleague, 'POST', senderRules, { sender_email, action: 'deny', user_id: owner.userId })
  await http.call(colleague, 'POST', domainRules, { domain, action: 'review' })
  await http.call(colleague, 'DELETE', senderRules + '/' + sender.id)
  await http.call(colleague, 'DELETE', domainRules + '/' + rule.id)
  expect((await resolve(owner, sender_email)).action).toBe('allow')
  expect((await resolve(owner, domainOnly)).action).toBe('deny')
  expect((await resolve(colleague, sender_email)).action).toBe('deny')
  expect((await resolve(colleague, domainOnly)).action).toBe('review')
  await http.call(owner, 'DELETE', senderRules + '/' + sender.id)
  expect((await resolve(owner, sender_email)).action).toBe('deny')
  expect((await resolve(colleague, sender_email)).action).toBe('deny')
})

async function suggest(person: Person, sender: string, subject: string) {
  const { tenantId, userId } = person
  const box = randomUUID()
  const thread = randomUUID()
  const emailMessageId = randomUUID()
  const client = await admin.connect()
  try {
    await client.query('BEGIN')
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
    await client.query(`INSERT INTO integration_account
      (tenant_id, user_id, id, provider, provider_account_id, account_label, status, enabled_products, capabilities)
      VALUES ($1,$2,$3,'imap',$4,'TEST','active','{}','{}')`, [tenantId, userId, box, box])
    await client.query(`INSERT INTO email_thread
      (tenant_id, user_id, source_account_id, id, source_provider, source_object_id, last_message_at)
      VALUES ($1,$2,$3,$4,'imap',$5,now())`, [tenantId, userId, box, thread, thread])
    await client.query(`INSERT INTO email_message (tenant_id, user_id, source_account_id, id, source_provider,
      source_object_id, thread_id, subject, from_email_norm, from_addr, direction, message_kind, received_at)
      VALUES ($1,$2,$3,$4,'imap',$5,$6,$7,$8,$9,'inbound','received',now())`,
      [tenantId, userId, box, emailMessageId, emailMessageId, thread, subject, sender, { email: sender }])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  expect(await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'worker' },
    () => emailSenderPolicyService.createSuggestionFromClassification({
      tenantId, userId, emailMessageId, senderEmailNorm: sender, category: 'spam', confidence: 1, subject,
    }))).toBe(true)
  return emailMessageId
}

it('counts and reviews only personal suggestions and protects examples after access is lost', async () => {
  const sender = 'shared@queue.example.test'
  const ownerMail = await suggest(owner, sender, 'TEST own')
  await suggest(colleague, sender, 'TEST colleague')
  const get = async (person: Person) => (await http.call(person, 'GET', suggestions + '/backlog')).suggestions
  const own = await get(owner)
  const other = await get(colleague)
  expect(own).toMatchObject([{ sample_subject: 'TEST own', message_count: 1, domain_message_count: 1 }])
  expect(other).toMatchObject([{ sample_subject: 'TEST colleague', message_count: 1, domain_message_count: 1 }])
  const review = async (person: Person, id: string, decision: string) =>
    (await http.call(person, 'POST', suggestions + '/review', { decision, suggestion_ids: [id] })).result
  expect(await review(colleague, own[0].id, 'approve')).toEqual({ reviewed: 0, approved: 0, rejected: 0 })
  expect((await resolve(colleague, sender)).action).toBeNull()
  await insert('object_ref', { tenant_id: owner.tenantId, object_id: ownerMail, object_type: 'email_message',
    source_kind: 'provider_synced', source_provider: 'imap', source_external_id: randomUUID(), source_hash: 'test', no_ai_usage: true })
  expect(await get(owner)).toMatchObject([{ sample_subject: null, message_count: 0, domain_message_count: 0 }])
  expect((await http.call(owner, 'GET', suggestions)).suggestions).toMatchObject([{ subject: null, ai_reasoning: null }])
  expect(await review(owner, own[0].id, 'approve')).toEqual({ reviewed: 1, approved: 1, rejected: 0 })
  expect((await resolve(owner, sender)).action).toBe('deny')
  expect(await review(colleague, other[0].id, 'reject')).toEqual({ reviewed: 1, approved: 0, rejected: 1 })
  expect((await resolve(colleague, sender)).action).toBeNull()
})
