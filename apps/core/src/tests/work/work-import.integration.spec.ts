import type { BoardTaskStatusCatalog, WorkOrderDetail, WorkOrderPage, WorkOverview, WorkProject, WorkTopicDetail, WorkTopicNode } from '@sara/contracts'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { listTriggerCandidateTasksPage } from '../../db/repositories/agentSession'
import { getAgentLoopStrategy } from '../../ai-employees/registry'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { CanonicalTaskReadGateway } from '../../services/read-adapters/CanonicalTaskReadGateway'
import { StartService } from '../../services/StartService'
import { checkWorkImport, WorkImportFileSchema } from '../../services/work/workImportFile'
import { importWork, workImportId } from '../../services/work/WorkImportService'
import { workOrderService } from '../../services/work/WorkOrderService'
import { setUpWorkProject } from '../../services/work/WorkSetupService'
import { admin, insert, newApp, newTenant, type Tenant } from './work-fixture'

const turn = vi.hoisted(() => vi.fn())
vi.mock('../../ai-employees/canonical/runtime/coordinator', () => ({ runCanonicalTurn: turn }))

let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
let beta: Tenant
let project: WorkProject

const setup = () => setUpWorkProject({ tenantId: alpha.tenantId, prefix: 'SARA', name: 'SARA entwickeln' })
const inTenant = <T>(work: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false }, work)
const file = (more: object = {}) => WorkImportFileSchema.parse({
  format: 'sara.work-import.v1', project: 'SARA',
  topics: [
    { key: 'nav', name: 'Mobile Navigation', label: 'Thema', goal: 'Mit einem Tippen', places: ['ui', 'iphone'], tags: ['iPhone'], cards: ['10.78'], stand: 'Begonnen.' },
    { key: 'ui', name: 'UI', label: 'Hauptkategorie', sort: 1 },
    { key: 'iphone', name: 'iPhone', label: 'Hauptkategorie', sort: 2 },
  ],
  milestones: [{ key: 'haupt', title: 'Jede Hauptseite', topic: 'nav', target: '5 von 5', current: '3 von 5', dueDate: '2027-01-31', tags: ['iPhone'] }],
  orders: [
    { key: 'b', title: 'Zweiter', topic: 'nav', milestone: 'haupt', after: ['a'], checks: ['z'] },
    { key: 'a', title: 'Erster', milestone: 'haupt', why: 'Warum', what: 'Was', how: 'Wie', checks: ['x', 'y'], tags: ['iphone'],
      cards: [{ id: '10.78', title: 'Heute (neu)' }, '2.68'], note: 'Unklar, ob es noch gilt.', priority: 'high' },
    { key: 'c', title: 'Ohne Ausarbeitung' },
  ],
  ...more,
})
const row = async (sql: string, values: unknown[] = [alpha.tenantId]) => (await admin.query(sql, values)).rows

beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST Work import')
  beta = await newTenant('TEST Work import foreign')
})
afterAll(async () => {
  await http.app.close()
  await closeDatabase()
  await admin.end()
})

describe('setup', () => {
  it('creates project, board and employees once, and keeps what a person changed', async () => {
    const first = await setup()
    expect(first.project.created && first.board.created).toBe(true)
    expect(first.owner.profileId).toBe(alpha.userId)
    expect(first.employees.map((employee) => [employee.name, employee.harness, employee.created])).toEqual([
      ['Astra', 'codex', true], ['Claude', 'claude', true], ['DeepSeek', 'dsh', true], ['Qwen', 'qwen', true], ['Qwen Code (ds)', 'qwen', true],
    ])
    ;[project] = (await http.call(alpha, 'GET', '/api/work/order-projects')).items
    expect(project).toMatchObject({ prefix: 'SARA', name: 'SARA entwickeln', boardId: first.board.id, owner: { id: alpha.userId } })
    const labels = async () => (await http.call<BoardTaskStatusCatalog>(alpha, 'GET', `/api/boards/${first.board.id}/statuses`)).groups
      .map((group) => [group.key, group.statuses.map((status) => `${status.label}${status.is_default ? '*' : ''}`)])
    expect(await labels()).toEqual([
      ['inbox', ['Eingang']], ['todo', ['Offen*']], ['in_progress', ['In Arbeit']], ['waiting', ['Wartet']],
      ['review', ['Abnahme']], ['complete', ['Fertig']], ['closed_not_done', ['Ohne Abnahme beendet']],
    ])
    await admin.query(`UPDATE task_board_status SET label = 'Bereit' WHERE board_id = $1 AND label = 'Offen'`, [first.board.id])
    const second = await setup()
    expect(second).toEqual({
      ...first, project: { ...first.project, created: false }, board: { ...first.board, created: false, columnsAdded: [] },
      employees: first.employees.map((employee) => ({ ...employee, created: false })),
    })
    expect((await labels())[1]).toEqual(['todo', ['Bereit*']])
  })

  it('guesses no owner', async () => {
    await admin.query(`UPDATE user_roles SET role = 'admin' WHERE user_id = $1`, [beta.member.userId])
    await expect(setUpWorkProject({ tenantId: beta.tenantId, prefix: 'SARA', name: 'x' })).rejects.toMatchObject({ code: 'WORK_SETUP_OWNER_UNCLEAR' })
    await expect(setUpWorkProject({ tenantId: beta.tenantId, prefix: 'SARA', name: 'x', ownerEmail: 'nobody@example.invalid' })).rejects.toMatchObject({ code: 'WORK_SETUP_OWNER_UNCLEAR' })
  })
})

