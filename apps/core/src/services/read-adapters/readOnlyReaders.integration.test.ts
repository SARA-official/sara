// Every reader that is declared read only runs once on stored data. PostgreSQL refuses a write or a
// row lock inside such a transaction (25006), so a hidden one fails here and not in a conversation.
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  cleanupTenant, createEmailMessage, createIntegrationAccount, createTestDb, ensureTenant, id, scopedFixtureWrite,
} from '../../tests/heartbeat/test-fixtures'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { calendarExportService } from '../CalendarExportService'
import { withOccurrences } from '../calendarOccurrenceStore'
import { calendarService } from '../CalendarService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { ChatReadGatewayService } from '../retrieval/ChatReadGatewayService'
import { CompanyReadGatewayService } from '../retrieval/CompanyReadGatewayService'
import { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { InitiativeReadGatewayService } from '../retrieval/InitiativeReadGatewayService'
import { PREPARED_EMAIL_INTELLIGENCE_SIGNAL_VERSION } from '../prepared-metadata/PreparedEmailIntelligenceService'
import { CanonicalCalendarReadGateway } from './CanonicalCalendarReadGateway'
import { CanonicalTaskReadGateway } from './CanonicalTaskReadGateway'
import { readContactRelationships } from './ContactRelationshipReadGateway'
import { WorkspaceNoteReadGateway } from './WorkspaceNoteReadGateway'

// Fixtures use the test owner. The readers use the runtime role and its row security.
const fixtures = createTestDb()
const db = getDatabase()
const tenantId = id(), userId = id(), hat = id(), task = id(), contact = id(), company = id(), initiative = id()
const thread = id(), message = id(), note = id(), asset = id(), version = id(), event = id(), mailThread = id(), next = id(), container = id()
let account: string, mail: string
const mailbox = { kind: 'owner', userId } as never
const base = { tenantId, userId, answerContract: 'list', count: 5 } as const
const timeRange = { start: '2026-12-01T00:00:00.000Z', end: '2026-12-31T00:00:00.000Z' }

// The pool wraps `query` of each client when it connects, so the observer has to be there first.
const wireQuery = pg.Client.prototype.query as (...args: any[]) => any
let opened: string[] | undefined
let statements: string[] = []
// Statements that another connection sent while a reader's transaction was open.
let beside: string[] = []
const inTransaction = new Set<unknown>()
pg.Client.prototype.query = function (this: any, ...args: any[]) {
  const text = String(args[0]?.text ?? args[0]).trim().toLowerCase()
  if (opened) statements.push(text)
  if (opened && inTransaction.size && !inTransaction.has(this)) beside.push(text.replace(/\s+/g, ' ').slice(0, 160))
  if (/^(begin|start transaction)/.test(text)) { opened?.push(text); if (text.includes('read only')) inTransaction.add(this) }
  if (/^(commit|rollback)/.test(text)) inTransaction.delete(this)
  return wireQuery.apply(this, args)
} as any
async function wire<T>(work: () => Promise<T>) {
  const seen: string[] = opened = []
  beside = []
  statements = []
  try {
    return { value: await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work), opened: seen }
  } finally { opened = undefined }
}

