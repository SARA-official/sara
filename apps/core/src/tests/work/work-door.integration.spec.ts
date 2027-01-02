import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { WorkMilestone, WorkOrderDetail, WorkOverview, WorkTopicDetail } from '@sara/contracts'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { workDoorRoutes } from '../../routes/work-door'
import { EXTERNAL_EMPLOYEES } from '../../services/work/externalEmployees'
import { admin, insert, newApp, newKeyFile, newTenant, writeExample, type Tenant } from './work-fixture'

/** The real command against the real routes; only the people, their keys and the first rows are made up. */
const COMMAND = resolve(__dirname, '../../../../../scripts/agent-lanes/sara-auftrag')
const folder = mkdtempSync(join(tmpdir(), 'work-door-'))
const DOOR = '/api/work-door/v1'
const work = '/api/work'
type Name = 'Astra' | 'Claude' | 'DeepSeek' | 'Qwen' | 'Qwen Code (ds)'
const id = {} as Record<Name, string>
const guests = {} as Record<Name, { key: string; accessId: string }>
let http: Awaited<ReturnType<typeof newApp>>
let door: FastifyInstance
let url: string
let alpha: Tenant
let beta: Tenant
let x: Awaited<ReturnType<typeof writeExample>>
let foreign: Awaited<ReturnType<typeof writeExample>>

async function openDoor(): Promise<void> {
  door = Fastify()
  await door.register(workDoorRoutes)
  await door.listen({ port: 0, host: '127.0.0.1' })
  url = `http://127.0.0.1:${(door.server.address() as AddressInfo).port}`
}

function run(who: string, args: string[], input?: string, env: Record<string, string> = {}, cwd = folder): Promise<{ code: number | null; text: string }> {
  return new Promise((done) => {
    const child = spawn(COMMAND, args, { cwd, env: { PATH: process.env.PATH, SARA_GUEST_FILE: join(folder, who), ...env } })
    let text = ''
    child.stdout.on('data', (part) => { text += part })
    child.stderr.on('data', (part) => { text += part })
    child.on('close', (code) => done({ code, text }))
    child.stdin.end(input)
  })
}
async function says(who: Name, args: string[], expected = 0, input?: string): Promise<string> {
  const { code, text } = await run(who, args, input)
  expect(code, `${who} ${args.join(' ')}: ${text}`).toBe(expected)
  // The model sees no ids, hashes or JSON.
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{32}|[{}]/u)
  return text
}
const newOrder = (body: object, who = alpha, project = x) =>
  http.call<WorkOrderDetail>(who, 'POST', `${work}/projects/${project.project.id}/orders`, body, 201)
const readOrder = (orderId: string) => http.call<WorkOrderDetail>(alpha, 'GET', `${work}/orders/${orderId}`)
const count = async (table: string, orderId: string) =>
  Number((await admin.query(`SELECT count(*) AS n FROM ${table} WHERE task_id = $1`, [orderId])).rows[0].n)
const attempts = async (orderId: string) => (await admin.query(
  `SELECT a.name, r.run_purpose AS purpose, r.finished_at IS NOT NULL AS done, r.run_type FROM agent_session s JOIN agent_session_run r ON r.session_id = s.id
   JOIN agent a ON a.id = s.agent_id WHERE s.source_entity_id = $1 ORDER BY r.started_at`, [orderId])).rows

beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST Work door')
  beta = await newTenant('TEST Work door foreign')
  x = await writeExample(alpha)
  foreign = await writeExample(beta)
  for (const board of [[alpha, x], [beta, foreign]] as const) {
    await http.call(board[0], 'POST', `/api/boards/${board[1].board.id}/statuses`, { status_group: 'inbox', label: 'Eingang' }, 201)
  }
  await openDoor()
  for (const { key, name, harness } of EXTERNAL_EMPLOYEES) {
    const agentId = (await insert('agent', { tenant_id: alpha.tenantId, name, display_name: name, role: 'project', agent_key: key, harness })).id
    id[name as Name] = agentId
    // The first address is a slot of the board that is stopped; one employee sees only what is shared.
    guests[name as Name] = await newKeyFile(alpha, agentId, name, folder, `http://127.0.0.1:9 ${url}`, { sees: name === 'DeepSeek' ? 'shared' : 'main_user' })
  }
  await http.call(alpha, 'POST', `${work}/topics/${x.topics.chat.id}/release`, { released: true })
})
afterAll(async () => {
  rmSync(folder, { recursive: true, force: true })
  await door.close()
  await http.app.close()
  await closeDatabase()
  await admin.end()
})