describe('import', () => {
  it('finds mistakes in a file without a database', () => {
    expect(checkWorkImport([file()])).toEqual([])
    expect(checkWorkImport([file({ milestones: [], orders: [
      { key: 'a', title: 'a', after: ['b'], topic: 'nope' }, { key: 'b', title: 'b', after: ['a'] }, { key: 'b', title: 'b2', milestone: 'nope' },
    ] })])).toEqual(expect.arrayContaining([
      'order "b" is in the file twice', 'order "a" names the unknown topic "nope"', 'order "b" names the unknown milestone "nope"',
    ]))
    expect(checkWorkImport([file({ orders: [{ key: 'a', title: 'a', after: ['b'] }, { key: 'b', title: 'b', after: ['a'] }] })])).toHaveLength(2)
    expect(WorkImportFileSchema.safeParse({ ...file(), topcis: [] }).success).toBe(false)
  })

  it('writes everything as Claude into the Eingang, and nothing twice', async () => {
    const report = await importWork(alpha.tenantId, file())
    expect(report).toMatchObject({ created: { topic: 3, milestone: 1, order: 3 }, tagsCreated: ['iPhone'], cardsWithoutKnowledge: ['10.78', '2.68'], kept: [] })
    const id = (key: string) => workImportId(alpha.tenantId, 'SARA', 'order', key)
    const a = await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${id('a')}`)
    expect(a.order).toMatchObject({
      title: 'Erster', state: 'inbox', assignee: null, why: 'Warum', what: 'Was', how: 'Wie', checks: { met: 0, total: 2 },
      topic: { name: 'Mobile Navigation' }, milestone: { name: 'Jede Hauptseite' }, tags: [{ name: 'iPhone' }],
      createdBy: { kind: 'employee', name: 'Claude', harness: 'claude' },
      origin: { cards: [{ id: '10.78', title: 'Heute (neu)' }, { id: '2.68', title: null }], note: 'Unklar, ob es noch gilt.' },
    })
    const b = await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${id('b')}`)
    expect(b.order.blockedBy.map((order) => order.title)).toEqual(['Erster'])
    const topic = await http.call<WorkTopicDetail>(alpha, 'GET', `/api/work/topics/${workImportId(alpha.tenantId, 'SARA', 'topic', 'nav')}`)
    expect(topic.places.map((place) => [place.parent.name, place.isMain])).toEqual([['UI', true], ['iPhone', false]])
    expect(topic).toMatchObject({ stand: { version: 1, by: { name: 'Claude' } }, milestones: [{ released: false, dueDate: '2027-01-31', currentBy: { name: 'Claude' } }] })
    expect(topic.links).toEqual([expect.objectContaining({ type: 'converted_to', direction: 'in', object: expect.objectContaining({ type: 'dev_card', title: '10.78' }) })])

    const snapshot = () => row(`SELECT (SELECT count(*) FROM task WHERE tenant_id = $1) t, (SELECT count(*) FROM work_topic WHERE tenant_id = $1) w,
      (SELECT count(*) FROM work_topic_link WHERE tenant_id = $1) l, (SELECT count(*) FROM initiative_deliverable WHERE tenant_id = $1) d,
      (SELECT count(*) FROM task_acceptance_criterion WHERE tenant_id = $1) c, (SELECT count(*) FROM object_relationships WHERE tenant_id = $1) r,
      (SELECT count(*) FROM tag WHERE tenant_id = $1) g, (SELECT count(*) FROM work_topic_stand WHERE tenant_id = $1) s,
      (SELECT count(*) FROM audit_activity WHERE tenant_id = $1) a, (SELECT max(updated_at) FROM task WHERE tenant_id = $1) u`)
    const before = await snapshot()
    const again = await importWork(alpha.tenantId, file())
    expect(again).toMatchObject({ created: { topic: 0, milestone: 0, order: 0 }, updated: { topic: 0, milestone: 0, order: 0 }, unchanged: { topic: 3, milestone: 1, order: 3 }, tagsCreated: [], cardsWithoutKnowledge: [] })
    expect(await snapshot()).toEqual(before)
  })

  it('brings untouched entries to a new text and never overwrites a person', async () => {
    const order = (key: string) => `/api/work/orders/${workImportId(alpha.tenantId, 'SARA', 'order', key)}`
    await http.call(alpha, 'PATCH', order('b'), { title: 'Von Fabian' })
    await http.call(alpha, 'POST', `${order('c')}/inbox`, { action: 'dismiss', reason: 'nein' })
    const changed = file()
    changed.orders[1] = { ...changed.orders[1]!, title: 'Erster, neu', checks: ['x2'], note: null }
    changed.orders[0]!.title = 'Vom Import'
    changed.orders[2]!.title = 'Vom Import'
    changed.topics[0] = { ...changed.topics[0]!, places: ['iphone', 'ui'], goal: 'Neues Ziel' }
    const report = await importWork(alpha.tenantId, changed)
    expect(report).toMatchObject({ updated: { topic: 1, milestone: 0, order: 1 }, kept: ['order b', 'order c'] })
    expect(await http.call(alpha, 'GET', order('a'))).toMatchObject({ order: { title: 'Erster, neu', state: 'inbox', origin: { note: null } }, checks: [{ text: 'x2' }] })
    expect((await http.call(alpha, 'GET', order('b'))).order.title).toBe('Von Fabian')
    expect((await http.call(alpha, 'GET', order('c'))).order).toMatchObject({ state: 'cancelled', title: 'Ohne Ausarbeitung' })
    const topic = await http.call<WorkTopicDetail>(alpha, 'GET', `/api/work/topics/${workImportId(alpha.tenantId, 'SARA', 'topic', 'nav')}`)
    expect([topic.topic.goal, topic.places[0]!.parent.name]).toEqual(['Neues Ziel', 'iPhone'])
  })

  it('needs the setup and stays in its tenant', async () => {
    await expect(importWork(beta.tenantId, file())).rejects.toMatchObject({ code: 'WORK_IMPORT_NOT_SET_UP' })
    expect(await row('SELECT count(*)::int AS n FROM work_topic WHERE tenant_id = $1', [beta.tenantId])).toEqual([{ n: 0 }])
  })
})

