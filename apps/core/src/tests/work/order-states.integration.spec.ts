import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { WorkCounts, WorkOrderBasis, WorkOrderDetail, WorkOrderPage, WorkOverview, WorkProject, WorkTopicDetail } from '@sara/contracts'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { workDoorRoutes } from '../../routes/work-door'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import type { RequestActorContext } from '../../services/logging/types'
import { taskService } from '../../services/TaskService'
import { acceptanceTurns } from '../../services/work/acceptanceQueue'
import { rulesOfStand } from '../../services/work/orderBasis'
import { workOrderService } from '../../services/work/WorkOrderService'
import { workTopicService } from '../../services/work/WorkTopicService'
import { admin, insert, newApp, newKeyFile, newTenant, writeExample, type Person, type Tenant } from './work-fixture'

/** From "built" to "done", through the real routes and the real command of the employees. */
const COMMAND = resolve(__dirname, '../../../../../scripts/agent-lanes/sara-auftrag')
const folder = mkdtempSync(join(tmpdir(), 'order-states-'))
const work = '/api/work'
let http: Awaited<ReturnType<typeof newApp>>
let door: FastifyInstance
let url: string
let alpha: Tenant
let beta: Tenant
let x: Awaited<ReturnType<typeof writeExample>>
const id = {} as Record<'Astra' | 'Claude', string>

async function says(who: 'Astra' | 'Claude', args: string[], expected = 0): Promise<string> {
  const { code, text } = await new Promise<{ code: number | null; text: string }>((done) => {
    const child = spawn(COMMAND, args, { env: { PATH: process.env.PATH, SARA_GUEST_FILE: join(folder, who) } })
    let text = ''
    child.stdout.on('data', (part) => { text += part })
    child.stderr.on('data', (part) => { text += part })
    child.on('close', (code) => done({ code, text }))
    child.stdin.end()
  })
  expect(code, `${who} ${args.join(' ')}: ${text}`).toBe(expected)
  return text
}
const read = (orderId: string, who: Person = alpha) => http.call<WorkOrderDetail>(who, 'GET', `${work}/orders/${orderId}`)
const post = (orderId: string, action: string, body: object = {}, who: Person = alpha) =>
  http.call<WorkOrderDetail>(who, 'POST', `${work}/orders/${orderId}/${action}`, body)
const patch = (orderId: string, body: object) => http.call<WorkOrderDetail>(alpha, 'PATCH', `${work}/orders/${orderId}`, body)
const topicPatch = async (topicId: string, body: object, who: Person = alpha) => {
  const { topic } = await http.call<WorkTopicDetail>(alpha, 'GET', `${work}/topics/${topicId}`)
  return http.call<WorkTopicDetail>(who, 'PATCH', `${work}/topics/${topicId}`, { rowVersion: topic.rowVersion, ...body })
}
const release = (orderIds: string[], who: Person = alpha, status = 200, project = x.project.id) =>
  http.call<any>(who, 'POST', `${work}/projects/${project}/orders/release`, { orderIds }, status)
