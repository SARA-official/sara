// One person, on stored data: who is meant, since when something is new, what must never appear, and that the
// number of statements does not grow with what is found.
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { cleanupTenant, createEmailMessage, createIntegrationAccount, createTestDb, ensureTenant, id, scopedFixtureWrite } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { type PersonOverview, readPersonOverview } from './PersonOverview'
import { createDefaultReadAdapterRegistry, readWorkspaceDomain } from './ReadAdapterRegistry'

const fixtures = createTestDb(), db = getDatabase()
const tenantId = id(), userId = id(), stranger = id(), hat = id(), ada = id(), named = id(), linked = id(), jour = id(), last = id()
const mails: Record<string, string> = {}, events: Record<string, string> = {}
const wireQuery = pg.Client.prototype.query as (...args: any[]) => any
let statements: string[] | undefined
pg.Client.prototype.query = function (this: any, ...args: any[]) {
  statements?.push(String(args[0]?.text ?? args[0]).replace(/\s+/g, ' ').trim())
  return wireQuery.apply(this, args)
} as any
const inside = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)
// The knowledge search needs a model and has tests of its own.
const cleared = { mail: true, note: true, task: true, knowledge: 'no model in this test' }
const input = (who: object, contextAccess: object | undefined = cleared) =>
  ({ tenantId, userId, domain: 'contact', readMode: 'open_and_new', answerContract: 'list', count: 25, contextAccess, ...who }) as never
const read = (who: object, access?: object) => inside(() => readWorkspaceDomain(createDefaultReadAdapterRegistry(db), input(who, access), { timeoutMs: 20_000 }))
const overview = (page: Awaited<ReturnType<typeof read>>) => (page.records[0] as { overview: PersonOverview }).overview
const refs = (rows: { ref?: unknown }[] | undefined) => rows?.map(row => row.ref)
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString()