describe('190 proposals at once', () => {
  const tables = async () => {
    const names = (await admin.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY 1`)).rows.map((entry) => entry.relname as string)
    const { rows: [counts] } = await admin.query(`SELECT jsonb_object_agg(name, n) AS value FROM (
      ${names.map((name) => `SELECT '${name}' AS name, (SELECT count(*) FROM public."${name}") AS n`).join(' UNION ALL ')}) x`)
    return counts.value as Record<string, number>
  }

  it('write only the things themselves: no notification, no job, no session, no trigger', async () => {
    const before = await tables()
    const started = performance.now()
    const report = await importWork(alpha.tenantId, file({
      orders: Array.from({ length: 190 }, (_, n) => ({
        key: `m${n}`, title: `Vorschlag ${n}`, topic: ['nav', 'ui', 'iphone'][n % 3], why: 'Warum', checks: ['eins', 'zwei', 'drei'],
        priority: n % 5 === 0 ? 'urgent' : 'high', cards: [`90.${n}`],
      })),
    }))
    console.info(`[work-import] 190 orders in ${Math.round(performance.now() - started)} ms`)
    expect(report.created.order).toBe(190)
    await new Promise((resolve) => setTimeout(resolve, 1500)) // whatever runs after a commit
    const after = await tables()
    const grown = Object.fromEntries(Object.entries(after).filter(([name, n]) => n !== before[name]).map(([name, n]) => [name, n - before[name]!]))
    console.info('[work-import] grown tables', JSON.stringify(grown))
    expect(Object.keys(grown).filter((name) => /notif|push|enrichment|job|queue|embedding|prepared|session|trigger|proposal|wake|outbox|lagebild|today|brief|thought/u.test(name))).toEqual([])
    expect(grown.task).toBe(190)
  }, 180_000)

  it('stay away from Heute, chat lists and the task list, but not from the project', async () => {
    const mine = await http.call(alpha, 'POST', '/api/tasks', { title: 'Meine echte Aufgabe' }, 201)
    const scope = { tenantId: alpha.tenantId, userId: alpha.userId }
    const [start, recent] = await runWithDatabaseTenantContext({ ...scope, tenantRole: 'admin', isPlatformAdmin: false }, async () => {
      const service = new StartService()
      return [await service.getOverview(scope), await (service as any).loadRecentContextSection(scope)]
    })
    expect(JSON.stringify([start, recent])).not.toContain('Vorschlag ')
    expect(JSON.stringify(recent)).toContain('Meine echte Aufgabe')

    const read = { tenantId: alpha.tenantId, userId: alpha.userId, domain: 'task' as const, readMode: 'open_enumeration' as const, answerContract: 'list' as const, count: 50 }
    const chat = await inTenant(() => new CanonicalTaskReadGateway(getDatabase()).openEnumeration(read as never))
    expect(chat.records.map((record: any) => record.title)).toEqual(['Meine echte Aufgabe'])
    expect(chat.limitations.join(' ')).toMatch(/19\d proposal\(s\) waiting in the inbox/u)
    const found = await inTenant(() => new CanonicalTaskReadGateway(getDatabase()).openEnumeration({ ...read, filters: { query: 'Vorschlag 17' } } as never))
    expect(found.records.length).toBeGreaterThan(0)

    const list = await http.call(alpha, 'GET', '/api/tasks/read-model?page_size=100&open_only=true')
    expect(list.items.map((item: any) => item.id)).toEqual([mine.id])
    const board = await http.call(alpha, 'GET', `/api/tasks/read-model?board_id=${project.boardId}&page_size=100`)
    expect(board.page_info.total).toBeGreaterThan(190)

    const overview = await http.call<WorkOverview>(alpha, 'GET', `/api/work/projects/${project.id}/overview`)
    expect(overview.needsYou).toEqual([expect.objectContaining({ reason: 'inbox', count: 192 })])
    const inbox = await http.call<WorkOrderPage>(alpha, 'GET', `/api/work/projects/${project.id}/orders?state=inbox`)
    expect([inbox.total, inbox.items.length, inbox.nextCursor]).toEqual([192, 192, null])
    const tree = (await http.call<{ items: WorkTopicNode[] }>(alpha, 'GET', `/api/work/projects/${project.id}/topics`)).items
    expect(tree.filter((node) => node.level === 1).reduce((sum, node) => sum + node.totals.inbox, 0)).toBe(192)
  }, 60_000)
})

describe('nothing starts by itself', () => {
  const run = (agentId: string, taskId: string, source: 'manual' | 'heartbeat' = 'manual') => inTenant(() => getAgentLoopStrategy('canonical').execute({
    tenantId: alpha.tenantId, agentId, taskId, sourceType: 'task', sourceEntityType: 'task', sourceEntityId: taskId, sessionType: 'task',
    versionId: 'canonical', overrideVersionId: null, source, requestedByUserId: alpha.userId, triggerId: null, reason: 'test',
  }))
  const candidates = (taskId: string) => inTenant(async () => (await listTriggerCandidateTasksPage({ tenantId: alpha.tenantId } as never,
    { runnableVersionIds: ['canonical', 'external'] }, { configured: false, epochMs: null }, taskId)).rows.map((task: any) => task.id))
  const assigned = async (agentId: string, more: object = {}) => (await http.call<WorkOrderDetail>(alpha, 'POST', `/api/work/projects/${project.id}/orders`,
    { title: 'Start', topicId: workImportId(alpha.tenantId, 'SARA', 'topic', 'ui'), checks: ['p'], assignee: { kind: 'employee', id: agentId }, ...more }, 201)).order.id
  const sessions = async () => (await row('SELECT (SELECT count(*) FROM agent_session WHERE tenant_id = $1)::int AS s, (SELECT count(*) FROM agent_session_run WHERE tenant_id = $1)::int AS r, (SELECT count(*) FROM ai_employee_task_trigger WHERE tenant_id = $1)::int AS t'))[0]

  it('an employee of an external harness is never run, whatever the source', async () => {
    turn.mockReset()
    const id = await assigned(alpha.agents.astra, { incident: true })
    expect(await candidates(id)).toEqual([])
    expect((await row('SELECT agent_loop_version FROM task WHERE id = $1', [id]))[0]).toEqual({ agent_loop_version: 'external' })
    for (const source of ['manual', 'heartbeat'] as const) expect(await run(alpha.agents.astra, id, source)).toMatchObject({ notStarted: 'external_harness' })
    const thread = crypto.randomUUID()
    expect(await inTenant(() => getAgentLoopStrategy('canonical').execute({
      tenantId: alpha.tenantId, agentId: alpha.agents.claude, sourceType: 'chat', sourceEntityType: 'chat_thread', sourceEntityId: thread, chatThreadId: thread,
      sessionType: 'chat', versionId: 'canonical', overrideVersionId: null, source: 'webhook', requestedByUserId: alpha.userId, triggerId: null, reason: 'chat',
    }))).toMatchObject({ notStarted: 'external_harness' })
    // An ordinary task of the same employee is not run either.
    const ordinary = await http.call(alpha, 'POST', '/api/tasks', { title: 'Ordinary', assigned_agent_id: alpha.agents.astra }, 201)
    expect(await candidates(ordinary.id)).toEqual([])
    expect(await run(alpha.agents.astra, ordinary.id)).toMatchObject({ notStarted: 'external_harness' })
    expect(turn).not.toHaveBeenCalled()
    expect(await sessions()).toEqual({ s: 0, r: 0, t: 0 })
  })

  it('counter-test: SARA\'s own employee is run, and an order only when it may start', async () => {
    turn.mockReset().mockResolvedValue({ sessionId: 's', runId: '', versionId: 'canonical', status: 'completed', actionLogId: null })
    const sara = alpha.agents.sara
    const ordinary = await insert('task', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, title: 'Ordinary', status: 'todo', assigned_agent_id: sara, agent_loop_version: 'canonical' })
    expect(await candidates(ordinary.id)).toEqual([ordinary.id])
    await run(sara, ordinary.id)
    expect(turn).toHaveBeenCalledTimes(1)

    const topicUrl = `/api/work/topics/${workImportId(alpha.tenantId, 'SARA', 'topic', 'ui')}/release`
    const id = await assigned(sara)
    expect([await candidates(id), await run(sara, id)]).toEqual([[], expect.objectContaining({ notStarted: 'order_not_startable' })])
    await http.call(alpha, 'POST', topicUrl, { released: true })
    expect(await candidates(id)).toEqual([id])
    await run(sara, id)
    expect(turn).toHaveBeenCalledTimes(2)
    // Eingang, no check, open predecessor: each keeps it from starting although the Thema is released.
    const proposal = await assigned(sara, { toInbox: true })
    const unchecked = await assigned(sara, { checks: [] })
    const waiting = await assigned(sara)
    await http.call(alpha, 'POST', `/api/work/orders/${waiting}/links`, { kind: 'after', otherOrderId: id })
    for (const order of [proposal, unchecked, waiting]) expect([await candidates(order), (await run(sara, order)).notStarted]).toEqual([[], 'order_not_startable'])
    await http.call(alpha, 'POST', `/api/work/orders/${id}/result`, { outcome: 'accepted', gapNote: 'Test' })
    expect(await candidates(waiting)).toEqual([waiting])
    await http.call(alpha, 'POST', topicUrl, { released: false })
    expect(await candidates(waiting)).toEqual([])
    expect(turn).toHaveBeenCalledTimes(2)
  })

  it('a new tenant no longer gets the old lane employees', async () => {
    const { standardEmployeeSeedService } = await import('../../services/StandardEmployeeSeedService')
    const plan = await inTenant(() => standardEmployeeSeedService.planSeedForTenant(alpha.tenantId))
    expect(plan.preview.create.items.map((item) => item.agent_key)).not.toEqual(expect.arrayContaining(['planner']))
    expect(plan.preview.create.items.length).toBeGreaterThan(10)
  })
})

describe('the author takes proposals back', () => {
  it('lets the author take back untouched proposals, and links follow the file', async () => {
    const id = (key: string) => workImportId(alpha.tenantId, 'SARA', 'order', key)
    const url = (key: string) => `/api/work/orders/${id(key)}`
    const get = (key: string) => http.call<WorkOrderDetail>(alpha, 'GET', url(key))
    const proposal = (key: string, more: object = {}) => ({ key, title: `W ${key}`, topic: 'ui', checks: ['p'], ...more })
    const first = ['old', 'twin', 'gone', 'asked', 'said', 'taken', 'into', 'keeper', 'chain'].map((key) => proposal(key))
    first[5] = proposal('taken')
    first[7] = proposal('keeper', { after: ['old', 'gone'] })
    first[8] = proposal('chain', { after: ['keeper'] })
    await importWork(alpha.tenantId, file({ orders: first }))
    // A person's link stays in every run; the one onto `twin` follows its successor.
    await http.call(alpha, 'POST', `${url('into')}/links`, { kind: 'after', otherOrderId: id('twin') })
    await http.call(alpha, 'POST', `${url('keeper')}/links`, { kind: 'after', otherOrderId: id('asked') })
    // Fabian accepts one, comments one, and another employee adds a word to one.
    await http.call(alpha, 'POST', `${url('taken')}/inbox`, { action: 'accept' })
    await http.call(alpha, 'POST', `/api/tasks/${id('said')}/comments`, { body: 'Moment' }, 201)
    await row(`INSERT INTO task_comment (tenant_id, task_id, body, author_agent_id) VALUES ($1, $2, 'Hinweis', $3)`, [alpha.tenantId, id('asked'), alpha.agents.astra])

    // The plan turns a link round: `old` now waited the other way, so removals must come first.
    const second = file({
      orders: [proposal('into', { after: ['chain'] }), proposal('keeper'), proposal('chain', { after: ['gone2'] }), proposal('gone2', { after: ['keeper'] })],
      withdrawn: [
        { key: 'old', reason: 'Gleiches Ergebnis.', into: 'keeper' }, { key: 'twin', reason: 'Doppelt.', into: 'keeper' },
        { key: 'gone', reason: 'Entfällt.' }, { key: 'asked', reason: 'x', into: 'keeper' }, { key: 'said', reason: 'x' },
        { key: 'taken', reason: 'x', into: 'keeper' }, { key: 'nie', reason: 'x' },
      ],
    })
    expect(checkWorkImport([second])).toEqual([])
    const notifications = () => row(`SELECT count(*)::int AS n FROM user_notification WHERE tenant_id = $1`)
    const before = await notifications()
    const report = await importWork(alpha.tenantId, second)
    expect(report).toMatchObject({
      withdrawn: ['old', 'twin', 'gone'], withdrawnBefore: 0, unknown: ['nie'], intoKept: [], links: { refused: [], moved: 1 },
    })
    // Besides the Themen that earlier tests have touched.
    expect(report.kept.filter((entry) => entry.startsWith('order'))).toEqual(['order asked', 'order said', 'order taken'])
    expect(await notifications()).toEqual(before)
    const old = await get('old')
    expect(old.order).toMatchObject({
      state: 'replaced', withdrawn: true, successor: { id: id('keeper') }, closedReason: 'Von Claude zurückgezogen: Gleiches Ergebnis.', number: expect.stringMatching(/^SARA-/u),
    })
    expect((await get('gone')).order).toMatchObject({ state: 'retired', withdrawn: true, successor: null })
    // What the board reads to say "Von Claude zurückgezogen"; `history.test.ts` of the web holds the same shape.
    const history = await http.call<Array<{ action: string; changed_fields: string[] }>>(alpha, 'GET', `/api/tasks/${id('old')}/history`)
    expect(history.filter((entry) => entry.action === 'update' && entry.changed_fields.includes('outcome'))).toEqual([expect.objectContaining({
      actor_type: 'agent', actor_label: 'Claude',
      after: expect.objectContaining({ outcome: 'replaced', closed_reason: 'Von Claude zurückgezogen: Gleiches Ergebnis.' }),
    })])
    const links = async (key: string) => (await get(key)).links.filter((link) => link.kind === 'after' && link.direction === 'out').map((link) => link.order.title).sort()
    // `into`: the file's link and, moved from `twin`, the person's one. `keeper`: the person's link to the kept one stays.
    expect([await links('into'), await links('keeper'), await links('chain'), await links('gone2'), await links('old')])
      .toEqual([['W chain', 'W keeper'], ['W asked'], ['W gone2'], ['W keeper'], []])

    const snapshot = () => row(`SELECT (SELECT count(*) FROM audit_activity WHERE tenant_id = $1) a, (SELECT max(updated_at) FROM task WHERE tenant_id = $1) u,
      (SELECT md5(string_agg(task_id::text || kind || other_task_id::text || created_at::text, ',' ORDER BY task_id, kind, other_task_id)) FROM task_link WHERE tenant_id = $1) l`)
    const once = await snapshot()
    const again = await importWork(alpha.tenantId, second)
    expect(again).toMatchObject({ withdrawn: [], withdrawnBefore: 3, created: { order: 0 }, updated: { order: 0 }, links: { added: 0, removed: 0, moved: 0, refused: [] } })
    expect(await snapshot()).toEqual(once)

    // An answer by the owner: kept. A link that would close a circle with one that has to stay is named, not written.
    await http.call(alpha, 'POST', `${url('into')}/links`, { kind: 'after', otherOrderId: id('gone2') })
    const circle = await importWork(alpha.tenantId, file({ orders: [proposal('into', { after: ['chain'] }), proposal('gone2', { after: ['keeper', 'into'] }), proposal('keeper'), proposal('chain')] }))
    expect(circle.links.refused).toEqual(['gone2 after into'])

    // The owner can reopen what the author took back; then it is his, and no import touches it again.
    await http.call(alpha, 'POST', `${url('old')}/reopen`)
    expect((await get('old')).order).toMatchObject({ state: 'open', withdrawn: false, successor: null })
    const after = await importWork(alpha.tenantId, second)
    expect(after).toMatchObject({ withdrawn: [], withdrawnBefore: 2 })
    expect(after.kept).toContain('order old')
  }, 120_000)

  it('takes nothing back for anybody but the author, and only through the import', async () => {
    const id = workImportId(alpha.tenantId, 'SARA', 'order', 'mine')
    const orders = [{ key: 'mine', title: 'Nur von Claude', topic: 'ui' }]
    await importWork(alpha.tenantId, file({ orders }))
    const takeBack = file({ topics: [], milestones: [], orders: [], withdrawn: [{ key: 'mine', reason: 'x' }] })
    // Another employee, also through the import, is not the author.
    expect(await importWork(alpha.tenantId, takeBack, 'test_astra')).toMatchObject({ withdrawn: [], kept: ['order mine'] })
    await expect(importWork(alpha.tenantId, takeBack, 'test_sara')).rejects.toMatchObject({ code: 'WORK_IMPORT_NOT_SET_UP' })
    // Every other way to a result stays the owner's: SARA, the other employees and the author himself are refused.
    const [author] = await row(`SELECT id FROM agent WHERE tenant_id = $1 AND agent_key = 'external_claude'`)
    for (const agent of [alpha.agents.sara, alpha.agents.astra, author.id as string]) {
      await expect(inTenant(() => workOrderService.result(alpha.tenantId, id, { outcome: 'retired', reason: 'x' },
        { traceId: crypto.randomUUID(), actorType: 'ai_employee', actorId: agent, source: 'work-door', tenantId: alpha.tenantId })))
        .rejects.toMatchObject({ code: 'WORK_WAITS_FOR_OWNER' })
    }
    expect((await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${id}`)).order.state).toBe('inbox')
    // What the owner drops himself is not a withdrawal.
    await http.call(alpha, 'POST', `/api/work/orders/${id}/inbox`, { action: 'dismiss', reason: 'nein' })
    expect((await http.call<WorkOrderDetail>(alpha, 'GET', `/api/work/orders/${id}`)).order).toMatchObject({ state: 'cancelled', withdrawn: false })
    expect(await importWork(alpha.tenantId, takeBack)).toMatchObject({ withdrawn: [], withdrawnBefore: 0, kept: ['order mine'] })
  })
})
