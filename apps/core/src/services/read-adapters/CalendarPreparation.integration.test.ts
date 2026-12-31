// Context beside calendar events, on stored data: what may start a search, what may be found, and
// that the number of statements does not depend on the number of events.
import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cleanupTenant, createEmailMessage, createIntegrationAccount, createTestDb, ensureTenant, id, scopedFixtureWrite } from '../../tests/heartbeat/test-fixtures'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { readPreparationEvents } from '../../db/repositories/calendarPreparationMail'
import { PRIVATE_EVENT_SEARCH_NOTE, readOpenCalendarEventRefs } from '../../db/repositories/privateCalendarEvents'
import { PreparedObjectReadService } from '../prepared-metadata/PreparedObjectReadService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import type { EventPreparation, PagePreparation } from './CalendarPreparation'
import { createDefaultReadAdapterRegistry, readWorkspaceDomain } from './ReadAdapterRegistry'

const fixtures = createTestDb()
const db = getDatabase()
const tenantId = id(), userId = id(), stranger = id(), hat = id(), task = id(), note = id(), asset = id(), version = id()
const noaiNote = id(), deletedNote = id()
const open = id(), again = id(), closed = id(), alone = id(), cancelled = id(), guarded = id(), meeting = id()
const mails: Record<string, string> = {}
const tasks: Record<string, string> = {}
const wireQuery = pg.Client.prototype.query as (...args: any[]) => any
let statements: string[] | undefined
pg.Client.prototype.query = function (this: any, ...args: any[]) {
  statements?.push(String(args[0]?.text ?? args[0]).replace(/\s+/g, ' ').trim())
  return wireQuery.apply(this, args)
} as any
const inside = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, work)
// The live read always has a time limit, and only that path adds the context.
const limit = { timeoutMs: 20_000 }
const cleared = { mail: true, note: true, knowledge: true, task: true }
const read = (start: string, end: string, intent: 'preparation' | 'overview' = 'preparation', contextAccess: object | undefined = cleared) =>
  inside(() => readWorkspaceDomain(createDefaultReadAdapterRegistry(db), { tenantId, userId, domain: 'calendar', readMode: 'range', answerContract: 'list',
    count: 50, timeRange: { start, end }, filters: { intent }, contextAccess } as never, limit))
const context = (page: Awaited<ReturnType<typeof read>>, event: string) =>
  (page.records.find(row => row.ref === 'calendar_event:' + event) as { preparation?: EventPreparation }).preparation

