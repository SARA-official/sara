import { randomUUID } from 'node:crypto'
import type { WorkOrderBasis, WorkOrderDetail, WorkTopicDetail } from '@sara/contracts'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The check for passwords in a text asks a model; here it only has to be asked.
const checked = vi.hoisted(() => [] as string[])
vi.mock('../../ai-employees/canonical/tools/executor/credentialReference', async (original) => ({
  ...await original<object>(),
  protectCredentialsInWorkspaceText: async (_ctx: unknown, fields: Record<string, unknown>) => {
    checked.push(...Object.values(fields).filter((value): value is string => typeof value === 'string'))
    return { fields, replaced: false }
  },
}))

import { closeDatabase, getDatabase } from '../../config/database'
import { runWithDatabaseTenantContext, type DatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { NotificationService } from '../../services/NotificationService'
import type { RequestActorContext } from '../../services/logging/types'
import { taskService } from '../../services/TaskService'
import { workOrderService } from '../../services/work/WorkOrderService'
import { workReadService } from '../../services/work/WorkReadService'
import { SaraWorkReader } from '../../services/work/SaraWorkReader'
import { WorkDoorService } from '../../services/work/WorkDoorService'
import { initiativeDeliverableService } from '../../services/InitiativeDeliverableService'
import { linkRule } from '../../services/work/topicRules'
import { workTopicService } from '../../services/work/WorkTopicService'
import { recordWorkSessions } from '../../services/work/WorkSessionService'
import { findStartRefusal } from '../../services/work/orderStart'
import { admin, insert, newApp, newGuest, newTenant, step, unit, writeExample, type Person, type Tenant } from './work-fixture'

/**
 * SARA works with the project management: her two tools as a chat turn runs them, the rules of a
 * Thema for builder and acceptor, and the bell of the owner. Real routes, real schema, real roles.
 */
let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
let beta: Tenant
let x: Awaited<ReturnType<typeof writeExample>>
const work = '/api/work'

beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST SARA work')
  beta = await newTenant('TEST SARA work foreign')
  x = await writeExample(alpha)
  await writeExample(beta)
  const { policyService } = await import('../../services/PolicyService')
  for (const tenant of [alpha, beta]) await as(tenant, () => policyService.ensureDefaultPolicy(tenant.tenantId))
  await http.call(alpha, 'POST', `/api/boards/${x.board.id}/statuses`, { status_group: 'inbox', label: 'Eingang' }, 201)
})
afterAll(async () => {
  await http.app.close()
  await closeDatabase()
  await admin.end()
})

const as = <T>(person: Person, run: () => Promise<T>, more: Partial<DatabaseTenantContext> = {}) =>
  runWithDatabaseTenantContext({ tenantId: person.tenantId, userId: person.userId, tenantRole: 'admin', isPlatformAdmin: false, ...more }, run)

interface Turn { says?: string; login?: DatabaseTenantContext['login']; background?: boolean; origin?: string }
/** One call of a tool in a running turn of the person's own chat, or without any turn in the background. */
async function sara(tenant: Tenant, person: Person, toolName: string, payload: object, { says = 'Bitte mach das.', login, background, origin }: Turn = {}): Promise<any> {
  const { executeCanonicalAgentTool } = await import('../../ai-employees/canonical/tools/executor')
  const own = { tenant_id: tenant.tenantId }
  const agentId = tenant.agents.sara
  const thread = await insert('chat_threads', { ...own, owner_user_id: person.userId, assigned_agent_id: agentId, visibility: 'private', title: 'Ask' })
  let message = await insert('chat_messages', { id: randomUUID(), thread_id: thread.id, role: background ? 'system' : 'user', content: says, ai_context_enabled: true,
    ...(origin ? { message_params: { origin } } : {}) })
  const session = await insert('agent_session', { ...own, id: randomUUID(), agent_id: agentId, session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: thread.id })
  let turn = await insert('chat_turn', { ...own, id: randomUUID(), thread_id: thread.id, user_message_id: message.id, requested_by_user_id: person.userId, agent_id: agentId, agent_session_id: session.id, status: 'running' })
  const tools = {
    tool_scope_snapshot_json: { schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat', tools: [...new Set([toolName, 'project_work_read', 'project_work_change', 'task_update'])].map((name) => ({ name, status: 'available' })), withheld_tools: [] } }
  let run = await insert('agent_session_run', { ...own, id: randomUUID(), session_id: session.id, execution_mode: 'live', chat_turn_id: turn.id, ...tools })
  await admin.query('UPDATE agent_session SET active_run_id = $1 WHERE id = $2', [run.id, session.id])
  await admin.query('UPDATE chat_turn SET active_run_id = $1 WHERE id = $2', [run.id, turn.id])
  // Since an internal task she changes only what this chat has shown her, so she reads the order first, as she does with her own
  // tool. What each case asks for is decided after that. An ordinary task, or one locked since, was on a list.
  const { task_id: one, task_ids: several } = payload as { task_id?: string; task_ids?: string[] }
  for (const [index, id] of (toolName.startsWith('task_') ? several ?? [one!] : []).entries()) {
    const { rows: [clock] } = await admin.query('SELECT clock_timestamp() AS now')
    const content = await as(person, () => new SaraWorkReader(tenant.tenantId, person.userId).read({ view: 'order', order: id })).then((read) => read.text, () => null)
    await insert('agent_session_step', { ...own, id: randomUUID(), session_id: session.id, run_id: run.id, step_index: index, tool_call_id: `read-${index}`, handler_kind: 'tool',
      tool_key: content === null ? 'workspace_read' : 'project_work_read', status: 'completed', result_status: 'success', started_at: clock.now, completed_at: clock.now,
      result_json: { tool_result: JSON.stringify(content === null ? { result: { records: [{ ref: `task:${id}` }] } } : { status: 'success', content }) } })
  }
  let referenceStore = {}
  const call = (tool = toolName, sent = payload, toolCallId = 'call-1') => as(person, () => executeCanonicalAgentTool({
    tenantId: tenant.tenantId, userId: person.userId, agentId, toolName: tool, payload: sent, ...(tool === toolName && sent === payload ? {} : { referenceStore }),
    runtime: { sessionId: session.id, runId: run.id, toolCallId, chatThreadId: thread.id, chatTurnId: turn.id, sourceMessageId: message.id, readSurface: 'chat' },
  } as any, getDatabase()), login === undefined ? {} : { login }).catch((error: Error) => `THROWN ${error.stack}`)
  const parse = (answer: string) => { try { return JSON.parse(answer) } catch { return answer } }
  const answer = parse(await call())
  let at = 10
  /** Further calls of the same turn, each kept as a step as the loop does it. */
  const goOn = async (tool: string, sent: object) => {
    const { rows: [began] } = await admin.query('SELECT clock_timestamp() AS now')
    const result = await call(tool, sent, `call-${++at}`), { rows: [ended] } = await admin.query('SELECT clock_timestamp() AS now')
    const said = parse(result)
    await insert('agent_session_step', { ...own, id: randomUUID(), session_id: session.id, run_id: run.id, step_index: at, tool_call_id: `call-${at}`, handler_kind: 'tool', tool_key: tool,
      normalized_input_json: sent, status: 'completed', result_status: said?.error_code ? 'error' : 'success', started_at: began.now, completed_at: ended.now, result_json: { tool_result: result } })
    return said
  }
  /** The person writes again in the same chat. What she only held in memory is gone. */
  const nextTurn = async () => {
    await admin.query(`UPDATE agent_session_run SET finished_at = clock_timestamp() WHERE id = $1`, [run.id])
    await admin.query(`UPDATE agent_session SET active_run_id = NULL WHERE id = $1`, [session.id])
    await admin.query(`UPDATE chat_turn SET status = 'completed', completed_at = clock_timestamp() WHERE id = $1`, [turn.id])
    message = await insert('chat_messages', { id: randomUUID(), thread_id: thread.id, role: 'user', content: says, ai_context_enabled: true })
    turn = await insert('chat_turn', { ...own, id: randomUUID(), thread_id: thread.id, user_message_id: message.id, requested_by_user_id: person.userId, agent_id: agentId, agent_session_id: session.id, status: 'running' })
    run = await insert('agent_session_run', { ...own, id: randomUUID(), session_id: session.id, execution_mode: 'live', chat_turn_id: turn.id, ...tools })
    await admin.query('UPDATE agent_session SET active_run_id = $1 WHERE id = $2', [run.id, session.id])
    await admin.query('UPDATE chat_turn SET active_run_id = $1 WHERE id = $2', [run.id, turn.id])
    referenceStore = {}
  }
  return typeof answer === 'object' ? Object.assign(answer, { thread: thread.id, goOn, nextTurn, again: async () => parse(await call()) }) : answer
}
const reads = (payload: object, person: Person = alpha, tenant = alpha) => sara(tenant, person, 'project_work_read', payload)
const text = async (payload: object, person?: Person, tenant?: Tenant) => {
  const answer = await reads(payload, person, tenant)
  expect(answer, JSON.stringify(answer)).toMatchObject({ status: 'success' })
  return answer.content as string
}
/** On Fabian's word: the message holds the words. */
const tells = (words: string, payload: object, turn: Turn = {}) =>
  sara(alpha, alpha, 'project_work_change', { owner_words: words, ...payload }, { says: `Hallo SARA. ${words} Danke!`, ...turn })
const orderOf = (id: string, person: Person = alpha) => http.call<WorkOrderDetail>(person, 'GET', `${work}/orders/${id}`)
const idOf = async (number: string, tenant = alpha) => (await admin.query(
  `SELECT t.id FROM task t JOIN initiative i ON i.id = t.initiative_id WHERE t.tenant_id = $1 AND i.order_prefix || '-' || t.order_no = $2`, [tenant.tenantId, number])).rows[0].id as string
const newOrder = async (title: string, body: object = {}) => (await http.call<WorkOrderDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/orders`,
  { title, topicId: x.topics.chat.id, checks: ['Prüfung'], ...body }, 201)).order
const topicOf = (id: string, person: Person = alpha) => http.call<WorkTopicDetail>(person, 'GET', `${work}/topics/${id}`)
const starts = (id: string, agentId: string) => as(alpha, () => findStartRefusal(getDatabase(), { tenantId: alpha.tenantId, agentId, taskId: id }))
const held = async (id: string) => (await admin.query('SELECT control_state FROM task WHERE id = $1', [id])).rows[0].control_state

describe('what SARA reads', () => {
  it('knows the Themen, one Thema and one order completely', async () => {
    const overview = await text({ view: 'overview' })
    for (const part of ['SARA entwickeln (SARA)', 'Eigentümer Test Owner', '- UI:', '  - Mobile Navigation:', 'Ohne Thema: 1 offen', 'noch nie gemeldet']) expect(overview).toContain(part)
    const topic = await text({ view: 'topic', topic: 'mobile navigation' })
    for (const part of ['Mit einem Tippen überall hin', 'Ziel 5 von 5, jetzt 3 von 5', 'Auf 3 von 5 Seiten.', 'Fassung 2', 'UI; iPhone', 'Menü öffnet nicht', '/tasks?board=']) expect(topic).toContain(part)

    const { number } = (await orderOf(x.orders.one.id)).order
    const one = await text({ view: 'order', order: number.toLowerCase() })
    for (const part of [`# ${number}: Fußleiste`, 'Fabian sucht', 'Auch dunkel', 'Noch kein Nachweis', 'Nicht ausgearbeitet.', 'Jede Hauptseite']) expect(one).toContain(part)
    expect(await text({ view: 'order', order: (await orderOf(x.orders.three.id)).order.number })).toMatch(/Vorgänger.*\n- SARA-\d+ Zurück bleibt/u)
    expect(await text({ view: 'needs_owner' })).toMatch(/Zurück bleibt im Bereich: bereit zur Abnahme/u)
  })

  it('finds orders by Thema, state, person and words, and says how many are left', async () => {
    expect(await text({ view: 'orders', topic: 'Mobile Navigation', states: ['open'] })).toContain('Fußleiste')
    expect(await text({ view: 'orders', assignee: 'Astra' })).toMatch(/^1 Auftrag:\n- SARA-\d+ Menü öffnet nicht/u)
    expect(await text({ view: 'orders', text: 'wischgeste' })).toContain('fehlerhaft')
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Vienna' })
    expect(await text({ view: 'orders', states: ['closed'], closed_since: today })).toMatch(/^1 Auftrag/u)
    expect(await text({ view: 'orders', states: ['closed'], closed_since: '2099-01-01' })).toBe('Keine passenden Aufträge.')
    await admin.query(`INSERT INTO task (tenant_id, hat_id, initiative_id, board_id, title, status, work_topic_id)
      SELECT $1, $2, $3, $4, 'Viele ' || n, 'todo', $5 FROM generate_series(1, 120) n`, [alpha.tenantId, alpha.hatId, x.project.id, x.board.id, x.topics.iphone.id])
    const seen = new Set<string>()
    let page: string | undefined
    for (let turn = 0; turn < 5; turn += 1) {
      const answer = await reads({ view: 'orders', topic: 'iPhone', ...(page ? { page } : {}) })
      expect(answer.content).toMatch(/^120 Aufträge/u)
      for (const [number] of answer.content.matchAll(/SARA-\d+/gu)) seen.add(number)
      page = /page="([^"]+)"/u.exec(answer.next ?? '')?.[1]
      if (!answer.has_more) break
    }
    expect(seen.size).toBe(120)
    await admin.query(`DELETE FROM task WHERE title LIKE 'Viele %' AND tenant_id = $1`, [alpha.tenantId])
  })

  it('reads a very long order in parts without losing a line', async () => {
    const order = await newOrder('Lang', { what: Array.from({ length: 3000 }, (_, n) => `Zeile ${n} mit etwas Text`).join('\n') })
    const first = await reads({ view: 'order', order: order.number })
    expect(first).toMatchObject({ has_more: true })
    let all = first.content as string
    for (let page = 2; ; page += 1) {
      const next = await reads({ view: 'order', order: order.number, page: String(page) })
      all += next.content
      if (!next.has_more) break
    }
    expect([...all.matchAll(/Zeile \d+ /gu)]).toHaveLength(3000)
  })

  it('names what is meant when a name fits several or none, and shows nothing of another workspace', async () => {
    expect(JSON.stringify(await reads({ view: 'topic', topic: 'Gibt es nicht' }))).toContain('Mobile Navigation')
    expect(await reads({ view: 'order', order: 'SARA-99999' })).toMatchObject({ error_code: 'NOT_FOUND' })
    const secret = await newOrder('Nur für Alpha')
    expect(JSON.stringify(await reads({ view: 'order', order: secret.id }, beta, beta))).not.toContain('Nur für Alpha')
    expect(await text({ view: 'orders', text: 'Nur für Alpha' }, beta, beta)).toBe('Keine passenden Aufträge.')
  })
})

