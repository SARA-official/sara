import { randomUUID } from 'node:crypto'
import { CompiledQuery, sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { createTenantContextTestDb, createTestDb } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { emailSearchCandidates } from '../EmailWorkspaceSearch'
import { EmailReadAdapter, type EmailWorkspaceReadInput } from '../read-adapters/EmailReadAdapter'
import { EmailRetrievalGatewayService } from './EmailRetrievalGatewayService'

/** A searched word also finds its other grammatical forms, "cartons" a mail that says "carton". */
const tenantId = randomUUID(), userId = randomUUID(), colleagueId = randomUUID()
let admin: Kysely<Database>
let db: Kysely<Database>
const names = new Map<string, string>()
const boxes = new Map<string, { account: string; thread: string }>()
const run = <Row>(text: string, values: unknown[] = []) => admin.transaction().execute(async trx => {
  await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
  return trx.executeQuery(CompiledQuery.raw(text, values) as CompiledQuery<Row>)
})

async function person(id: string) {
  const account = randomUUID(), thread = randomUUID(), address = `${id}@wordforms.invalid`
  boxes.set(id, { account, thread })
  await run(`INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ($1, 'authenticated', 'authenticated', $2, '', $3::jsonb, '{}'::jsonb, now(), now())`, [id, address, JSON.stringify({ tenant_id: tenantId })])
  await run(`INSERT INTO public.integration_account (id, tenant_id, user_id, provider, account_email, account_label, provider_account_id,
      status, enabled_products, capabilities, delta_cursor, next_sync_at, is_primary)
    VALUES ($1::uuid, $2, $3, 'imap', $4, 'box', $1::text, 'active', '{"mail":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, now(), true)`, [account, tenantId, id, address])
  await run(`INSERT INTO public.email_thread (id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
      subject_norm, subject_canonical, last_message_at, message_count, last_sender, last_direction)
    VALUES ($1::uuid, $2, $3, 'imap', $4, $1::text, 'box', 'box', now(), 1, $5, 'inbound')`, [thread, tenantId, id, account, address])
}
async function mail(name: string, minutesAgo: number, body: string, { holder = userId, from = 'post@wordforms.invalid', fromName = 'Post' } = {}) {
  const id = randomUUID(), box = boxes.get(holder)!
  names.set(id, name)
  await run(`INSERT INTO public.email_message (id, tenant_id, user_id, thread_id, source_provider, source_account_id, source_object_id,
      from_addr, to_addrs, cc_addrs, to_emails_norm, cc_emails_norm, subject, snippet, body_text, direction, received_at, sent_at,
      from_email_norm, from_name, provider_message_id, provider_thread_id, flags, raw)
    VALUES ($1, $2, $3, $4, 'imap', $5, $6, $7::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, $8, $9, $9, 'inbound',
      now() - make_interval(mins => $10), now() - make_interval(mins => $10), $11, $12, $6, 'wordforms', '{}'::jsonb, '{}'::jsonb)`,
  [id, tenantId, holder, box.thread, box.account, `message-${id}`, JSON.stringify({ email: from }), name, body, minutesAgo, from, fromName])
  return id
}
/** What the mail lists of the user and SARA both ask, best first. */
const search = (terms: string[], who = userId) => runWithDatabaseTenantContext({ tenantId, userId: who, tenantRole: 'member', isPlatformAdmin: false }, () =>
  db.transaction().execute(async trx => {
    const relation = await emailSearchCandidates('relevant', { executor: trx, tenantId, userId: who, literal: terms.join(' '), alternatives: terms })
    const { rows } = await sql<{ id: string; forms: string[] }>`SELECT id,forms FROM (${relation}) hit ORDER BY sparse_score DESC,received_at DESC`.execute(trx)
    return rows.map(row => names.get(row.id)!)
  }))
const saraReads = (topicTerms: string[], more: Partial<EmailWorkspaceReadInput> = {}) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'owner', isPlatformAdmin: false }, () =>
  new EmailReadAdapter(new EmailRetrievalGatewayService(db)).read({ domain: 'email', tenantId, userId, answerContract: 'list', readMode: 'list', topicTerms, count: 20, ...more } as EmailWorkspaceReadInput))
const namesOf = (page: Awaited<ReturnType<typeof saraReads>>) => page.records.map(record => names.get(String(record.ref).slice('email_message:'.length)))

