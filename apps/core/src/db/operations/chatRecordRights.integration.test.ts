// Every kind the list of a chat can name, against real tables and row security: open, and closed in each way its reader knows.
import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chatRecordsMarkdown } from '../../ai-employees/canonical/start/chatRecords'
import { authorizedMail } from '../../ai-employees/canonical/start/previousEvidence'
import { isRecord, unreadableIn, unreadableInEach } from '../../ai-employees/canonical/start/previousRecords'
import { closeDatabase, getDatabase } from '../../config/database-runtime'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { readNameableRecords } from './chatRecordRights'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
// The one connection carries the workspace and the role of the session. Closed after ten idle seconds it would lose both.
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 }) }) }) : null
const tenantId = '11111111-1111-4111-8111-111111111111'
const [owner, colleague, account, closedAccount, calendar, hat, type, archivedType, thread, sharedThread, mailThread] = Array.from({ length: 11 }, () => randomUUID()) as string[]
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const refs: Record<string, string> = {}
const add = (name: string, kind: string) => { const id = randomUUID(); refs[name] = kind + ':' + id; return id }
const nameable = (threadId = thread!, actorId = owner!) => runWithDatabaseTenantContext({ tenantId, userId: actorId, tenantRole: 'user', isPlatformAdmin: false }, () =>
  getDatabase().transaction().execute(async trx => {
    const key = { tenantId, actorId, threadId } as never
    const found = await readNameableRecords(trx, key, Object.values(refs))
    return Object.fromEntries(Object.entries(refs).flatMap(([name, ref]) => found.has(ref) ? [[name, found.get(ref) ?? 'as stored']] : []))
  }))

const asOwner = <T>(work: (trx: Parameters<typeof authorizedMail>[0], key: never) => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId: owner!, tenantRole: 'user', isPlatformAdmin: false }, () =>
  getDatabase().transaction().execute(trx => work(trx, { tenantId, actorId: owner!, threadId: thread! } as never)))

