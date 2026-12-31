import { randomBytes, randomUUID } from 'node:crypto'
import type { WorkOrderBasis, WorkRuleMatch, WorkTopicDetail } from '@sara/contracts'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { createEmailMessage, createIntegrationAccount, createTestDb, scopedFixtureWrite } from '../heartbeat/test-fixtures'
import { admin, insert, newApp, newPerson, newTenant, sourceRef, unit, writeExample, type Person, type Source, type Tenant } from './work-fixture'

/** A rule found by its words or its id is shown only to somebody the knowledge read shows it. Real routes, schema and roles. */
let http: Awaited<ReturnType<typeof newApp>>
let owner: Tenant
/** A second admin of the same tenant: the owner's chats and mail are not his. */
let colleague: Person
let x: Awaited<ReturnType<typeof writeExample>>
let chat: Source
let mail: Source
let threadId: string
const db = createTestDb()
const work = '/api/work'

beforeAll(async () => {
  http = await newApp()
  owner = await newTenant('TEST rule visibility')
  colleague = await newPerson(owner.tenantId, 'Test Colleague', 'admin')
  x = await writeExample(owner)
  const thread = await insert('chat_threads', { tenant_id: owner.tenantId, owner_user_id: owner.userId, visibility: 'private', title: 'Private' })
  threadId = thread.id
  const message = await insert('chat_messages', { id: randomUUID(), thread_id: thread.id, role: 'user', content: 'Private words', ai_context_enabled: true })
  chat = await sourceRef(owner, 'chat_message', message.id, 'Private words')
  const [key, account] = await scopedFixtureWrite(db, owner.tenantId, async (trx) => {
    const account = await createIntegrationAccount(trx, { tenantId: owner.tenantId, userId: owner.userId, provider: 'google' as never })
    const key = await createEmailMessage(trx, { tenantId: owner.tenantId, userId: owner.userId, accountId: account })
    await sql`UPDATE email_message SET message_kind = 'received', direction = 'inbound', received_at = now(), sent_at = now() WHERE id = ${key}::uuid`.execute(trx)
    return [key, account] as const
  })
  mail = await sourceRef(owner, 'email_message', key)
  // Mail counts as knowledge only under a rule of the workspace that admits it.
  await db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.is_platform_admin','true',true), set_config('app.tenant_id',${owner.tenantId},true)`.execute(trx)
    await sql`SET LOCAL session_replication_role=replica`.execute(trx)
    await sql`INSERT INTO semantic_source_admission_rule(tenant_id,scope_kind,rule_key,revision,is_current,enabled,source_family,source_account_id,party_role,
        direction,admission_action,processing_policy,include_thread_context,include_attachments,selector_hash,operation_id,created_by)
      VALUES (${owner.tenantId}::uuid,'tenant',${'rule.sha256:' + randomBytes(32).toString('hex')},1,true,true,'email_message',${account}::uuid,'any',
        'inbound','include','remote_allowed',true,false,${randomBytes(32).toString('hex')},gen_random_uuid(),${owner.userId}::uuid)`.execute(trx)
  })
  // As the mail sync registers it: whose mailbox it is.
  await admin.query('UPDATE object_ref SET source_provider = $2, source_account_id = $3, owner_user_id = $4 WHERE id = $1', [mail.ref, 'google', account, owner.userId])
}, 120_000)
afterAll(async () => {
  await http.app.close()
  await closeDatabase()
  await db.destroy()
  await admin.end()
})

const find = (person: Person, q: string) => http.call<{ items: WorkRuleMatch[]; more: boolean }>(person, 'GET', `${work}/rules?q=${encodeURIComponent(q)}`)
const texts = async (person: Person, q: string) => (await find(person, q)).items.map((rule) => rule.text).sort()

