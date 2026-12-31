import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkOrderBasis, WorkRuleMatch, WorkTopicDetail } from '@sara/contracts'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { SaraWorkReader, pickRule } from '../../services/work/SaraWorkReader'
import { linkRule, readTopicRules } from '../../services/work/topicRules'
import { WorkDoorService } from '../../services/work/WorkDoorService'
import { admin, insert, newApp, newGuest, newPerson, newTenant, sourceRef, step, unit, writeExample, type Person, type Source, type Tenant } from './work-fixture'

/** Counterexamples of the acceptance: every other way to a rule or decision from somebody else's private chat. */
let http: Awaited<ReturnType<typeof newApp>>
let owner: Tenant
let colleague: Person
let x: Awaited<ReturnType<typeof writeExample>>
let ownChat: Source
let hisChat: Source
const work = '/api/work'
const SECRET = 'Geheimwort'

async function privateChat(person: Person, words: string): Promise<Source> {
  const thread = await insert('chat_threads', { tenant_id: person.tenantId, owner_user_id: person.userId, visibility: 'private', title: 'Private' })
  const message = await insert('chat_messages', { id: randomUUID(), thread_id: thread.id, role: 'user', content: words, ai_context_enabled: true })
  return sourceRef(owner, 'chat_message', message.id, words)
}
const as = <T>(person: Person, run: () => Promise<T>, more: object = {}) =>
  runWithDatabaseTenantContext({ tenantId: person.tenantId, userId: person.userId, tenantRole: 'user', ...more }, run)
const find = (person: Person, q: string) => http.call<{ items: WorkRuleMatch[]; more: boolean }>(person, 'GET', `${work}/rules?q=${encodeURIComponent(q)}`)
const topicOf = (person: Person, id: string) => http.call<WorkTopicDetail>(person, 'GET', `${work}/topics/${id}`)
const basisOf = (person: Person, id: string) => http.call<WorkOrderBasis>(person, 'GET', `${work}/orders/${id}/basis`)

/** Every call to the database while something is measured. The pool keeps the function of a client, so it is wrapped before the first one. */
let calls: { text: string; values: unknown[] }[] | null = null
const query = pg.Client.prototype.query
pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
  const [first] = args
  if (first) calls?.push({ text: typeof first === 'string' ? first : first.text, values: (typeof first === 'string' ? args[1] : first.values) ?? [] })
  return (query as any).apply(this, args)
} as never

beforeAll(async () => {
  http = await newApp()
  owner = await newTenant('TEST acceptance rule visibility')
  colleague = await newPerson(owner.tenantId, 'Test Colleague', 'admin')
  x = await writeExample(owner)
  ownChat = await privateChat(owner, 'words of the owner')
  hisChat = await privateChat(colleague, 'words of the colleague')
}, 120_000)
afterAll(async () => {
  await http.app.close()
  await closeDatabase()
  await admin.end()
  pg.Client.prototype.query = query
})

