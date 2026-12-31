import { randomUUID } from 'node:crypto'
import type { WorkOrderDetail, WorkOrderPage, WorkOverview, WorkTopicDetail, WorkTopicNode } from '@sara/contracts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { admin, newApp, newTenant, writeExample, type Tenant } from './work-fixture'

let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
let beta: Tenant
let x: Awaited<ReturnType<typeof writeExample>>

beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST Work reads')
  beta = await newTenant('TEST Work foreign')
  x = await writeExample(alpha)
})
afterAll(async () => {
  await http.app.close()
  await closeDatabase()
  await admin.end()
})

const none = { inbox: 0, open: 0, inProgress: 0, waiting: 0, inReview: 0, accepted: 0, closed: 0 }

describe('read routes of /api/work', () => {
  it('lists the project with its board and owner', async () => {
    const { items } = await http.call(alpha, 'GET', '/api/work/order-projects')
    expect(items).toEqual([{
      id: x.project.id, name: 'SARA entwickeln', prefix: 'SARA', boardId: x.board.id,
      owner: { kind: 'person', id: alpha.userId, name: 'Test Owner' }, automaticAcceptance: false, mine: true,
    }])
    expect((await http.call(alpha.member, 'GET', '/api/work/order-projects')).items).toMatchObject([{ mine: false }])
    expect((await http.call(beta, 'GET', '/api/work/order-projects')).items).toEqual([])
  })

  it('shows the tree with own and total counts and a pointer at the second place', async () => {
    const { items } = await http.call<{ items: WorkTopicNode[] }>(alpha, 'GET', `/api/work/projects/${x.project.id}/topics`)
    expect(items.map((node) => [node.name, node.level, node.isMainPlace])).toEqual([
      ['UI', 1, true], ['Mobile Navigation', 2, true], ['iPhone', 1, true], ['Mobile Navigation', 2, false], ['Chat', 1, true],
    ])
    const counts = { ...none, open: 3, inReview: 1, closed: 1 }
    expect(items[0]).toMatchObject({ counts: none, totals: counts })
    expect(items[1]).toMatchObject({
      parentId: x.topics.ui.id, counts, totals: counts, released: false, archived: false,
      responsible: { kind: 'employee', id: alpha.agents.astra, name: 'Astra', harness: 'codex' },
    })
    expect(items[4]!.counts).toEqual({ ...none, inbox: 1 })
  })

  it('gives the texts of the cards with the page, the same values the single order reads', async () => {
    const list = `/api/work/projects/${x.project.id}/orders`
    expect((await http.call<WorkOrderPage>(alpha, 'GET', list)).items.every((item) => item.brief === undefined)).toBe(true)
    await admin.query(`UPDATE task SET why = 'Weil', description = 'Was', how = 'So' WHERE id = $1`, [x.orders.proposal.id])
    await admin.query(`INSERT INTO task_comment (tenant_id, task_id, body, author_user_profile_id) VALUES ($1, $2, 'Antwort: Grün', $3)`,
      [alpha.tenantId, x.orders.proposal.id, alpha.userId])
    const { items } = await http.call<WorkOrderPage>(alpha, 'GET', `${list}?texts=1`)
    expect(items.length).toBeGreaterThan(5)
    for (const item of items) {
      const { order, checks } = await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${item.id}`)
      expect(item.brief).toEqual({ why: order.why, what: order.what, how: order.how, answer: order.answer,
        origin: { note: order.origin.note, cards: order.origin.cards }, checks: checks.map(({ id, text }) => ({ id, text })) })
    }
    expect(items.find((item) => item.id === x.orders.proposal.id)!.brief).toMatchObject({ why: 'Weil', what: 'Was', how: 'So', origin: { note: 'Unklar, ob das noch gilt.' }, answer: { text: 'Grün' } })
    // The same rights as the single read: nobody of another workspace gets a text.
    await http.call(beta, 'GET', `${list}?texts=1`, undefined, 404)
    await http.call(beta, 'GET', `/api/work/orders/${x.orders.proposal.id}`, undefined, 404)
  })

  it('every number of the tree leads to exactly those orders', async () => {
    const { items } = await http.call<{ items: WorkTopicNode[] }>(alpha, 'GET', `/api/work/projects/${x.project.id}/topics`)
    const states = { inbox: 'inbox', open: 'open', inProgress: 'in_progress', waiting: 'waiting', inReview: 'in_review,in_acceptance', accepted: 'accepted', closed: 'closed' } as const
    for (const node of items.filter((candidate) => candidate.isMainPlace)) {
      for (const [key, state] of Object.entries(states)) {
        for (const below of ['0', '1'] as const) {
          const page = await http.call<WorkOrderPage>(alpha, 'GET',
            `/api/work/projects/${x.project.id}/orders?topic=${node.id}&below=${below}&state=${state}`)
          const expected = (below === '1' ? node.totals : node.counts)[key as keyof typeof states]
          expect([page.total, page.items.length], `${node.name} ${key} ${below}`).toEqual([expected, expected])
        }
      }
    }
  })

  it('filters orders and pages through them', async () => {
    const orders = (query: string) => http.call<WorkOrderPage>(alpha, 'GET', `/api/work/projects/${x.project.id}/orders${query}`)
    const all = await orders('')
    expect(all.total).toBe(7)
    expect(all.items.map((row) => row.title)).not.toContain('Ordinary task')
    expect(all.items[0]).toMatchObject({ number: 'SARA-4', incident: true, assignee: { name: 'Astra' } })
    expect((await orders('?topic=none')).items.map((row) => row.id)).toEqual([x.orders.loose.id])
    expect((await orders(`?milestone=${x.milestone.id}`)).total).toBe(4)
    expect((await orders(`?tag=${x.tag.id}`)).items.map((row) => row.id)).toEqual([x.orders.one.id])
    expect((await orders('?q=sara-3')).items.map((row) => row.id)).toEqual([x.orders.three.id])
    expect((await orders('?q=100%25')).total).toBe(0)
    expect((await orders('?state=inbox,in_review')).total).toBe(2)
    expect((await orders(`?milestone=${x.milestone.id}&state=open`)).items.find((row) => row.id === x.orders.three.id)!.blockedBy)
      .toEqual([{ id: x.orders.two.id, number: 'SARA-2', title: 'Zurück bleibt im Bereich', afterRelease: false }])
    expect(await http.refused(alpha, 'GET', `/api/work/projects/${x.project.id}/orders?state=nonsense`, undefined, 400))
      .toBe('WORK_INVALID_REQUEST')
    expect(await http.refused(alpha, 'GET', `/api/work/projects/${x.project.id}/orders?cursor=abc`, undefined, 400))
      .toBe('WORK_INVALID_REQUEST')

    await admin.query(
      `INSERT INTO task (tenant_id, hat_id, initiative_id, board_id, title, status, order_rank)
       SELECT $1, $2, $3, $4, 'Masse ' || n, 'todo', nullif(n % 7, 0) FROM generate_series(1, 230) n`,
      [alpha.tenantId, alpha.hatId, x.project.id, x.board.id]
    )
    const first = await orders('')
    const second = await orders(`?cursor=${first.nextCursor}`)
    expect([first.items.length, first.total, second.total, second.nextCursor]).toEqual([200, 237, 237, null])
    expect(new Set([...first.items, ...second.items].map((row) => row.id)).size).toBe(237)
    await admin.query(`DELETE FROM task WHERE tenant_id = $1 AND title LIKE 'Masse %'`, [alpha.tenantId])
  })

  it('overview says what the owner has to do, and keeps the Eingang to one line', async () => {
    const overview = await http.call<WorkOverview>(alpha, 'GET', `/api/work/projects/${x.project.id}/overview`)
    expect(overview.needsYou.map((item) => [item.reason, item.kind, item.title, item.count])).toEqual(expect.arrayContaining([
      ['accept', 'order', 'Zurück bleibt im Bereich', undefined],
      ['release', 'milestone', 'Jede Hauptseite mit einem Tippen erreichbar', 3],
      ['inbox', 'project', 'SARA entwickeln', 1],
    ]))
    expect(overview.needsYou).toHaveLength(3)
    expect(overview).toMatchObject({ running: [], runningKnown: false, withoutTopic: { ...none, open: 1 } })
    expect(overview.topics).toHaveLength(5)
    // Another member of the tenant sees the board, but nothing waits for him.
    const member = await http.call<WorkOverview>(alpha.member, 'GET', `/api/work/projects/${x.project.id}/overview`)
    expect(member.needsYou).toEqual([])
    expect(member.topics).toHaveLength(5)
  })

  it('shows external sessions with their age', async () => {
    await admin.query(
      `INSERT INTO agent_harness_session (tenant_id, agent_id, harness, external_session_id, current_task_id, state, activity_text, activity_at)
       VALUES ($1, $2, 'codex', 's1', $3, 'running', 'baut', now())`,
      [alpha.tenantId, alpha.agents.astra, x.orders.incident.id]
    )
    const overview = await http.call<WorkOverview>(alpha, 'GET', `/api/work/projects/${x.project.id}/overview`)
    expect(overview.runningKnown).toBe(true)
    expect(overview.running).toEqual([expect.objectContaining({
      employee: expect.objectContaining({ name: 'Astra' }), activity: 'baut', state: 'running',
      order: { id: x.orders.incident.id, number: 'SARA-4', title: 'Menü öffnet nicht' },
      topic: { id: x.topics.nav.id, name: 'Mobile Navigation' },
    })])
  })

  it('opens a Thema with everything on it', async () => {
    const detail = await http.call<WorkTopicDetail>(alpha, 'GET', `/api/work/topics/${x.topics.nav.id}`)
    expect(detail.topic).toMatchObject({ goal: 'Mit einem Tippen überall hin', rowVersion: 1, tags: [], acceptor: null, isMainPlace: true })
    expect(detail.places).toEqual([
      { parent: { id: x.topics.ui.id, name: 'UI' }, isMain: true, path: ['UI'] },
      { parent: { id: x.topics.iphone.id, name: 'iPhone' }, isMain: false, path: ['iPhone'] },
    ])
    expect(detail.stand).toMatchObject({ version: 2, body: 'Auf 3 von 5 Seiten.', by: { name: 'Astra' } })
    expect(detail.milestones).toEqual([expect.objectContaining({
      target: '5 von 5', current: '3 von 5', released: false, counts: { ...none, open: 2, inReview: 1, closed: 1 },
      currentBy: expect.objectContaining({ name: 'Astra' }), dueDate: null,
    })])
    expect(detail.orders).toHaveLength(5)
    expect(detail.knowledge).toEqual({ count: 0 })
    const parent = await http.call<WorkTopicDetail>(alpha, 'GET', `/api/work/topics/${x.topics.ui.id}`)
    expect(parent.children.map((node) => node.name)).toEqual(['Mobile Navigation'])
    expect((await http.call(alpha, 'GET', `/api/work/topics/${x.topics.nav.id}/stand`)).items.map((row: any) => row.version)).toEqual([2, 1])
  })

  it('opens an order with checks, origin and links', async () => {
    const one = await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${x.orders.one.id}`)
    expect(one.order).toMatchObject({
      number: 'SARA-1', state: 'open', why: 'Fabian sucht', checks: { met: 1, total: 2 }, fieldsLocked: false,
      acceptor: { kind: 'person', name: 'Test Owner' }, tags: [{ name: 'iPhone' }],
    })
    expect(one.checks[0]).toMatchObject({ met: true, unmetState: null, evidence: { text: 'Bild', by: null } })
    const proposal = await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${x.orders.proposal.id}`)
    expect(proposal.order).toMatchObject({
      state: 'inbox', origin: { cards: [], note: 'Unklar, ob das noch gilt.' }, createdBy: { name: 'Claude', harness: 'claude' },
    })
    const three = await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${x.orders.three.id}`)
    expect(three.links).toEqual([expect.objectContaining({ kind: 'after', direction: 'out', order: expect.objectContaining({ number: 'SARA-2', state: 'in_review' }) })])
  })

  it('refuses everybody who is not signed in and hides everything from another tenant', async () => {
    const own = [
      `/api/work/projects/${x.project.id}/overview`, `/api/work/projects/${x.project.id}/topics`,
      `/api/work/projects/${x.project.id}/orders`, `/api/work/projects/${x.project.id}/milestones`,
      `/api/work/topics/${x.topics.nav.id}`, `/api/work/topics/${x.topics.nav.id}/stand`,
      `/api/work/milestones/${x.milestone.id}`, `/api/work/orders/${x.orders.one.id}`,
    ]
    for (const url of own) {
      await http.call(alpha, 'GET', url)
      await http.refused(null, 'GET', url, undefined, 401)
      expect(await http.refused(beta, 'GET', url, undefined, 404)).toMatch(/_NOT_FOUND$/u)
    }
    await http.refused(null, 'GET', '/api/work/order-projects', undefined, 401)
    // An ordinary task is not an order.
    expect(await http.refused(alpha, 'GET', `/api/work/orders/${x.ordinary.id}`, undefined, 404)).toBe('WORK_ORDER_NOT_FOUND')
    expect(await http.refused(alpha, 'GET', `/api/work/orders/${randomUUID()}`, undefined, 404)).toBe('WORK_ORDER_NOT_FOUND')
  })
})