beforeAll(async () => {
  admin = createTestDb()
  db = createTenantContextTestDb()
  await run('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [tenantId, `wordforms-${tenantId.slice(0, 8)}`])
  await person(userId)
  await person(colleagueId)
  await mail('plural', 90, 'Which cartons do we order?')
  await mail('singular', 5, 'The new carton costs twelve euros.')
  await mail('longer', 7, 'A cartonage workshop.')
  const locked = await mail('locked', 3, 'A locked carton.')
  await run(`INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_hash, no_ai_usage) VALUES ($1, 'email_message', $2, 'wordforms', true)
    ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET no_ai_usage = true`, [tenantId, locked])
  await mail('colleague', 2, 'A private carton.', { holder: colleagueId })
})

afterAll(async () => {
  for (const table of ['contact', 'email_message', 'email_thread', 'integration_account', 'object_ref'])
    await run(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined)
  await db?.destroy()
  await admin?.destroy()
})

it('finds the other form behind the word as written, and no longer word that only begins alike', async () => {
  expect(await search(['cartons'])).toEqual(['plural', 'singular'])
  // Two words of one term both have to stand in the mail, each in some form.
  expect(await search(['cartons euro'])).toEqual(['singular'])
  // A quoted word stays as written.
  expect(await search(['"cartons"'])).toEqual(['plural'])
})

it('gives the added mails to nobody who may not read them: not locked for AI use, not from another mailbox', async () => {
  expect(await search(['cartons'], colleagueId)).toEqual(['colleague'])
  expect(await search(['cartons'], randomUUID())).toEqual([])
})

it('finds the singular of German plurals with and without umlaut, and of English ones', async () => {
  await mail('vertrag', 20, 'Der Vertrag liegt bei.')
  await mail('haus', 21, 'Das Haus ist frei.')
  await mail('rechnung', 22, 'Eine Rechnung fehlt.')
  await mail('box', 23, 'One box is open.')
  await mail('delivery', 24, 'The delivery is late.')
  expect(await search(['Verträge'])).toEqual(['vertrag'])
  expect(await search(['Häuser'])).toEqual(['haus'])
  expect(await search(['Rechnungen'])).toEqual(['rechnung'])
  expect(await search(['boxes'])).toEqual(['box'])
  expect(await search(['deliveries'])).toEqual(['delivery'])
})

it('searches no other form of a name, whether a contact or a sender carries it', async () => {
  await mail('alba', 30, 'Alba kommt.')
  await mail('kenji', 31, 'Kenji kommt.')
  await mail('from Kenjis', 32, 'Hallo.', { from: 'noel.kenjis@wordforms.invalid', fromName: 'Noel Kenjis' })
  expect(await search(['Albas'])).toEqual(['alba'])
  await run("INSERT INTO public.contact (id, tenant_id, first_name, last_name) VALUES ($1, $2, 'Noel', 'Albas')", [randomUUID(), tenantId])
  expect(await search(['Albas'])).toEqual([])
  expect(await search(['Kenjis'])).toEqual(['from Kenjis'])
})

it('tells SARA which other forms were searched and found, and shows where they stand', async () => {
  const page = await saraReads(['cartons'])
  expect(namesOf(page)).toEqual(['plural', 'singular'])
  expect(page.meta.limitations.join(' ')).toContain('also inside longer words, and in the regular other forms of "cartons" (found: "carton"). Meaning was not compared: a mail that has only an irregular form or other wording is not among these.')
  expect(page.records[1]!.relevance).toMatchObject({ matched_in: ['body'], match_excerpt: expect.stringContaining('carton') })
})

/** The case that started this: SARA asked for Inez's newest mails about "cartons" and missed the newer one, which says "carton". */
it('puts the newer mail that only says the singular first when SARA asks for a person by time', async () => {
  const inez = { from: 'inez@wordforms.invalid', fromName: 'Inez' }
  await mail('inez old', 60, 'Please decide about the cartons.', inez)
  await mail('inez new', 2, 'The carton now has a price.', inez)
  await mail('somebody else', 1, 'Another carton.')
  const asked = { participants: [{ name: 'Inez' }] }
  expect(namesOf(await saraReads(['cartons'], { ...asked, orderBy: 'newest_first' }))).toEqual(['inez new', 'inez old'])
  // Without an order of time the word as written comes first.
  expect(namesOf(await saraReads(['cartons'], asked))).toEqual(['inez old', 'inez new'])
})
