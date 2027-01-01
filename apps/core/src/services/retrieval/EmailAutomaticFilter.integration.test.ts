import { randomUUID } from 'node:crypto'
import { CompiledQuery, sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { createTenantContextTestDb, createTestDb } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { EmailReadAdapter, type EmailWorkspaceReadInput } from '../read-adapters/EmailReadAdapter'
import { EmailRetrievalGatewayService } from './EmailRetrievalGatewayService'

/** Exclude_auto_generated leaves out automatic mails and nothing else. Only a list of unanswered mail is about people. */
const tenantId = randomUUID(), userId = randomUUID(), accountId = randomUUID(), threadId = randomUUID()
const own = 'owner@automatic.invalid'
let admin: Kysely<Database>
let db: Kysely<Database>
const names = new Map<string, string>()
const run = <Row>(text: string, values: unknown[] = []) => admin.transaction().execute(async trx => {
  await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
  return trx.executeQuery(CompiledQuery.raw(text, values) as CompiledQuery<Row>)
})

async function mail(name: string, minutesAgo: number, from: string, { direction = 'inbound', to = own, automatic = false } = {}) {
  const id = randomUUID()
  names.set(id, name)
  await run(`INSERT INTO public.email_message (id, tenant_id, user_id, thread_id, source_provider, source_account_id, source_object_id,
      from_addr, to_addrs, cc_addrs, to_emails_norm, cc_emails_norm, subject, snippet, body_text, direction, received_at, sent_at,
      from_email_norm, provider_message_id, provider_thread_id, flags, raw, is_auto_generated)
    VALUES ($1, $2, $3, $4, 'imap', $5, $6, $7::jsonb, $8::jsonb, '[]'::jsonb, $9::jsonb, '[]'::jsonb, $10, $11, $11, $12,
      now() - make_interval(mins => $13), now() - make_interval(mins => $13), $14, $6, 'automatic', '{}'::jsonb, '{}'::jsonb, $15)`,
  [id, tenantId, userId, threadId, accountId, `message-${id}`, JSON.stringify({ email: from }), JSON.stringify([{ email: to }]), JSON.stringify([to]),
    name, 'Der Lagerplan liegt bei.', direction, minutesAgo, from, automatic])
  return id
}

const asOwner = <T>(read: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'owner', isPlatformAdmin: false }, read)
const saraReads = (more: Partial<EmailWorkspaceReadInput>) => asOwner(() => new EmailReadAdapter(new EmailRetrievalGatewayService(db)).read({
  domain: 'email', tenantId, userId, answerContract: 'list', readMode: 'list', count: 20, orderBy: 'newest_first',
  noise: { exclude_auto_generated: true }, ...more } as EmailWorkspaceReadInput))
const nameOf = (ref: unknown) => names.get(String(ref).slice('email_message:'.length))
const shown = async (more: Partial<EmailWorkspaceReadInput>) => (await saraReads(more)).records.map(record => nameOf(record.ref))

beforeAll(async () => {
  admin = createTestDb()
  db = createTenantContextTestDb()
  await run('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [tenantId, `automatic-${tenantId.slice(0, 8)}`])
  await run(`INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ($1, 'authenticated', 'authenticated', $2, '', $3::jsonb, '{}'::jsonb, now(), now())`, [userId, `login-${userId}@automatic.invalid`, JSON.stringify({ tenant_id: tenantId })])
  await run(`INSERT INTO public.integration_account (id, tenant_id, user_id, provider, account_email, account_label, provider_account_id,
      status, enabled_products, capabilities, delta_cursor, next_sync_at, is_primary)
    VALUES ($1, $2, $3, 'imap', $4, 'automatic', 'automatic', 'active', '{"mail":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, now(), true)`, [accountId, tenantId, userId, own])
  await run(`INSERT INTO public.email_thread (id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
      subject_norm, subject_canonical, last_message_at, message_count, last_sender, last_direction)
    VALUES ($1, $2, $3, 'imap', $4, 'automatic', 'automatic', 'automatic', now(), 1, $5, 'inbound')`, [threadId, tenantId, userId, accountId, own])
  const contact = randomUUID()
  await run("INSERT INTO public.contact (id, tenant_id, first_name, last_name) VALUES ($1, $2, 'Mara', 'Noel')", [contact, tenantId])
  const known = await mail('from a contact', 600, 'mara@automatic.invalid')
  await run("INSERT INTO public.email_contact_link (tenant_id, email_message_id, contact_id, link_role) VALUES ($1, $2, $3, 'from') ON CONFLICT DO NOTHING", [tenantId, known, contact])
  await mail('from a stranger', 500, 'kenji@elsewhere.invalid')
  await mail('own sent', 400, own, { direction: 'outbound', to: 'kenji@elsewhere.invalid' })
  await mail('automatic', 300, 'noreply@elsewhere.invalid', { automatic: true })
})

afterAll(async () => {
  for (const table of ['email_contact_link', 'contact', 'email_message', 'email_thread', 'integration_account', 'object_ref'])
    await run(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined)
  await db?.destroy()
  await admin?.destroy()
})

it('finds strangers and own sent mail in a word search, and says first how many automatic mails it left out', async () => {
  const page = await saraReads({ topicTerms: ['Lagerplan'] })
  expect(page.records.map(record => nameOf(record.ref))).toEqual(['own sent', 'from a stranger', 'from a contact'])
  const said = page.meta.limitations.find(note => note.startsWith('Shared visible-text'))!
  expect(said).toContain('3 matching mails')
  expect(said).toContain('; 1 more that match are automatic (often contracts, invoices, confirmations) and were left out: repeat without that filter to read them.')
  expect(await shown({ topicTerms: ['Lagerplan'], noise: {} })).toEqual(['automatic', 'own sent', 'from a stranger', 'from a contact'])
})

it('lists the same mails without search words and says that automatic ones were left out', async () => {
  const page = await saraReads({})
  expect(page.records.map(record => nameOf(record.ref))).toEqual(['own sent', 'from a stranger', 'from a contact'])
  expect(page.meta.limitations.join(' ')).toContain('Automatic and bulk mails (often contracts, invoices, confirmations) were left out; repeat without that filter to read them.')
  expect(page.meta.limitations.join(' ')).not.toContain('known-person')
})

it('keeps the list of unanswered mail about people, as before', async () => {
  const page = await saraReads({ replyStates: ['no_reply_detected'], direction: 'inbound' })
  expect(page.records.map(record => nameOf(record.ref))).toEqual(['from a contact'])
  expect(page.meta.limitations.join(' ')).toContain('also enforces known-person eligibility')
})

it('leaves out only automatic mails in the ranked search behind an older continuation too', async () => {
  const search = (excludeAutoGenerated: boolean) => asOwner(() => new EmailRetrievalGatewayService(db).search({
    tenantId, mailboxScope: { kind: 'owner', userId }, queryTerms: ['Lagerplan'], answerContract: 'list', resultLimit: 20, excludeAutoGenerated }))
  expect((await search(true)).candidates.map(candidate => nameOf(candidate.ref)).sort()).toEqual(['from a contact', 'from a stranger', 'own sent'])
  expect((await search(false)).candidates).toHaveLength(4)
})
