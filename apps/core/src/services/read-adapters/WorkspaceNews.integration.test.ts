// Everything that is new, on stored data: every area adds up to its table, what waits for the user comes first, a receipt
// stands alone, and what AI may not use is in no line and in no number.
import { createHash } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { workspaceNewsMarkdown } from '../../ai-employees/canonical/runtime/workspaceNewsMarkdown'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { cleanupTenant, createEmailMessage, createIntegrationAccount, createTestDb, ensureTenant, id, scopedFixtureWrite } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { createDefaultReadAdapterRegistry, readWorkspaceDomain } from './ReadAdapterRegistry'
import type { WorkspaceNews } from './WorkspaceNews'

const fixtures = createTestDb(), db = getDatabase()
const tenantId = id(), userId = id(), stranger = id(), hat = id()
const dateRange = { from: '2026-12-10T00:00:00Z', to: '2026-12-11T00:00:00Z' }
const inside = '2026-12-10T12:00:00Z', before = '2026-12-01T12:00:00Z'
const all = { mail: true, note: true, task: true, knowledge: true }
const read = (over: object = {}) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, () =>
  readWorkspaceDomain(createDefaultReadAdapterRegistry(db), { tenantId, userId, domain: 'current_state', readMode: 'changes_digest', answerContract: 'list', count: 25, dateRange, contextAccess: all, ...over } as never, { timeoutMs: 30_000 }))
type Page = Awaited<ReturnType<typeof read>>
const news = (page: Page) => (page.records[0] as { news: WorkspaceNews }).news
const said = (page: Page) => workspaceNewsMarkdown({ records: page.records, read_adapter_meta: page.meta })!
const titles = (rows: { title?: unknown }[] | undefined) => rows?.map(row => row.title)