describe('ways around the rule search', () => {
  it('keeps two readers apart, also when they ask at the same time', async () => {
    await unit(owner, 'constraint', 'Achat vom Besitzer', ownChat, true)
    await unit(owner, 'constraint', 'Achat vom Kollegen', hisChat, true)
    const asked = await Promise.all(Array.from({ length: 24 }, (_, n) => find(n % 2 ? owner : colleague, 'achat')))
    asked.forEach((found, n) => expect(found.items.map((rule) => rule.text)).toEqual([n % 2 ? 'Achat vom Besitzer' : 'Achat vom Kollegen']))
  })

  it('closes a unit when only one of its sources is closed, or when it is about somebody else', async () => {
    const mixed = await unit(owner, 'constraint', 'Beryll gemischt')
    await insert('atomic_unit_derivation_source', { tenant_id: owner.tenantId, id: randomUUID(), unit_id: mixed, source_object_ref_id: ownChat.ref,
      source_version: '1', source_hash: ownChat.hash, consumption_role: 'context', observed_at: new Date(), sensitivity: 'internal',
      origin_operation_id: randomUUID(), canonical_address_hash: ownChat.hash })
    await unit(owner, 'constraint', 'Beryll über den Besitzer', undefined, false, await sourceRef(owner, 'user', owner.userId))
    expect((await find(colleague, 'beryll')).items).toEqual([])
    expect((await find(owner, 'beryll')).items).toHaveLength(2)
  })

  it('does not follow a shared rule to its new wording from a private chat', async () => {
    const shared = await unit(owner, 'constraint', 'Citrin alt für alle')
    await http.call(owner, 'POST', `${work}/topics/${x.topics.iphone.id}/rules`, { ruleId: shared }, 201)
    expect((await topicOf(colleague, x.topics.iphone.id)).rules.items).toHaveLength(1)
    const next = await unit(owner, 'constraint', `Citrin neu ${SECRET}`, ownChat)
    await step(owner, shared, 3, 'active', 'superseded', 'user_correct', next)
    const seen = await topicOf(colleague, x.topics.iphone.id)
    expect(seen.rules).toEqual({ items: [], missing: 1 })
    expect(JSON.stringify(seen)).not.toContain(SECRET)
    expect((await topicOf(owner, x.topics.iphone.id)).rules).toMatchObject({ items: [{ unitId: next }], missing: 0 })
  })

  it('names nothing in the words of SARA, in a refusal, in the audit log or in an event', async () => {
    const ids = [await unit(owner, 'constraint', `Diamant eins ${SECRET}`, ownChat), await unit(owner, 'decision', `Diamant zwei ${SECRET}`, ownChat)]
    const read = await as(colleague, () => new SaraWorkReader(owner.tenantId, colleague.userId).read({ view: 'rules', text: 'diamant' } as never))
    expect(JSON.stringify(read)).not.toContain(SECRET)
    for (const wanted of ['diamant', ...ids]) {
      const refusal = await as(colleague, () => pickRule(owner.tenantId, colleague.userId, wanted)).catch((error: Error) => error)
      expect(refusal).toBeInstanceOf(Error)
      expect(String((refusal as Error).message)).not.toContain(SECRET)
    }
    // The owner is told both.
    await expect(as(owner, () => pickRule(owner.tenantId, owner.userId, 'diamant'))).rejects.toThrow(/Several rules match[^]*Geheimwort/u)
    // Nobody signed in: nothing is linked and nothing shown.
    const nobody = { tenantId: owner.tenantId, userId: null, tenantRole: 'worker' }
    await expect(runWithDatabaseTenantContext(nobody, () => linkRule(owner.tenantId, x.topics.ui.id, ids[0]!, {
      traceId: randomUUID(), actorType: 'agent', actorId: owner.agents.sara, source: 'test', tenantId: owner.tenantId } as never))).rejects.toThrow(/no such rule/u)
    await http.call(owner, 'POST', `${work}/topics/${x.topics.ui.id}/rules`, { ruleId: ids[0] }, 201)
    expect(await runWithDatabaseTenantContext(nobody, () => readTopicRules(owner.tenantId, x.topics.ui.id))).toEqual({ items: [], missing: 1 })
    const { rows: tables } = await admin.query(`SELECT c.table_name AS t, string_agg(quote_ident(c.column_name) || '::text', ', ') AS cols FROM information_schema.columns c
      JOIN information_schema.tables s ON s.table_schema = c.table_schema AND s.table_name = c.table_name AND s.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.data_type IN ('text', 'jsonb', 'json') AND c.table_name ~ 'audit|event|outbox|revision|notification|relationship' GROUP BY 1`)
    const holding: string[] = []
    for (const { t, cols } of tables) {
      const { rows } = await admin.query(`SELECT 1 FROM public.${t} WHERE concat_ws(' ', ${cols}) LIKE '%${SECRET}%' LIMIT 1`)
      if (rows.length) holding.push(t)
    }
    expect(holding).toEqual([])
  })

  it('shows an employee from outside what his account sees, and the rest as a number', async () => {
    const about = await sourceRef(owner, 'task', x.orders.three.id)
    await unit(owner, 'decision', 'Smaragd für alle', undefined, true, about)
    await unit(owner, 'decision', `Smaragd ${SECRET}`, ownChat, true, about)
    const guest = await newGuest(owner, owner.agents.astra, { sees: 'shared' })
    await admin.query('UPDATE task SET assigned_agent_id = $2 WHERE id = $1', [x.orders.three.id, owner.agents.astra])
    const { rows: [{ order_no: number }] } = await admin.query('SELECT order_no FROM task WHERE id = $1', [x.orders.three.id])
    const door = (userId: string) => runWithDatabaseTenantContext({ tenantId: owner.tenantId, userId, tenantRole: 'user', login: null, aiReader: true }, () =>
      new WorkDoorService(owner.tenantId, { id: owner.agents.astra, name: 'Astra', harness: 'codex', session: null }).read(`SARA-${number}`))
    const outside = await door(guest.userId)
    expect(outside).toContain('Smaragd für alle')
    expect(outside).not.toContain(SECRET)
    expect(outside).toContain('1 weitere Entscheidung dazu ist für dich nicht lesbar.')
    const asOwner = await door(owner.userId)
    expect(asOwner).toContain(SECRET)
    expect(asOwner).not.toContain('nicht lesbar')
  })
})