describe('readers declared read only', () => {
  beforeAll(async () => {
    await ensureTenant(fixtures, tenantId)
    await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${userId}::uuid,'authenticated','authenticated',${userId + '@test.example.com'},'x')`.execute(fixtures)
    await scopedFixtureWrite(fixtures, tenantId, async trx => {
      const run = (query: ReturnType<typeof sql>) => query.execute(trx)
      account = await createIntegrationAccount(trx, { tenantId, userId, provider: 'google' as never })
      mail = await createEmailMessage(trx, { tenantId, userId, accountId: account })
      await run(sql`UPDATE email_message SET subject='Angebot Musterwerk', body_text='Bitte um Antwort zum Angebot', from_name='Ada Muster',
        from_email_norm='ada@example.com', sent_at=now() WHERE id=${mail}::uuid`)
      await run(sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at)
        VALUES (${mailThread}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${mailThread},now())`)
      await run(sql`UPDATE email_message SET thread_id=${mailThread}::uuid WHERE id=${mail}::uuid`)
      await run(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash) VALUES (${tenantId}::uuid,'email_message',${mail}::uuid,'h')
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET source_hash='h'`)
      await run(sql`INSERT INTO prepared_job(tenant_id,object_ref_id,lane,source_hash,job_version,idempotency_key)
        SELECT tenant_id,id,'prepared.embedding','h','1',${id()} FROM object_ref WHERE object_id=${mail}::uuid AND tenant_id=${tenantId}::uuid`)
      await run(sql`INSERT INTO prepared_object_signal(tenant_id,object_ref_id,object_type,object_id,signal_key,signal_version,source_hash,confidence_kind,status,prepared_at,value_json)
        SELECT tenant_id,id,'email_message',${mail},'email.reply_state',${PREPARED_EMAIL_INTELLIGENCE_SIGNAL_VERSION},'h','deterministic','active',now()+interval '1 minute',
          '{"state":"open","reply_evidence":{"judgment_state":"required","state":"no_evidence"}}' FROM object_ref WHERE object_id=${mail}::uuid AND tenant_id=${tenantId}::uuid`)
      // A sender who is only known from mail headers, so the name search reads the mailbox.
      const other = await createEmailMessage(trx, { tenantId, userId, accountId: account })
      await run(sql`UPDATE email_message SET from_name='Bert Beispiel', from_email_norm='bert@example.com', sent_at=now() WHERE id=${other}::uuid`)
      await run(sql`INSERT INTO communication_workstream(tenant_id,workstream_key,active_state,waiting_on,thread_ids)
        VALUES (${tenantId}::uuid,'w','active','us',${JSON.stringify([mailThread])}::jsonb)`)
      await run(sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,'Lesen')`)
      await run(sql`INSERT INTO task(id,tenant_id,hat_id,title,due_date) VALUES (${task}::uuid,${tenantId}::uuid,${hat}::uuid,'Angebot lesen',now()+interval '1 day')`)
      await run(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${contact}::uuid,${tenantId}::uuid,'Ada','Muster')`)
      await run(sql`INSERT INTO company(id,tenant_id,name) VALUES (${company}::uuid,${tenantId}::uuid,'Musterwerk')`)
      await run(sql`INSERT INTO contact_company(contact_id,company_id,tenant_id) VALUES (${contact}::uuid,${company}::uuid,${tenantId}::uuid)`)
      await run(sql`INSERT INTO initiative(id,tenant_id,hat_id,name) VALUES (${initiative}::uuid,${tenantId}::uuid,${hat}::uuid,'Angebot')`)
      await run(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${thread}::uuid,${tenantId}::uuid,${userId}::uuid,'Angebot','private')`)
      await run(sql`INSERT INTO chat_messages(id,thread_id,role,content) VALUES (${message}::uuid,${thread}::uuid,'user','Wie steht das Angebot?')`)
      // An event of a real calendar also gets its possible changes and the user's own answer.
      await run(sql`UPDATE integration_account SET status='active', enabled_products=coalesce(enabled_products,'{}')||'{"calendar":true}' WHERE id=${account}::uuid`)
      await run(sql`INSERT INTO external_container(id,tenant_id,user_id,source_provider,source_account_id,source_container_id,product,container_type,name)
        VALUES (${container}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${container},'calendar','calendar','Arbeit')`)
      await run(sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,title,start_time,end_time)
        VALUES (${event}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${event},'Angebot besprechen','2026-12-10T09:00:00Z','2026-12-10T10:00:00Z')`)
      await run(sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,title,start_time,end_time)
        VALUES (${next}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${next},'Angebot nachfassen',now()+interval '1 day',now()+interval '1 day 1 hour')`)
      await run(sql`UPDATE calendar_event SET calendar_container_id=${container}::uuid WHERE tenant_id=${tenantId}::uuid`)
      await run(sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,current_version) VALUES (${asset}::uuid,${tenantId}::uuid,${userId}::uuid,'n.md','text/markdown',1)`)
      await run(sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_path,filename,mime,created_by) VALUES (${version}::uuid,${asset}::uuid,1,${version},'n.md','text/markdown',${userId}::uuid)`)
      await run(sql`INSERT INTO asset_text(asset_version_id,text_plain,text_source) SELECT ${version}::uuid,'Angebot an Musterwerk',(enum_range(NULL::asset_text_source_enum))[1]`)
      await run(sql`INSERT INTO notes(id,tenant_id,owner_id,title,current_asset_id,current_asset_version_id)
        VALUES (${note}::uuid,${tenantId}::uuid,${userId}::uuid,'Angebot',${asset}::uuid,${version}::uuid)`)
    })
  }, 120_000)
  afterAll(async () => { await cleanupTenant(fixtures, tenantId).catch(() => undefined); pg.Client.prototype.query = wireQuery as any; await fixtures.destroy(); await closeDatabase() })

  const email = () => new EmailRetrievalGatewayService(db) as any
  // Reader, the stored record its answer has to contain, the call.
  const chat = () => new ChatReadGatewayService(db)
  const tasks = () => new CanonicalTaskReadGateway(db) as any
  const calendar = () => new CanonicalCalendarReadGateway(db)
  const readers: Array<[string, () => string, () => Promise<unknown>]> = [
    ['mail index lag', () => '"pending_job_count":1', () => email().indexLag({ tenantId, userId })],
    ['mail index lag of named mails', () => '"pending_job_count":1', () => email().indexLag({ tenantId, userId, recordRefs: ['email_message:' + mail] })],
    ['mail word search in a window', () => mail, () => email().loadWindowedCandidateIds({ tenantId, mailboxUserId: userId, sourceAccountIds: [account], queryTerms: ['Angebot'], windowSize: 50, limit: 10 })],
    ['mail participants', () => 'bert@example.com', () => email().resolveEmailIdentities({ tenantId, mailboxScope: mailbox, participants: [{ name: 'Bert Beispiel', role: 'sender' }] })],
    ['mail participants of a ranked search', () => 'bert@example.com', () => email().resolveIdentitiesInOwnTransaction(tenantId, [{ name: 'Bert Beispiel', role: 'sender' }], { userId, accountIds: [account] })],
    ['mail participants with all current contacts', () => 'bert@example.com', () => email().resolveIdentitiesInOwnTransaction(tenantId, [{ name: 'Bert Beispiel', role: 'sender' }], { userId, accountIds: [account] }, true)],
    ['mails waiting for an answer', () => mail, () => email().waitingOnMe({ tenantId, userId })],
    ['chat sources', () => '[]', () => chat().refusedSourceRefs({ tenantId, userId, recordRefs: ['chat_message:' + message] })],
    ['open tasks', () => task, () => tasks().openEnumeration({ ...base, domain: 'task', readMode: 'open_enumeration' })],
    ['due tasks', () => task, () => tasks().dueScan({ ...base, domain: 'task', readMode: 'due_scan' })],
    ['recent tasks', () => task, () => tasks().recentActivity({ ...base, domain: 'task', readMode: 'recent_activity' })],
    ['initiatives', () => initiative, () => new InitiativeReadGatewayService(db).overview({ tenantId, userId, count: 5 } as never)],
    ['companies', () => company, () => new CompanyReadGatewayService(db).list({ tenantId, userId, name: 'Musterwerk', count: 5 })],
    ['one company', () => company, () => new CompanyReadGatewayService(db).detail({ tenantId, companyId: company })],
    ['relationships of a contact', () => '"records"', () => readContactRelationships(db, { tenantId, userId, contactId: contact })],
    ['note search', () => note, () => new WorkspaceNoteReadGateway(db).search({ ...base, domain: 'note', readMode: 'search', query: 'Angebot' } as never)],
    ['calendar range', () => event, () => calendar().search({ ...base, domain: 'calendar', readMode: 'range', timeRange } as never)],
    ['next calendar events', () => next, () => calendar().next({ ...base, domain: 'calendar', readMode: 'next' } as never)],
    ['one calendar event', () => event, () => calendar().detail({ ...base, domain: 'calendar', readMode: 'detail', recordRef: 'calendar_event:' + event } as never)],
  ]

  it('announces a waiting mail only while the worker would still take it', async () => {
    let clock = 0
    // Every measurement is past the thirty second reuse of the one before, and nothing it keeps outlives this test.
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock += 60_000)
    const waiting = async () => (await wire(() => email().indexLag({ tenantId, userId }) as Promise<{ source_count: number }>)).value.source_count
    const judge = (admission: string) => scopedFixtureWrite(fixtures, tenantId, async trx => {
      await sql`INSERT INTO user_roles(user_id,tenant_id,role) SELECT ${userId}::uuid,${tenantId}::uuid,'user'
        WHERE NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id=${userId}::uuid AND tenant_id=${tenantId}::uuid)`.execute(trx)
      await sql`DELETE FROM email_index_classification WHERE email_message_id=${mail}::uuid`.execute(trx)
      await sql`INSERT INTO email_index_classification(tenant_id,email_message_id,user_id,sender_kind,source_hash,source_revision,admission,admission_reason,decided_stage)
        SELECT tenant_id,id,user_id,'unknown',${'a'.repeat(64)},email_index_source_revision,${admission},'test',1 FROM email_message WHERE id=${mail}::uuid`.execute(trx)
    })
    try {
      await judge('noise')
      expect(await waiting()).toBe(0)
      await judge('relevant')
      expect(await waiting()).toBe(1)
    } finally {
      await scopedFixtureWrite(fixtures, tenantId, trx => sql`DELETE FROM email_index_classification WHERE email_message_id=${mail}::uuid`.execute(trx))
      now.mockRestore()
    }
  })

  it.each(readers)('%s', async (_name, stored, read) => {
    const log = vi.spyOn(console, 'error')
    const { value, opened } = await wire(read)
    expect(JSON.stringify(value)).toContain(stored())
    expect(opened.length).toBeGreaterThan(0)
    expect(opened.filter(text => !text.includes('read only'))).toEqual([])
    // A second connection would wait on a full pool for the reader that holds the first one.
    expect(beside).toEqual([])
    expect(log.mock.calls.filter(([line]) => String(line).includes('read only transaction'))).toEqual([])
    log.mockRestore()
  })

  it('extends an imported series between two reads and asks for its stored end without an own statement', async () => {
    const year = new Date().getUTCFullYear()
    const chatRange = (y: number) => calendar().search({ ...base, domain: 'calendar', readMode: 'range',
      timeRange: { start: `${y}-12-01T00:00:00.000Z`, end: `${y}-12-31T00:00:00.000Z` } } as never)
    const webPage = (y: number) => calendarService.listPage(tenantId, userId,
      { start_date: new Date(`${y}-12-01T00:00:00Z`), end_date: new Date(`${y}-12-31T00:00:00Z`) }, { size: 50 })
    const askedForEnd = () => statements.filter(text => text.includes('{ics_import,through}')).length

    for (const read of [() => chatRange(year), () => webPage(year)]) {
      await wire(read)
      expect(askedForEnd()).toBe(1)
    }

    await wire(() => withOccurrences(async store => {
      const file = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//', 'BEGIN:VEVENT', 'UID:jahrestreffen@test', `DTSTAMP:${year}0101T000000Z`,
        `DTSTART:${year}1215T100000Z`, `DTEND:${year}1215T110000Z`, 'RRULE:FREQ=YEARLY', 'SUMMARY:Jahrestreffen', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n')
      for (const series of calendarExportService.parseICal(file)) await calendarService.importICal(tenantId, userId, series, store)
    }))
    // Within the imported time a read stays a read.
    const near = await wire(() => chatRange(year + 1))
    expect(JSON.stringify(near.value)).toContain('Jahrestreffen')
    expect(JSON.stringify(near.value)).toContain('"calendar_decision"')
    expect(near.opened.filter(text => !text.includes('read only'))).toEqual([])
    expect(beside).toEqual([])
    // Beyond it the first read ends, the series is extended, and the second read is complete.
    const far = await wire(() => chatRange(year + 4))
    expect(JSON.stringify(far.value)).toContain('Jahrestreffen')
    expect(far.opened.filter(text => text.includes('read only'))).toHaveLength(near.opened.length + 1)
    expect(beside).toEqual([])
    expect((await wire(() => webPage(year + 6))).value.events.map(found => found.title)).toEqual(['Jahrestreffen'])
  })

  it('fails loudly, without a writable second try, when a declared read locks a row', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { opened } = await wire(() => expect(db.transaction().setAccessMode('read only')
      .execute(trx => sql`SELECT id FROM task WHERE id=${task}::uuid FOR SHARE`.execute(trx))).rejects.toMatchObject({ code: '25006' }))
    expect(opened).toHaveLength(1)
    expect(log).toHaveBeenCalledWith('[Database] A read only transaction tried to write', expect.objectContaining({ code: '25006' }))
    log.mockRestore()
  })
})
