import { randomUUID } from 'node:crypto'
import { CompiledQuery, sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Database } from '../config/database'
import { createTenantContextTestDb, createTestDb } from '../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { participantNamesItsContact } from './MailIdentityService'
import { EmailRetrievalGatewayService } from './retrieval/EmailRetrievalGatewayService'
import { ThreadParticipantService } from './ThreadParticipantService'

const tenantId = randomUUID(), userId = randomUUID(), accountId = randomUUID()
const ada = randomUUID(), ben = randomUUID()
const at = (name: string) => `${name}@links.invalid`
const own = at('owner+shop')
let admin: Kysely<Database>
let db: Kysely<Database>
// The projections behind mails and contacts accept a write only from its own tenant.
const run = <Row>(text: string, values: unknown[] = []) => admin.transaction().execute(async trx => {
  await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
  return trx.executeQuery(CompiledQuery.raw(text, values) as CompiledQuery<Row>)
})
const asUser = <Result>(work: () => Promise<Result>) => runWithDatabaseTenantContext(
  { tenantId, userId, tenantRole: 'owner', isPlatformAdmin: false }, work)

/** One thread with one mail. `links` are the stored notes "contact took part in this role". */
async function thread(mail: { from: string; name?: string; to: string[]; cc?: string[] }, links: Array<[string, string]> = []) {
  const threadId = randomUUID(), messageId = randomUUID(), rows = (list: string[]) => JSON.stringify(list.map(email => ({ email })))
  await run(`INSERT INTO public.email_thread (id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
      subject_norm, subject_canonical, last_message_at, message_count, last_sender, last_direction)
    VALUES ($1, $2, $3, 'imap', $4, $5, 'links', 'links', now(), 1, $6, 'inbound')`, [threadId, tenantId, userId, accountId, `thread-${threadId}`, mail.from])
  await run(`INSERT INTO public.email_message (id, tenant_id, user_id, thread_id, source_provider, source_account_id, source_object_id,
      from_addr, to_addrs, cc_addrs, to_emails_norm, cc_emails_norm, subject, snippet, body_text, direction, received_at, sent_at,
      from_email_norm, from_name, provider_message_id, provider_thread_id, flags, raw)
    VALUES ($1, $2, $3, $4, 'imap', $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, 'Links', 'Links', 'Links', 'inbound',
      now(), now(), $12, $13, $6, $14, '{}'::jsonb, '{}'::jsonb)`,
  [messageId, tenantId, userId, threadId, accountId, `message-${messageId}`, JSON.stringify({ email: mail.from, name: mail.name ?? null }), rows(mail.to),
    rows(mail.cc ?? []), JSON.stringify(mail.to), JSON.stringify(mail.cc ?? []), mail.from, mail.name ?? null, `thread-${threadId}`])
  for (const [contact, role] of links) await run(`INSERT INTO public.email_contact_link (tenant_id, email_message_id, contact_id, link_role, link_source, confidence)
    VALUES ($1, $2, $3, $4, 'candidate_accept', 0.98)`, [tenantId, messageId, contact, role])
  return threadId
}
async function refreshed(threadId: string) {
  const service = new ThreadParticipantService()
  ;(service as any).db = db
  await asUser(() => service.refreshThreadParticipants({ tenantId, threadId }))
  const stored = await run<{ email_norm: string; contact_id: string | null }>(
    'SELECT email_norm, contact_id FROM public.thread_participant WHERE thread_id = $1', [threadId])
  return Object.fromEntries(stored.rows.map(row => [row.email_norm, row.contact_id]))
}