describe('nothing is lost for the owner', () => {
  it('shows every linked rule in the order of the links, also across several reads, and every decision', async () => {
    const wanted: string[] = []
    for (let n = 0; n < 60; n += 1) {
      const id = await unit(owner, 'constraint', `Falkenauge ${n}`, n % 3 ? ownChat : undefined, n % 2 === 0)
      wanted.push(id)
      await http.call(owner, 'POST', `${work}/topics/${x.topics.chat.id}/rules`, { ruleId: id }, 201)
    }
    const { rules } = await topicOf(owner, x.topics.chat.id)
    expect(rules.items.map((rule) => rule.unitId)).toEqual(wanted)
    expect(rules.missing).toBe(0)
    const others = await topicOf(colleague, x.topics.chat.id)
    expect([others.rules.items.length, others.rules.missing]).toEqual([20, 40])
    const about = await sourceRef(owner, 'task', x.orders.two.id)
    for (let n = 0; n < 60; n += 1) await unit(owner, 'decision', `Granat ${n}`, n % 3 ? ownChat : undefined, true, about)
    const own = await basisOf(owner, x.orders.two.id)
    expect([own.decisions.length, own.decisionsHidden]).toEqual([60, undefined])
    expect(own.decisions.map((entry) => entry.text)).toEqual(Array.from({ length: 60 }, (_, n) => `Granat ${59 - n}`))
    const his = await basisOf(colleague, x.orders.two.id)
    expect([his.decisions.length, his.decisionsHidden]).toEqual([20, 40])
  }, 300_000)

  it('gives the first page in the order of the whole list', async () => {
    const { rows } = await admin.query(`SELECT id FROM atomic_unit WHERE tenant_id = $1 AND value_json->>'value' LIKE 'Falkenauge%' ORDER BY observed_at DESC, id LIMIT 30`, [owner.tenantId])
    const page = await find(owner, 'falkenauge')
    expect(page.items.map((rule) => rule.id)).toEqual(rows.map((row) => row.id))
    expect(page.more).toBe(true)
  })
})