describe('door of the external employees', { timeout: 180_000 }, () => {
  const knock = async (key: string | null, headers: Record<string, string> = {}, remoteAddress = '127.0.0.1') => {
    const answer = await door.inject({ method: 'GET', url: `${DOOR}/orders`, remoteAddress, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers } })
    return [answer.statusCode, answer.body] as const
  }
  const set = (who: Name, change: string) => admin.query(`UPDATE guest_access SET ${change} WHERE id = $1`, [guests[who].accessId])
  const newKey = () => randomBytes(32).toString('base64url')

  it('refuses a wrong, missing, old or switched-off key, and one from outside without permission, with one and the same answer', async () => {
    const { key } = guests.Astra
    const refused = await knock(newKey())
    expect(refused).toEqual([401, expect.stringContaining('nimmt diesen Schlüssel hier nicht an')])
    expect((await knock(key))[1]).toContain('Aufträge für Astra')
    expect(await knock(null)).toEqual(refused)
    expect(await knock('kurz')).toEqual(refused)
    // From outside: another machine, a proxy in front, or an address that is not a local one. No header makes it inside.
    const outside: Array<[Record<string, string>, string?]> = [
      [{}, '203.0.113.7'], [{ host: '127.0.0.1' }, '203.0.113.7'], [{ 'x-forwarded-for': '198.51.100.1' }], [{ 'x-forwarded-for': '127.0.0.1' }], [{ 'x-forwarded-for': '' }],
      [{ 'x-real-ip': '127.0.0.1' }], [{ forwarded: 'for=127.0.0.1' }], [{ via: '1.1 x' }], [{ 'x-forwarded-host': 'localhost' }], [{ host: 'board.hosted-sara.example' }],
    ]
    for (const [headers, address] of outside) expect([headers, await knock(key, headers, address)]).toEqual([headers, refused])
    await set('Astra', 'external_login = true')
    for (const [headers, address] of outside.slice(0, 3)) expect((await knock(key, headers, address))[1]).toContain('Aufträge für Astra')
    await set('Astra', 'external_login = false')
    expect(await knock(key, { 'x-forwarded-for': '198.51.100.1' })).toEqual(refused)

    await set('Astra', 'active = false')
    expect(await knock(key)).toEqual(refused)
    expect(await run('Astra', ['list'])).toEqual({ code: 3, text: refused[1] })
    await set('Astra', 'active = true')
    const { rows: [{ key_sha256: hash }] } = await admin.query('SELECT key_sha256 FROM guest_access WHERE id = $1', [guests.Astra.accessId])
    await set('Astra', `key_sha256 = '${'0'.repeat(64)}'`)
    expect(await knock(key)).toEqual(refused)
    await set('Astra', `key_sha256 = '${hash}'`)
    expect((await knock(key))[0]).toBe(200)
  })

  it('counts wrong keys per address, and never the work with a right one', async () => {
    const from = { 'x-forwarded-for': '198.51.100.77' }
    await set('Claude', 'external_login = true')
    for (let n = 0; n < 15; n += 1) expect((await knock(guests.Claude.key, from))[0]).toBe(200)
    for (let n = 0; n < 10; n += 1) expect((await knock(newKey(), from))[0]).toBe(401)
    expect((await knock(newKey(), from))[0]).toBe(429)
    expect((await knock(guests.Claude.key, { 'x-forwarded-for': '198.51.100.78' }))[0]).toBe(200)
    expect((await knock(guests.Claude.key))[0]).toBe(200)
    await set('Claude', 'external_login = false')
  })

  it('takes employee and tenant from the key, never from the request', async () => {
    expect((await knock(guests.Astra.key, { 'x-sara-agent-id': id.Claude, 'x-sara-tenant-id': beta.tenantId }))[1]).toContain('Aufträge für Astra')
    const post = await door.inject({ method: 'POST', url: `${DOOR}/orders/SARA-1/report`, remoteAddress: '127.0.0.1',
      headers: { authorization: `Bearer ${guests.Astra.key}` }, payload: { text: 'x', employee: 'external_claude' } })
    expect(post.statusCode).toBe(400)
    await admin.query(`UPDATE agent SET status = 'disabled' WHERE id = $1`, [id.Qwen])
    expect(await run('Qwen', ['list'])).toEqual({ code: 1, text: expect.stringContaining('keinen aktiven Mitarbeiter') })
    await admin.query(`UPDATE agent SET status = 'active' WHERE id = $1`, [id.Qwen])
  })

  it('takes the sessions of another server with the same key', async () => {
    const report = { schema: 'sara.work-sessions.v1', harnesses: ['claude'], hidden: 0, sessions: [{ harness: 'claude', sessionId: 's-1', harnessVersion: null, cwd: null,
      model: null, state: 'running', rawState: null, waitingFor: null, activity: null, activityAt: null, stateChangedAt: null }] }
    const send = (key: string, headers = {}) => door.inject({ method: 'POST', url: `${DOOR}/sessions`, remoteAddress: '127.0.0.1', headers: { authorization: `Bearer ${key}`, ...headers }, payload: report })
    expect((await send(newKey())).statusCode).toBe(401)
    expect((await send(guests.Claude.key, { 'x-forwarded-for': '198.51.100.1' })).statusCode).toBe(401)
    expect((await send(guests.Claude.key)).json()).toEqual({ stored: 1, ended: 0, skipped: 0 })
    const { rows } = await admin.query('SELECT tenant_id, agent_id FROM agent_harness_session WHERE external_session_id = $1 AND tenant_id = ANY($2)', ['s-1', [alpha.tenantId, beta.tenantId]])
    expect(rows).toEqual([{ tenant_id: alpha.tenantId, agent_id: id.Claude }])
  })

  it('the command says in one sentence what is missing, sends the key nowhere else and never shows it', async () => {
    const { key } = guests.Astra
    const seen: Array<string | undefined> = []
    const other = createServer((request, response) => {
      seen.push(request.headers.authorization)
      response.writeHead(request.url!.startsWith('/there') ? 200 : 302, { location: `http://127.0.0.1:${port}/there` }).end()
    })
    await new Promise<void>((done) => { other.listen(0, '127.0.0.1', done) })
    const { port } = other.address() as AddressInfo
    const file = (name: string, address: string, secret = key) => writeFileSync(join(folder, name), `SARA_BASE_URL="${address}"\nSARA_GUEST_KEY="${secret}"\n`, { mode: 0o600 })
    file('plain', 'http://board.hosted-sara.example'); file('short', url, 'abc'); file('moved', `http://127.0.0.1:${port}`); file('open', url); chmodSync(join(folder, 'open'), 0o644)
    for (const [who, says, env] of [
      ['Astra', 'SARA_GUEST sagt nicht, wer du bist', { SARA_GUEST_FILE: '' }], ['nobody', 'nobody fehlt', {}], ['open', 'können andere lesen', {}],
      ['plain', 'muss sie mit https:// beginnen', {}], ['short', 'fehlt ein gültiger Schlüssel', {}], ['moved', 'leitet weiter', {}],
    ] as const) {
      const { code, text } = await run(who, ['list'], undefined, env)
      expect([who, code, text]).toEqual([who, 3, expect.stringContaining(says)])
      expect(text.trim().split('\n')).toHaveLength(1)
      expect(text).not.toContain(key)
    }
    expect(seen).toEqual([`Bearer ${key}`])
    other.close()

    // Set up as the settings page says: the key comes from the standard input, not from the command.
    const home = { HOME: folder, SARA_GUEST_FILE: '' }
    const done = await run('', ['setup', 'astra', url], `${key}\n`, home)
    expect(done).toEqual({ code: 0, text: expect.stringContaining('SARA kennt dich als Astra') })
    const stored = join(folder, '.sara/guests/astra.env')
    expect([statSync(stored).mode & 0o777, readFileSync(stored, 'utf8')]).toEqual([0o600, `SARA_BASE_URL="${url}"\nSARA_GUEST_KEY="${key}"\n`])
    expect((await run('', ['list'], undefined, { ...home, SARA_GUEST: 'astra' })).text).toContain('Aufträge für Astra')
    for (const args of [['setup', 'astra', key], ['setup', key], ['list', key]]) {
      const wrong = await run('', args, '', home)
      expect(wrong.code).toBe(2)
      expect(done.text + wrong.text).not.toContain(key)
    }
  })

  it.each([['Astra', 'Claude'], ['Claude', 'DeepSeek'], ['DeepSeek', 'Qwen'], ['Qwen', 'Qwen Code (ds)'], ['Qwen Code (ds)', 'Astra']] as const)(
    'takes an order of %s from read to the acceptance by %s, every write once', async (builder, acceptor) => {
      const { order } = await newOrder({
        title: `Auftrag für ${builder}`, topicId: x.topics.chat.id, why: 'Fabian sucht', what: 'Eine Suche', how: 'Klein anfangen', checks: ['Findet', 'Schnell'],
        assignee: { kind: 'employee', id: id[builder] }, acceptorAgentId: id[acceptor], acceptanceBy: 'employee',
      })
      const no = order.number
      expect(await says(builder, ['list'])).toContain(`**${no}** Auftrag für ${builder}`)
      const first = await says(builder, ['read', no.toLowerCase()])
      for (const part of ['Fabian sucht', 'Eine Suche', 'Klein anfangen', '1. Findet', '2. Schnell', 'Thema: Chat', `Abnahme: ${acceptor}`, 'sara-auftrag start']) expect(first).toContain(part)
      expect(await attempts(order.id)).toEqual([])

      // Before the start nothing can be reported; reading and asking have changed nothing.
      expect(await says(builder, ['report', no, 'zu früh'], 1)).toContain('läuft kein Versuch')
      expect(await says(builder, ['start', no])).toContain('Begonnen')
      expect(await says(builder, ['start', no])).toContain('läuft bereits')
      expect(await attempts(order.id)).toEqual([{ name: builder, purpose: 'work', done: false, run_type: 'external' }])
      for (let time = 0; time < 2; time += 1) await says(builder, ['report', no, 'Halb fertig'])
      await says(builder, ['report', no])
      expect(await count('task_comment', order.id)).toBe(1)
      expect((await readOrder(order.id)).order).toMatchObject({ state: 'in_progress', fieldsLocked: true })

      const audits = async () => Number((await admin.query(`SELECT count(*) AS n FROM audit_activity WHERE entity_id::text = $1`, [order.id])).rows[0].n)
      expect(await says(builder, ['evidence', no, '1', 'Test grün', '--link', 'https://example.invalid/1'])).toContain('Noch ohne Nachweis: 2')
      expect(await says(builder, ['evidence', no, '2', '-'], 0, '80 ms\nauf dem iPhone')).toContain('Jede Prüfung hat einen Nachweis')
      expect(await says(builder, ['evidence', no, '7', 'x'], 1)).toContain('nur 1 bis 2')
      expect(await says(builder, ['verdict', no, '1', 'erfuellt'], 1)).toContain('nimmst nicht du ab')
      expect(await says(acceptor, ['verdict', no, '1', 'erfuellt'], 1)).toContain('liegt nicht zur Abnahme')

      expect(await says(builder, ['result', no, 'Geheimes Ergebnis'])).toContain(`abnehmen muss ${acceptor}`)
      const before = await audits()
      expect(await says(builder, ['result', no, 'Geheimes Ergebnis'])).toContain('Übergeben')
      expect([await count('task_result', order.id), await audits()]).toEqual([1, before])
      expect(await says(builder, ['verdict', no, 'abgenommen'], 1)).toContain('nimmst nicht du ab')

      // The acceptance reads the order and the evidence, not what the builder says about himself.
      expect(await says(acceptor, ['list'])).toMatch(/Wartet auf deine Abnahme\n- \*\*[^#]*Beginne nur, wenn dir jemand sagt[^#]*neuen Session/u)
      const blind = await says(acceptor, ['read', no])
      expect(blind).toContain('80 ms')
      expect(blind).toContain('Kommentare des Erbauers und anderer (1), Ergebnis und Stand')
      expect(blind).not.toMatch(/Geheimes Ergebnis|Halb fertig|Stand des Themas/u)
      expect(await says(acceptor, ['start', no])).toContain('Abnahme begonnen')
      expect(await says(acceptor, ['result', no, 'x'], 1)).toContain('nur beim eigenen Auftrag')
      await says(acceptor, ['verdict', no, '1', 'erfuellt', 'selbst gesehen'])
      expect(await says(acceptor, ['verdict', no, '2', 'nicht-erfuellt', 'dauert 3 s'])).toContain('Jede Prüfung ist beurteilt')
      expect(await says(acceptor, ['verdict', no, 'abgenommen'], 1)).toContain('2 (nicht als erfüllt beurteilt)')
      for (let time = 0; time < 2; time += 1) expect(await says(acceptor, ['verdict', no, 'zurueck', 'Zu langsam'])).toContain('zurück in Arbeit')
      expect(await count('delivery_acceptance_decision', order.id)).toBe(1)

      // Back in the same attempt; the evidence of the first check still counts.
      const again = await says(builder, ['read', no])
      expect(again).toContain(`## Zurückgegeben (${acceptor}`)
      expect(again).toContain('nicht erfüllt. dauert 3 s')
      await says(builder, ['start', no])
      await says(builder, ['evidence', no, '2', '40 ms'])
      await says(builder, ['result', no, 'Schneller'])
      expect((await attempts(order.id)).filter((row) => row.purpose === 'work')).toHaveLength(1)
      await says(acceptor, ['verdict', no, '2', 'erfuellt', '41 ms gemessen'])
      for (let time = 0; time < 2; time += 1) expect(await says(acceptor, ['verdict', no, 'abgenommen'])).toContain('ist abgenommen und wartet auf die Freigabe von Test Owner')
      const done = await readOrder(order.id)
      expect(done.order).toMatchObject({ state: 'accepted', run: 2, ownerRelease: 'pending', acceptedBy: { name: acceptor }, checks: { met: 2, total: 2 } })
      expect(done.checks.map((check) => check.evidence?.by?.name)).toEqual([builder, builder])
      expect(done.attempts.every((attempt) => attempt.finishedAt !== null)).toBe(true)
      expect(await says(acceptor, ['read', no])).toContain('Schneller')

      // Everything was written by the employees, nothing by the service actor or the owner.
      const { rows } = await admin.query(`SELECT DISTINCT a.actor_type, a.actor_id::text FROM audit_activity a WHERE a.entity_id::text = $1
        AND a.actor_id::text <> $2`, [order.id, alpha.userId])
      expect(rows.map((row) => row.actor_id).sort()).toEqual([id[builder], id[acceptor]].sort())
      expect(rows.every((row) => row.actor_type === 'ai_employee')).toBe(true)
    })

  it('brings a question to the owner and his answer back', async () => {
    const { order } = await newOrder({ title: 'Mit Frage', topicId: x.topics.chat.id, checks: ['Farbe stimmt'], assignee: { kind: 'employee', id: id.Astra } })
    const overview = () => http.call<WorkOverview>(alpha, 'GET', `${work}/projects/${x.project.id}/overview`)
    const needs = async () => (await overview()).needsYou.filter((item) => item.id === order.id).map((item) => item.reason)
    expect(await says('Astra', ['ask', order.number, 'Blau?'], 1)).toContain('läuft kein Versuch')
    await says('Astra', ['start', order.number])
    for (let time = 0; time < 2; time += 1) expect(await says('Astra', ['ask', order.number, 'Blau oder grün? Empfehlung: blau'])).toContain('wartet jetzt auf Test Owner')
    expect(await needs()).toEqual(['waiting'])
    expect((await readOrder(order.id)).order).toMatchObject({ state: 'waiting', waitingOn: 'Blau oder grün? Empfehlung: blau', tags: [{ name: 'Frage an den Eigentümer' }] })
    expect(await count('task_comment', order.id)).toBe(1)
    expect(await says('Astra', ['result', order.number, 'x'], 1)).toContain('wartet auf eine Antwort')
    expect(await says('Astra', ['start', order.number], 1)).toContain('wartet auf Blau oder grün?')

    await http.call(alpha, 'POST', `${work}/orders/${order.id}/answer`, { answer: 'Grün, wie im Logo', acceptedRecommendation: false })
    expect(await needs()).toEqual([])
    const read = await says('Astra', ['read', order.number])
    expect(read).toMatch(/Astra fragt\*\* \([^)]+\): Blau oder grün\?[^\n]*\n- \*\*Test Owner antwortet\*\* \([^)]+\): Antwort: Grün, wie im Logo/u)
    expect(read).toContain('Zustand: in Arbeit')
    // An answer belongs to the question before it, not to the next one.
    await says('Astra', ['ask', order.number, 'Und dunkel?'])
    expect((await readOrder(order.id)).order).toMatchObject({ state: 'waiting', waitingOn: 'Und dunkel?', answer: null })
    await http.call(alpha, 'POST', `${work}/orders/${order.id}/answer`, { answer: 'Ja', acceptedRecommendation: false })
    expect((await readOrder(order.id)).order).toMatchObject({ state: 'in_progress', answer: { text: 'Ja' } })
    await says('Astra', ['evidence', order.number, '1', 'Bild'])
    expect(await says('Astra', ['result', order.number, 'Fertig'])).toContain('abnehmen muss Test Owner')
    expect(await needs()).toEqual(['accept'])
    await http.call(alpha, 'PATCH', `/api/tasks/${order.id}/criteria/${(await readOrder(order.id)).checks[0]!.id}`, { met: true })
    await http.call(alpha, 'POST', `${work}/orders/${order.id}/result`, { outcome: 'accepted' })
    expect((await readOrder(order.id)).order).toMatchObject({ state: 'finished', acceptedBy: null, releasedBy: { name: 'Test Owner' } })
  })

  it('starts nothing that is foreign, in the Eingang, not released, paused or waiting for another order', async () => {
    const mine = { assignee: { kind: 'employee', id: id.Claude }, checks: ['eins'] }
    const inbox = (await newOrder({ ...mine, title: 'Vorschlag', topicId: x.topics.chat.id, toInbox: true })).order
    const single = (await newOrder({ ...mine, title: 'Einzeln', topicId: x.topics.ui.id })).order
    const inMilestone = (await newOrder({ ...mine, title: 'Im Meilenstein', milestoneId: x.milestone.id })).order
    const unchecked = (await newOrder({ ...mine, title: 'Ohne Prüfung', topicId: x.topics.chat.id, checks: [] })).order
    const first = (await newOrder({ ...mine, title: 'Zuerst', topicId: x.topics.chat.id })).order
    const second = (await newOrder({ ...mine, title: 'Danach', topicId: x.topics.chat.id })).order
    await http.call(alpha, 'POST', `${work}/orders/${second.id}/links`, { kind: 'after', otherOrderId: first.id })
    for (const [order, why] of [[inbox, 'noch im Eingang'], [single, 'das Thema „UI“ ist nicht freigegeben'],
      [inMilestone, 'ist nicht freigegeben'], [unchecked, 'noch keine Prüfungen'], [second, `erst nach ${first.number}`]] as const) {
      expect(await says('Claude', ['start', order.number], 1)).toContain(why)
      expect(await attempts(order.id)).toEqual([])
      expect((await readOrder(order.id)).order.state).toBe(order.state)
    }
    const list = await says('Claude', ['list'])
    expect(list.split('noch nicht zu beginnen')[0]).toContain(first.number)
    expect(list.split('noch nicht zu beginnen')[1]!.match(/SARA-\d+\*\*/gu)).toHaveLength(5)

    for (const args of [['read'], ['start'], ['report', 'x'], ['evidence', '1', 'x'], ['result', 'x'], ['stand', '--auf', '0', 'x'], ['finding', 'x', 'y'], ['ask', 'x'], ['verdict', 'abgenommen']]) {
      const [command, ...rest] = args as [string, ...string[]]
      expect(await says('Qwen', [command, first.number, ...rest], 1)).toContain(`${first.number} ist nicht dein Auftrag, sondern der von Claude`)
    }
    await admin.query(`UPDATE task SET control_state = 'paused' WHERE id = $1`, [first.id])
    expect(await says('Claude', ['start', first.number], 1)).toContain('ist angehalten')
    await admin.query(`UPDATE task SET control_state = 'active' WHERE id = $1`, [first.id])

    // The release of the owner is all that was missing.
    await http.call<WorkMilestone>(alpha, 'POST', `${work}/milestones/${x.milestone.id}/release`, { released: true })
    await says('Claude', ['start', inMilestone.number])
    await http.call(alpha, 'POST', `${work}/milestones/${x.milestone.id}/release`, { released: false })
  })

  it('knows no order of another tenant', async () => {
    let last = 0
    for (let n = 0; n < 40; n += 1) last = Number((await newOrder({ title: `Fremd ${n}` }, beta, foreign)).order.number.split('-')[1])
    expect(await says('Claude', ['read', `SARA-${last}`], 1)).toContain('gibt es nicht')
    expect(await says('Claude', ['start', `SARA-${last}`], 1)).toContain('gibt es nicht')
    expect(await says('Claude', ['read', 'unsinn'], 1)).toContain('gibt es nicht')
  })

  it('ends the attempt when the order goes back to open; old evidence and late reports do not count', async () => {
    const { order } = await newOrder({ title: 'Neu gedacht', topicId: x.topics.chat.id, checks: ['eins'], assignee: { kind: 'employee', id: id.DeepSeek }, acceptorAgentId: id.Qwen })
    await says('DeepSeek', ['start', order.number])
    await says('DeepSeek', ['evidence', order.number, '1', 'derselbe Text'])
    await http.call(alpha, 'PATCH', `${work}/orders/${order.id}`, { state: 'open' })
    await http.call(alpha, 'PATCH', `${work}/orders/${order.id}`, { how: 'Anders' })
    expect(await says('DeepSeek', ['report', order.number, 'spät'], 1)).toContain('läuft kein Versuch')
    await says('DeepSeek', ['start', order.number])
    await says('DeepSeek', ['result', order.number, 'fertig'])
    await says('Qwen', ['verdict', order.number, '1', 'erfuellt'])
    expect(await says('Qwen', ['verdict', order.number, 'abgenommen'], 1)).toContain('1 (Nachweis aus einem früheren Versuch)')
    await says('DeepSeek', ['evidence', order.number, '1', 'derselbe Text'])
    await says('Qwen', ['verdict', order.number, 'abgenommen'])
    expect((await attempts(order.id)).filter((row) => row.purpose === 'work')).toHaveLength(2)
  })

  it('goes on after the sweep closed a silent attempt', async () => {
    const { order } = await newOrder({ title: 'Lange still', topicId: x.topics.chat.id, checks: ['eins'], assignee: { kind: 'employee', id: id.Qwen } })
    await says('Qwen', ['start', order.number])
    await admin.query(`UPDATE agent_session_run SET finished_at = now(), stop_reason = 'abandoned' WHERE session_id IN (SELECT id FROM agent_session WHERE source_entity_id = $1)`, [order.id])
    await says('Qwen', ['report', order.number])
    expect(await attempts(order.id)).toEqual([{ name: 'Qwen', purpose: 'work', done: false, run_type: 'external' }])
  })

  it('shows a follow-up what failed before, keeps the Stand and puts a finding into the Eingang once', async () => {
    const { order } = await newOrder({ title: 'Falscher Weg', topicId: x.topics.chat.id, checks: ['eins'], assignee: { kind: 'employee', id: id.Astra }, acceptorAgentId: id.Claude })
    const no = order.number
    await says('Astra', ['start', no])
    for (let time = 0; time < 2; time += 1) expect(await says('Astra', ['stand', no, '--auf', '0', 'Erster Stand'])).toContain('Fassung 1')
    expect(await says('Astra', ['stand', no, '--auf', '0', 'Verpasst'], 1)).toContain('schreib mit `--auf 1`')
    const topic = await http.call<WorkTopicDetail>(alpha, 'GET', `${work}/topics/${x.topics.chat.id}`)
    expect(topic.stand).toMatchObject({ version: 1, body: 'Erster Stand', by: { name: 'Astra' } })

    const found = await says('Astra', ['finding', no, 'Knopf fehlt', 'Auf dem iPhone fehlt der Knopf.'])
    const number = /SARA-\d+/u.exec(found)![0]
    expect(await says('Astra', ['finding', no, 'Knopf fehlt', 'Auf dem iPhone fehlt der Knopf.'])).toContain(`schon gemeldet: ${number}`)
    const { rows } = await admin.query(`SELECT review_state, assigned_agent_id, created_by_agent_id, work_topic_id FROM task
      WHERE title = 'Knopf fehlt' AND tenant_id = $1`, [alpha.tenantId])
    expect(rows).toEqual([{ review_state: 'not_reviewed', assigned_agent_id: null, created_by_agent_id: id.Astra, work_topic_id: x.topics.chat.id }])
    expect(await says('Astra', ['start', number], 1)).toContain('nicht dein Auftrag')

    await says('Astra', ['result', no, 'Mit Cache gebaut'])
    for (let time = 0; time < 2; time += 1) await says('Claude', ['verdict', no, 'fehlerhaft', 'Der Cache zeigt fremde Daten'])
    expect((await readOrder(order.id)).order).toMatchObject({ state: 'faulty', closedReason: 'Der Cache zeigt fremde Daten' })
    const follow = (await newOrder({ title: 'Ohne Cache', topicId: x.topics.chat.id, checks: ['eins'], assignee: { kind: 'employee', id: id.Astra } })).order
    await http.call(alpha, 'POST', `${work}/orders/${follow.id}/links`, { kind: 'follow_up_of', otherOrderId: order.id })
    const read = await says('Astra', ['read', follow.number])
    expect(read).toContain(`Vorheriger Versuch: ${no} Falscher Weg (fehlerhaft)\nGrund: Der Cache zeigt fremde Daten`)
    expect(read).toContain('Mit Cache gebaut')
    expect(read).toContain('Erster Stand')
  })

  it('writes one thing at a time and keeps parallel repeats from counting twice', async () => {
    const { order } = await newOrder({ title: 'Gleichzeitig', topicId: x.topics.chat.id, checks: ['eins'], assignee: { kind: 'employee', id: id.Claude } })
    await says('Claude', ['start', order.number])
    await Promise.all([1, 2, 3].map(() => says('Claude', ['report', order.number, 'dreimal dasselbe'])))
    expect(await count('task_comment', order.id)).toBe(1)
  })

  describe('sessions and commits', () => {
    const [builder, helper, judge] = [randomBytes(8).toString('hex'), randomBytes(8).toString('hex'), randomBytes(8).toString('hex')]
    const running = async () => (await http.call<WorkOverview>(alpha, 'GET', `${work}/projects/${x.project.id}/overview`)).running
    const current = async (session: string) => (await admin.query(`SELECT i.order_prefix || '-' || t.order_no AS number FROM agent_harness_session h
      LEFT JOIN task t ON t.id = h.current_task_id LEFT JOIN initiative i ON i.id = t.initiative_id
      WHERE h.tenant_id = $1 AND h.external_session_id = $2`, [alpha.tenantId, session])).rows.map((row) => row.number)
    const report = async (...sessions: Array<[string, string]>) => {
      const answer = await door.inject({ method: 'POST', url: `${DOOR}/sessions`, remoteAddress: '127.0.0.1', headers: { authorization: `Bearer ${guests.Claude.key}` },
        payload: { schema: 'sara.work-sessions.v1', harnesses: ['claude', 'codex'], hidden: 0, sessions: sessions.map(([harness, sessionId]) => ({ harness, sessionId, harnessVersion: null,
          cwd: null, model: null, state: 'idle', rawState: 'idle', waitingFor: null, activity: null, activityAt: null, stateChangedAt: null })) } })
      expect(answer.statusCode, answer.body).toBe(200)
    }
    const order = (title: string) => newOrder({ title, topicId: x.topics.chat.id, checks: ['geht'], assignee: { kind: 'employee', id: id.Claude }, acceptorAgentId: id.Astra })
    /** A session of Claude that was itself started from one of Codex. */
    const claude = (session: string, args: string[], cwd?: string, env = {}) =>
      run('Claude', args, undefined, { CLAUDE_CODE_SESSION_ID: session, CODEX_THREAD_ID: 'somebody-else', ...env }, cwd)

    it('the board shows the order at its session, from beginning to hand-over, and the acceptance at the other one', async () => {
      await report(['claude', builder], ['codex', judge])
      const { order: { number, id: orderId } } = await order('Session am Auftrag')
      const mine = async () => (await running()).filter((item) => item.order?.id === orderId).map((item) => [item.employee.name, item.state])
      await claude(builder, ['start', number])
      expect([await current(builder), await current('somebody-else')]).toEqual([[number], []])
      expect(await mine()).toEqual([['Claude', 'idle']])
      // The next report of the lanes keeps it, a question too.
      await report(['claude', builder], ['codex', judge])
      await claude(builder, ['ask', number, 'Blau?'])
      expect(await current(builder)).toEqual([number])
      await http.call(alpha, 'POST', `${work}/orders/${orderId}/answer`, { answer: 'Ja', acceptedRecommendation: false })
      expect(await current(builder)).toEqual([number])
      await claude(builder, ['evidence', number, '1', 'gesehen'])
      await claude(builder, ['result', number, 'fertig'])
      expect([await current(builder), await mine()]).toEqual([[null], []])
      await run('Astra', ['start', number], undefined, { CODEX_THREAD_ID: judge, CLAUDE_CODE_SESSION_ID: builder })
      expect([await current(judge), await mine()]).toEqual([[number], [['Astra', 'idle']]])
      await run('Astra', ['verdict', number, 'zurueck', 'Fehlt'], undefined, { CODEX_THREAD_ID: judge })
      expect(await current(judge)).toEqual([null])
    })
    it('names every order of a session with subagents, and one the reporter does not know', async () => {
      const [one, two] = [await order('Unteragent eins'), await order('Unteragent zwei')]
      const named = async () => (await running()).filter((item) => [one, two].some(({ order: { id: orderId } }) => item.order?.id === orderId)).map((item) => item.order!.number).sort()
      await report(['claude', builder])
      await claude(builder, ['start', one.order.number])
      await claude(builder, ['start', two.order.number])
      expect([await current(builder), await named()]).toEqual([[two.order.number], [one.order.number, two.order.number].sort()])
      await claude(builder, ['result', two.order.number, 'fertig'])
      expect([await current(builder), await named()]).toEqual([[one.order.number], [one.order.number]])
      await claude(builder, ['result', one.order.number, 'fertig'])
      const three = await order('Verborgene Session')
      await claude(helper, ['start', three.order.number])
      await report(['claude', builder])
      expect((await running()).filter((item) => item.order?.id === three.order.id).map((item) => item.state)).toEqual(['running'])
      expect(await current(helper)).toEqual([three.order.number])
      await http.call(alpha, 'PATCH', `${work}/orders/${three.order.id}`, { state: 'open' })
      expect(await current(helper)).toEqual([null])
    })
    it('the hook adds the number to a commit when it can only be this order, and the result lists the commits', async () => {
      const repo = join(folder, 'repo')
      const bin = join(folder, 'bin')
      mkdirSync(repo)
      mkdirSync(bin)
      execFileSync('ln', ['-s', COMMAND, join(bin, 'sara-auftrag')])
      const env = { PATH: `${bin}:${process.env.PATH}`, HOME: folder, SARA_GUEST_FILE: join(folder, 'Claude'), CLAUDE_CODE_SESSION_ID: builder,
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1' }
      const git = (args: string[], more = {}, cwd = repo) => new Promise<string>((done, fail) => {
        const child = spawn('git', args, { cwd, env: { ...env, ...more } })
        let text = ''
        child.stdout.on('data', (part) => { text += part })
        child.on('close', (code) => (code === 0 ? done(text.trim()) : fail(new Error(`git ${args.join(' ')}: ${code}`))))
      })
      const commit = async (message: string, more = {}, cwd = repo) => {
        await git(['commit', '--allow-empty', '-m', message], more, cwd)
        return git(['log', '-1', '--format=%B'], {}, cwd)
      }
      await git(['init', '-q', '.'])
      await commit('Anfang')
      const [one, two] = [(await order('Commits eins')).order.number, (await order('Commits zwei')).order.number]
      expect((await claude(builder, ['start', one], repo)).text).toContain(`Commits beginnen mit ${one}`)
      expect(existsSync(join(repo, '.git/hooks/prepare-commit-msg'))).toBe(true)
      expect(await commit('Ohne Nummer')).toBe(`Ohne Nummer\n\nOrder: ${one}`)
      expect(await commit(`${one}: mit Nummer`)).toBe(`${one}: mit Nummer`)
      expect(await commit('SARA-1: ein anderer')).toBe('SARA-1: ein anderer')
      expect(await commit('Fremde Session', { CLAUDE_CODE_SESSION_ID: helper })).toBe('Fremde Session')
      // SARA away, or no access: the commit is made all the same.
      writeFileSync(join(folder, 'nobody'), `SARA_BASE_URL="http://127.0.0.1:9"\nSARA_GUEST_KEY="${newKey()}"\n`, { mode: 0o600 })
      expect(await commit('SARA ist weg', { SARA_GUEST_FILE: join(folder, 'nobody') })).toBe('SARA ist weg')
      expect(await commit('Kein Zugang', { SARA_GUEST_FILE: join(folder, 'missing') })).toBe('Kein Zugang')
      // On another branch, and the same commit picked again: listed once.
      await git(['checkout', '-q', '-b', 'side'])
      await commit('Auf dem Zweig')
      await git(['checkout', '-q', '-'])
      await git(['cherry-pick', '--allow-empty', 'side'])
      await claude(builder, ['start', two], repo)
      expect(await commit('Zwei Aufträge zugleich')).toBe('Zwei Aufträge zugleich')
      await claude(builder, ['evidence', one, '1', 'gesehen'], repo)
      const said = await claude(builder, ['result', one, 'Es geht.'], repo)
      expect(said).toEqual({ code: 0, text: expect.stringContaining('Beim Ergebnis stehen 3 Commits') })
      const stored = async (number: string) => (await admin.query(`SELECT r.content FROM task_result r JOIN task t ON t.id = r.task_id
        WHERE t.tenant_id = $1 AND t.order_no = $2`, [alpha.tenantId, number.split('-')[1]])).rows.map((row) => row.content.replace(/`[0-9a-f]{7,}`/gu, '`sha`'))
      const listed = `Es geht.\n\n**Commits**\n\n- \`sha\` Ohne Nummer\n- \`sha\` ${one}: mit Nummer\n- \`sha\` Auf dem Zweig`
      expect(await stored(one)).toEqual([listed])
      // Said again, also after one more commit, it is still one result.
      await commit(`${one}: noch einer`)
      expect((await claude(builder, ['result', one, 'Es geht.'], repo)).code).toBe(0)
      expect(await stored(one)).toEqual([listed])
      await claude(builder, ['evidence', two, '1', 'gesehen'], repo)
      expect((await claude(builder, ['result', two, 'Nichts geändert.'], repo)).text).toContain(`Kein Commit in diesem Repository trägt die Nummer ${two}`)
      expect(await stored(two)).toEqual(['Nichts geändert.'])
    })
    it('places its hook where husky keeps them, and never over one that is there or among the files of a project', async () => {
      const places = async (config: string | null, before?: (repo: string) => void) => {
        const repo = mkdtempSync(join(folder, 'hooks-'))
        execFileSync('git', ['init', '-q', '.'], { cwd: repo })
        if (config) execFileSync('git', ['config', 'core.hooksPath', config], { cwd: repo })
        before?.(repo)
        const { order: { number } } = await order('Haken')
        await claude(helper, ['start', number], repo)
        await http.call(alpha, 'PATCH', `${work}/orders/${(await admin.query('SELECT id FROM task WHERE tenant_id = $1 AND order_no = $2', [alpha.tenantId, number.split('-')[1]])).rows[0].id}`, { state: 'open' })
        return { repo, status: execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' }) }
      }
      const husky = await places('.husky/_')
      expect([existsSync(join(husky.repo, '.husky/_/prepare-commit-msg')), husky.status]).toEqual([true, ''])
      const tracked = await places('.githooks')
      expect([existsSync(join(tracked.repo, '.githooks')), tracked.status]).toEqual([false, ''])
      const kept = await places(null, (repo) => { mkdirSync(join(repo, '.git/hooks'), { recursive: true }); writeFileSync(join(repo, '.git/hooks/prepare-commit-msg'), 'mine') })
      expect(readFileSync(join(kept.repo, '.git/hooks/prepare-commit-msg'), 'utf8')).toBe('mine')
    })
  })

  it('leaves an order whose acceptor builds it himself with him, not with the owner', async () => {
    const { order } = await newOrder({ title: 'Selbst', topicId: x.topics.chat.id, checks: ['eins'], assignee: { kind: 'employee', id: id.Astra }, acceptorAgentId: id.Astra })
    await says('Astra', ['start', order.number])
    expect(await says('Astra', ['result', order.number, 'fertig'])).toContain('abnehmen muss Astra')
    expect(await says('Astra', ['verdict', order.number, 'abgenommen'], 1)).toContain('kein Nachweis')
    const { needsYou } = await http.call<WorkOverview>(alpha, 'GET', `${work}/projects/${x.project.id}/overview`)
    expect(needsYou.filter((item) => item.id === order.id).map((item) => item.reason)).toEqual([])
  })
})