describe('rules and their sources', () => {
  it('finds the own rules, and of others only those from a shared source', async () => {
    const ids = [await unit(owner, 'constraint', 'Quarz aus dem Chat', chat, true), await unit(owner, 'decision', 'Quarz aus der Mail', mail, true)]
    const shared = await unit(owner, 'constraint', 'Quarz für alle')
    expect(await texts(owner, 'quarz')).toEqual(['Quarz aus dem Chat', 'Quarz aus der Mail', 'Quarz für alle'])
    expect(await texts(colleague, 'quarz')).toEqual(['Quarz für alle'])
    for (const id of ids) {
      expect((await find(owner, id)).items).toHaveLength(1)
      expect((await find(colleague, id)).items).toEqual([])
      expect(await http.refused(colleague, 'POST', `${work}/topics/${x.topics.ui.id}/rules`, { ruleId: id }, 404)).toBe('WORK_RULE_NOT_FOUND')
    }
    // The shared one he does see: for it only the right to change a Thema stops him.
    expect(await http.refused(colleague, 'POST', `${work}/topics/${x.topics.ui.id}/rules`, { ruleId: shared }, 403)).toBe('WORK_COMMENTS_ONLY')
    expect((await find(colleague, shared)).items).toHaveLength(1)
  })

  it('keeps finding an own rule whose source is gone, beside others', async () => {
    const message = await insert('chat_messages', { id: randomUUID(), thread_id: threadId, role: 'user', content: 'Gone words', ai_context_enabled: true })
    const gone = await sourceRef(owner, 'chat_message', message.id, 'Gone words')
    // Filed as current, as every rule SARA stores today is.
    await unit(owner, 'constraint', 'Feldspat ohne Quelle', gone, true)
    await unit(owner, 'constraint', 'Feldspat mit Quelle', chat, true)
    await admin.query('UPDATE chat_messages SET deleted_at = now() WHERE id = $1', [message.id])
    expect(await texts(owner, 'feldspat')).toEqual(['Feldspat mit Quelle', 'Feldspat ohne Quelle'])
    expect(await texts(colleague, 'feldspat')).toEqual([])
  })

  it('counts a linked rule the reader may not see as missing, on the Thema and in the basis of an order', async () => {
    const hidden = await unit(owner, 'constraint', 'Basalt aus dem Chat', chat)
    const at = `${work}/topics/${x.topics.chat.id}`
    const linked = await http.call<WorkTopicDetail>(owner, 'POST', `${at}/rules`, { ruleId: hidden }, 201)
    expect(linked.rules).toMatchObject({ items: [{ unitId: hidden }], missing: 0 })
    expect((await http.call<WorkTopicDetail>(colleague, 'GET', at)).rules).toEqual({ items: [], missing: 1 })
    const basis = (person: Person) => http.call<WorkOrderBasis>(person, 'GET', `${work}/orders/${x.orders.proposal.id}/basis`)
    expect((await basis(owner)).rules).toMatchObject({ items: [{ unitId: hidden }], missing: 0 })
    expect((await basis(colleague)).rules).toEqual({ items: [], missing: 1 })
  })

  it('keeps a decision about an order from somebody who may not see its source, and says how many', async () => {
    const order = await sourceRef(owner, 'task', x.orders.loose.id)
    await unit(owner, 'decision', 'Marmor für alle', undefined, true, order)
    await unit(owner, 'decision', 'Marmor aus dem Chat', chat, true, order)
    const basis = (person: Person) => http.call<WorkOrderBasis>(person, 'GET', `${work}/orders/${x.orders.loose.id}/basis`)
    const own = await basis(owner)
    expect(own.decisions.map((entry) => entry.text)).toEqual(['Marmor aus dem Chat', 'Marmor für alle'])
    expect(own.decisionsHidden).toBeUndefined()
    const other = await basis(colleague)
    expect(other.decisions).toEqual([{ text: 'Marmor für alle', about: 'Auftrag' }])
    expect(other.decisionsHidden).toBe(1)
  })

  it('fills the page with rules the reader may see and says truthfully whether there are more', async () => {
    // The newest ones are all closed to the colleague: a page cut before the check would come out short or empty.
    for (let n = 0; n < 31; n += 1) await unit(owner, 'constraint', `Granit offen ${n}`)
    for (let n = 0; n < 40; n += 1) await unit(owner, 'constraint', `Granit privat ${n}`, chat)
    for (let n = 0; n < 5; n += 1) await unit(owner, 'constraint', `Schiefer offen ${n}`)
    for (let n = 0; n < 30; n += 1) await unit(owner, 'constraint', `Schiefer privat ${n}`, chat)
    const granite = await find(colleague, 'granit')
    expect(granite.items).toHaveLength(30)
    expect(granite.items.every((rule) => rule.text.startsWith('Granit offen'))).toBe(true)
    expect(granite.more).toBe(true)
    const slate = await find(colleague, 'schiefer')
    expect([slate.items.length, slate.more]).toEqual([5, false])
    const own = await find(owner, 'schiefer')
    expect([own.items.length, own.more]).toEqual([30, true])
  }, 120_000)
})