describe('decisions at old cards, as the knowledge door files them', () => {
  it('are shown at the order the card became, without a head', async () => {
    const own = { tenant_id: owner.tenantId }
    const door = { source_provider: 'knowledge-door', owner_user_id: owner.userId, visibility_scope: 'tenant' }
    const card = await sourceRef(owner, 'dev_card', randomUUID())
    const event = await sourceRef(owner, 'dev_ledger_event', randomUUID())
    for (const [ref, key] of [[card.ref, '9.99'], [event.ref, `event-${randomUUID()}`]]) {
      await admin.query('UPDATE object_ref SET source_provider = $2, owner_user_id = $3, visibility_scope = $4, source_external_id = $5 WHERE id = $1',
        [ref, door.source_provider, door.owner_user_id, door.visibility_scope, key])
    }
    const { rows: [{ object_id: cardId }] } = await admin.query('SELECT object_id FROM object_ref WHERE id = $1', [card.ref])
    await insert('object_relationships', { ...own, workspace_id: owner.tenantId, source_object_type: 'dev_card', source_object_id: cardId,
      relationship_type: 'converted_to', target_object_type: 'task', target_object_id: x.orders.one.id, source: 'user_action', created_by_actor_type: 'human_user' })
    const like = await unit(owner, 'decision', 'Vorlage', undefined, false, card)
    const { rows: [row] } = await admin.query('SELECT * FROM atomic_unit WHERE id = $1', [like])
    const { rows: generated } = await admin.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'atomic_unit' AND is_generated = 'ALWAYS'`)
    for (const { column_name: name } of generated) delete row[name]
    for (const [key, value] of Object.entries(row)) if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) row[key] = JSON.stringify(value)
    const id = randomUUID()
    const hash = Buffer.from(randomUUID().replaceAll('-', '').repeat(2), 'hex')
    await insert('atomic_unit', { ...row, id, label_key: 'dev.decision', value_json: JSON.stringify({ type: 'string', value: 'Heliotrop an der Karte' }),
      qualifiers_json: JSON.stringify({ schema_id: 'dev_statement.v1', schema_version: 1, fields: { author: 'test', author_kind: 'owner', card: '9.99', cards: ['9.99'],
        event_id: randomUUID(), is_test: false, kind: 'decision', occurred_at: new Date().toISOString() } }),
      semantic_fingerprint: hash, canonical_meaning_hash: hash, creation_origin_ref: randomUUID(), creation_operation_id: randomUUID() })
    await insert('atomic_unit_derivation_source', { ...own, id: randomUUID(), unit_id: id, source_object_ref_id: event.ref, source_version: '1', source_hash: event.hash,
      consumption_role: 'origin', observed_at: new Date(), sensitivity: 'internal', origin_operation_id: randomUUID(), canonical_address_hash: hash })
    await step(owner, id, 1, null, 'inactive', 'created')
    await step(owner, id, 2, 'inactive', 'active', 'activate')
    const basis = await basisOf(owner, x.orders.one.id)
    expect(basis.decisions).toContainEqual({ text: 'Heliotrop an der Karte', about: 'Karte 9.99' })
    expect(basis.decisionsHidden).toBeUndefined()
    expect((await find(owner, 'heliotrop')).items.map((rule) => rule.id)).toEqual([id])
  })
})

describe('what it costs', () => {
  it('counts the calls to the database', async () => {
    const out = process.env.OUT
    const lines: string[] = []
    const measure = async (name: string, run: () => Promise<unknown>) => {
      await run()
      calls = []
      const began = performance.now()
      await run()
      const made = calls
      calls = null
      const read = made.filter(({ text }) => /^\s*(\/\*[^]*?\*\/\s*)?(select|with)\b/iu.test(text) && !/^\s*select\s+(pg_catalog\.)?set_config/iu.test(text))
      lines.push(`${name}: ${made.length} calls, ${read.length} of them reads, ${Math.round(performance.now() - began)} ms`)
      if (out) for (const [n, call] of made.entries()) appendFileSync(join(out, 'calls.jsonl'), `${JSON.stringify({ name, n, ...call })}\n`)
    }
    await measure('owner, words (62 matches)', () => find(owner, 'falkenauge'))
    await measure('owner, empty search', () => find(owner, ''))
    await measure('colleague, words, 40 of 60 closed', () => find(colleague, 'falkenauge'))
    await measure('topic without rules', () => topicOf(owner, x.topics.nav.id))
    await measure('topic with 60 rules', () => topicOf(owner, x.topics.chat.id))
    await measure('basis without decisions', () => basisOf(owner, x.orders.incident.id))
    await measure('basis with 60 decisions', () => basisOf(owner, x.orders.two.id))
    await measure('overview', () => http.call(owner, 'GET', `${work}/projects/${x.project.id}/overview`))
    if (out) appendFileSync(join(out, 'cost.txt'), `${lines.join('\n')}\n`)
    console.log(lines.join('\n'))
  }, 120_000)
})