beforeAll(async () => {
  admin = createTestDb()
  db = createTenantContextTestDb()
  await run('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [tenantId, `links-${tenantId.slice(0, 8)}`])
  await run(`INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ($1, 'authenticated', 'authenticated', $2, '', $3::jsonb, '{}'::jsonb, now(), now())`, [userId, at('login'), JSON.stringify({ tenant_id: tenantId })])
  await run(`INSERT INTO public.integration_account (id, tenant_id, user_id, provider, account_email, account_label, provider_account_id,
      status, enabled_products, capabilities, delta_cursor, next_sync_at, is_primary)
    VALUES ($1, $2, $3, 'imap', $4, 'links', 'links', 'active', '{"mail":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, now(), true)`, [accountId, tenantId, userId, at('owner')])
  for (const [id, first, email] of [[ada, 'Ada', at('ada')], [ben, 'Ben', at('ben')]])
    await run('INSERT INTO public.contact (id, tenant_id, first_name, last_name, contacts) VALUES ($1, $2, $3, $4, $5::jsonb)',
      [id, tenantId, first, 'Linkmuster', JSON.stringify({ email })])
  const point = randomUUID()
  await run("INSERT INTO public.contact_point (id, tenant_id, type, value_norm, value_raw) VALUES ($1, $2, 'email', $3, $3)", [point, tenantId, at('ada.confirmed')])
  await run(`INSERT INTO public.contact_channel_link (tenant_id, person_id, contact_point_id, type, value_raw, ambiguous)
    VALUES ($1, $2, $3, 'email', $4, true)`, [tenantId, ada, point, at('ada.confirmed')])
})

afterAll(async () => {
  for (const table of ['email_contact_link', 'email_message', 'email_thread', 'contact_channel_link', 'contact_point', 'contact', 'integration_account', 'object_ref'])
    await run(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined)
  await db?.destroy()
  await admin?.destroy()
})

it('links the sender, not the owner and the others on the mail, and keeps a second contact apart', async () => {
  const id = await thread({ from: at('ada.unknown'), to: [own], cc: [at('ben'), at('guest')] }, [[ada, 'from']])
  expect(await refreshed(id)).toEqual({ [at('ada.unknown')]: ada, [own]: null, [at('ben')]: ben, [at('guest')]: null })
})

it('links a contact who is only in copy', async () => {
  const id = await thread({ from: at('guest'), to: [own], cc: [at('ada.copy')] }, [[ada, 'cc']])
  expect(await refreshed(id)).toEqual({ [at('guest')]: null, [own]: null, [at('ada.copy')]: ada })
})

it('gives a forwarded mail to its sender, not to the person it is about', async () => {
  const id = await thread({ from: at('ben'), to: [own] }, [[ben, 'from']])
  expect(await refreshed(id)).toEqual({ [at('ben')]: ben, [own]: null })
})

it('keeps a confirmed address through every refresh', async () => {
  const id = await thread({ from: at('ada.confirmed'), to: [own] })
  await refreshed(id)
  expect(await refreshed(id)).toEqual({ [at('ada.confirmed')]: ada, [own]: null })
})

it('does not believe an old row, and searches the person without the owner address', async () => {
  const id = await thread({ from: at('ada'), to: [own] })
  await refreshed(id)
  await run('UPDATE public.thread_participant SET contact_id = $1 WHERE thread_id = $2 AND email_norm = $3', [ada, id, own])
  const believed = await sql<{ email_norm: string }>`SELECT tp.email_norm FROM public.thread_participant tp
    WHERE tp.thread_id = ${id}::uuid AND tp.contact_id IS NOT NULL AND ${participantNamesItsContact('tp')}`.execute(admin)
  expect(believed.rows.map(row => row.email_norm)).toEqual([at('ada')])

  await thread({ from: at('ada.private'), name: 'Ada Linkmuster', to: [at('owner')] })
  await asUser(async () => {
    const result = await new EmailRetrievalGatewayService(db).participantRecency({ tenantId, userId, participants: [{ person_ref: `person:${ada}` }], count: 50 })
    expect(result.resolution.addresses).toContain(at('ada'))
    expect(result.resolution.addresses).not.toContain(own)
    expect(result.limitations.join(' ')).toContain(`Not included: 1 mail from "${at('ada.private')}"`)
  })
})