describe('the overview of a person', () => {
  beforeAll(async () => {
    process.env.MAIL_OPEN_JUDGMENT = '0'
    await ensureTenant(fixtures, tenantId)
    for (const user of [userId, stranger]) await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password)
      VALUES (${user}::uuid,'authenticated','authenticated',${user + '@test.example.com'},'x')`.execute(fixtures)
    await scopedFixtureWrite(fixtures, tenantId, async trx => {
      const run = (query: ReturnType<typeof sql>) => query.execute(trx)
      const account = await createIntegrationAccount(trx, { tenantId, userId, provider: 'google' as never })
      const foreign = await createIntegrationAccount(trx, { tenantId, userId: stranger, provider: 'google' as never })
      await run(sql`UPDATE integration_account SET account_email='me@example.com' WHERE id=${account}::uuid`)
      await run(sql`INSERT INTO contact(id,tenant_id,first_name,last_name,contacts) VALUES (${ada}::uuid,${tenantId}::uuid,'Ada','Muster','{"emails":["ada@example.com"]}'::jsonb)`)
      for (const last_name of ['Eins', 'Zwei']) await run(sql`INSERT INTO contact(id,tenant_id,first_name,last_name,contacts)
        VALUES (${id()}::uuid,${tenantId}::uuid,'Bert',${last_name},${JSON.stringify({ emails: [last_name.toLowerCase() + '@example.com'] })}::jsonb)`)
      const mail = async (name: string, from: string, to: string, subject: string, at: number, owner = userId, accountId = account) => {
        mails[name] = await createEmailMessage(trx, { tenantId, userId: owner, accountId })
        await run(sql`UPDATE email_message SET subject=${subject}, body_text=${subject}, from_name=${from.split('@')[0]}, from_email_norm=${from},
          from_addr=${JSON.stringify({ email: from })}::jsonb, to_addrs=${JSON.stringify([{ email: to }])}::jsonb, to_emails_norm=${JSON.stringify([to])}::jsonb,
          message_kind=${from === 'me@example.com' ? 'sent' : 'received'}, direction=${from === 'me@example.com' ? 'outbound' : 'inbound'},
          received_at=${day(at)}::timestamptz, sent_at=${day(at)}::timestamptz WHERE id=${mails[name]}::uuid`)
      }
      await mail('old', 'ada@example.com', 'me@example.com', 'Vor dem Kontakt', -20)
      await mail('sent', 'me@example.com', 'ada@example.com', 'Mein Stand', -10)
      await mail('new', 'ada@example.com', 'me@example.com', 'Neue Zahlen', -2)
      await mail('other', 'werbung@example.com', 'me@example.com', 'Angebot der Woche', -1)
      await mail('neu', 'cora@example.com', 'me@example.com', 'Erste Mail', -1)
      await run(sql`UPDATE email_message SET from_name='Cora Neumann' WHERE id=${mails.neu}::uuid`)
      // The same name with an address the contact does not have: named, never merged.
      await mail('private', 'ada.privat@example.com', 'me@example.com', 'Von zu Hause', -4)
      // As the import stores it. The word index takes the name of a sender from from_addr.
      await run(sql`UPDATE email_message SET from_name='Ada Muster', from_addr='{"name":"Ada Muster","email":"ada.privat@example.com"}'::jsonb WHERE id=${mails.private}::uuid`)
      await mail('foreign', 'ada@example.com', 'x@example.com', 'VERBORGEN fremd', -1, stranger, foreign)
      await mail('noai', 'ada@example.com', 'me@example.com', 'VERBORGEN noai', -1)
      await mail('deleted', 'ada@example.com', 'me@example.com', 'VERBORGEN geloescht', -1)
      const noai = (type: string, key: string) => run(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage)
        VALUES (${tenantId}::uuid,${type},${key}::uuid,'user_created',${'a'.repeat(64)},TRUE)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=TRUE`)
      await noai('email_message', mails.noai!)
      await run(sql`UPDATE email_message SET deleted_at=now() WHERE id=${mails.deleted}::uuid`)
      const event = async (key: string, title: string, at: number, status = 'confirmed', email = 'ada@example.com') => {
        events[title] = key
        await run(sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,title,start_time,end_time,status)
          VALUES (${key}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${key},${title},${day(at)}::timestamptz-interval '30 minutes',${day(at)}::timestamptz,${sql.lit(status)})`)
        await run(sql`INSERT INTO calendar_attendee(calendar_event_id,email,name) VALUES (${key}::uuid,${email},'Teilnehmer')`)
      }
      await event(last, 'Letztes Treffen', -5)
      await event(id(), 'Abgesagt', -3, 'cancelled')
      await event(id(), 'VERBORGEN Termin', -1)
      await noai('calendar_event', events['VERBORGEN Termin']!)
      await event(jour, 'Jour Fix', 7)
      await event(id(), 'VERBORGEN kommend', 8)
      await noai('calendar_event', events['VERBORGEN kommend']!)
      await event(id(), 'Nur ich', 9, 'confirmed', 'me@example.com')
      await run(sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,'Lesen')`)
      const job = (key: string, title: string, person: string | null = null, status = 'todo') => run(sql`INSERT INTO task(id,tenant_id,hat_id,title,person_id,status)
        VALUES (${key}::uuid,${tenantId}::uuid,${hat}::uuid,${title},${person}::uuid,${sql.lit(status)})`)
      await job(linked, 'Angebot schicken', ada)
      await job(named, 'Ada Muster anrufen')
      await job(id(), 'Unbeteiligt')
      const secret = id()
      await job(secret, 'VERBORGEN Ada Muster')
      await noai('task', secret)
    })
  }, 120_000)
  afterAll(async () => { delete process.env.MAIL_OPEN_JUDGMENT; await cleanupTenant(fixtures, tenantId).catch(() => undefined); pg.Client.prototype.query = wireQuery as any; await fixtures.destroy(); await closeDatabase() })

  it('answers a name with what is open and what came in since the last contact', async () => {
    const page = await read({ name: 'Ada' }), found = overview(page)
    expect(page.records).toHaveLength(1)
    expect(page.records[0]).toMatchObject({ ref: 'person:' + ada, display_name: 'Ada Muster' })
    // The meeting came after the user's last mail. Neither the cancelled nor the withheld one counts.
    expect(found.last_contact).toMatchObject({ by: 'appointment', record: { ref: 'calendar_event:' + last, title: 'Letztes Treffen' } })
    // Nothing here says whether a reply is due. The mails stand in the list all the same, newest first, and not once more under New.
    expect(found.open.mails).toMatchObject({ items: [{ ref: 'email_message:' + mails.new, unclear: true }, { ref: 'email_message:' + mails.old, unclear: true }], more: 0, unclear: 0, settled: 0 })
    expect(found.recent.items.filter(item => item.kind === 'mail')).toEqual([])
    expect(found.recent.under_open).toBe(1)
    expect(found.recent.earlier_mails![0]).toMatchObject({ ref: 'email_message:' + mails.old })
    expect(refs(found.open.tasks?.items)?.sort()).toEqual(['task:' + linked, 'task:' + named].sort())
    expect(refs(found.open.appointments?.items)).toEqual(['calendar_event:' + jour])
    expect(found.failed).toEqual([])
    expect(found.addresses).toEqual(['ada@example.com'])
    expect(found.mail_notes?.join(' ')).toContain('ada.privat@example.com')
    expect(found.closed).toEqual({ knowledge: 'no model in this test' })
    expect(JSON.stringify(page)).not.toMatch(/VERBORGEN|Angebot der Woche|Nur ich|Unbeteiligt|Von zu Hause/)
    for (const ref of ['person:' + ada, 'email_message:' + mails.new, 'task:' + linked, 'calendar_event:' + jour, 'calendar_event:' + last]) expect(page.meta.source_refs).toContain(ref)
  })

  it('gives the same answer for the address and the reference', async () => {
    const [byName, byMail, byRef] = [await read({ name: 'Ada Muster' }), await read({ email: 'ada@example.com' }), await read({ recordRef: 'person:' + ada })]
    for (const page of [byMail, byRef]) expect([...page.meta.source_refs].sort()).toEqual([...byName.meta.source_refs].sort())
  })

  it('knows a person from mail alone, and says when nobody was in touch before', async () => {
    for (const who of [{ email: 'cora@example.com' }, { name: 'Cora Neumann' }]) {
      const page = await read(who), found = overview(page)
      expect(page.records[0]).not.toHaveProperty('ref')
      expect(found.last_contact).toBeNull()
      expect(refs(found.open.mails?.items)).toEqual(['email_message:' + mails.neu])
      expect(found.recent).toMatchObject({ items: [], under_open: 1 })
    }
  })

  it('never picks one of several people, and never invents one', async () => {
    const page = await read({ name: 'Bert' })
    expect(page.records.map(row => row.display_name).sort()).toEqual(['Bert Eins', 'Bert Zwei'])
    expect(page.records.every(row => !('overview' in row))).toBe(true)
    expect(page.meta.limitations.join(' ')).toContain('picked none')
    expect((await read({ name: 'Niemand Bekannt' })).records.every(row => !('overview' in row))).toBe(true)
    await expect(read({ name: 'Ada', email: 'ada@example.com' })).rejects.toThrow('exactly one')
  })

  it.each([['mail', 'email_message:', ['open', 'mails']], ['task', 'task:', ['open', 'tasks']]] as const)('reads nothing from a closed domain and says so: %s', async (kind, prefix, [group, part]) => {
    for (const access of [{ ...cleared, [kind]: 'shared chat' }, { ...cleared, [kind]: undefined }]) {
      const page = await read({ name: 'Ada' }, access), found = overview(page)
      expect(page.meta.source_refs.filter(ref => ref.startsWith(prefix))).toEqual([])
      expect(found.closed[kind]).toBeTruthy()
      expect(found[group]).not.toHaveProperty(part)
      expect(refs(found.open.appointments?.items)).toEqual(['calendar_event:' + jour])
    }
  })

  it('shows another member of the workspace none of the mail and appointments', async () => {
    const page = await runWithDatabaseTenantContext({ tenantId, userId: stranger, tenantRole: 'user', isPlatformAdmin: false }, () =>
      readWorkspaceDomain(createDefaultReadAdapterRegistry(db), { ...input({ name: 'Ada' }) as object, userId: stranger } as never, { timeoutMs: 20_000 }))
    const text = JSON.stringify(page)
    for (const own of ['Neue Zahlen', 'Vor dem Kontakt', 'Mein Stand', 'Letztes Treffen', 'Jour Fix']) expect(text).not.toContain(own)
  })

  it('puts what awaits the user under open, counts the rest, and lists no mail twice', async () => {
    const mail = new EmailRetrievalGatewayService(db)
    const at = day(-2)
    const thread = (ref: string, rank_group: number) => ({ ref, subject: 'S', effective_at: at, from: { name: 'Ada', email: 'ada@example.com' }, snippet: 'x', rank_group,
      ...(rank_group < 4 ? { open_judgment: { is_open: true, kind: 'question', urgent: true, has_deadline: false } } : {}) })
    const threads = [thread('email_message:' + mails.new, 0), ...Array.from({ length: 6 }, () => thread('email_message:' + id(), 3)), thread('email_message:' + id(), 4), thread('email_message:' + id(), 5)]
    const stub = { resolveEmailIdentities: mail.resolveEmailIdentities.bind(mail),
      participantOpenThreads: async () => ({ threads, coverage: { has_more: false }, resolution: { limitations: [] } }) } as never
    const registry = createDefaultReadAdapterRegistry(db)
    const found = overview(await inside(() => readPersonOverview(db, stub, input({ name: 'Ada' }), child => readWorkspaceDomain(registry, child, { timeoutMs: 20_000 }), 20_000)))
    expect(found.open.mails).toMatchObject({ more: 2, unclear: 1, settled: 1 })
    expect(found.open.mails!.items[0]).toMatchObject({ ref: 'email_message:' + mails.new, open_kind: 'question', urgent: true })
    expect(found.recent.items.filter(item => item.kind === 'mail')).toEqual([])
    expect(found.recent.under_open).toBe(1)
  })

  it('lists the mails in one reply state page by page, the same as the whole list says', async () => {
    const mail = new EmailRetrievalGatewayService(db), request = { tenantId, userId, participants: [{ email: 'ada@example.com' }], orderBy: 'newest_first' as const }
    const everything = await inside(() => mail.participantRecency({ ...request, count: 25 }))
    const waiting = everything.messages.filter(message => message.correspondence?.reply_state === 'no_reply_detected').map(message => message.ref)
    expect(waiting).toEqual(['email_message:' + mails.new, 'email_message:' + mails.old])
    const found: string[] = []
    let cursor: Awaited<ReturnType<typeof mail.participantRecency>>['coverage']['continuation']['cursor'] = null
    for (let page = 0; page < 2; page++) {
      const part = await inside(() => mail.participantRecency({ ...request, count: 1, replyStates: ['no_reply_detected'], cursor }))
      found.push(...part.messages.map(message => message.ref))
      expect(part.coverage.has_more).toBe(page === 0)
      cursor = part.coverage.continuation.cursor
    }
    expect(found).toEqual(waiting)
    expect(cursor).toBeNull()
  })

  it('keeps the parts that are ready when one of them fails', async () => {
    const mail = new EmailRetrievalGatewayService(db), registry = createDefaultReadAdapterRegistry(db)
    const stub = { resolveEmailIdentities: mail.resolveEmailIdentities.bind(mail),
      participantOpenThreads: async () => { throw new Error('too slow') } } as never
    const found = overview(await inside(() => readPersonOverview(db, stub, input({ name: 'Ada' }), child => readWorkspaceDomain(registry, child, { timeoutMs: 20_000 }), 20_000)))
    expect(found.failed).toEqual(['open_mails'])
    expect(found.open).not.toHaveProperty('mails')
    expect(refs(found.open.appointments?.items)).toEqual(['calendar_event:' + jour])
  })

  it('sends the same number of statements for more mails, tasks and appointments', async () => {
    const count = async () => { statements = []; await read({ name: 'Ada Muster' }); const sent = statements.length; statements = undefined; return sent }
    await count()
    const few = await count()
    await scopedFixtureWrite(fixtures, tenantId, async trx => {
      for (let index = 0; index < 20; index++) {
        const key = id()
        await sql`INSERT INTO task(id,tenant_id,hat_id,title,person_id) VALUES (${key}::uuid,${tenantId}::uuid,${hat}::uuid,${'Schritt ' + index},${ada}::uuid)`.execute(trx)
        const copy = id()
        await sql`INSERT INTO email_message(id,tenant_id,user_id,source_account_id,source_provider,source_object_id,subject,body_text,from_name,from_email_norm,from_addr,
            to_addrs,to_emails_norm,message_kind,direction,received_at,sent_at,sync_state,spam_state,ai_processing_state,feed_state)
          SELECT ${copy}::uuid,tenant_id,user_id,source_account_id,source_provider,${copy},subject,body_text,from_name,from_email_norm,from_addr,to_addrs,to_emails_norm,message_kind,direction,
            received_at,sent_at,sync_state,spam_state,ai_processing_state,feed_state FROM email_message WHERE id=${mails.new}::uuid`.execute(trx)
      }
    })
    const many = await count()
    console.log('statements', few, many)
    expect(many).toBe(few)
  })
})