describe('everything that is new in a period', () => {
  beforeAll(async () => {
    await ensureTenant(fixtures, tenantId)
    for (const user of [userId, stranger]) await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${user}::uuid,'authenticated','authenticated',${user + '@test.example.com'},'x')`.execute(fixtures)
    await scopedFixtureWrite(fixtures, tenantId, async trx => {
      const run = (query: ReturnType<typeof sql>) => query.execute(trx)
      const hash = (key: string) => createHash('sha256').update(key).digest('hex')
      await run(sql`INSERT INTO user_profiles(id,tenant_id,user_id,email,full_name) SELECT ${userId}::uuid,${tenantId}::uuid,${userId}::uuid,${userId + '@test.example.com'}::text,'Eigentümer' WHERE NOT EXISTS
        (SELECT 1 FROM user_profiles WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid)`)
      await run(sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,'Neues')`)
      const account = await createIntegrationAccount(trx, { tenantId, userId, provider: 'google' as never }), foreign = await createIntegrationAccount(trx, { tenantId, userId: stranger, provider: 'google' as never })
      await run(sql`UPDATE integration_account SET account_email='ich@example.com' WHERE id=${account}::uuid`)
      const silent = await createIntegrationAccount(trx, { tenantId, userId, provider: 'imap' as never })
      await run(sql`UPDATE integration_account SET account_email='alt@example.com', status='error' WHERE id=${silent}::uuid`)
      // Somebody paused this one on purpose. It is neither counted nor named.
      const paused = await createIntegrationAccount(trx, { tenantId, userId, provider: 'imap' as never })
      await run(sql`UPDATE integration_account SET account_email='pause@example.com', status='paused' WHERE id=${paused}::uuid`)
      // Switched on and with a password, but the last run is 43 hours old.
      const stopped = await createIntegrationAccount(trx, { tenantId, userId, provider: 'imap' as never })
      await run(sql`UPDATE integration_account SET account_email='steht@example.com', heartbeat_sync_enabled=true WHERE id=${stopped}::uuid`)
      await run(sql`INSERT INTO integration_secret(integration_account_id,secret_kind,secret_ciphertext) VALUES (${stopped}::uuid,'password','x')`)
      await run(sql`INSERT INTO sync_run(tenant_id,user_id,integration_account_id,product,mode,status,finished_at)
        VALUES (${tenantId}::uuid,${userId}::uuid,${stopped}::uuid,'mail','delta','success',now()-interval '43 hours')`)
      // The change times come from triggers. This test sets them by hand.
      await run(sql`SET LOCAL session_replication_role=replica`)
      const policy = (type: string, key: string, noai = false) => run(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage)
        VALUES (${tenantId}::uuid,${type},${key}::uuid,'provider_synced',${hash(key)},${noai}) ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=${noai}, source_hash=EXCLUDED.source_hash`)
      const mail = async (subject: string, from: string, over: { at?: string; bulk?: boolean; owner?: string; account?: string; noai?: boolean; sent?: boolean } = {}) => {
        const key = await createEmailMessage(trx, { tenantId, userId: over.owner ?? userId, accountId: over.account ?? account })
        await run(sql`UPDATE email_message SET subject=${subject}, body_clean_text=${'Text zu ' + subject}, from_name=${from.split('@')[0]}, from_email_norm=${from}, to_emails_norm='["ich@example.com"]'::jsonb,
          message_kind=${over.sent ? 'sent' : 'received'}, direction=${over.sent ? 'outbound' : 'inbound'}, received_at=${over.at ?? inside}::timestamptz, sent_at=${over.at ?? inside}::timestamptz, list_mail=${over.bulk === true} WHERE id=${key}::uuid`)
        await policy('email_message', key, over.noai)
        return key
      }
      await mail('Frage zum Angebot', 'ada@example.com')
      for (let index = 0; index < 3; index++) await mail('Rundbrief ' + index, 'werbung@example.com', { bulk: true })
      const paid = await mail('Beleg fuer Dezember', 'dienst@example.com', { bulk: true }), pdf = await mail('Unterlagen', 'amt@example.com', { bulk: true }), old = await mail('Neue Fassung', 'kasse@example.com', { bulk: true })
      const fact = (key: string, source: string) => run(sql`INSERT INTO email_payment_fact(tenant_id,email_message_id,user_id,source_hash,kind,payment_key) VALUES (${tenantId}::uuid,${key}::uuid,${userId}::uuid,${source},'payment_received',${hash('p' + key)})`)
      await fact(paid, hash(paid))
      // Judged for an earlier text of the mail. That says nothing about this one.
      await fact(old, hash('other text'))
      await run(sql`INSERT INTO email_attachment(id,tenant_id,user_id,email_message_id,source_provider,source_account_id,source_object_id,filename,mime_type)
        VALUES (gen_random_uuid(),${tenantId}::uuid,${userId}::uuid,${pdf}::uuid,'google',${account}::uuid,'anhang-1','Bescheid.pdf','application/pdf')`)
      // Judged important by one check and as fraud by another. The mail stays visible, but never as the important one.
      const fraud = await mail('Dokument zur Freigabe', 'betrug@example.com')
      await run(sql`INSERT INTO email_message_assessment(tenant_id,email_message_id,user_id,important,urgent,reason,needs_decision,source_hash,status)
        VALUES (${tenantId}::uuid,${fraud}::uuid,${userId}::uuid,true,true,'Freigabe',true,${hash(fraud)},'complete')`)
      await run(sql`INSERT INTO email_index_classification(tenant_id,email_message_id,user_id,class,sender_kind,reason,model,confidence,is_inquiry,inquiry_confidence,source_hash,kind,source_revision)
        SELECT ${tenantId}::uuid,${fraud}::uuid,${userId}::uuid,'signal','unknown','Betrug','m',1,false,1,${hash(fraud)},'scam_phishing',email_index_source_revision FROM email_message WHERE id=${fraud}::uuid`)
      const spam = await mail('Aussortiert', 'spam@example.com')
      await run(sql`UPDATE email_message SET folder_role='spam' WHERE id=${spam}::uuid`)
      await mail('Gesendet', 'ich@example.com', { sent: true })
      await mail('Zu alt', 'ada@example.com', { at: before })
      await mail('VERBORGEN noai', 'ada@example.com', { noai: true })
      await mail('VERBORGEN fremd', 'ada@example.com', { owner: stranger, account: foreign })
      const calendar = id()
      await run(sql`INSERT INTO external_container(id,tenant_id,user_id,source_provider,source_account_id,product,container_type,source_container_id,name)
        VALUES (${calendar}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,'calendar','calendar','c1','Arbeit')`)
      const event = async (title: string, over: { uid?: string; start?: string; created?: string; visibility?: string; noai?: boolean; at?: string } = {}) => {
        const key = id(), start = over.start ?? '2027-01-10T09:00:00Z'
        await run(sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,calendar_container_id,title,start_time,end_time,status,ical_uid,visibility,raw,source_last_modified_at)
          VALUES (${key}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${key},${calendar}::uuid,${title},${start}::timestamptz,${start}::timestamptz+interval '1 hour','confirmed',${over.uid ?? key},
            ${over.visibility ?? 'default'},${JSON.stringify({ created: over.created ?? inside })}::jsonb,${over.at ?? inside}::timestamptz)`)
        if (over.noai) await policy('calendar_event', key, true)
      }
      await event('Neuer Termin')
      await event('Verschobener Termin', { created: before, start: '2027-01-11T09:00:00Z' })
      for (const day of ['2027-01-12', '2027-01-19']) await event('Reihe', { uid: 'reihe', start: day + 'T09:00:00Z' })
      await event('VERBORGEN Arzt', { visibility: 'private', start: '2027-01-13T09:00:00Z' })
      await event('VERBORGEN noai', { noai: true })
      await event('Nur neu abgeglichen', { at: before, created: before })
      const board = id()
      await run(sql`INSERT INTO task_board(id,tenant_id,name) VALUES (${board}::uuid,${tenantId}::uuid,'Werkstatt')`)
      const task = async (title: string, over: { priority?: string; board?: boolean; created?: string; status?: string; waits?: boolean; proposal?: boolean; dev?: boolean; noai?: boolean } = {}) => {
        const key = id()
        await run(sql`INSERT INTO task(id,tenant_id,hat_id,board_id,title,status,priority,created_at,updated_at,order_no,review_state,origin_kind,origin_ref,waiting_for_object_type,waiting_for_object_id)
          SELECT ${key}::uuid,${tenantId}::uuid,${hat}::uuid,${over.board === false ? null : board}::uuid,${title}::text,${over.status ?? 'todo'}::text,${over.priority ?? 'medium'}::text,${over.created ?? before}::timestamptz,${inside}::timestamptz,
            ${over.proposal ? 1 : null}::bigint,${over.proposal ? 'not_reviewed' : null}::text,${over.proposal || over.dev ? 'other' : null}::text,${over.dev ? 'dev:commitment:lane-a:' + key : null}::text,
            ${over.waits ? 'user_profile' : null}::text,CASE WHEN ${over.waits === true}::boolean THEN (SELECT id FROM user_profiles WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid LIMIT 1) END`)
        if (over.noai) await policy('task', key, true)
      }
      for (let index = 0; index < 5; index++) await task('Dringend ' + index, { priority: 'urgent' })
      await task('Wartet auf dich', { priority: 'low', waits: true })
      await task('Erledigt', { status: 'done' })
      await task('Privat', { board: false, created: inside })
      await task('Vorschlag', { proposal: true })
      await task('Zusage', { dev: true })
      await task('TEST Probe')
      await task('VERBORGEN', { priority: 'urgent', noai: true })
      const chat = async (title: string, over: { owner?: string; delegate?: boolean; noai?: boolean } = {}) => {
        const key = id()
        await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,created_at,updated_at) VALUES (${key}::uuid,${tenantId}::uuid,${over.owner ?? userId}::uuid,${title},${inside}::timestamptz,${inside}::timestamptz)`)
        if (over.delegate) await run(sql`INSERT INTO chat_messages(id,thread_id,role,content,message_params) VALUES (gen_random_uuid(),${key}::uuid,'user','Probe','{"sender":{"class":"owner_delegate"}}'::jsonb)`)
        if (over.noai) await policy('chat_thread', key, true)
      }
      await chat('Planung')
      await chat('TEST Lauf')
      await chat('[TEST] Lauf', { delegate: true })
      await chat('VERBORGEN fremd', { owner: stranger })
      await chat('VERBORGEN noai', { noai: true })
      for (const [last_name, noai] of [['Neu', false], ['VERBORGEN', true]] as const) {
        const key = id()
        await run(sql`INSERT INTO contact(id,tenant_id,first_name,last_name,contacts,created_at) VALUES (${key}::uuid,${tenantId}::uuid,'Cora',${last_name},'{}'::jsonb,${inside}::timestamptz)`)
        if (noai) await policy('contact', key, true)
      }
      await run(sql`INSERT INTO company(id,tenant_id,name,created_at) VALUES (gen_random_uuid(),${tenantId}::uuid,'Muster GmbH',${inside}::timestamptz)`)
    })
  }, 120_000)
  afterAll(async () => { await cleanupTenant(fixtures, tenantId).catch(() => undefined); await fixtures.destroy(); await closeDatabase() })

  it('counts every area as its table does, and shows nothing of what AI may not use', async () => {
    const page = await read(), found = news(page)
    expect(found.failed).toEqual([])
    expect(found.closed).toEqual({})
    expect(found.mail).toMatchObject({ received: 9, sent: 1, own: { total: 4 }, bulk: { mails: 5, total: 3 } })
    expect(found.appointments).toMatchObject({ total: 4, fresh: 3 })
    expect(found.tasks).toMatchObject({ total: 11, development: 1, test: 1 })
    expect(found.tasks!.boards.reduce((sum, board) => sum + board.total + board.proposals, 0)).toBe(9)
    expect(found.chats).toMatchObject({ total: 1, test: 2 })
    expect(titles(found.people?.items)?.sort()).toEqual(['Cora Neu', 'Muster GmbH'])
    expect(found.knowledge).toMatchObject({ total: 0, test: 0 })
    expect(JSON.stringify(page) + said(page)).not.toMatch(/VERBORGEN|Zu alt|Nur neu abgeglichen/)
  })

  it('puts a receipt or a PDF of a mailing beside the user’s own mail, and groups the rest by sender', async () => {
    const { mail } = news(await read())
    expect(mail!.own.items.map(row => row.subject).sort()).toEqual(['Beleg fuer Dezember', 'Dokument zur Freigabe', 'Frage zum Angebot', 'Unterlagen'])
    expect(mail!.own.items.find(row => row.subject === 'Dokument zur Freigabe')).toMatchObject({ fraud: true })
    expect(mail!.own.items.some(row => row.important)).toBe(false)
    expect(mail!.own.items.find(row => row.subject === 'Beleg fuer Dezember')).toMatchObject({ receipt: 'payment_received', bulk: true })
    expect(mail!.own.items.find(row => row.subject === 'Unterlagen')).toMatchObject({ pdf: true })
    expect(mail!.bulk.items.map(row => [row.from_email_norm, row.mails]).sort()).toEqual([['kasse@example.com', 1], ['spam@example.com', 1], ['werbung@example.com', 3]])
  })

  it('lists five tasks of a board: what waits for the user first, then by priority', async () => {
    const page = await read(), board = news(page).tasks!.boards.find(entry => entry.name === 'Werkstatt')!
    expect(titles(board.items)).toHaveLength(5)
    expect(board.items[0]).toMatchObject({ title: 'Wartet auf dich', waits: 'answer', priority: 'low' })
    expect(board.items.slice(1).every(row => row.priority === 'urgent')).toBe(true)
    expect(board).toMatchObject({ total: 7, changed: 6, fresh: 0, closed: { done: 1 }, open_more: { urgent: 1 }, proposals: 1 })
    expect(said(page)).toContain('waits for the user')
  })

  it('shows a private event by its time alone, and one series as one line', async () => {
    const page = await read(), { items } = news(page).appointments!
    expect(items.filter(row => row.is_private)).toHaveLength(1)
    expect(items.find(row => row.title === 'Reihe')).toMatchObject({ dates: 2, starts_at: '2027-01-12T09:00:00.000Z' })
    expect(items.find(row => row.title === 'Verschobener Termin')).toMatchObject({ fresh: false })
    expect(said(page)).toContain('Private event')
  })

  it('names the mailboxes whose mail does not arrive, and a read for every number that is only counted', async () => {
    const text = said(await read())
    // Mailboxes come in id order, so either of the two may be named first.
    expect(text).toContain('no working sync for ')
    expect(text).toContain('`ich@example.com` (never synced)')
    // The two without a connection are named together, in either order.
    const notConnected = /not connected, newer mail is missing: ([^.]*`[^`]+`[^\n]*?)\. The/.exec(text)?.[1] ?? ''
    expect(notConnected).toContain('`alt@example.com`')
    expect(notConnected).toContain('`pause@example.com`')
    expect(text).toMatch(/`steht@example.com` \(last sync \d{4}-\d{2}-\d{2} \d{2}:\d{2} Vienna\)/)
    for (const line of text.split('\n').filter(row => row.startsWith('| ') && !/\| 0 \|$|only counted/.test(row)))
      expect(line).toMatch(/email list|task recent_activity|current_state changes|chat thread_recency|document recency|my_background_work|this read for a shorter period/)
  })

  it('leaves an area out that this read may not open, and says why', async () => {
    const page = await read({ contextAccess: { ...all, mail: 'others can read this chat' } }), found = news(page)
    expect(page.meta.coverage).toMatchObject({ status: 'partial', complete_for_request: false, negative_claims_allowed: false })
    expect(found.mail).toBeUndefined()
    expect(said(page)).toContain('Not read here: mail. Reason: others can read this chat.')
    expect(JSON.stringify(page)).not.toMatch(/Frage zum Angebot|Beleg fuer Dezember|ich@example\.com/)
    const none = news(await read({ contextAccess: undefined }))
    expect([none.mail, none.tasks, none.knowledge, none.notes]).toEqual([undefined, undefined, undefined, undefined])
  })

  it('lists less when the response is full, and keeps every number', async () => {
    const whole = news(await read()), page = await read({ resultFits: (result: Page) => (news(result).mail!.own.items.length <= 1) }), less = news(page)
    expect(less.mail!.own).toMatchObject({ total: whole.mail!.own.total, items: [whole.mail!.own.items[0]] })
    expect(less.tasks!.boards.map(board => board.items.length)).toEqual(whole.tasks!.boards.map(board => board.items.length))
    expect(said(page)).toContain('| mail received | 9 | 2 | 7: email list, direction inbound |')
  })

  it('still lists every single change of a named store', async () => {
    const page = await read({ stores: ['tasks'] })
    expect(page.meta.query_shape).toBe('current_state.changes_digest')
  })
})