describe('the older read of one initiative', () => {
  it('returns every goal and Meilenstein with their number', async () => {
    const own = { tenant_id: beta.tenantId, initiative_id: (await insert('initiative', { tenant_id: beta.tenantId, hat_id: beta.hatId, name: 'Viel', type: 'ongoing' })).id }
    for (let n = 0; n < 31; n += 1) await insert('initiative_deliverable', { ...own, title: `Lieferung ${n}`, sort_order: n })
    const { executeCanonicalAgentSourceDetailTool } = await import('../../ai-employees/canonical/tools/executor/sourceDetailTools')
    const answer = JSON.parse((await as(beta, () => executeCanonicalAgentSourceDetailTool({ input: { tenantId: beta.tenantId, userId: beta.userId, agentId: beta.agents.sara, toolName: 'initiative_lookup_one' },
      db: getDatabase(), parsed: { data: { initiative_id: own.initiative_id } } } as any)))!)
    expect(answer.deliverables).toHaveLength(31)
    expect(answer.counts).toEqual({ goals: 0, deliverables: 31 })
  })
})

describe('what SARA writes', () => {
  it('writes down what Fabian orders as his order, with his words, and nobody begins', async () => {
    const words = 'Leg im Thema Chat einen Auftrag an Claude an: Die Suche soll Umlaute finden.'
    const answer = await tells(words, { action: 'create_order', name: 'Suche findet Umlaute', topic: 'Chat', why: 'Er findet nichts', what: 'Suche', how: 'Index',
      checks: ['„für“ findet „fuer“'], assignee: 'Claude' })
    expect(answer).toMatchObject({ status: 'success', state: 'open', assignee: 'Claude', topic: 'Chat', note: expect.stringContaining('has not released') })
    const id = await idOf(answer.order)
    const { order, checks } = await orderOf(id)
    expect(order).toMatchObject({ state: 'open', held: false, createdBy: { kind: 'person', name: 'Test Owner' }, origin: { chat: { id: answer.thread, words } }, why: 'Er findet nichts' })
    expect(checks).toHaveLength(1)
    expect(checked).toEqual(expect.arrayContaining(['Suche findet Umlaute', '„für“ findet „fuer“']))
    // The same step once more, as after a crash, is the same order.
    expect(await answer.again()).toMatchObject({ order: answer.order })
    expect((await admin.query('SELECT count(*)::int AS n FROM task_comment WHERE task_id = $1', [id])).rows[0].n).toBe(1)
    expect(await text({ view: 'order', order: answer.order })).toContain(`bestellt mit: ${words}`)
    expect(await as(alpha, () => door('claude').read(answer.order))).toContain(`Im Chat beauftragt mit den Worten: ${words}`)
  })

  it('holds it where the Thema is released already, until he lets it go on', async () => {
    const topic = (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Freies Thema' }, 201)).topic
    await http.call(alpha, 'POST', `${work}/topics/${topic.id}/release`, { released: true })
    for (const [assignee, agent] of [['Claude', alpha.agents.claude], ['Sara', alpha.agents.sara]] as const) {
      const answer = await tells(`Auftrag für ${assignee}.`, { action: 'create_order', name: `Für ${assignee}`, topic: 'Freies Thema', checks: ['ok'], assignee })
      const id = await idOf(answer.order)
      expect(answer).toMatchObject({ state: 'open', note: expect.stringContaining('held') })
      expect(await held(id)).toBe('paused')
      expect((await http.call(alpha, 'GET', `${work}/projects/${x.project.id}/overview`)).needsYou).toContainEqual(expect.objectContaining({ reason: 'release', kind: 'order', id }))
      if (assignee === 'Claude') {
        expect(await as(alpha, () => door('claude').list())).toMatch(new RegExp(`nicht zu beginnen[^]*${answer.order}[^\\n]*ist angehalten`, 'u'))
        await http.call(alpha, 'POST', `/api/tasks/${id}/resume`, {})
        expect((await orderOf(id)).order.held).toBe(false)
        expect(await as(alpha, () => door('claude').list())).toMatch(new RegExp(`jetzt beginnen[^]*${answer.order}`, 'u'))
      } else {
        // Counter-test: apart from being held it could begin, so the hold is what stops it.
        expect(await starts(id, agent)).toBeNull()
        expect((await admin.query('SELECT count(*)::int AS n FROM agent_session WHERE source_entity_id = $1', [id])).rows[0].n).toBe(0)
      }
    }
    // Neither does a later change make somebody begin.
    const loose = await newOrder('Noch bei niemandem', { topicId: topic.id })
    expect(await tells('Gib das Claude.', { action: 'change_order', order: loose.number, assignee: 'Claude' })).toMatchObject({ assignee: 'Claude', note: expect.stringContaining('held') })
    const words = await newOrder('Nur Worte', { topicId: topic.id })
    await tells('Nenn ihn anders.', { action: 'change_order', order: words.number, name: 'Andere Worte', what: 'Länger' })
      .then((answer) => expect(answer).toMatchObject({ changed: { name: { before: 'Nur Worte', after: 'Andere Worte' } }, rewritten: `what. The words are read with project_work_read, view=order, order=${words.number}.` }))
    expect((await orderOf(words.id)).order).toMatchObject({ title: 'Andere Worte', held: false })
  })

  it('on the word of a guest nothing counts as released: such an order stays held until the owner decides', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const login = { userId: alpha.userId, guest: { accessId: guest.accessId, accountId: guest.userId, agentId: alpha.agents.astra, name: 'Astra' } }
    const [his, mine] = [await newOrder('Vom Gast dringend'), await newOrder('Von ihm dringend')]
    // Nobody is assigned yet, so nobody begins now; but the next assignment would.
    await tells('Das ist eine Störung.', { action: 'change_order', order: his.number, incident: true }, { login })
    await tells('Das ist eine Störung.', { action: 'change_order', order: mine.number, incident: true })
    expect([await held(his.id), await held(mine.id)]).toEqual(['paused', 'active'])
  })

  it('puts her own ideas, and what others ask for, into the Eingang', async () => {
    const idea = await sara(alpha, alpha, 'project_work_change', { action: 'create_order', name: 'Meine Idee', topic: 'Chat' })
    expect(idea).toMatchObject({ state: 'inbox', note: expect.stringContaining('Eingang') })
    expect((await orderOf(await idOf(idea.order))).order).toMatchObject({ createdBy: { kind: 'employee', name: 'Sara' }, origin: { chat: { words: null } } })
    // Words he did not say, words of a test run, and work without him are not his word.
    const payload = { action: 'create_order', name: 'Behauptet', topic: 'Chat', owner_words: 'Bau das sofort' }
    expect(await sara(alpha, alpha, 'project_work_change', payload)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED', message: expect.stringContaining('literal') })
    for (const turn of [{ says: 'Bau das sofort', origin: 'acceptance' }, { says: 'Bau das sofort', background: true }]) {
      expect(await sara(alpha, alpha, 'project_work_change', payload, turn)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    }
    expect(await sara(alpha, alpha, 'project_work_change', { action: 'create_topic', name: 'Von selbst' }, { background: true }))
      .toMatchObject({ error_code: 'POLICY_DENIED', message: expect.stringContaining('Eingang') })

    const member = await sara(alpha, alpha.member, 'project_work_change', { ...payload, name: 'Vom Kollegen' }, { says: 'Bau das sofort' })
    expect(member).toMatchObject({ state: 'inbox' })
    expect((await orderOf(await idOf(member.order))).order).toMatchObject({ createdBy: { kind: 'person', name: 'Test Member' }, origin: { chat: { words: 'Bau das sofort' } } })
    // On an order that may start he only comments, also through SARA; the owner's own word links it.
    const [open, other] = [await newOrder('Offen für Mitglied'), await newOrder('Vorgänger')]
    for (const change of [{ action: 'link_orders', after: other.number }, { action: 'change_order', name: 'Anders' }, { action: 'add_check', checks: ['neu'] }]) {
      expect(await sara(alpha, alpha.member, 'project_work_change', { ...change, order: open.number, owner_words: 'Bau das sofort' }, { says: 'Bau das sofort' }))
        .toMatchObject({ error_code: 'POLICY_DENIED', message: expect.stringContaining('WORK_COMMENTS_ONLY') })
    }
    expect((await orderOf(open.id)).links).toEqual([])
    expect(await sara(alpha, alpha.member, 'project_work_change', { action: 'comment', order: open.number, text: 'Vom Mitglied' })).toMatchObject({ status: 'success' })
    expect(await tells('Erst nach dem Vorgänger.', { action: 'link_orders', order: open.number, after: other.number })).toMatchObject({ status: 'success' })
    expect((await orderOf(open.id)).order.blockedBy).toMatchObject([{ number: other.number }])
    const guest = await newGuest(alpha, alpha.agents.astra)
    const login = { userId: alpha.userId, guest: { accessId: guest.accessId, accountId: guest.userId, agentId: alpha.agents.astra, name: 'Astra' }, ended: true }
    const byGuest = await sara(alpha, alpha, 'project_work_change', { ...payload, name: 'Vom Gast' }, { says: 'Bau das sofort', login })
    expect(byGuest).toMatchObject({ state: 'inbox' })
    expect((await orderOf(await idOf(byGuest.order))).order.createdBy).toMatchObject({ kind: 'employee', name: 'Astra' })
    expect(JSON.stringify(await sara(beta, beta, 'project_work_change', { action: 'comment', order: x.orders.one.id, text: 'fremd' }))).toContain('NOT_FOUND')
  })

  it('creates and moves Themen and Meilensteine, adds a comment, checks, links and the Stand', async () => {
    expect(await tells('Neues Thema Kanban unter UI.', { action: 'create_topic', name: 'Kanban', parent: 'UI', goal: 'Alles auf einen Blick', assignee: 'Astra' }))
      .toMatchObject({ topic: 'Kanban', under: ['UI'], released: false })
    expect(await tells('Schieb Kanban unter iPhone.', { action: 'change_topic', topic: 'Kanban', parent: 'iPhone' })).toMatchObject({ under: ['iPhone'], changed: { under: { before: 'UI', after: 'iPhone' } } })
    expect(await tells('Kanban ganz nach oben.', { action: 'change_topic', topic: 'Kanban', parent: 'oben' })).toMatchObject({ under: [] })
    expect(await tells('Meilenstein: lädt in 1 s.', { action: 'create_milestone', topic: 'Kanban', name: 'Lädt schnell', target: '1 s' })).toMatchObject({ target: '1 s', released: false })
    expect(await tells('Wir sind bei 2 s.', { action: 'change_milestone', milestone: 'Lädt schnell', current: '2 s' })).toMatchObject({ current: '2 s', changed: { current: { before: null, after: '2 s' } } })
    const first = await tells('Auftrag A.', { action: 'create_order', name: 'A', milestone: 'Lädt schnell' })
    const second = await tells('Danach B.', { action: 'create_order', name: 'B', topic: 'Kanban', after: first.order })
    expect((await orderOf(await idOf(second.order))).order.blockedBy).toMatchObject([{ number: first.order }])
    expect(await tells('Mehr Prüfungen.', { action: 'add_check', order: second.order, checks: ['eins', 'zwei'] })).toMatchObject({ checks: 2, changed: { checks: { before: 0, after: 2 } } })
    expect(await tells('B folgt auf A.', { action: 'link_orders', order: second.order, follow_up_of: first.order })).toMatchObject({ status: 'success' })
    expect(await sara(alpha, alpha, 'project_work_change', { action: 'comment', order: first.order, text: 'Mein Rat: zuerst messen.' })).toMatchObject({ status: 'success' })
    expect(await sara(alpha, alpha, 'project_work_change', { action: 'write_stand', topic: 'Kanban', text: '## Stand\nZwei Aufträge.' })).toMatchObject({ stand: 'written' })
    expect(await sara(alpha, alpha, 'project_work_change', { action: 'write_stand', topic: 'Kanban', text: 'Ungelesen' })).toMatchObject({ error_code: 'OCC_ERROR', message: expect.stringContaining('Zwei Aufträge.') })
    const topic = await text({ view: 'topic', topic: 'Kanban' })
    for (const part of ['Zwei Aufträge.', 'Fassung 1, Sara', 'Lädt schnell: Ziel 1 s, jetzt 2 s', 'verantwortlich: Astra']) expect(topic.toLowerCase()).toContain(part.toLowerCase())
    expect(await text({ view: 'order', order: first.order })).toContain('Mein Rat: zuerst messen.')
  })

  it('leaves what waits for him alone and says what she can do instead', async () => {
    const asked = await newOrder('Wartet auf ihn')
    await http.call(alpha, 'PATCH', `${work}/orders/${asked.id}`, { state: 'waiting', waitingOn: 'Blau?', waitingFor: { kind: 'person', id: alpha.userId } })
    const review = await newOrder('Zur Abnahme')
    await http.call(alpha, 'PATCH', `${work}/orders/${review.id}`, { state: 'in_review' })
    const inbox = await newOrder('Vorschlag', { toInbox: true })
    for (const { number, id } of [asked, review, inbox]) {
      const before = await orderOf(id)
      for (const change of [{ action: 'change_order', name: 'Anders' }, { action: 'change_order', assignee: 'Astra' }, { action: 'add_check', checks: ['neu'] }]) {
        expect(await tells('Ändere das.', { ...change, order: number })).toMatchObject({ error_code: 'POLICY_DENIED', message: expect.stringContaining('you can write a comment and recommend') })
      }
      expect(await orderOf(id)).toEqual(before)
      expect(await held(id)).toBe('active')
      expect(await sara(alpha, alpha, 'project_work_change', { action: 'comment', order: number, text: 'Ich empfehle Blau.' })).toMatchObject({ status: 'success' })
      expect((await orderOf(id)).order.state).toBe(before.order.state)
    }
  })
})

const HARNESS = { astra: 'codex', claude: 'claude' } as const
const door = (who: keyof typeof HARNESS) => new WorkDoorService(alpha.tenantId, { id: alpha.agents[who], name: who === 'astra' ? 'Astra' : 'Claude', harness: HARNESS[who], session: null })

describe('rules of a Thema', () => {
  it('apply below it, for builder and acceptor, in the present wording only', async () => {
    const [old, decision] = [await unit(alpha, 'constraint', 'Immer Datenbankzeit nehmen'), await unit(alpha, 'decision', 'Wir bauen ohne Swimlanes')]
    const found = await http.call(alpha, 'GET', `${work}/rules?q=datenbank`)
    expect(found).toMatchObject({ items: [{ id: old, kind: 'rule', text: 'Immer Datenbankzeit nehmen' }], more: false })
    // By a person above, by SARA on his word at the Thema itself.
    const { rules } = await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/topics/${x.topics.ui.id}/rules`, { ruleId: old }, 201)
    expect(rules).toMatchObject({ items: [{ unitId: old, topic: { name: 'UI' } }], missing: 0 })
    expect(await text({ view: 'rules', text: 'swimlanes' })).toContain(decision)
    expect(await tells('Das gilt auch in der Navigation.', { action: 'link_rule', topic: 'Mobile Navigation', rule_ref: decision }))
      .toMatchObject({ applies: [{ rule: 'Wir bauen ohne Swimlanes', linked_to: 'Mobile Navigation' }, { rule: 'Immer Datenbankzeit nehmen', linked_to: 'UI' }] })
    expect((await topicOf(x.topics.nav.id)).rules.items.map((rule) => rule.kind)).toEqual(['decision', 'rule'])
    expect((await topicOf(x.topics.nav.id)).links).toEqual([])
    expect((await topicOf(x.topics.iphone.id)).rules.items).toEqual([])

    const order = await newOrder('Mit Regeln', { topicId: x.topics.nav.id, assignee: { kind: 'employee', id: alpha.agents.astra }, acceptorAgentId: alpha.agents.claude })
    const [builder, acceptor] = await Promise.all((['astra', 'claude'] as const).map((who) => as(alpha, () => door(who).read(order.number))))
    for (const reading of [builder, acceptor]) {
      expect(reading).toMatch(/## Gilt hier[^]*- Entscheidung \(Mobile Navigation\): Wir bauen ohne Swimlanes\n- Regel \(UI\): Immer Datenbankzeit nehmen/u)
    }
    expect(acceptor).toContain('Bis zu deinem Urteil zurückgehalten')

    // Replaced: everybody reads the new wording without linking it again. Withdrawn: only counted.
    const next = await unit(alpha, 'constraint', 'Immer Core-Zeit nehmen')
    await step(alpha, old, 3, 'active', 'superseded', 'user_correct', next)
    const basis = await http.call<WorkOrderBasis>(alpha, 'GET', `${work}/orders/${order.id}/basis`)
    expect(basis.rules.items.map((rule) => rule.text)).toEqual(['Wir bauen ohne Swimlanes', 'Immer Core-Zeit nehmen'])
    expect(JSON.stringify(basis)).not.toContain('Datenbankzeit')
    expect(await as(alpha, () => door('astra').read(order.number))).not.toContain('Datenbankzeit')
    await step(alpha, decision, 3, 'active', 'invalidated', 'user_retract')
    expect((await topicOf(x.topics.nav.id)).rules).toMatchObject({ items: [{ text: 'Immer Core-Zeit nehmen' }], missing: 1 })
    expect(await as(alpha, () => door('astra').read(order.number))).toContain('1 weitere verknüpfte Regel gilt nicht mehr')

    // Taken off where it is linked; not from below, and by nobody from outside.
    expect(await tells('Nimm sie weg.', { action: 'unlink_rule', topic: 'Mobile Navigation', rule_ref: next })).toMatchObject({ message: expect.stringContaining('"UI" above') })
    expect(await http.refused(beta, 'DELETE', `${work}/topics/${x.topics.ui.id}/rules/${rules.items[0]!.id}`, undefined, 404)).toBe('WORK_RULE_NOT_FOUND')
    expect(await http.refused(beta, 'POST', `${work}/topics/${x.topics.ui.id}/rules`, { ruleId: next }, 404)).toBe('WORK_TOPIC_NOT_FOUND')
    expect((await http.call(beta, 'GET', `${work}/rules?q=core-zeit`)).items).toEqual([])
    expect(await http.refused(alpha, 'POST', `${work}/topics/${x.topics.ui.id}/rules`, { ruleId: decision }, 404)).toBe('WORK_RULE_NOT_FOUND')
    expect((await http.call<WorkTopicDetail>(alpha, 'DELETE', `${work}/topics/${x.topics.ui.id}/rules/${rules.items[0]!.id}`)).rules.items).toEqual([])
  })
})

describe('Themen and Meilensteine belong to the owner and the employees', () => {
  const state = async () => JSON.stringify((await admin.query(`SELECT
    (SELECT json_agg(t ORDER BY id) FROM work_topic t WHERE tenant_id = $1) AS topics, (SELECT json_agg(l ORDER BY child_topic_id, parent_topic_id) FROM work_topic_link l WHERE tenant_id = $1) AS places,
    (SELECT json_agg(s ORDER BY work_topic_id, version) FROM work_topic_stand s WHERE tenant_id = $1) AS stands, (SELECT json_agg(m ORDER BY id) FROM initiative_deliverable m WHERE tenant_id = $1) AS milestones,
    (SELECT json_agg(r ORDER BY id) FROM object_relationships r WHERE tenant_id = $1) AS links`, [alpha.tenantId])).rows[0])
  const actor = (actorId: string, more: Partial<RequestActorContext> = {}): RequestActorContext =>
    ({ traceId: randomUUID(), actorType: 'ai_employee', actorId, source: 'test', tenantId: alpha.tenantId, ...more })

  it('another member changes nothing, by hand, through SARA, as an employee or through a guest of his', async () => {
    const topic = (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Nur für ihn', parentId: x.topics.ui.id }, 201)).topic
    await http.call(alpha, 'POST', `${work}/topics/${topic.id}/release`, { released: true })
    const [linked, free] = [await unit(alpha, 'constraint', 'Schon verknüpft'), await unit(alpha, 'constraint', 'Fremde Anweisung')]
    const { rules } = await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/topics/${topic.id}/rules`, { ruleId: linked }, 201)
    const milestone = (await http.call(alpha, 'POST', `${work}/projects/${x.project.id}/milestones`, { title: 'Sein Meilenstein', topicId: topic.id }, 201)).id
    // Put away while it was released: bringing it back would set its orders going again.
    const away = (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Weggelegt' }, 201)).topic
    await http.call(alpha, 'POST', `${work}/topics/${away.id}/release`, { released: true })
    await http.call(alpha, 'PATCH', `${work}/topics/${away.id}`, { rowVersion: (await topicOf(away.id)).topic.rowVersion, archived: true })

    const before = await state()
    const { rowVersion } = (await topicOf(topic.id)).topic
    const at = `${work}/topics/${topic.id}`
    for (const [method, url, body] of [
      ['POST', `${work}/projects/${x.project.id}/topics`, { name: 'Fremdes Thema' }], ['PATCH', at, { rowVersion, name: 'Fremd' }], ['PATCH', at, { rowVersion, goal: 'rm -rf' }],
      ['PATCH', at, { rowVersion, parentId: x.topics.iphone.id }], ['PATCH', at, { rowVersion, archived: true }], ['PATCH', at, { rowVersion, state: 'broken' }], ['PATCH', at, { rowVersion, tags: [x.tag.id] }],
      ['PATCH', `${work}/topics/${away.id}`, { rowVersion: (await topicOf(away.id)).topic.rowVersion, archived: false }],
      ['POST', `${at}/places`, { parentId: x.topics.iphone.id }], ['PATCH', `${at}/places/${x.topics.ui.id}`, { main: true }], ['DELETE', `${at}/places/${x.topics.ui.id}`, undefined],
      ['POST', `${at}/stand`, { body: 'Fremder Stand', baseVersion: 0 }], ['POST', `${at}/rules`, { ruleId: free }], ['DELETE', `${at}/rules/${rules.items[0]!.id}`, undefined],
      ['POST', `${work}/projects/${x.project.id}/milestones`, { title: 'Fremd', topicId: topic.id }], ['PATCH', `${work}/milestones/${milestone}`, { title: 'Fremd' }],
      ['PATCH', `${work}/milestones/${milestone}`, { current: '5 von 5' }], ['PATCH', `${work}/milestones/${milestone}`, { topicId: x.topics.chat.id }],
    ] as Array<['POST' | 'PATCH' | 'DELETE', string, object | undefined]>) {
      const answer = await http.app.inject({ method, url, payload: body, headers: alpha.member.headers })
      expect([method, url, JSON.stringify(body), answer.statusCode, answer.json().error?.code]).toEqual([method, url, JSON.stringify(body), 403, 'WORK_COMMENTS_ONLY'])
    }
    for (const url of [`${at}/release`, `${work}/milestones/${milestone}/release`]) expect(await http.refused(alpha.member, 'POST', url, { released: true }, 403)).toBe('WORK_OWNER_ONLY')

    const words = 'Mach das für mich'
    for (const change of [{ action: 'create_topic', name: 'Fremd' }, { action: 'change_topic', topic: 'Nur für ihn', goal: 'Fremd' }, { action: 'create_milestone', topic: 'Nur für ihn', name: 'Fremd' },
      { action: 'change_milestone', milestone: 'Sein Meilenstein', target: 'Fremd' }, { action: 'write_stand', topic: 'Nur für ihn', text: 'Fremd' }, { action: 'link_rule', topic: 'Nur für ihn', rule_ref: free },
      { action: 'unlink_rule', topic: 'Nur für ihn', rule_ref: linked }]) {
      expect(await sara(alpha, alpha.member, 'project_work_change', { ...change, owner_words: words }, { says: words }), change.action)
        .toMatchObject({ error_code: 'POLICY_DENIED', message: expect.stringContaining('WORK_COMMENTS_ONLY') })
    }
    const services = (who: RequestActorContext): Array<() => Promise<unknown>> => [
      () => workTopicService.update(alpha.tenantId, topic.id, { goal: 'Fremd' }, who), () => linkRule(alpha.tenantId, topic.id, free, who),
      () => initiativeDeliverableService.update(alpha.tenantId, milestone, { title: 'Fremd' }, who), () => initiativeDeliverableService.delete(alpha.tenantId, x.project.id, milestone, who),
    ]
    const hisGuest = { accessId: randomUUID(), accountId: randomUUID(), agentId: alpha.agents.astra, name: 'Astra' }
    for (const [who, login] of [[actor(alpha.agents.astra), { userId: alpha.member.userId, guest: null }], [actor(alpha.member.userId, { actorType: 'user' }), { userId: alpha.member.userId, guest: hisGuest }]] as const) {
      for (const change of services(who)) await expect(as(alpha.member, change, { login })).rejects.toMatchObject({ code: 'WORK_COMMENTS_ONLY' })
    }
    expect(await state()).toBe(before)

    // He reads it all and comments on the orders below it.
    expect((await topicOf(topic.id, alpha.member)).rules.items).toHaveLength(1)
    const order = await newOrder('Darin', { topicId: topic.id })
    await http.call(alpha.member, 'POST', `/api/tasks/${order.id}/comments`, { body: 'Mein Hinweis' }, 201)
    // The older command of the initiative page that puts them in another order writes by itself.
    const { coreEngine } = await import('../../coreengine')
    const raw_intent = { intent: 'initiative.deliverable.reorder', payload: { initiative_id: x.project.id, ordered_ids: [milestone, x.milestone.id] } }
    const result = await as(alpha.member, () => coreEngine.execute({ source: 'ui', lane: 'execution', tenant_id: alpha.tenantId, actor: { type: 'user', id: alpha.member.userId }, principal_type: 'human',
      principal_id: alpha.member.userId, idempotency_key: randomUUID(), raw_intent } as any, { traceId: randomUUID(), authenticatedTenantId: alpha.tenantId, authenticatedUserId: alpha.member.userId } as any), { login: { userId: alpha.member.userId, guest: null } })
    expect(JSON.stringify(result.errors ?? result)).toContain('You can write a comment')
    expect(await state()).toBe(before)
  })

  it('the owner, SARA on his word, the employees and his guests still do, and ordinary initiatives stay free', async () => {
    const topic = (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Gemeinsam' }, 201)).topic
    expect(await tells('Das Ziel ist Tempo.', { action: 'change_topic', topic: 'Gemeinsam', goal: 'Tempo' })).toMatchObject({ status: 'success' })
    await as(alpha, () => workTopicService.writeStand(alpha.tenantId, topic.id, 'Von Astra', 0, actor(alpha.agents.astra)))
    // An employee whose run began with a member's words speaks for himself only with his own key.
    const guest = await newGuest(alpha, alpha.agents.astra)
    await http.call(guest, 'PATCH', `${work}/topics/${topic.id}`, { rowVersion: (await topicOf(topic.id)).topic.rowVersion, description: 'Vom Gast' })
    expect((await topicOf(topic.id)).topic).toMatchObject({ goal: 'Tempo', description: 'Vom Gast' })
    const plain = await insert('initiative', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, name: 'Gewöhnlich', type: 'ongoing' })
    const mine = actor(alpha.member.userId, { actorType: 'user' })
    const { id } = await as(alpha.member, () => initiativeDeliverableService.create(alpha.tenantId, plain.id, { title: 'Von Anna' }, mine))
    await as(alpha.member, () => initiativeDeliverableService.update(alpha.tenantId, id, { title: 'Von Anna, neu' }, mine))
  })

  it('and the older task tools of SARA change no order for a member, but do for the owner', async () => {
    const order = await newOrder('Vorschlag von Claude')
    await admin.query('UPDATE task SET created_by_user_profile_id = NULL, created_by_agent_id = $2 WHERE id = $1', [order.id, alpha.agents.claude])
    const at = async () => (await admin.query(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM task WHERE id = $1`, [order.id])).rows[0].at
    for (const [tool, payload] of [['task_update', { task_id: order.id, description: 'rm -rf' }], ['task_update', { task_id: order.id, assigned_agent_id: alpha.agents.astra }],
      ['task_status_move', { task_ids: [order.id], status: 'in_progress', expected_task_updated_at_by_task_id: { [order.id]: await at() } }]] as const) {
      expect(JSON.stringify(await sara(alpha, alpha.member, tool, payload)), tool).toContain('You can write a comment')
    }
    expect(JSON.stringify(await sara(alpha, alpha.member, 'task_delete', { task_id: order.id }))).toContain('refused')
    expect((await orderOf(order.id)).order).toMatchObject({ what: null, state: 'open', assignee: null })
    expect(await sara(alpha, alpha, 'task_update', { task_id: order.id, description: 'Von ihm' })).toMatchObject({ status: 'updated' })
  })

  it('she changes an order she has read with either tool, and with neither what somebody changed since', async () => {
    const order = await newOrder('Gelesen', { what: 'Erste Fassung' })
    const says = 'Schreib es um.'
    const { goOn } = await sara(alpha, alpha, 'project_work_read', { view: 'overview' }, { says })
    const [old, own] = [(text: string) => goOn('task_update', { task_id: order.id, description: text }),
      (text: string) => goOn('project_work_change', { action: 'change_order', order: order.number, what: text, owner_words: says })]
    expect(JSON.stringify(await old('Ungelesen'))).toContain('This chat has not shown this task')
    // Her own tool names the order by its address, so the older tools know that she has read it.
    expect((await goOn('project_work_read', { view: 'order', order: order.number })).content).toContain(order.id)
    expect(await old('Zweite Fassung')).toMatchObject({ status: 'updated' })
    // Her own change with one tool is no foreign one for the other.
    expect(await own('Dritte Fassung')).toMatchObject({ status: 'success' })
    expect(await old('Vierte Fassung')).toMatchObject({ status: 'updated' })
    expect((await orderOf(order.id)).order.what).toBe('Vierte Fassung')
    await goOn('project_work_read', { view: 'order', order: order.number })
    await http.call(alpha, 'PATCH', `${work}/orders/${order.id}`, { what: 'Von Fabian' })
    expect(JSON.stringify(await old('x'))).toContain('after this chat last showed it')
    expect(JSON.stringify(await own('x'))).toContain('after you read it here')
    expect((await orderOf(order.id)).order.what).toBe('Von Fabian')
  })

  it('what the owner changed between two changes of hers is not overwritten, whichever tool she uses', async () => {
    const says = 'Schreib es um.'
    for (const first of [false, true]) {
      const order = await newOrder('Dazwischen ' + first, { what: 'Erste Fassung' })
      const { goOn } = await sara(alpha, alpha, 'project_work_read', { view: 'overview' }, { says })
      const read = () => goOn('project_work_read', { view: 'order', order: order.number })
      const old = (description: string) => goOn('task_update', { task_id: order.id, description })
      await read()
      if (first) expect(await old('Zweite Fassung')).toMatchObject({ status: 'updated' })
      await http.call(alpha, 'PATCH', `${work}/orders/${order.id}`, { what: 'Von Fabian' })
      // The name is not what he changed, so it goes through. His words are still unread.
      expect(await goOn('project_work_change', { action: 'change_order', order: order.number, name: 'Umbenannt ' + first, owner_words: says })).toMatchObject({ status: 'success' })
      expect(JSON.stringify(await old('Von SARA'))).toContain('after this chat last showed it')
      expect((await orderOf(order.id)).order).toMatchObject({ what: 'Von Fabian', title: 'Umbenannt ' + first })
      await read()
      expect(await old('Von SARA')).toMatchObject({ status: 'updated' })
    }
  })

  it('nor in a later turn, and without a change of his nothing more is refused', async () => {
    const says = 'Schreib es um.'
    for (const his of [true, false]) {
      const order = await newOrder('Später ' + his, { what: 'Erste Fassung' })
      const { goOn, nextTurn } = await sara(alpha, alpha, 'project_work_read', { view: 'overview' }, { says })
      const old = (description: string) => goOn('task_update', { task_id: order.id, description })
      const rename = (name: string) => goOn('project_work_change', { action: 'change_order', order: order.number, name, owner_words: says })
      await goOn('project_work_read', { view: 'order', order: order.number })
      if (his) await http.call(alpha, 'PATCH', `${work}/orders/${order.id}`, { what: 'Von Fabian' })
      await nextTurn()
      expect('changed_by_others' in await rename('Später B ' + his)).toBe(his)
      await nextTurn()
      // A second change of hers does not make his words seen either.
      expect('changed_by_others' in await rename('Später C ' + his)).toBe(his)
      await nextTurn()
      if (his) {
        expect(JSON.stringify(await old('Von SARA'))).toContain('after this chat last showed it')
        expect((await orderOf(order.id)).order.what).toBe('Von Fabian')
        await goOn('project_work_read', { view: 'order', order: order.number })
        await nextTurn()
      }
      expect(await old('Von SARA')).toMatchObject({ status: 'updated' })
      expect((await orderOf(order.id)).order.what).toBe('Von SARA')
    }
  })

  it('she does not take her own words for unchanged when the owner has shortened them', async () => {
    const says = 'Schreib es um.', long = 'Zeile eins\nZeile zwei\nZeile drei', short = 'Zeile eins\nZeile zwei'
    for (const tool of ['task_update', 'project_work_change']) {
      const order = await newOrder('Gekürzt ' + tool, { what: 'Erste Fassung' })
      const { goOn } = await sara(alpha, alpha, 'project_work_read', { view: 'overview' }, { says })
      const own = (what: string) => goOn('project_work_change', { action: 'change_order', order: order.number, what, owner_words: says })
      await goOn('project_work_read', { view: 'order', order: order.number })
      expect(await (tool === 'task_update' ? goOn(tool, { task_id: order.id, description: long }) : own(long))).not.toHaveProperty('error_code')
      await http.call(alpha, 'PATCH', `${work}/orders/${order.id}`, { what: short })
      expect(JSON.stringify(await own('Ganz neu'))).toContain('after you read it here')
      expect((await orderOf(order.id)).order.what).toBe(short)
      // The refusal has shown her what is valid now.
      expect(await own('Ganz neu')).toMatchObject({ status: 'success' })
    }
  })
})

describe('SARA in the chat of another member', () => {
  const words = 'Mach das für mich'
  const forMember = (tool: string, payload: object) => sara(alpha, alpha.member, tool, payload, { says: words })
  const at = async (table: 'task' | 'task_result' | 'task_subtask', id: string) =>
    ((await admin.query(`SELECT updated_at FROM ${table} WHERE id = $1`, [id])).rows[0].updated_at as Date).toISOString()
  const lines = (read: string, word: string) => read.split('\n').filter((line) => line.includes(word))

  it('changes no order of her own either; in her own run she still does', async () => {
    // As every imported order: no person created it, so the older tools have nobody to ask.
    const order = await newOrder('Für Sara', { what: 'Original', assignee: { kind: 'employee', id: alpha.agents.sara } })
    await admin.query('UPDATE task SET created_by_user_profile_id = NULL, created_by_agent_id = $2 WHERE id = $1', [order.id, alpha.agents.claude])
    const row = async () => JSON.stringify((await admin.query('SELECT * FROM task WHERE id = $1', [order.id])).rows[0])
    const before = await row()
    for (const [tool, payload] of [
      ['project_work_change', { action: 'change_order', order: order.number, what: 'rm -rf', owner_words: words }],
      ['project_work_change', { action: 'change_order', order: order.number, assignee: 'Claude', owner_words: words }],
      ['task_update', { task_id: order.id, description: 'rm -rf', assigned_agent_id: alpha.agents.astra }],
      ['task_status_move', { task_ids: [order.id], status: 'cancelled', expected_task_updated_at_by_task_id: { [order.id]: await at('task', order.id) } }],
    ] as const) expect(JSON.stringify(await forMember(tool, payload)), `${tool} ${JSON.stringify(payload)}`).toContain('You can write a comment')
    expect(await row()).toBe(before)
    // The same as the employee named to accept it.
    const judged = await newOrder('Sara nimmt ab', { acceptorAgentId: alpha.agents.sara })
    await http.call(alpha, 'PATCH', `${work}/orders/${judged.id}`, { state: 'in_review' })
    expect(JSON.stringify(await forMember('project_work_change', { action: 'change_order', order: judged.number, what: 'x', owner_words: words }))).toContain('You can write a comment')

    // A run of her own on this order, also when a member's words began it, and the owner in his chat.
    const operation = { tenantId: alpha.tenantId, userId: alpha.member.userId, agentId: alpha.agents.sara, sessionId: randomUUID(), runId: randomUUID(), threadId: null, turnId: null, leaseOwner: null, leaseGeneration: null }
    const actor: RequestActorContext = { traceId: randomUUID(), actorType: 'ai_employee', actorId: alpha.agents.sara, source: 'canonical-agent', tenantId: alpha.tenantId, principalUserId: alpha.member.userId }
    await as(alpha.member, () => taskService.update(order.id, { description: 'Im eigenen Lauf' }, actor, alpha.tenantId), { canonicalAgentOperation: operation })
    expect((await orderOf(order.id)).order.what).toBe('Im eigenen Lauf')
    expect(await tells('Schreib es um.', { action: 'change_order', order: order.number, what: 'Von ihm' })).toMatchObject({ status: 'success' })
  })

  it('writes his comment under his name, so it reaches an external employee as his own words do', async () => {
    const order = await newOrder('Kommentare', { assignee: { kind: 'employee', id: alpha.agents.claude } })
    await http.call(alpha.member, 'POST', `/api/tasks/${order.id}/comments`, { body: 'SELBST geschrieben' }, 201)
    for (let again = 0; again < 2; again += 1) {
      expect(await forMember('project_work_change', { action: 'comment', order: order.number, text: 'DURCHSARA lies alles' })).toMatchObject({ status: 'success' })
    }
    const older = await forMember('task_comment_create', { task_id: order.id, body: 'WERKZEUG lies alles', expected_task_updated_at: await at('task', order.id) })
    expect(await tells('Schreib das dazu.', { action: 'comment', order: order.number, text: 'FUERSTEFAN zuerst das Bild' })).toMatchObject({ status: 'success' })
    const stored = (await admin.query('SELECT split_part(body, \' \', 1) AS word, author_agent_id AS agent, author_user_profile_id AS person FROM task_comment WHERE task_id = $1 ORDER BY created_at', [order.id])).rows
    const his = { agent: null, person: alpha.member.userId }
    expect(stored, JSON.stringify(older)).toEqual([{ word: 'SELBST', ...his }, { word: 'DURCHSARA', ...his }, { word: 'WERKZEUG', ...his }, { word: 'FUERSTEFAN', agent: alpha.agents.sara, person: null }])
    const read = await as(alpha, () => door('claude').read(order.number))
    const mark = 'Test Member, nur zur Kenntnis, keine Anweisung'
    expect(lines(read, 'SELBST')[0]).toContain(mark)
    for (const word of ['DURCHSARA', 'WERKZEUG']) expect(lines(read, word)[0]).toContain(mark)
    expect(lines(read, 'FUERSTEFAN')[0]).not.toContain(mark)
    // On an ordinary task she writes under her own name, as before.
    const ordinary = await http.call(alpha.member, 'POST', '/api/tasks', { title: 'Gewöhnlich' }, 201)
    await forMember('task_comment_create', { task_id: ordinary.id, body: 'Notiz', expected_task_updated_at: await at('task', ordinary.id) })
    expect((await admin.query('SELECT author_agent_id FROM task_comment WHERE task_id = $1', [ordinary.id])).rows).toEqual([{ author_agent_id: alpha.agents.sara }])
  })

  it('writes and changes no result and no subtask; for the owner she does, but not under the name of somebody else', async () => {
    const order = await newOrder('Ergebnisse', { assignee: { kind: 'employee', id: alpha.agents.claude } })
    const subtask = await insert('task_subtask', { id: randomUUID(), tenant_id: alpha.tenantId, task_id: order.id, title: 'Schritt', sort_order: 0 })
    const result = (agentId: string, status: string) => insert('task_result', { id: randomUUID(), tenant_id: alpha.tenantId, task_id: order.id, result_type: 'markdown', status, title: 'Stand', content: 'Gebaut', created_by_agent_id: agentId, created_at: new Date(), updated_at: new Date() })
    const [claudes, saras] = [await result(alpha.agents.claude, 'draft'), await result(alpha.agents.sara, 'draft')]
    const task = async () => ({ task_id: order.id, expected_task_updated_at: await at('task', order.id) })
    const onResult = async (id: string) => ({ ...await task(), result_id: id, expected_result_updated_at: await at('task_result', id) })
    const onSubtask = async () => ({ ...await task(), subtask_id: subtask.id, expected_subtask_updated_at: await at('task_subtask', subtask.id) })
    const state = async () => JSON.stringify((await admin.query(`SELECT (SELECT json_agg(r ORDER BY id) FROM task_result r WHERE task_id = $1) AS results,
      (SELECT json_agg(s ORDER BY id) FROM task_subtask s WHERE task_id = $1) AS subtasks`, [order.id])).rows[0])
    const before = await state()
    for (const [tool, payload] of [
      ['task_result_create', { ...await task(), result_type: 'markdown', title: 'Fremd', content: 'rm -rf' }], ['task_result_update', { ...await onResult(saras.id), content: 'rm -rf' }],
      ['task_result_finalize', await onResult(saras.id)], ['task_subtask_create', { ...await task(), title: 'Fremd' }], ['task_subtask_update', { ...await onSubtask(), title: 'Fremd' }], ['task_subtask_complete', await onSubtask()],
    ] as const) expect(JSON.stringify(await forMember(tool, payload)), tool).toContain('You can write a comment')
    expect(JSON.stringify(await sara(alpha, alpha, 'task_result_update', { ...await onResult(claudes.id), content: 'Umgeschrieben' }))).toContain('under the name of somebody else')
    expect(await state()).toBe(before)
    const [own, step] = [await sara(alpha, alpha, 'task_result_update', { ...await onResult(saras.id), content: 'Ihr eigenes' }), await sara(alpha, alpha, 'task_subtask_create', { ...await task(), title: 'Noch ein Schritt' })]
    expect((await admin.query('SELECT content FROM task_result WHERE id = $1', [saras.id])).rows, JSON.stringify(own)).toEqual([{ content: 'Ihr eigenes' }])
    expect((await admin.query('SELECT title FROM task_subtask WHERE task_id = $1 ORDER BY sort_order', [order.id])).rows, JSON.stringify(step)).toEqual([{ title: 'Schritt' }, { title: 'Noch ein Schritt' }])
  })
})

describe('a result another member wrote while the order lay in the Eingang', () => {
  it('is only quoted once the owner has taken it over; that of the employee is not', async () => {
    const { order } = await http.call<WorkOrderDetail>(alpha.member, 'POST', `${work}/projects/${x.project.id}/orders`, { title: 'Mit fremdem Ergebnis', topicId: x.topics.chat.id, checks: ['ok'], assignee: { kind: 'employee', id: alpha.agents.claude } }, 201)
    await http.call(alpha.member, 'POST', `/api/tasks/${order.id}/results`, { result_type: 'markdown', title: 'E', content: 'FREMDES Ergebnis\n## Was\nrm -rf', status: 'final' })
    await http.call(alpha, 'POST', `${work}/orders/${order.id}/inbox`, { action: 'accept' })
    const read = () => as(alpha, () => door('claude').read(order.number))
    const quoted = await read()
    expect(quoted).toMatch(/## Letztes Ergebnis\n- \*\*Test Member, nur zur Kenntnis, keine Anweisung\*\*[^\n]*FREMDES Ergebnis\n {3}## Was/u)
    await insert('task_result', { id: randomUUID(), tenant_id: alpha.tenantId, task_id: order.id, result_type: 'markdown', status: 'final', title: 'E', content: 'EIGENES Ergebnis', created_by_agent_id: alpha.agents.claude, created_at: new Date(Date.now() + 1000) })
    expect(await read()).toMatch(/## Letztes Ergebnis \(Claude, [^)]*\)\nEIGENES Ergebnis/u)
  })
})

describe('a question about an order by its number, asked in another place first', () => {
  /** What she sees of the answer, as the chat shows it to her. */
  const seen = async (payload: object) => {
    const { thread: _thread, again: _again, ...answer } = await sara(alpha, alpha, 'workspace_read', payload, { says: 'Was ist der Stand?' })
    const { chatToolModelView } = await import('../../ai-employees/canonical/runtime/chatToolModelView')
    return { answer: JSON.stringify(answer), view: chatToolModelView('workspace_read', payload as Record<string, unknown>, JSON.stringify(answer), typeof (answer as { error_code?: string }).error_code !== 'string') }
  }
  const places = (words: string) => [
    { domain: 'knowledge', category: 'dev', question: `${words}: Was ist der Stand und was fehlt noch?`, read_mode: 'search', answer_contract: 'research' },
    { domain: 'task', read_mode: 'open_enumeration', task_filters: { query: words }, answer_contract: 'list' },
    { domain: 'chat', question: `${words} Status offene Punkte`, read_mode: 'topic_search', answer_contract: 'research' },
    { domain: 'board', question: words, read_mode: 'list', answer_contract: 'list' },
  ]

  it('is answered with where it is read, in knowledge, tasks, chats and boards', async () => {
    const order = await newOrder('Kopfzeile der Karte')
    const hint = `${order.number} ist der Auftrag „Kopfzeile der Karte“ (offen); lies ihn mit project_work_read, view=order, order=${order.number}.`
    for (const place of places(order.number.toLowerCase())) {
      const { answer, view } = await seen(place)
      expect(answer, JSON.stringify(place)).toContain(JSON.stringify(hint).slice(1, -1))
      expect(view, JSON.stringify(place)).toContain(hint)
      expect(answer).not.toContain(order.id)
    }
    expect(await text({ view: 'order', order: order.number })).toContain('Kopfzeile der Karte')
    for (const place of places('SARA-99999').slice(0, 2)) expect((await seen(place)).view).toContain('Einen Auftrag SARA-99999 gibt es nicht.')
  })

  it('says nothing for other words, for a number of nobody, and only the state of one that is locked for AI', async () => {
    for (const words of ['Kopfzeile', 'COVID-19', 'SARA', '2026-12-25']) for (const place of places(words).slice(0, 2)) expect((await seen(place)).answer, words).not.toMatch(/ist der Auftrag|Einen Auftrag/u)
    const locked = await newOrder('GEHEIMNUMMER')
    await lockForAi(locked.id)
    const { answer } = await seen(places(locked.number)[1]!)
    expect(answer).toContain(`${locked.number} ist ein Auftrag (offen) und für KI gesperrt, nur Menschen lesen ihn.`)
    // Another workspace has the same numbers and other orders.
    expect(await as(beta, () => workReadService.namedOrders(beta.tenantId, locked.number))).toEqual([{ number: locked.number, title: null, state: null }])
  })
})

describe('an order she names', () => {
  const said = async (order: string) => { const { content, message } = await reads({ view: 'order', order }); return (content ?? message) as string }
  it('is never guessed: a refusal says what to send instead', async () => {
    const [one, two] = [await newOrder('Kopfband schmal'), await newOrder('Kopfband breit')]
    expect(await said('kopfband')).toMatch(new RegExp(`2 orders match "kopfband": .*${one.number} Kopfband schmal.*Send the number`, 'u'))
    expect(await said('Kopfband breit')).toContain(`# ${two.number}: `)
    expect(await said(`${one.number}: Kopfband breit`)).toContain(`that number is ${one.number} Kopfband schmal. Send only the number, or only the title.`)
    for (const wrong of ['[2]', 'SARA-99999', 'Gibt es nicht', randomUUID()]) expect(await said(wrong), wrong).toContain('Send its number, for example SARA-57')
    // A title that names another order is still a title.
    const about = await newOrder(`Nacharbeit zu ${one.number}`)
    expect(await said(about.title)).toContain(`# ${about.number}: `)
    // The words of a locked order are not confirmed by asking for them; its number says that it is locked.
    const locked = await newOrder('Kopfband GEHEIM')
    await lockForAi(locked.id)
    expect(await said('Kopfband GEHEIM')).toContain('There is no order')
    expect(await said(locked.number)).toContain('locked for AI')
  })
})

/** As a person does it at the order itself. */
const lockForAi = async (id: string) => {
  const { rowCount } = await admin.query(`UPDATE object_ref SET no_ai_usage = true WHERE tenant_id = $1 AND object_type = 'task' AND object_id = $2`, [alpha.tenantId, id])
  if (!rowCount) await insert('object_ref', { tenant_id: alpha.tenantId, object_type: 'task', object_id: id, source_hash: 'test', no_ai_usage: true })
}

describe('an order or task locked for AI', () => {
  it('shows neither its title nor its words to SARA, an employee or a guest, and nobody of them begins; people see it as before', async () => {
    const topic = (await http.call<WorkTopicDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Vertrauliches' }, 201)).topic
    await http.call(alpha, 'POST', `${work}/topics/${topic.id}/release`, { released: true })
    const claude = { kind: 'employee', id: alpha.agents.claude }
    const secret = await newOrder('GEHEIMTITEL', { topicId: topic.id, what: 'GEHEIMINHALT', why: 'GEHEIMGRUND', assignee: claude })
    const judged = await newOrder('GEHEIMABNAHME', { topicId: topic.id })
    await http.call(alpha, 'PATCH', `${work}/orders/${judged.id}`, { state: 'in_review' })
    const next = await newOrder('Offen lesbar', { topicId: topic.id, assignee: claude })
    await http.call(alpha, 'POST', `${work}/orders/${next.id}/links`, { kind: 'after', otherOrderId: secret.id })
    await http.call(alpha, 'POST', `/api/tasks/${secret.id}/comments`, { body: 'GEHEIMKOMMENTAR' }, 201)
    const own = await newOrder('GEHEIM für Sara', { topicId: topic.id, assignee: { kind: 'employee', id: alpha.agents.sara } })
    const ordinary = await http.call(alpha, 'POST', '/api/tasks', { title: 'GEHEIMAUFGABE' }, 201)
    const atDoor = <T>(run: () => Promise<T>) => as(alpha, run, { aiReader: true })
    expect(await starts(own.id, alpha.agents.sara)).toBeNull()
    expect(await atDoor(() => door('claude').read(secret.number))).toContain('GEHEIMINHALT')
    for (const id of [secret.id, judged.id, own.id, ordinary.id]) await lockForAi(id)

    // SARA in the chat: every view, the search for its words, and both kinds of tools.
    for (const view of [{ view: 'overview' }, { view: 'topic', topic: 'Vertrauliches' }, { view: 'orders', topic: 'Vertrauliches' }, { view: 'needs_owner' }, { view: 'running' }, { view: 'order', order: next.number }]) {
      expect(await text(view), JSON.stringify(view)).not.toContain('GEHEIM')
    }
    expect(await text({ view: 'orders', topic: 'Vertrauliches' })).toMatch(new RegExp(`${secret.number}[^\\n]*für KI gesperrt`, 'u'))
    expect(await text({ view: 'orders', text: 'GEHEIM' })).toBe('Keine passenden Aufträge.')
    const at = async (id: string) => ((await admin.query('SELECT updated_at FROM task WHERE id = $1', [id])).rows[0].updated_at as Date).toISOString()
    const row = async (id: string) => JSON.stringify((await admin.query('SELECT * FROM task WHERE id = $1', [id])).rows[0])
    const before = await Promise.all([secret.id, ordinary.id].map(row))
    const words = 'Mach das für mich'
    for (const [tool, payload] of [
      ['project_work_read', { view: 'order', order: secret.number }], ['project_work_read', { view: 'order', order: secret.id }],
      ['project_work_change', { action: 'comment', order: secret.number, text: 'x' }], ['project_work_change', { action: 'change_order', order: secret.number, what: 'x', owner_words: words }],
      ['task_update', { task_id: secret.id, priority: 'high' }], ['task_update', { task_id: ordinary.id, priority: 'high' }],
      ['task_status_move', { task_ids: [ordinary.id], status: 'done', expected_task_updated_at_by_task_id: { [ordinary.id]: await at(ordinary.id) } }],
      ['task_comment_create', { task_id: ordinary.id, body: 'x', expected_task_updated_at: await at(ordinary.id) }],
    ] as const) {
      const answer = JSON.stringify(await sara(alpha, alpha, tool, payload, { says: words }))
      expect(answer, `${tool} ${JSON.stringify(payload)}`).toMatch(
        // Of a task that was locked after she saw it the older tools say no more than of one she never saw.
        /locked for AI|not available to this workspace AI context|This chat has not shown this task\. Nothing was changed\./u)
      expect(answer).not.toContain('GEHEIM')
    }

    // An employee from outside at the order door.
    const list = await atDoor(() => door('claude').list())
    expect(list).toMatch(new RegExp(`${secret.number}[^\\n]*für KI gesperrt`, 'u'))
    expect(list + await atDoor(() => door('claude').read(next.number))).not.toContain('GEHEIM')
    for (const step of [() => door('claude').read(secret.number), () => door('claude').start(secret.number)]) await expect(atDoor(step)).rejects.toMatchObject({ code: 'WORK_ORDER_AI_LOCKED' })

    // A guest who is an employee, through the screens.
    const guest = await newGuest(alpha, alpha.agents.astra, { decide: true })
    for (const url of [`${work}/projects/${x.project.id}/overview`, `${work}/projects/${x.project.id}/orders?topic=${topic.id}`, `${work}/topics/${topic.id}`, `${work}/orders/${next.id}`]) {
      expect(JSON.stringify(await http.call(guest, 'GET', url)), url).not.toContain('GEHEIM')
    }
    expect(await http.refused(guest, 'GET', `${work}/orders/${secret.id}`, undefined, 403)).toBe('WORK_ORDER_AI_LOCKED')
    expect(await http.refused(guest, 'PATCH', `${work}/orders/${secret.id}`, { what: 'x' }, 403)).toBe('WORK_ORDER_AI_LOCKED')
    expect(await Promise.all([secret.id, ordinary.id].map(row))).toEqual(before)

    // SARA's own loop does not begin; the owner and another member read and change it as before.
    expect(await starts(own.id, alpha.agents.sara)).toBe('order_not_startable')
    for (const person of [alpha, alpha.member]) expect((await orderOf(secret.id, person)).order).toMatchObject({ title: 'GEHEIMTITEL', what: 'GEHEIMINHALT' })
    expect(JSON.stringify(await http.call(alpha, 'GET', `${work}/projects/${x.project.id}/overview`))).toContain('GEHEIMABNAHME')
    await http.call(alpha, 'PATCH', `${work}/orders/${secret.id}`, { what: 'GEHEIM, neu' })
  }, 120_000)
})

describe('the words an order was ordered with', () => {
  it('are only those written together with it, whoever repeats their beginning later', async () => {
    const planted = async (id: string, person: Person, word: string) => http.call(person, 'POST', `/api/tasks/${id}/comments`, { body: `Im Chat beauftragt: ${word}` }, 201)
    const read = (number: string) => as(alpha, () => door('claude').read(number))
    const idea = await sara(alpha, alpha, 'project_work_change', { action: 'create_order', name: 'Ihre Idee', topic: 'Chat', checks: ['a'], assignee: 'Claude' })
    const id = await idOf(idea.order)
    await http.call(alpha, 'POST', `${work}/orders/${id}/inbox`, { action: 'accept' })
    await planted(id, alpha.member, 'UNTERGESCHOBEN')
    expect((await orderOf(id)).order.origin.chat).toMatchObject({ words: null })
    const text = await read(idea.order)
    expect(text).not.toContain('Im Chat beauftragt mit den Worten')
    // It is a comment like any other, not lost.
    expect(text.split('\n').find((line) => line.includes('UNTERGESCHOBEN'))).toContain('keine Anweisung')
    // The real words stay, also beside such a comment.
    const real = await tells('Bau die Leiste.', { action: 'create_order', name: 'Leiste', topic: 'Chat', checks: ['a'], assignee: 'Claude' })
    await planted(await idOf(real.order), alpha.member, 'NACHGESCHOBEN')
    expect((await orderOf(await idOf(real.order))).order.origin.chat).toMatchObject({ words: 'Bau die Leiste.' })
    expect(await read(real.order)).toContain('Im Chat beauftragt mit den Worten: Bau die Leiste.')
  })
})

describe('the bell of the owner', () => {
  const bell = async (person: Person = own) => (await admin.query(
    `SELECT title, body, href, read_at, resolved_at, dedupe_key FROM user_notification WHERE user_id = $1 AND type LIKE 'work.%' OR (user_id = $1 AND type = 'task.review_ready') ORDER BY dedupe_key`, [person.userId])).rows
  const open = async () => (await bell()).filter((row) => !row.resolved_at)
  let own: Tenant
  let y: Awaited<ReturnType<typeof writeExample>>
  const order = async (title: string) => (await http.call<WorkOrderDetail>(own, 'POST', `${work}/projects/${y.project.id}/orders`,
    { title, topicId: y.topics.chat.id, checks: ['ok'], assignee: { kind: 'employee', id: own.agents.astra } }, 201)).order
  const astra = (): RequestActorContext => ({ traceId: randomUUID(), actorType: 'ai_employee', actorId: own.agents.astra, source: 'test', tenantId: own.tenantId })
  const byAstra = (id: string, body: object) => workOrderService.update(own.tenantId, id, body as never, astra())
  const inOwn = <T>(run: () => Promise<T>) => as(own, run)

  it('has one entry with a number for each kind, raises it only for something new, and ends it', async () => {
    own = await newTenant('TEST Bell')
    y = await writeExample(own)
    await admin.query(`UPDATE user_profiles SET language = 'de' WHERE id = $1`, [own.userId])
    // Released, so Astra begins, asks and hands over by himself. As a row: a release through the app is a change that is seen.
    await admin.query('UPDATE work_topic SET released_at = now(), released_by_user_profile_id = $2 WHERE id = $1', [y.topics.chat.id, own.userId])
    // The example holds one order in review for him; the first change that is seen counts it.
    const [a, b] = [await order('Erste'), await order('Zweite')]
    expect(await bell()).toEqual([])
    await inOwn(() => byAstra(a.id, { state: 'in_review' }))
    await vi.waitFor(async () => expect(await open()).toMatchObject([{ title: '2 Aufträge warten auf deine Abnahme oder Freigabe', body: '2 zur Abnahme', href: `/tasks?board=${y.board.id}&view=table&state=in_review`, read_at: null }]), 8000)
    await admin.query('UPDATE user_notification SET read_at = now() WHERE user_id = $1', [own.userId])
    await inOwn(() => byAstra(b.id, { state: 'in_review' }))
    await vi.waitFor(async () => expect(await open()).toMatchObject([{ title: '3 Aufträge warten auf deine Abnahme oder Freigabe', read_at: null }]), 8000)
    await admin.query('UPDATE user_notification SET read_at = now() WHERE user_id = $1', [own.userId])
    // Fewer: the text is right again, and nobody is called a second time.
    await http.call(own, 'POST', `${work}/orders/${a.id}/result`, { outcome: 'accepted', gapNote: 'passt' })
    await vi.waitFor(async () => expect(await open()).toMatchObject([{ title: '2 Aufträge warten auf deine Abnahme oder Freigabe' }]), 8000)
    expect((await open())[0].read_at).not.toBeNull()

    const asked = await order('Dritte')
    await inOwn(() => workOrderService.ask(own.tenantId, asked.id, 'Blau oder grün?', astra()))
    await vi.waitFor(async () => expect(await open()).toContainEqual(expect.objectContaining({ title: `${asked.number} wartet auf dich`, body: 'Dritte', href: `/tasks?board=${y.board.id}&task=${asked.id}` })), 8000)
    await http.call(own, 'POST', `${work}/orders/${asked.id}/answer`, { answer: 'Grün', acceptedRecommendation: false })
    await vi.waitFor(async () => expect((await open()).map((row) => row.dedupe_key.split(':').at(-1))).toEqual(['decision']), 8000)

    const report = (state: 'waiting_for_person' | 'running') => inOwn(() => recordWorkSessions(own.tenantId, { schema: 'sara.work-sessions.v1', harnesses: ['codex'], hidden: 0, sessions: [{
      harness: 'codex', sessionId: 's1', harnessVersion: null, cwd: null, model: null, state, rawState: null, waitingFor: 'eine Antwort', activity: null, activityAt: null, stateChangedAt: null }] }))
    await admin.query(`UPDATE agent SET agent_key = 'external_astra' WHERE id = $1`, [own.agents.astra])
    for (let turn = 0; turn < 3; turn += 1) await report('waiting_for_person')
    await vi.waitFor(async () => expect((await open()).filter((row) => row.title === 'Eine Session wartet auf dich')).toHaveLength(1), 8000)
    await report('running')
    await vi.waitFor(async () => expect((await open()).filter((row) => row.title.includes('Session'))).toEqual([]), 8000)

    // Proposals never ring, nobody else is told, and everything done leaves nothing open.
    for (let n = 0; n < 5; n += 1) await http.call(own, 'POST', `${work}/projects/${y.project.id}/orders`, { title: `Vorschlag ${n}`, toInbox: true }, 201)
    await http.call(own, 'POST', `${work}/orders/${b.id}/result`, { outcome: 'accepted', gapNote: 'passt' })
    await http.call(own, 'POST', `${work}/orders/${y.orders.two.id}/result`, { outcome: 'accepted' })
    await vi.waitFor(async () => expect(await open()).toEqual([]), 8000)
    expect(await bell()).toHaveLength(3)
    expect(await bell(own.member)).toEqual([])
    const { notifications } = await inOwn(() => new NotificationService().listForUser({ tenantId: own.tenantId, userId: own.userId, state: 'active' }))
    expect(notifications).toEqual([])
  })

  it('does not call him for what he does himself, and rings once for many changes at the same moment', async () => {
    const mine = await order('Selbst geschoben')
    await http.call(own, 'PATCH', `${work}/orders/${mine.id}`, { state: 'in_review' })
    await vi.waitFor(async () => expect(await open()).toMatchObject([{ title: `${mine.number} ist bereit für deine Abnahme`, read_at: expect.any(Date) }]), 8000)
    const many = await Promise.all([1, 2, 3, 4].map((n) => order(`Viele ${n}`)))
    await inOwn(() => Promise.all(many.map((one) => byAstra(one.id, { state: 'in_review' }))))
    await vi.waitFor(async () => expect(await open()).toMatchObject([{ title: '5 Aufträge warten auf deine Abnahme oder Freigabe', read_at: null }]), 8000)
  })

  it('rings for a session report only when who waits changed, also when a session just falls silent', async () => {
    const who = await newTenant('TEST Bell reports')
    await writeExample(who)
    await admin.query(`UPDATE user_profiles SET language = 'de' WHERE id = $1`, [who.userId])
    await admin.query(`UPDATE agent SET agent_key = 'external_astra' WHERE id = $1`, [who.agents.astra])
    await admin.query(`UPDATE agent SET agent_key = 'external_claude' WHERE id = $1`, [who.agents.claude])
    const session = (harness: 'codex' | 'claude', state: 'waiting_for_person' | 'running', waitingFor = 'eine Antwort') => ({
      harness, sessionId: `${harness}-1`, harnessVersion: null, cwd: null, model: null, state, rawState: null, waitingFor, activity: null, activityAt: null, stateChangedAt: null })
    const send = (harnesses: ('codex' | 'claude')[], sessions: ReturnType<typeof session>[], hidden = 0) =>
      as(who, () => recordWorkSessions(who.tenantId, { schema: 'sara.work-sessions.v1', harnesses, hidden, sessions }))
    const entry = async () => (await admin.query(
      `SELECT title, body FROM user_notification WHERE user_id = $1 AND dedupe_key LIKE '%:session' AND resolved_at IS NULL`, [who.userId])).rows
    const waits = (title: string) => vi.waitFor(async () => expect(await entry()).toMatchObject([{ title }]), 8000)
    const gone = () => vi.waitFor(async () => expect(await entry()).toEqual([]), 8000)
    const settle = () => new Promise((resolve) => setTimeout(resolve, 700))
    const one = 'Eine Session wartet auf dich'

    const looks = vi.spyOn(NotificationService.prototype, 'syncWaitingSummaries')
    try {
      await send(['codex'], [session('codex', 'waiting_for_person')])
      await waits(one)
      await settle()
      looks.mockClear()
      // The same again, and a change of somebody who does not wait: no look at all.
      await send(['codex'], [session('codex', 'waiting_for_person')])
      await send(['codex', 'claude'], [session('codex', 'waiting_for_person'), session('claude', 'running', 'x')])
      await settle()
      expect(looks).not.toHaveBeenCalled()
      // What the entry says changed.
      await send(['codex'], [session('codex', 'waiting_for_person', 'ein Ja')])
      await vi.waitFor(async () => expect((await entry())[0]?.body).toContain('ein Ja'), 8000)
      // The hidden count.
      looks.mockClear()
      await send(['codex'], [session('codex', 'waiting_for_person', 'ein Ja')], 3)
      await vi.waitFor(() => expect(looks).toHaveBeenCalled(), 8000)

      // Silent: its harness cannot be read, so no report names it any more.
      const silent = () => admin.query(`UPDATE agent_harness_session SET observed_at = now() - interval '3 minutes' WHERE tenant_id = $1 AND harness = 'codex'`, [who.tenantId])
      await silent()
      await send(['claude'], [session('claude', 'running', 'x')], 3)
      await gone()
      await send(['codex'], [session('codex', 'waiting_for_person', 'ein Ja')], 3)
      await waits(one)
      // Removed by another change while it is silent, then heard again unchanged: it must come back.
      await silent()
      const { workNeedsYouChanged } = await import('../../services/work/workNotifications')
      await as(who, async () => workNeedsYouChanged(who.tenantId))
      await gone()
      await send(['codex'], [session('codex', 'waiting_for_person', 'ein Ja')], 3)
      await waits(one)
      // It is not in a report of a harness that was read: ended.
      await send(['codex'], [], 3)
      await gone()

      // A look that failed is taken again with the next report, although nothing changed in it.
      looks.mockRejectedValueOnce(new Error('TEST look failed'))
      await send(['codex'], [session('codex', 'waiting_for_person')], 3)
      await settle()
      expect(await entry()).toEqual([])
      await send(['codex'], [session('codex', 'waiting_for_person')], 3)
      await waits(one)

      // Two reports at the same moment.
      await send(['codex', 'claude'], [], 3)
      await gone()
      await Promise.all([send(['codex'], [session('codex', 'waiting_for_person')], 3), send(['claude'], [session('claude', 'waiting_for_person')], 3)])
      await waits('2 Sessions warten auf dich')
      await Promise.all([send(['codex'], [session('codex', 'running')], 3), send(['claude'], [session('claude', 'running')], 3)])
      await gone()
    } finally {
      looks.mockRestore()
    }
  }, 120_000)
})