const overview = () => http.call<WorkOverview>(alpha, 'GET', `${work}/projects/${x.project.id}/overview`)
const newOrder = async (title: string, body: object = {}) => (await http.call<WorkOrderDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/orders`, {
  title, topicId: x.topics.chat.id, checks: ['Findet', 'Schnell'], assignee: { kind: 'employee', id: id.Astra }, acceptorAgentId: id.Claude, ...body,
}, 201)).order
async function build(no: string): Promise<void> {
  await says('Astra', ['start', no])
  await says('Astra', ['evidence', no, '1', 'Test grün'])
  await says('Astra', ['evidence', no, '2', '80 ms'])
  await says('Astra', ['result', no, 'Geheimes Ergebnis'])
}
async function accept(no: string): Promise<string> {
  await says('Claude', ['start', no])
  await says('Claude', ['verdict', no, '1', 'erfuellt', 'gesehen'])
  await says('Claude', ['verdict', no, '2', 'erfuellt', 'gemessen'])
  return says('Claude', ['verdict', no, 'abgenommen'])
}
async function accepted(title: string, body: object = {}) {
  const order = await newOrder(title, body)
  await build(order.number)
  await accept(order.number)
  return order
}
const asSara = <T>(work: (actor: RequestActorContext) => Promise<T>, agentId = alpha.agents.sara) =>
  runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId: alpha.userId, tenantRole: 'admin', isPlatformAdmin: false },
    () => work({ traceId: randomUUID(), actorType: 'ai_employee', actorId: agentId, source: 'test', tenantId: alpha.tenantId }))
/** Every write SARA has in the owner's name: his user id, without his request. */
const inHisName = <T>(work: (actor: RequestActorContext) => Promise<T>) =>
  asSara((actor) => work({ ...actor, actorType: 'user', actorId: alpha.userId }))
const refusal = (work: Promise<unknown>) => work.then(() => 'done', (error: { code?: string }) => error.code ?? String(error))

beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST Order states')
  beta = await newTenant('TEST Order states foreign')
  x = await writeExample(alpha)
  await writeExample(beta)
  await http.call(alpha, 'POST', `/api/boards/${x.board.id}/statuses`, { status_group: 'inbox', label: 'Eingang' }, 201)
  door = Fastify()
  await door.register(workDoorRoutes)
  await door.listen({ port: 0, host: '127.0.0.1' })
  url = `http://127.0.0.1:${(door.server.address() as AddressInfo).port}`
  for (const [name, key, harness] of [['Astra', 'external_astra', 'codex'], ['Claude', 'external_claude', 'claude']] as const) {
    id[name] = (await insert('agent', { tenant_id: alpha.tenantId, name, display_name: name, role: 'project', agent_key: key, harness })).id
    await newKeyFile(alpha, id[name], name, folder, url)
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

describe('from built to done', { timeout: 240_000 }, () => {
  it('goes through two runs with a question in the building and one in the acceptance, and tells it afterwards', async () => {
    const { id: orderId, number: no } = await newOrder('Suche')
    await says('Astra', ['start', no])
    await says('Astra', ['ask', no, 'Blau oder grün?'])
    expect((await read(orderId)).order).toMatchObject({ state: 'waiting', waitingOn: 'Blau oder grün?', waitingFor: { kind: 'person', name: 'Test Owner' } })
    // A question while building goes back to building.
    expect((await post(orderId, 'answer', { answer: 'Grün', acceptedRecommendation: false })).order).toMatchObject({ state: 'in_progress', run: 1 })
    await http.call(alpha, 'POST', `/api/tasks/${orderId}/comments`, { body: 'Bitte auch am iPad ansehen' }, 201)
    await says('Astra', ['report', no, 'Mein geheimer Zwischenstand'])
    await build(no)
    expect((await read(orderId)).order).toMatchObject({ state: 'in_review', checkedBy: null })

    // The acceptor sees what the owner said and what it answers, nothing else of the builder.
    const blind = await says('Claude', ['read', no])
    expect(blind).toContain('Gefragt war: Blau oder grün?')
    expect(blind).toContain('Antwort: Grün')
    expect(blind).toContain('Bitte auch am iPad ansehen')
    expect(blind).not.toMatch(/geheim/iu)
    await says('Claude', ['start', no])
    expect((await read(orderId)).order).toMatchObject({ state: 'in_acceptance', checkedBy: { name: 'Claude' } })

    expect(await says('Claude', ['ask', no, 'Gilt das auch offline?'])).toContain('wartet jetzt auf Test Owner')
    expect((await read(orderId)).order).toMatchObject({ state: 'waiting', waitingOn: 'Gilt das auch offline?', waitingFor: { name: 'Test Owner' } })
    // While he waits he is not told what the builder said, also after the sweep closed his silent run.
    await admin.query(`UPDATE agent_session_run SET finished_at = now(), stop_reason = 'abandoned' WHERE run_purpose = 'acceptance' AND finished_at IS NULL
      AND session_id IN (SELECT id FROM agent_session WHERE source_entity_id = $1)`, [orderId])
    expect(await says('Claude', ['read', no])).not.toMatch(/geheim/iu)
    expect(await says('Claude', ['list'])).toContain('wartet auf Gilt das auch offline?')
    // A question in the acceptance goes back into the acceptance.
    expect((await post(orderId, 'answer', { answer: 'Nein', acceptedRecommendation: false })).order)
      .toMatchObject({ state: 'in_acceptance', run: 1, checkedBy: { name: 'Claude' }, waitingFor: null })

    await says('Claude', ['verdict', no, '1', 'erfuellt', 'gesehen'])
    await says('Claude', ['verdict', no, '2', 'nicht-erfuellt', 'dauert 3 s'])
    await says('Claude', ['verdict', no, 'zurueck', 'Zu langsam'])
    expect((await read(orderId)).order).toMatchObject({ state: 'in_progress', run: 2, checkedBy: null })
    expect(await says('Astra', ['list'])).toContain('in Arbeit, Nacharbeit, 2. Lauf')
    const back = await says('Astra', ['read', no])
    expect(back).toContain('Zu langsam')
    expect(back).toContain('nicht erfüllt. dauert 3 s')
    await says('Astra', ['evidence', no, '2', '40 ms'])
    await says('Astra', ['result', no, 'Schneller'])
    expect((await read(orderId)).order).toMatchObject({ state: 'in_review', run: 2 })
    expect(await accept(no)).toContain('wartet auf die Freigabe von Test Owner')

    const waiting = await read(orderId)
    expect(waiting.order).toMatchObject({ state: 'accepted', run: 2, ownerRelease: 'pending', acceptedBy: { name: 'Claude' }, releasedBy: null })
    expect((await overview()).needsYou).toContainEqual(expect.objectContaining({ reason: 'approve', kind: 'project', id: x.project.id, count: 1 }))
    await release([orderId])
    const done = await read(orderId)
    expect(done.order).toMatchObject({ state: 'finished', ownerRelease: 'released', acceptedBy: { name: 'Claude' }, releasedBy: { kind: 'person', name: 'Test Owner' } })
    expect((await overview()).needsYou.filter((item) => item.reason === 'approve')).toEqual([])
    expect(done.runs).toMatchObject([
      { number: 2, builtBy: { name: 'Astra' }, handedOverAt: expect.any(String), release: { result: 'released', by: { name: 'Test Owner' } },
        verdict: { result: 'accepted', by: { name: 'Claude' }, checks: [{ text: 'Findet', met: true }, { text: 'Schnell', met: true, note: 'gemessen' }] } },
      { number: 1, builtBy: { name: 'Astra' }, handedOverAt: expect.any(String), release: null,
        verdict: { result: 'returned', by: { name: 'Claude' }, reason: 'Zu langsam', checks: [{ met: true }, { met: false, unmetState: 'failed', note: 'dauert 3 s' }] } },
    ])
  })

  it('lets only the owner release: no employee, not SARA in his name, no other member, nobody from another tenant', async () => {
    const one = await accepted('Freigabe 1')
    const two = await accepted('Freigabe 2')
    const three = await accepted('Freigabe 3')
    const before = async () => (await admin.query('SELECT to_jsonb(t) - \'updated_at\' AS row FROM task t WHERE id = ANY ($1) ORDER BY id', [[one.id, two.id, three.id]])).rows
    const untouched = await before()
    for (const way of [asSara, inHisName] as const) {
      expect(await refusal(way((actor) => workOrderService.release(alpha.tenantId, [one.id], actor)))).toBe('WORK_OWNER_ONLY')
      const changes: Array<(actor: RequestActorContext) => Promise<unknown>> = [
        (actor: RequestActorContext) => workOrderService.result(alpha.tenantId, one.id, { outcome: 'accepted' }, actor),
        (actor: RequestActorContext) => workOrderService.sendBack(alpha.tenantId, one.id, 'zurück', actor),
        (actor: RequestActorContext) => workOrderService.reopen(alpha.tenantId, one.id, actor),
        (actor: RequestActorContext) => taskService.update(one.id, { status: 'todo' }, actor, alpha.tenantId),
        (actor: RequestActorContext) => taskService.update(one.id, { status: 'done', order: { result: { outcome: 'accepted', reason: null, gapNote: null } } }, actor, alpha.tenantId),
      ]
      for (const change of changes) expect(await refusal(way(change))).toMatch(/^WORK_(WAITS_FOR_OWNER|OWNER_ONLY|ORDER_HAS_RESULT)$/u)
      expect(await refusal(way((actor) => workOrderService.setAutomaticAcceptance(alpha.tenantId, x.project.id, true, actor)))).toBe('WORK_OWNER_ONLY')
    }
    expect(await says('Claude', ['verdict', one.number, 'zurueck', 'doch nicht'], 1)).toContain('schon abgeschlossen')
    expect((await release([one.id], alpha.member, 403)).error.code).toBe('WORK_OWNER_ONLY')
    expect(await http.refused(alpha.member, 'POST', `${work}/orders/${one.id}/reopen`, {}, 403)).toBe('WORK_WAITS_FOR_OWNER')
    expect(await http.refused(alpha.member, 'POST', `${work}/orders/${one.id}/send-back`, { reason: 'x' }, 403)).toBe('WORK_WAITS_FOR_OWNER')
    await release([one.id], beta, 404)
    const foreignProject = (await http.call<{ items: WorkProject[] }>(beta, 'GET', `${work}/order-projects`)).items[0]!.id
    expect((await release([one.id], beta, 404, foreignProject)).error.code).toBe('WORK_ORDER_NOT_FOUND')
    expect(await before()).toEqual(untouched)

    // Several are one decision: with one that cannot be released none is.
    const open = await newOrder('Noch offen')
    expect((await release([one.id, two.id, open.id], alpha, 409)).error.code).toBe('WORK_ORDER_NOT_ACCEPTED')
    expect(await before()).toEqual(untouched)
    for (let time = 0; time < 2; time += 1) await release([one.id, two.id])
    expect((await read(one.id)).order.state).toBe('finished')
    expect((await read(two.id)).runs[0]!.release).toMatchObject({ result: 'released' })
    expect(Number((await admin.query('SELECT count(*) AS n FROM delivery_acceptance_decision WHERE task_id = $1', [one.id])).rows[0].n)).toBe(2)

    // Back with a comment, and the next run ends with the owner himself.
    expect((await post(three.id, 'send-back', { reason: 'Der Knopf ist zu klein' })).order).toMatchObject({ state: 'in_progress', run: 2, ownerRelease: null, acceptedBy: null, closedAt: null })
    expect(await says('Astra', ['read', three.number])).toMatch(/Zurückgegeben \(Test Owner[^\n]*\nDer Knopf ist zu klein/u)
    const settled = await post(three.id, 'result', { outcome: 'accepted' })
    expect(settled.order).toMatchObject({ state: 'finished', acceptedBy: null, releasedBy: { name: 'Test Owner' } })
    expect(settled.runs.map((run) => [run.number, run.verdict?.result, run.release?.result])).toEqual([[2, 'released', undefined], [1, 'accepted', 'returned']])
    // Reopening begins a run too, and keeps who said what.
    const again = await post(three.id, 'reopen')
    expect(again.order).toMatchObject({ state: 'open', run: 3, ownerRelease: null })
    expect(again.runs.map((run) => [run.number, run.verdict?.result, run.release?.result])).toEqual([[3, undefined, undefined], [2, 'released', 'reopened'], [1, 'accepted', 'returned']])
  })

  it('needs the note on what is missing when the owner finishes an unproven order himself', async () => {
    const order = await newOrder('Reicht so')
    expect(await http.refused(alpha, 'POST', `${work}/orders/${order.id}/result`, { outcome: 'accepted' }, 409)).toBe('WORK_ORDER_GAP_NOTE_REQUIRED')
    expect((await post(order.id, 'result', { outcome: 'accepted', gapNote: 'Tempo ist egal' })).order).toMatchObject({ state: 'finished', ownerRelease: 'released' })
    // An order he accepts himself goes from ready to done through him, without a stop in between.
    const own = await newOrder('Er selbst', { acceptorAgentId: null, acceptanceBy: 'owner' })
    await build(own.number)
    expect((await overview()).needsYou.filter((item) => item.id === own.id).map((item) => item.reason)).toEqual(['accept'])
    expect((await post(own.id, 'result', { outcome: 'accepted', gapNote: 'gesehen' })).order).toMatchObject({ state: 'finished', acceptedBy: null })
  })

  it('ends faulty with a follow-up from the acceptance, and keeps the verdict', async () => {
    const order = await newOrder('Falscher Weg')
    await build(order.number)
    await says('Claude', ['start', order.number])
    await says('Claude', ['verdict', order.number, 'fehlerhaft', 'Zeigt fremde Daten'])
    const ended = await read(order.id)
    expect(ended.order).toMatchObject({ state: 'faulty', ownerRelease: null, acceptedBy: null })
    expect(ended.runs[0]).toMatchObject({ number: 1, verdict: { result: 'faulty', reason: 'Zeigt fremde Daten', by: { name: 'Claude' } } })
  })

  it('takes "release needed" from the order, else from the nearest Thema above, else yes; only the owner changes it', async () => {
    const area = (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Bereich' }, 201)).topic
    const topic = (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Darin', parentId: area.id }, 201)).topic
    await http.call(alpha, 'POST', `${work}/topics/${topic.id}/release`, { released: true })
    expect(topic.releaseRule).toEqual({ own: null, required: true, topic: null })
    const early = await accepted('Vor der Einstellung', { topicId: topic.id })

    const version = (await http.call<WorkTopicDetail>(alpha, 'GET', `${work}/topics/${area.id}`)).topic.rowVersion
    expect(await http.refused(alpha.member, 'PATCH', `${work}/topics/${area.id}`, { rowVersion: version, ownerRelease: false }, 403)).toBe('WORK_COMMENTS_ONLY')
    for (const way of [asSara, inHisName] as const) {
      expect(await refusal(way((actor) => workTopicService.update(alpha.tenantId, area.id, { ownerRelease: false }, actor)))).toBe('WORK_OWNER_ONLY')
    }
    expect((await topicPatch(area.id, { ownerRelease: false })).topic.releaseRule).toEqual({ own: false, required: false, topic: null })
    expect((await http.call<WorkTopicDetail>(alpha, 'GET', `${work}/topics/${topic.id}`)).topic.releaseRule)
      .toEqual({ own: null, required: false, topic: { id: area.id, name: 'Bereich' } })

    const inherited = await accepted('Geerbt nein', { topicId: topic.id })
    expect((await read(inherited.id)).order).toMatchObject({ state: 'finished', ownerRelease: 'not_needed', acceptedBy: { name: 'Claude' }, releasedBy: null })
    // The setting counts at the acceptance; what waited before goes on waiting.
    expect((await read(early.id)).order.state).toBe('accepted')
    const own = await accepted('Am Auftrag ja', { topicId: topic.id, ownerRelease: true })
    expect((await read(own.id)).order).toMatchObject({ state: 'accepted', releaseRule: { own: true, required: true, topic: null } })
    await topicPatch(topic.id, { ownerRelease: true })
    expect((await read((await accepted('Näheres Thema ja', { topicId: topic.id })).id)).order.state).toBe('accepted')
    const waived = await newOrder('Am Auftrag nein', { topicId: topic.id })
    expect(await http.refused(alpha.member, 'PATCH', `${work}/orders/${waived.id}`, { ownerRelease: false }, 403)).toBe('WORK_COMMENTS_ONLY')
    expect(await refusal(asSara((actor) => workOrderService.update(alpha.tenantId, waived.id, { ownerRelease: false }, actor)))).toBe('WORK_OWNER_ONLY')
    await patch(waived.id, { ownerRelease: false })
    await build(waived.number); await accept(waived.number)
    expect((await read(waived.id)).order.state).toBe('finished')

    // Nor through another place: neither the order nor its Thema moves out of his release by others.
    const moved = await newOrder('Umgezogen')
    expect(await http.refused(alpha.member, 'PATCH', `${work}/orders/${moved.id}`, { topicId: area.id }, 403)).toBe('WORK_COMMENTS_ONLY')
    const lone = (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Allein' }, 201)).topic
    expect(await http.refused(alpha.member, 'PATCH', `${work}/topics/${lone.id}`, { rowVersion: lone.rowVersion, parentId: area.id }, 403)).toBe('WORK_COMMENTS_ONLY')
    expect(await http.refused(alpha.member, 'POST', `${work}/topics/${lone.id}/places`, { parentId: area.id }, 403)).toBe('WORK_COMMENTS_ONLY')
    await patch(moved.id, { topicId: area.id })
    // Not even where nothing of the owner's is given up: a Thema is read by whoever builds below it.
    expect(await http.refused(alpha.member, 'PATCH', `${work}/topics/${lone.id}`, { rowVersion: lone.rowVersion, name: 'Allein, neu', parentId: x.topics.ui.id }, 403)).toBe('WORK_COMMENTS_ONLY')
  })

  it('takes the acceptor from the nearest Thema above that names one, and lets the owner keep a Thema to himself', async () => {
    const topic = async (name: string, parentId?: string) => (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name, parentId }, 201)).topic
    const area = await topic('Fläche')
    const middle = await topic('Mitte', area.id)
    const below = await topic('Unten', middle.id)
    const get = async (topicId: string) => (await http.call<WorkTopicDetail>(alpha, 'GET', `${work}/topics/${topicId}`)).topic
    await http.call(alpha, 'POST', `${work}/topics/${below.id}/release`, { released: true })
    expect(below).toMatchObject({ acceptor: null, acceptorRule: { own: 'inherit', topic: null } })
    const order = await newOrder('Erbt den Abnehmer', { topicId: below.id, acceptorAgentId: undefined })
    expect((await read(order.id)).order).toMatchObject({ acceptanceBy: 'inherit', acceptor: { kind: 'person', name: 'Test Owner' } })

    await topicPatch(area.id, { acceptorAgentId: id.Claude })
    expect(await get(below.id)).toMatchObject({ acceptor: { name: 'Claude' }, acceptorRule: { own: 'inherit', topic: { id: area.id, name: 'Fläche' } } })
    expect((await read(order.id)).order.acceptor).toMatchObject({ kind: 'employee', name: 'Claude' })
    await build(order.number)
    const turns = () => asSara(() => acceptanceTurns(getDatabase(), { tenantId: alpha.tenantId, employeeId: id.Claude }))
    expect((await turns()).map((turn) => turn.orderId)).toContain(order.id)
    // "I accept here myself" between the two takes it back at once; so does nobody else.
    for (const change of [{ ownerAccepts: true }, { acceptorAgentId: id.Astra }]) {
      expect(await http.refused(alpha.member, 'PATCH', `${work}/topics/${middle.id}`, { rowVersion: (await get(middle.id)).rowVersion, ...change }, 403)).toBe('WORK_COMMENTS_ONLY')
      expect(await refusal(inHisName((actor) => workTopicService.update(alpha.tenantId, middle.id, change, actor)))).toBe('WORK_OWNER_ONLY')
    }
    await topicPatch(middle.id, { ownerAccepts: true })
    expect(await get(below.id)).toMatchObject({ acceptor: null, acceptorRule: { own: 'inherit', topic: { name: 'Mitte' } } })
    expect((await turns()).map((turn) => turn.orderId)).not.toContain(order.id)
    expect((await overview()).needsYou.filter((item) => item.id === order.id).map((item) => item.reason)).toEqual(['accept'])
    expect(await says('Claude', ['verdict', order.number, 'abgenommen'], 1)).toContain('nicht dein Auftrag')
    // Naming an employee at the same Thema replaces it, and nothing set inherits again.
    expect((await topicPatch(middle.id, { acceptorAgentId: id.Astra })).topic).toMatchObject({ acceptor: { name: 'Astra' }, acceptorRule: { own: 'employee', topic: null } })
    expect((await topicPatch(middle.id, { acceptorAgentId: null })).topic).toMatchObject({ acceptor: { name: 'Claude' }, acceptorRule: { own: 'inherit' } })
    await accept(order.number)
    expect((await read(order.id)).order).toMatchObject({ state: 'accepted', acceptedBy: { name: 'Claude' } })

    // No detour for others: neither a Thema nor an order leaves the owner's acceptance through a place.
    const lone = await topic('Für sich')
    expect(await http.refused(alpha.member, 'PATCH', `${work}/topics/${lone.id}`, { rowVersion: lone.rowVersion, parentId: area.id }, 403)).toBe('WORK_COMMENTS_ONLY')
    const kept = await newOrder('Bleibt bei ihm', { topicId: lone.id, acceptorAgentId: undefined })
    expect(await http.refused(alpha.member, 'PATCH', `${work}/orders/${kept.id}`, { topicId: below.id }, 403)).toBe('WORK_COMMENTS_ONLY')
  })

  it('lets a successor start after the acceptance, or only after the release where the link says so', async () => {
    const first = await newOrder('Zuerst')
    const early = await newOrder('Danach')
    const late = await newOrder('Danach, erst nach Freigabe')
    await post(early.id, 'links', { kind: 'after', otherOrderId: first.id })
    await http.call(alpha, 'POST', `${work}/orders/${late.id}/links`, { kind: 'after', otherOrderId: first.id, afterRelease: true })
    expect((await read(early.id)).order.blockedBy).toEqual([{ id: first.id, number: first.number, title: 'Zuerst', afterRelease: false }])
    expect((await read(first.id)).links.map((link) => [link.direction, link.afterRelease, link.order.number]).sort())
      .toEqual([['in', false, early.number], ['in', true, late.number]].sort())
    await build(first.number); await accept(first.number)
    expect((await read(early.id)).order.blockedBy).toEqual([])
    expect((await read(late.id)).order.blockedBy).toEqual([{ id: first.id, number: first.number, title: 'Zuerst', afterRelease: true }])
    expect(await says('Astra', ['start', late.number], 1)).toContain(`erst nach ${first.number} (abgenommen, die Freigabe des Eigentümers fehlt)`)
    await says('Astra', ['start', early.number])
    // The switch can be taken off and put on again; the link stays one.
    await http.call(alpha, 'POST', `${work}/orders/${late.id}/links`, { kind: 'after', otherOrderId: first.id, afterRelease: false })
    expect((await read(late.id)).order.blockedBy).toEqual([])
    await http.call(alpha, 'POST', `${work}/orders/${late.id}/links`, { kind: 'after', otherOrderId: first.id, afterRelease: true })
    await release([first.id])
    expect((await read(late.id)).order.blockedBy).toEqual([])
    await says('Astra', ['start', late.number])
  })

  it('offers an acceptance to the named employee, also for what he built, and starts nobody', async () => {
    const started = async () => (await admin.query(`SELECT (SELECT count(*) FROM agent_harness_command WHERE tenant_id = $1) AS commands,
      (SELECT count(*) FROM agent_session_run WHERE tenant_id = $1 AND run_purpose = 'acceptance') AS runs`, [alpha.tenantId])).rows[0]
    const order = await newOrder('Zur Abnahme bereit')
    await build(order.number)
    const selfMade = await newOrder('Früher selbst daran gearbeitet')
    await build(selfMade.number)
    await patch(selfMade.id, { assignee: { kind: 'employee', id: id.Claude }, acceptorAgentId: id.Astra })
    const before = await started()
    const turns = () => asSara(() => acceptanceTurns(getDatabase(), { tenantId: alpha.tenantId }))
    const turn = (orderId: string, employeeId: string) => ({ orderId, employeeId, state: 'ready', session: { mode: 'new', not: [] }, automatic: false })
    const offered = (await turns()).filter((entry) => [order.id, selfMade.id].includes(entry.orderId))
    expect(offered).toHaveLength(2)
    expect(offered).toEqual(expect.arrayContaining([turn(order.id, id.Claude), turn(selfMade.id, id.Astra)]))
    // Named for what he worked on earlier, he accepts it; it does not wait for the owner. Somebody not named does not.
    expect((await overview()).needsYou.filter((item) => item.id === selfMade.id)).toEqual([])
    expect(await says('Claude', ['verdict', selfMade.number, 'abgenommen'], 1)).toContain('nimmst nicht du ab, sondern Astra')

    const { items: [project] } = await http.call<{ items: WorkProject[] }>(alpha, 'GET', `${work}/order-projects`)
    expect(project!.automaticAcceptance).toBe(false)
    expect(await says('Claude', ['list'])).toContain('automatische Abnahme ist ausgeschaltet')
    expect(await http.refused(alpha.member, 'PATCH', `${work}/order-projects/${x.project.id}`, { automaticAcceptance: true }, 403)).toBe('WORK_OWNER_ONLY')
    expect(await http.refused(beta, 'PATCH', `${work}/order-projects/${x.project.id}`, { automaticAcceptance: true }, 404)).toBe('WORK_PROJECT_NOT_FOUND')
    expect(await http.call(alpha, 'PATCH', `${work}/order-projects/${x.project.id}`, { automaticAcceptance: true })).toMatchObject({ automaticAcceptance: true })
    expect(await says('Claude', ['list'])).toContain('automatische Abnahme ist eingeschaltet')
    expect((await turns()).find((turn) => turn.orderId === order.id)!.automatic).toBe(true)
    await http.call(alpha, 'PATCH', `${work}/order-projects/${x.project.id}`, { automaticAcceptance: false })
    expect(await started()).toEqual(before)
  })

  it('lets the employee named for his own order accept it, only with evidence', async () => {
    const order = await newOrder('Eigene Abnahme')
    await patch(order.id, { assignee: { kind: 'employee', id: id.Astra }, acceptorAgentId: id.Astra, acceptanceBy: 'employee' })
    await says('Astra', ['start', order.number])
    await says('Astra', ['result', order.number, 'Fertig'])
    await says('Astra', ['result', order.number, 'Fertig'])
    expect(await says('Claude', ['verdict', order.number, 'abgenommen'], 1)).toContain('nicht dein Auftrag')
    await says('Astra', ['start', order.number])
    const { checks } = await read(order.id)
    for (const [index] of checks.entries()) await says('Astra', ['verdict', order.number, String(index + 1), 'erfuellt', 'gesehen'])
    expect(await says('Astra', ['verdict', order.number, 'abgenommen'], 1)).toContain('Nachweis')
    expect((await read(order.id)).order.state).toBe('in_acceptance')
    await says('Astra', ['verdict', order.number, 'zurueck', 'Nachweis fehlt'])
    await says('Astra', ['start', order.number])
    for (const [index] of checks.entries()) await says('Astra', ['evidence', order.number, String(index + 1), 'Beleg'])
    await says('Astra', ['result', order.number, 'Fertig mit Nachweis'])
    await says('Astra', ['start', order.number])
    for (const [index] of checks.entries()) await says('Astra', ['verdict', order.number, String(index + 1), 'erfuellt', 'gesehen'])
    for (let time = 0; time < 2; time += 1) expect(await says('Astra', ['verdict', order.number, 'abgenommen'])).toContain('ist abgenommen')
    expect((await read(order.id)).order).toMatchObject({ acceptedBy: { name: 'Astra' } })
  })

  it('gives the acceptor the decisions that belong to the order', async () => {
    await workTopicStand('## Lage\nläuft geheim\n## Entscheidungen\n- Suche nur auf Deutsch\n### Warum\nReicht\n## Offen\nnichts')
    const order = await newOrder('Mit Entscheidungen')
    const other = (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Regelwerk Suche' }, 201)).topic
    await insert('object_relationships', { tenant_id: alpha.tenantId, workspace_id: alpha.tenantId, source_object_type: 'task', source_object_id: order.id, relationship_type: 'relates_to', target_object_type: 'work_topic', target_object_id: other.id, source: 'user',
      created_by_actor_type: 'user', created_by_user_id: alpha.userId })
    await build(order.number)
    const basis = await http.call<WorkOrderBasis>(alpha, 'GET', `${work}/orders/${order.id}/basis`)
    expect(basis).toEqual({
      rules: { items: [], missing: 0 }, decisions: [], stand: { version: expect.any(Number), body: '## Entscheidungen\n- Suche nur auf Deutsch\n### Warum\nReicht' },
      links: [{ about: 'Auftrag', type: 'relates_to', object: { type: 'work_topic', id: other.id, title: 'Regelwerk Suche' } }],
    })
    await http.refused(beta, 'GET', `${work}/orders/${order.id}/basis`, undefined, 404)
    const blind = await says('Claude', ['read', order.number])
    expect(blind).toContain('Suche nur auf Deutsch')
    expect(blind).toContain('Regelwerk Suche')
    expect(blind).not.toMatch(/geheim/iu)
    expect(rulesOfStand('Nur Text ohne Überschrift')).toBe('')
  })

  it('counts every order once: tree, lists and filters agree and add up', async () => {
    const { topics, withoutTopic } = await overview()
    const groups: Record<keyof WorkCounts, string> = { inbox: 'inbox', open: 'open', inProgress: 'in_progress', waiting: 'waiting',
      inReview: 'in_review,in_acceptance', accepted: 'accepted', closed: 'closed' }
    const list = (query: string) => http.call<WorkOrderPage>(alpha, 'GET', `${work}/projects/${x.project.id}/orders${query}`)
    const roots = topics.filter((node) => node.isMainPlace && node.parentId === null)
    let sum = 0
    for (const [key, states] of Object.entries(groups)) {
      const counted = roots.reduce((total, node) => total + node.totals[key as keyof WorkCounts], withoutTopic[key as keyof WorkCounts])
      const page = await list(`?state=${states}`)
      expect([key, page.total, page.items.length]).toEqual([key, counted, counted])
      sum += counted
    }
    expect((await list('')).total).toBe(sum)
  })

  it('reads and reopens what an older release accepted, and leaves ordinary tasks alone', async () => {
    const order = await newOrder('Alte Version')
    await admin.query(`UPDATE task SET status = 'done', outcome = 'accepted', closed_at = now() WHERE id = $1`, [order.id])
    expect((await read(order.id)).order).toMatchObject({ state: 'finished', ownerRelease: 'released' })
    // An older release reopens without knowing the new column; the database clears it.
    const pending = await accepted('Von alt geöffnet')
    await admin.query(`UPDATE task SET status = 'todo', status_id = NULL, outcome = NULL, closed_at = NULL WHERE id = $1`, [pending.id])
    expect((await admin.query('SELECT owner_release FROM task WHERE id = $1', [pending.id])).rows).toEqual([{ owner_release: null }])
    const plain = x.ordinary.id
    for (const status of ['done', 'todo', 'cancelled', 'todo'] as const) await http.call(alpha, 'PATCH', `/api/tasks/${plain}`, { status })
    expect((await admin.query('SELECT owner_release, outcome FROM task WHERE id = $1', [plain])).rows).toEqual([{ owner_release: null, outcome: null }])
    expect(Number((await admin.query('SELECT count(*) AS n FROM delivery_acceptance_decision WHERE task_id = $1', [plain])).rows[0].n)).toBe(0)
  })
})

async function workTopicStand(body: string): Promise<void> {
  const { stand } = await http.call<WorkTopicDetail>(alpha, 'GET', `${work}/topics/${x.topics.chat.id}`)
  await http.call(alpha, 'POST', `${work}/topics/${x.topics.chat.id}/stand`, { body, baseVersion: stand?.version ?? 0 }, 201)
}