describe.skipIf(!url)('which records of a chat may still be named', () => {
  beforeAll(async () => {
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    for (const id of [owner, colleague]) {
      await exec(sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password) VALUES (${id}::uuid,'authenticated','authenticated',${id + '@test.example.com'},'x')`)
      await exec(sql`INSERT INTO user_profiles(id,user_id,email,full_name,tenant_id,role) VALUES (${id}::uuid,${id}::uuid,${id + '@test.example.com'},'Rights',${tenantId}::uuid,'user') ON CONFLICT DO NOTHING`)
    }
    // Withdrawn is a deleted account, although still active. Only the mailbox right closes it: a disconnected one stays readable.
    for (const [id, deleted] of [[account, false], [closedAccount, true]] as const)
      await exec(sql`INSERT INTO integration_account(id,tenant_id,user_id,account_label,provider,provider_account_id,status,deleted_at) VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'Rights','google',${id},'active',${deleted ? sql`now()` : sql`NULL`})`)
    await exec(sql`INSERT INTO external_container(id,tenant_id,user_id,source_provider,source_account_id,product,container_type,source_container_id,name,attributes,owner_settings)
      VALUES (${calendar}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,'calendar','calendar',${calendar},'Off','{"accessRole":"owner"}'::jsonb,'{"enabled":false}'::jsonb)`)
    await exec(sql`INSERT INTO hats(id,tenant_id,name) VALUES (${hat}::uuid,${tenantId}::uuid,'Rights')`)
    for (const [id, visibility] of [[thread, 'private'], [sharedThread, 'tenant']])
      await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility) VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'Rights',${sql.lit(visibility)})`)
    await exec(sql`SET session_replication_role=replica`)
    const event = (name: string, set: ReturnType<typeof sql>, user = owner!, container: string | null = null) => { const id = add(name, 'calendar_event'); return exec(sql`WITH made AS (SELECT ${id}::uuid AS id)
      INSERT INTO calendar_event(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,calendar_container_id,title,start_time,end_time) SELECT id,${tenantId}::uuid,${user}::uuid,'google',${account}::uuid,${id},${container}::uuid,'Doctor',now(),now()+interval '1 hour' FROM made`)
      .then(() => exec(sql`UPDATE calendar_event SET ${set} WHERE id=${id}::uuid`)) }
    await event('event', sql`title='Doctor'`)
    await event('private event', sql`visibility='private'`)
    await event('deleted event', sql`deleted_at=now()`)
    for (const name of ['NoAI event', 'withdrawn event', 'event restricted to colleague']) {
      await event(name, sql`title='Doctor'`)
      await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage,deleted_at,visibility_scope,owner_user_id)
        VALUES (${tenantId}::uuid,'calendar_event',${refs[name]!.split(':')[1]}::uuid,'t',${name === 'NoAI event'},
          ${name === 'withdrawn event' ? sql`now()` : sql`NULL`},${name === 'event restricted to colleague' ? 'restricted' : 'tenant'},${colleague}::uuid)`)
    }
    await event('event of a colleague', sql`title='Doctor'`, colleague!)
    await event('event of a calendar switched off', sql`title='Doctor'`, owner!, calendar!)
    for (const [name, set] of [['contact', sql`deleted_at=NULL`], ['deleted contact', sql`deleted_at=now(), deleted_by=${owner}::uuid, purge_at=now()+interval '720 hours'`]] as const) { const id = add(name, 'person')
      await exec(sql`INSERT INTO contact(id,tenant_id,first_name,last_name) VALUES (${id}::uuid,${tenantId}::uuid,'Ada','Muster')`); await exec(sql`UPDATE contact SET ${set} WHERE id=${id}::uuid`) }
    for (const [name, set] of [['file', sql`no_ai_usage=false`], ['file closed to AI', sql`no_ai_usage=true`], ['deleted file', sql`deleted_at=now()`]] as const) { const id = add(name, 'asset')
      await exec(sql`INSERT INTO assets(id,tenant_id,owner_id,original_filename,mime,current_version) VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'n.md','text/markdown',1)`); await exec(sql`UPDATE assets SET ${set} WHERE id=${id}::uuid`) }
    for (const [name, set] of [['note', sql`deleted_at=NULL`], ['deleted note', sql`deleted_at=now()`]] as const) { const id = add(name, 'note')
      await exec(sql`INSERT INTO notes(id,tenant_id,owner_id,title,current_asset_id,current_asset_version_id) VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'Plan',${randomUUID()}::uuid,${randomUUID()}::uuid)`); await exec(sql`UPDATE notes SET ${set} WHERE id=${id}::uuid`) }
    for (const name of ['task', 'task closed to AI', 'deleted task']) { const id = add(name, 'task')
      await exec(sql`INSERT INTO task(id,tenant_id,hat_id,title,deleted_at) VALUES (${id}::uuid,${tenantId}::uuid,${hat}::uuid,'Offer',${name === 'deleted task' ? sql`now()` : sql`NULL`})`)
      if (name === 'task closed to AI') await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,no_ai_usage) VALUES (${tenantId}::uuid,'task',${id}::uuid,'t',true)`) }
    for (const [name, gone] of [['company', false], ['deleted company', true]] as const) await exec(sql`INSERT INTO company(id,tenant_id,name,deleted_at) VALUES (${add(name, 'company')}::uuid,${tenantId}::uuid,'Acme',${gone ? sql`now()` : sql`NULL`})`)
    for (const name of ['project', 'private project of a colleague']) { const id = add(name, 'initiative'); await exec(sql`INSERT INTO initiative(id,tenant_id,hat_id,name) VALUES (${id}::uuid,${tenantId}::uuid,${hat}::uuid,'Offer')`)
      if (name !== 'project') await exec(sql`INSERT INTO object_ref(tenant_id,object_type,object_id,source_hash,visibility_scope,owner_user_id) VALUES (${tenantId}::uuid,'initiative',${id}::uuid,'t','private',${colleague}::uuid)`) }
    for (const [name, gone] of [['board', false], ['archived board', true]] as const) await exec(sql`INSERT INTO task_board(id,tenant_id,name,archived_at) VALUES (${add(name, 'board')}::uuid,${tenantId}::uuid,${name},${gone ? sql`now()` : sql`NULL`})`)
    for (const [id, status] of [[type, 'active'], [archivedType, 'archived']]) await exec(sql`INSERT INTO entity_type_definition(id,tenant_id,key,name_singular,name_plural,entity_kind,backing_type,status,archived_at)
      VALUES (${id}::uuid,${tenantId}::uuid,${'k' + id!.slice(0, 6)},'Car','Cars','custom','generic_record',${status},${status === 'archived' ? sql`now()` : sql`NULL`})`)
    refs['record type'] = 'record_type:' + type; refs['archived record type'] = 'record_type:' + archivedType
    for (const [name, of, gone] of [['record', type, false], ['archived record', type, true], ['record of an archived type', archivedType, false]] as const)
      await exec(sql`INSERT INTO custom_entity_record(id,tenant_id,entity_type_id,title,created_by_type,entity_kind,archived_at) VALUES (${add(name, 'custom_entity_record')}::uuid,${tenantId}::uuid,${of}::uuid,'Car','user','custom',${gone ? sql`now()` : sql`NULL`})`)
    for (const [name, user, state, from] of [['draft', owner, 'draft', account], ['discarded draft', owner, 'discarded', account], ['draft of a colleague', colleague, 'draft', null], ['draft of a withdrawn mailbox', owner, 'draft', closedAccount]] as const)
      await exec(sql`INSERT INTO outbound_draft(id,tenant_id,user_id,state,source_account_id) VALUES (${add(name, 'outbound_draft')}::uuid,${tenantId}::uuid,${user}::uuid,${state},${from}::uuid)`)
    for (const [name, user, gone] of [['made file', owner, false], ['deleted made file', owner, true], ['made file of a colleague', colleague, false]] as const) { const id = 'art_' + randomUUID().replaceAll('-', '').slice(0, 22); refs[name] = 'artifact:' + id
      await exec(sql`INSERT INTO artifact_instance(tenant_id,public_id,owner_user_id,artifact_type,title,deleted_at) VALUES (${tenantId}::uuid,${id},${user}::uuid,'document','Report',${gone ? sql`now()` : sql`NULL`})`) }
    await exec(sql`INSERT INTO email_thread(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,last_message_at) VALUES (${mailThread}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${account}::uuid,${mailThread},now())`)
    for (const [name, from, gone] of [['mail', account, false], ['deleted mail', account, true], ['mail of a withdrawn mailbox', closedAccount, false]] as const) { const id = add(name, 'email_message')
      await exec(sql`INSERT INTO email_message(id,tenant_id,user_id,source_provider,source_account_id,source_object_id,subject,thread_id,body_text,received_at,deleted_at)
        VALUES (${id}::uuid,${tenantId}::uuid,${owner}::uuid,'google',${from}::uuid,${id},'Notice',${mailThread}::uuid,'Text',now(),${gone ? sql`now()` : sql`NULL`})`) }
    refs['a kind nobody checks'] = 'secret_thing:' + randomUUID()
    refs['a task that is gone'] = 'task:' + randomUUID()
    await exec(sql`SET session_replication_role=origin`)
  })
  afterAll(async () => { await admin?.destroy(); await closeDatabase() })

  const open = ['event', 'private event', 'contact', 'file', 'note', 'task', 'company', 'project', 'board', 'record type', 'record', 'draft', 'made file', 'mail']
  it('names what its reader would still show, a private event without what it is, and nothing else', async () => {
    expect(await nameable()).toEqual({ ...Object.fromEntries(open.map(name => [name, 'as stored'])), 'private event': 'Private event' })
    const { CanonicalCalendarReadGateway } = await import('../../services/read-adapters/CanonicalCalendarReadGateway')
    const rows = await asOwner(trx => new CanonicalCalendarReadGateway(trx)
      .readableEventRows({ tenantId, userId: owner!, refs: Object.values(refs) }).execute())
    expect(rows.map(row => 'calendar_event:' + row.id).sort()).toEqual([refs.event, refs['private event']].sort())
    // Loading the readers takes most of a minute, on a busy host more. The query itself takes milliseconds.
  }, 300_000)
  it('keeps the mail title through the chat refresh and removes a withdrawn mailbox title', async () => {
    const named = [refs.mail!, refs['mail of a withdrawn mailbox']!].map((ref, index) =>
      ({ ref, title: index ? 'Withdrawn subject' : 'Visible subject', at: new Date() }))
    const titles = await asOwner(async (trx, key) => {
      const shown = chatRecordsMarkdown([], named, new Map(named.map(row => [row.ref, undefined])))
      return shown.refresh!(trx, key)
    })
    expect(titles).toContain('Visible subject')
    expect(titles).not.toContain('Withdrawn subject')
  })
  it('keeps an earlier answer only for records its reader would still show, a private event only when it was read as one', async () => {
    const records = Object.entries(refs).filter(([, ref]) => isRecord(ref))
    const readable = (title: string, inside: (name: string) => string[] = () => []) => asOwner(async (trx, key) => {
      const lost = await unreadableIn(trx, key, records.map(([name, ref]) => ({ ref, title, contents: { receipt: '', inside: inside(name) } })), mails => authorizedMail(trx, key, mails.map(ref => ({ ref }))))
      return records.filter(([, ref]) => !lost.get(ref)!.length).map(([name]) => name)
    })
    const kept = open.filter(name => isRecord(refs[name]!) && !['file', 'private event'].includes(name)).sort()
    const plain = await readable('As then')
    expect(plain.filter(name => name !== 'file').sort()).toEqual(kept)
    expect(plain).not.toContain('file closed to AI')
    expect(await readable('Private event')).toContain('private event')
    // The page of a contact quoted a mail. With the mail the contact stays closed as a source, whatever its own state.
    expect(await readable('As then', name => name === 'contact' ? [refs.mail!, refs.task!] : [])).toContain('contact')
    for (const lost of ['deleted mail', 'mail of a withdrawn mailbox', 'task closed to AI', 'private event', 'deleted file'])
      expect((await readable('As then', name => name === 'contact' ? [refs.mail!, refs[lost]!] : [])).filter(name => name !== 'file').sort(), lost).toEqual(kept.filter(name => name !== 'contact'))
  }, 300_000)
  it('checks one shared page again when its chat stops being shared, without lending a private title', async () => {
    const shared = randomUUID(), ref = 'chat_thread:' + shared
    await exec(sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,title,visibility)
      VALUES (${shared}::uuid,${tenantId}::uuid,${colleague}::uuid,'Shared','tenant')`)
    const event = refs['private event']!, contact = refs.contact!
    const read = () => asOwner(async (trx, key) => {
      const { lost, mail } = await unreadableInEach(trx, key, [
        [{ ref: event, title: 'Private event' }, { ref: contact, title: 'Contact', contents: { inside: [ref, refs.mail!] } }],
        [{ ref: event, title: 'Doctor' }, { ref: contact, title: 'Contact', contents: { inside: [refs['deleted mail']!, refs['task closed to AI']!] } }],
      ], mails => authorizedMail(trx, key, mails.map(ref => ({ ref }))), new Set(),
      { messages: [refs.mail!, refs['deleted mail']!], units: new Set() })
      expect(mail).toEqual(new Set([refs.mail!]))
      expect(lost[0]!.get(event)).toEqual([])
      expect(lost[1]!.get(event)).toEqual([event])
      expect(lost[1]!.get(contact)).toEqual([refs['deleted mail'], refs['task closed to AI']])
      return lost[0]!.get(contact)
    })
    expect(await read()).toEqual([])
    await exec(sql`UPDATE chat_threads SET visibility='private' WHERE tenant_id=${tenantId}::uuid AND id=${shared}::uuid`)
    expect(await read()).toEqual([ref])
  })

  it('names nothing from a mailbox in a shared chat', async () => {
    const shared = Object.keys(await nameable(sharedThread!))
    expect(shared).toContain('task'); expect(shared).not.toContain('mail'); expect(shared).not.toContain('draft')
  }, 300_000)
})