describe('calendar preparation', () => {
  beforeAll(async () => {
    await ensureTenant(fixtures, tenantId)
    for (const user of [userId, stranger]) await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password)
      VALUES (${user}::uuid,'authenticated','authenticated',${user + '@test.example.com'},'x')`.execute(fixtures)
    await scopedFixtureWrite(fixtures, tenantId, async trx => {
      const run = (query: ReturnType<typeof sql>) => query.execute(trx)
      const account = await createIntegrationAccount(trx, { tenantId, userId, provider: 'google' as never })
      const foreign = await createIntegrationAccount(trx, { tenantId, userId: stranger, provider: 'google' as never })
      const mail = async (name: string, from: string, subject: string, days: number, owner = userId, accountId = account) => {
        mails[name] = await createEmailMessage(trx, { tenantId, userId: owner, accountId })
        await run(sql`UPDATE email_message SET subject=${subject}, body_text=${subject}, from_name=${name}, from_email_norm=${from},
          to_emails_norm='["me@example.com"]'::jsonb, received_at=${'2026-12-01T08:00:00Z'}::timestamptz - make_interval(days => ${days}) WHERE id=${mails[name]}::uuid`)
      }
      await mail('newest', 'ada@example.com', 'Zahlen für Montag', 1)
      await mail('both', 'ada@example.com', 'An beide', 9)
      await run(sql`UPDATE email_message SET cc_emails_norm='["bert@example.com"]'::jsonb WHERE id=${mails.both}::uuid`)
      await mail('notice', 'ada@example.com', 'Accepted: Angebot Musterwerk', 0)
      // Closed to the user. Each of them announces the event, so a single one of them would raise its count.
      await mail('foreign', 'ada@example.com', 'VERBORGEN fremd: Angebot Musterwerk', 0, stranger, foreign)
      await mail('noai', 'ada@example.com', 'VERBORGEN noai: Angebot Musterwerk', 0)
      await mail('deleted', 'ada@example.com', 'VERBORGEN geloescht: Angebot Musterwerk', 0)
      await mail('private', 'arzt@example.com', 'VERBORGEN privat', 0)
      await run(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'email_message',${mails.noai}::uuid,'user_created',${'a'.repeat(64)},TRUE)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=TRUE`)
      await run(sql`UPDATE email_message SET deleted_at=now() WHERE id=${mails.deleted}::uuid`)
      const event = async (key: string, title: string, start: string, people: string[], extra: { visibility?: string; status?: string } = {}) => {
        await run(sql`INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,title,start_time,end_time)
          VALUES (${key}::uuid,${tenantId}::uuid,${userId}::uuid,'google',${account}::uuid,${key},${title},${start}::timestamptz,${start}::timestamptz+interval '30 minutes')`)
        if (extra.visibility) await run(sql`UPDATE calendar_event SET visibility=${sql.lit(extra.visibility)} WHERE id=${key}::uuid`)
        if (extra.status) await run(sql`UPDATE calendar_event SET status=${sql.lit(extra.status)} WHERE id=${key}::uuid`)
        for (const email of people) await run(sql`INSERT INTO calendar_attendee(calendar_event_id,email,name)
          VALUES (${key}::uuid,${email},${email.split('@')[0]})`)
      }
      // The last one that has taken place.
      await event(id(), 'Angebot Musterwerk', '2026-11-20T09:00:00Z', ['ada@example.com'])
      await event(id(), 'Angebot Musterwerk', '2026-11-27T09:00:00Z', ['ada@example.com'], { status: 'cancelled' })
      await mail('before', 'ada@example.com', 'Vor dem letzten Mal', 20)
      await mail('sent', 'me@example.com', 'An Bert', 2)
      await run(sql`UPDATE email_message SET to_emails_norm='["bert@example.com"]'::jsonb WHERE id=${mails.sent}::uuid`)
      await event(open, 'Angebot Musterwerk', '2026-12-10T09:00:00Z', ['ada@example.com', 'bert@example.com'])
      await event(again, 'Angebot Musterwerk', '2026-12-11T09:00:00Z', ['ada@example.com', 'bert@example.com'])
      await event(closed, 'Befund', '2026-12-10T11:00:00Z', ['arzt@example.com'], { visibility: 'private' })
      await run(sql`UPDATE calendar_event SET description='VERBORGEN Text', location='VERBORGEN Ort' WHERE id=${closed}::uuid`)
      await event(alone, 'Selbst', '2026-12-10T13:00:00Z', [])
      await event(cancelled, 'Entfallen', '2026-12-10T15:00:00Z', ['ada@example.com'], { status: 'cancelled' })
      await event(guarded, 'Gesperrt', '2026-12-10T16:00:00Z', ['ada@example.com'])
      await run(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'calendar_event',${guarded}::uuid,'user_created',${'a'.repeat(64)},TRUE)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=TRUE`)
      // A company in the title finds its mails, also from people who are not invited. Invitations to other events do not count as mails.
      await run(sql`INSERT INTO company(id,tenant_id,name) VALUES (${id()}::uuid,${tenantId}::uuid,'Solvik')`)
      await mail('company', 'fremd@example.com', 'Angebot für Solvik', 3)
      await mail('invitation', 'carl@example.com', 'Einladung: Angebot Musterwerk', 2)
      await mail('reply', 'carl@example.com', 'Re: Angebot Musterwerk', 5)
      await mail('alone', 'fremd@example.com', 'Unterlagen für Selbst', 4)
      await event(id(), 'Solvik Update', '2026-11-18T09:00:00Z', ['carl@example.com'])
      await event(meeting, 'Solvik Update', '2026-12-16T09:00:00Z', ['carl@example.com'])
      await event(id(), 'Einzeln Alpha', '2026-12-14T09:00:00Z', ['ada@example.com'])
      for (let index = 0; index < 26; index++) await event(id(), 'Runde ' + String.fromCharCode(65 + index) + 'lpha', '2026-12-21T' + String(index % 20).padStart(2, '0') + ':00:00Z', ['ada@example.com', 'p' + index + '@example.com'])
      await run(sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,'Lesen')`)
      await run(sql`INSERT INTO task(id,tenant_id,hat_id,title,due_date) VALUES (${task}::uuid,${tenantId}::uuid,${hat}::uuid,'Unterlagen drucken','2026-12-10T12:00:00Z')`)
      // Each note has its own document. NoAI and a deletion hide it from every reader.
      for (const [key, file, content, title] of [[note, asset, 'Offene Punkte zum Angebot Musterwerk', 'Vorbereitung'],
        [noaiNote, id(), 'VERBORGEN noai Angebot Musterwerk', 'VERBORGEN'], [deletedNote, id(), 'VERBORGEN geloescht Angebot Musterwerk', 'VERBORGEN']] as const) {
        const stored = key === note ? version : id()
        await run(sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,current_version) VALUES (${file}::uuid,${tenantId}::uuid,${userId}::uuid,'n.md','text/markdown',1)`)
        await run(sql`INSERT INTO asset_versions(id,asset_id,version_number,storage_path,filename,mime,created_by) VALUES (${stored}::uuid,${file}::uuid,1,${stored},'n.md','text/markdown',${userId}::uuid)`)
        await run(sql`INSERT INTO asset_text(asset_version_id,text_plain,text_source) SELECT ${stored}::uuid,${content},(enum_range(NULL::asset_text_source_enum))[1]`)
        await run(sql`INSERT INTO notes(id,tenant_id,owner_id,title,current_asset_id,current_asset_version_id)
          VALUES (${key}::uuid,${tenantId}::uuid,${userId}::uuid,${title},${file}::uuid,${stored}::uuid)`)
        if (key === noaiNote) await run(sql`UPDATE assets SET no_ai_usage=TRUE WHERE id=${file}::uuid`)
        if (key === deletedNote) await run(sql`UPDATE notes SET deleted_at=now() WHERE id=${key}::uuid`)
      }
      await run(sql`INSERT INTO task(id,tenant_id,hat_id,title,due_date) VALUES (${id()}::uuid,${tenantId}::uuid,${hat}::uuid,'TEST Unterlagen','2026-12-10T12:00:00Z')`)
      // The calendar knows Carl by his address only. The address book names him, his company and the user's own one.
      const own = 'owner@example.com'
      await run(sql`UPDATE integration_account SET account_email=${own} WHERE id=${account}::uuid`)
      const contact = async (first: string, last: string, email: string, companies: string[]) => {
        const key = id()
        await run(sql`INSERT INTO contact(id,tenant_id,first_name,last_name,contacts) VALUES (${key}::uuid,${tenantId}::uuid,${first},${last},${JSON.stringify({ email })}::jsonb)`)
        for (const name of companies) {
          await run(sql`INSERT INTO company(id,tenant_id,name) SELECT ${id()}::uuid,${tenantId}::uuid,${name} WHERE NOT EXISTS (SELECT 1 FROM company WHERE tenant_id=${tenantId}::uuid AND name=${name})`)
          await run(sql`INSERT INTO contact_company(tenant_id,contact_id,company_id) SELECT ${tenantId}::uuid,${key}::uuid,id FROM company WHERE tenant_id=${tenantId}::uuid AND name=${name}`)
        }
        return key
      }
      await contact('Carl', 'Siebert', 'carl@example.com', ['Nordlicht', 'Eigenbau'])
      // Closed to AI. His name must not reach a search.
      const closedContact = await contact('Verborgen', 'Gesperrt', 'carl@example.com', ['Nordlicht'])
      await run(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'contact',${closedContact}::uuid,'user_created',${'a'.repeat(64)},TRUE)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=TRUE`)
      await contact('Ich', 'Selbst', own, ['Eigenbau'])
      const job = async (name: string, title: string, changed: string, description: string | null = null, status = 'todo') => {
        tasks[name] = id()
        await run(sql`INSERT INTO task(id,tenant_id,hat_id,title,description,updated_at,status) VALUES (${tasks[name]}::uuid,${tenantId}::uuid,${hat}::uuid,${title},${description},${changed}::timestamptz,${sql.lit(status)})`)
      }
      await job('person', 'Carl Siebert anrufen', '2026-10-01T08:00:00Z')
      await job('company', 'Rechnung prüfen', '2026-10-02T08:00:00Z', 'Sie kam von Nordlicht.')
      await job('changed', 'Unterlagen für Carl Siebert', '2026-11-25T08:00:00Z')
      await job('noaiPerson', 'VERBORGEN noai Carl Siebert', '2026-10-01T08:00:00Z')
      await run(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'task',${tasks.noaiPerson}::uuid,'user_created',${'a'.repeat(64)},TRUE)
        ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=TRUE`)
      await job('closedName', 'Verborgen Gesperrt anrufen', '2026-10-01T08:00:00Z')
      await job('done', 'Vertrag für Carl Siebert', '2026-11-26T08:00:00Z', null, 'done')
      await job('doneBefore', 'Altes für Carl Siebert', '2026-10-01T08:00:00Z', null, 'done')
      await job('test', 'TEST Carl Siebert', '2026-10-01T08:00:00Z')
      await job('longer', 'Carl Siebertsen anrufen', '2026-10-01T08:00:00Z')
      await job('own', 'Eigenbau aufräumen', '2026-10-01T08:00:00Z')
      // Two more tasks inside the window: one that AI may not use, one deleted.
      for (const mark of ['noai', 'geloescht']) {
        const key = id()
        await run(sql`INSERT INTO task(id,tenant_id,hat_id,title,due_date) VALUES (${key}::uuid,${tenantId}::uuid,${hat}::uuid,${'VERBORGEN ' + mark + ' Angebot Musterwerk'},'2026-12-10T12:00:00Z')`)
        if (mark === 'noai') await run(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'task',${key}::uuid,'user_created',${'a'.repeat(64)},TRUE)
          ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET no_ai_usage=TRUE`)
        else await run(sql`UPDATE task SET deleted_at=now() WHERE id=${key}::uuid`)
      }
    })
  }, 120_000)
  afterAll(async () => { await cleanupTenant(fixtures, tenantId).catch(() => undefined); pg.Client.prototype.query = wireQuery as any; await fixtures.destroy(); await closeDatabase() })

  it('puts what came in since the last one beside the event, newest first, and lists every event', async () => {
    const page = await read('2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z')
    const plain = await read('2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z', 'overview')
    expect(page.records.map(row => row.ref)).toEqual(plain.records.map(row => row.ref))
    expect(plain.records.every(row => !('preparation' in row))).toBe(true)
    const found = context(page, open)!
    expect(found.items.filter(item => item.kind === 'mail').map(item => item.record.ref)).toEqual(['email_message:' + mails.newest, 'email_message:' + mails.sent, 'email_message:' + mails.reply])
    // "Accepted: Angebot Musterwerk" and "Einladung: Angebot Musterwerk" announce this event. "Re: Angebot Musterwerk" is
    // a mail, also from somebody who is not invited. The foreign, the NoAI and the deleted mail are in no count.
    expect(found.notices).toMatchObject({ count: 2, newest: { ref: 'email_message:' + mails.notice } })
    expect(found.more.other_notice).toBe(0)
    expect(found).toMatchObject({ after: 'last', since: '2026-11-20T09:30:00.000Z', more: { mail: 1 }, older: { mail: 0 } })
    // The last mail from before that is one line, without its text.
    expect(found.earlier_mails).toEqual([expect.objectContaining({ ref: 'email_message:' + mails.before, subject: 'Vor dem letzten Mal', preview: null })])
    expect(found.items.filter(item => item.kind === 'note').map(item => item.record.ref)).toEqual(['note:' + note])
    expect(context(page, again)).toMatchObject({ status: 'same_title', same_as: 'calendar_event:' + open })
    const shared = (page.meta as unknown as { preparation: PagePreparation }).preparation
    expect(shared.due_tasks.map(row => row.ref)).toEqual(['task:' + task])
    expect(shared.test_tasks).toBe(1)
    expect(shared.failed.filter(kind => kind !== 'knowledge')).toEqual([])
    for (const ref of [mails.reply, mails.newest, mails.sent, mails.notice]) expect(page.meta.source_refs).toContain('email_message:' + ref)
  })

  it('finds mails about a company the title names and keeps invitations to other events apart', async () => {
    const found = context(await read('2026-12-16T00:00:00Z', '2026-12-17T00:00:00Z'), meeting)!
    expect(found.items.filter(item => item.kind === 'mail').map(item => item.record.ref)).toEqual(['email_message:' + mails.company, 'email_message:' + mails.reply])
    expect(found.notices).toBeUndefined()
    expect(found.more.other_notice).toBe(1)
  })

  it('lists the open tasks about a person or their company whatever their date', async () => {
    const page = await read('2026-12-16T00:00:00Z', '2026-12-17T00:00:00Z'), found = context(page, meeting)!
    expect(found.items.filter(item => item.kind === 'task').map(item => item.record.ref)).toEqual(['task:' + tasks.done, 'task:' + tasks.changed])
    expect(found.items.find(item => item.record.ref === 'task:' + tasks.done)!.record.status).toBe('done')
    expect(found.open_tasks!.items.map(row => row.ref).sort()).toEqual(['task:' + tasks.person, 'task:' + tasks.company].sort())
    expect(found.open_tasks!.more).toBe(0)
    expect(JSON.stringify(found)).not.toMatch(/naming_text|VERBORGEN/)
    for (const ref of [tasks.person, tasks.company, tasks.changed]) expect(page.meta.source_refs).toContain('task:' + ref)
    // The event with other people has none of them.
    const [other] = (await read('2026-12-14T00:00:00Z', '2026-12-15T00:00:00Z')).records as { preparation?: EventPreparation }[]
    expect(other!.preparation!.open_tasks).toEqual({ items: [], more: 0 })
  })

  it('searches an event without another person by its title', async () => {
    const found = context(await read('2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z'), alone)!
    expect(found.status).toBe('searched')
    expect([...found.items.map(item => item.record), ...found.earlier_mails ?? []].map(row => row.ref)).toEqual(['email_message:' + mails.alone])
    // A mail that names the title is a mail, not a calendar notice.
    expect(found.notices).toBeUndefined()
  })

  it('never searches for a private, cancelled or closed event, says why, and never shows what the user may not read', async () => {
    statements = []
    const page = await read('2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z')
    const sent = statements; statements = undefined
    for (const [event, reason] of [[closed, 'private'], [cancelled, 'cancelled'], [guarded, 'no_ai']] as const) {
      const row = page.records.find(record => record.ref === 'calendar_event:' + event)
      if (row) expect(context(page, event)).toEqual({ status: 'not_searched', reason, items: [], more: {} })
    }
    expect(page.records.map(row => row.ref)).toEqual(expect.arrayContaining(['calendar_event:' + closed, 'calendar_event:' + alone]))
    expect(JSON.stringify(page)).not.toContain('VERBORGEN')
    expect(JSON.stringify(page)).not.toContain('arzt@example.com')
    expect(sent.length).toBeGreaterThan(5)
  })

  // How each part shows up in the statements and in the page.
  const parts = [['mail', /known AS MATERIALIZED/, 'email_message:'], ['note', /FROM public\.notes n JOIN public\.assets a/, 'note:'],
    ['task', /FROM (public\.)?task t/, 'task:'], ['knowledge', /atomic_unit_head/, 'atomic_unit:']] as const
  it.each(parts)('reads nothing from a closed domain, and keeps the others: %s', async (kind, statement, ref) => {
    for (const reason of ['shared chat', undefined]) {
      statements = []
      const page = await read('2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z', 'preparation', { ...cleared, [kind]: reason })
      const sent = statements; statements = undefined
      expect(sent.filter(text => statement.test(text))).toEqual([])
      expect(JSON.stringify(page.meta.source_refs)).not.toContain(ref)
      const shared = (page.meta as unknown as { preparation: PagePreparation }).preparation
      expect(shared.closed).toEqual({ [kind]: reason ?? 'not cleared for this read' })
      const kinds = [...context(page, open)!.items.map(item => item.kind), ...shared.due_tasks.map(() => 'task')]
      for (const other of ['mail', 'note', 'task']) if (other !== kind) expect(kinds).toContain(other)
    }
  })

  it('reads no context at all without an explicit clearance', async () => {
    const page = await inside(() => readWorkspaceDomain(createDefaultReadAdapterRegistry(db), { tenantId, userId, domain: 'calendar', readMode: 'range',
      answerContract: 'list', count: 50, timeRange: { start: '2026-12-10T00:00:00Z', end: '2026-12-12T00:00:00Z' }, filters: { intent: 'preparation' } } as never, limit))
    expect(page.meta.source_refs.filter(ref => !ref.startsWith('calendar_event:'))).toEqual([])
    expect(page.records.length).toBeGreaterThan(3)
  })

  it('shows nothing a direct read of the same domain would withhold', async () => {
    const direct = (input: object) => inside(() => readWorkspaceDomain(createDefaultReadAdapterRegistry(db), { tenantId, userId, answerContract: 'list', count: 50, ...input } as never, limit))
    const notes = (await direct({ domain: 'note', readMode: 'search', query: 'Angebot Musterwerk' })).records.map(row => row.ref)
    const tasks = (await direct({ domain: 'task', readMode: 'recent_activity' })).records.map(row => row.ref)
    expect([notes, tasks]).toEqual([['note:' + note], expect.arrayContaining(['task:' + task])])
    for (const hidden of [noaiNote, deletedNote]) expect(notes).not.toContain('note:' + hidden)
    const page = await read('2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z')
    const shown = page.meta.source_refs
    expect(shown.filter(ref => ref.startsWith('note:')).every(ref => notes.includes(ref))).toBe(true)
    expect(shown.filter(ref => ref.startsWith('task:')).every(ref => tasks.includes(ref))).toBe(true)
    expect(JSON.stringify(page)).not.toContain('VERBORGEN')
  })

  it('never finds a private event by its words or its people, and says nothing about it', async () => {
    const find = (extra: object) => inside(() => readWorkspaceDomain(createDefaultReadAdapterRegistry(db), { tenantId, userId, domain: 'calendar', readMode: 'range',
      answerContract: 'list', count: 50, timeRange: { start: '2026-12-10T00:00:00Z', end: '2026-12-12T00:00:00Z' }, ...extra } as never, limit))
    // Its time is all that is shown, so a plain list has it.
    const plain = await find({})
    expect(plain.records.find(row => row.ref === 'calendar_event:' + closed)).toMatchObject({ title: 'Private event' })
    for (const extra of [{ query: 'Befund' }, { query: 'VERBORGEN' }, { query: 'befunde' }, { filters: { participant_name: 'arzt' } }, { filters: { participant_email: 'arzt@example.com' } }]) {
      const page = await find(extra)
      expect([page.records, page.meta.coverage.returned_count, page.meta.coverage.examined_count]).toEqual([[], 0, 0])
      expect(JSON.stringify(page)).not.toContain(closed)
      expect(JSON.stringify(page.records)).not.toContain('Private event')
      expect(page.meta.limitations).toContain(PRIVATE_EVENT_SEARCH_NOTE)
    }
    // The same sentence stands at a search that has nothing to do with a private event, and not at a plain list.
    const other = await find({ query: 'Musterwerk' })
    expect(other.records.map(row => row.ref)).toContain('calendar_event:' + open)
    expect(other.meta.limitations).toContain(PRIVATE_EVENT_SEARCH_NOTE)
    expect(plain.meta.limitations).not.toContain(PRIVATE_EVENT_SEARCH_NOTE)
  })

  it('reads a private event as missing among the prepared objects for SARA, and not for the user', async () => {
    const refOf = async (event: string) => (await inside(() => sql<{ id: string }>`INSERT INTO object_ref(tenant_id,object_type,object_id,source_kind,source_hash)
      VALUES (${tenantId}::uuid,'calendar_event',${event}::uuid,'user_created',${'a'.repeat(64)}) ON CONFLICT (tenant_id,object_type,object_id) DO UPDATE SET updated_at=now() RETURNING id`.execute(db))).rows[0]!.id
    const [privateRef, openRef] = [await refOf(closed), await refOf(open)]
    const look = (forAi: boolean, selector: object) => inside(() => new PreparedObjectReadService(db, forAi).resolveObjectRef(tenantId, selector as never))
    for (const selector of [{ objectRefId: privateRef }, { objectType: 'calendar_event', objectId: closed }]) {
      expect(await look(true, selector)).toBeUndefined()
      expect(await look(false, selector)).toMatchObject({ object_id: closed })
    }
    expect(await look(true, { objectRefId: openRef })).toMatchObject({ object_id: open })
    expect([...await inside(() => readOpenCalendarEventRefs(db, { tenantId, userId }, [closed, open, id()].map(event => 'calendar_event:' + event)))]).toEqual(['calendar_event:' + open])
  })

  it('keeps an event closed when one of its copies is private', async () => {
    const [both, one, none] = await inside(() => readPreparationEvents(db, { tenantId, userId }, [[open, closed], [open, alone], [alone]]))
    expect(both).toEqual({ closed: 'private' })
    expect(one).toMatchObject({ title: 'Angebot Musterwerk', people: [{ address: 'ada@example.com' }, { address: 'bert@example.com' }] })
    expect(none).toMatchObject({ people: [] })
    // Another user of the tenant owns no such event.
    expect(await inside(() => readPreparationEvents(db, { tenantId, userId: stranger }, [[open]]))).toEqual([{ closed: 'missing' }])
  })

  it('sends the same number of statements for one event and for 26', async () => {
    const count = async (start: string, end: string) => {
      statements = []
      const page = await read(start, end)
      const sent = statements; statements = undefined
      return { events: page.records.length, sent: sent.length }
    }
    await count('2026-12-14T00:00:00Z', '2026-12-15T00:00:00Z')
    const one = await count('2026-12-14T00:00:00Z', '2026-12-15T00:00:00Z')
    const many = await count('2026-12-21T00:00:00Z', '2026-12-22T00:00:00Z')
    console.log('statements', one, many)
    expect([one.events, many.events]).toEqual([1, 26])
    expect(many.sent).toBe(one.sent)
  })
})
