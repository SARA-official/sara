import { randomUUID } from 'node:crypto'
import type { WorkOrderDetail } from '@sara/contracts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../config/database'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import type { RequestActorContext } from '../../services/logging/types'
import { taskService } from '../../services/TaskService'
import { workOrderService } from '../../services/work/WorkOrderService'
import { workTopicService } from '../../services/work/WorkTopicService'
import { hatService } from '../../services/HatService'
import { boardTaskStatusService } from '../../services/BoardTaskStatusService'
import { initiativeDeliverableService } from '../../services/InitiativeDeliverableService'
import { findStartRefusal } from '../../services/work/orderStart'
import { admin, insert, newApp, newGuest, newTenant, writeExample, type Person, type Tenant } from './work-fixture'

/** What waits for the owner is decided by him: not by SARA, an employee, or somebody with his login. */
let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
let beta: Tenant
let x: Awaited<ReturnType<typeof writeExample>>
let question: string
const work = '/api/work'

beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST Owner decides')
  beta = await newTenant('TEST Owner decides foreign')
  x = await writeExample(alpha)
  await writeExample(beta)
  // As on every real workspace; without it the CoreEngine refuses the tools for another reason.
  const { policyService } = await import('../../services/PolicyService')
  await asRun(() => policyService.ensureDefaultPolicy(alpha.tenantId))
  question = (await insert('tag', { tenant_id: alpha.tenantId, name: 'Frage an den Eigentümer' })).id
  await http.call(alpha, 'POST', `/api/boards/${x.board.id}/statuses`, { status_group: 'inbox', label: 'Eingang' }, 201)
})
afterAll(async () => {
  await http.app.close()
  await closeDatabase()
  await admin.end()
})

const newOrder = async (body: object, person: Person = alpha) =>
  (await http.call<WorkOrderDetail>(person, 'POST', `${work}/projects/${x.project.id}/orders`, { topicId: x.topics.chat.id, checks: ['Prüfung'], ...body }, 201)).order.id
const releasedTopic = async (name: string) => {
  const { topic } = await http.call(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name }, 201)
  await http.call(alpha, 'POST', `${work}/topics/${topic.id}/release`, { released: true })
  return topic.id as string
}
const patch = (id: string, body: object) => http.call<WorkOrderDetail>(alpha, 'PATCH', `${work}/orders/${id}`, body)

/** Everything of an order somebody could have changed. */
const everything = async (id: string) => (await admin.query(
  `SELECT row_to_json(t) AS task, (SELECT json_agg(tag_id ORDER BY tag_id) FROM task_tag WHERE task_id = t.id) AS tags,
     (SELECT json_agg(c ORDER BY id) FROM task_acceptance_criterion c WHERE task_id = t.id) AS checks,
     (SELECT count(*) FROM delivery_acceptance_decision d WHERE d.task_id = t.id) AS decisions
   FROM (SELECT * FROM task WHERE id = $1) t`, [id])).rows[0]
const updatedAt = async (id: string) =>
  (await admin.query(`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM task WHERE id = $1`, [id])).rows[0].at as string

const waiting: Record<string, () => Promise<string>> = {
  'in the Eingang': () => newOrder({ title: 'Vorschlag', toInbox: true }),
  'with an open question': async () => {
    const id = await newOrder({ title: 'Frage' })
    await patch(id, { tags: [question] })
    return id
  },
  'waiting for him': async () => {
    const id = await newOrder({ title: 'Wartet' })
    await patch(id, { state: 'waiting', waitingOn: 'Fabian', waitingFor: { kind: 'person', id: alpha.userId } })
    return id
  },
  'in review for him': async () => {
    const id = await newOrder({ title: 'Zur Abnahme' })
    await patch(id, { state: 'in_review' })
    return id
  },
  'accepted by an employee': async () => {
    const { order, checks } = await http.call<WorkOrderDetail>(alpha, 'POST', `${work}/projects/${x.project.id}/orders`,
      { title: 'Zur Freigabe', topicId: x.topics.chat.id, checks: ['Prüfung'], acceptorAgentId: alpha.agents.claude }, 201)
    await patch(order.id, { state: 'in_review' })
    await insert('task_result', { id: randomUUID(), tenant_id: alpha.tenantId, task_id: order.id, result_type: 'markdown', status: 'final', title: 'Fertig', content: 'Fertig', created_by_agent_id: alpha.agents.astra })
    await admin.query(`UPDATE task_acceptance_criterion SET met = true, evidence_text = 'Bild' WHERE id = $1`, [checks[0]!.id])
    await asRun(() => workOrderService.result(alpha.tenantId, order.id, { outcome: 'accepted' }, employee(alpha.agents.claude)))
    return order.id
  },
}

const employee = (agentId: string): RequestActorContext =>
  ({ traceId: randomUUID(), actorType: 'ai_employee', actorId: agentId, source: 'test', tenantId: alpha.tenantId })
/** As a run of an employee: tenant context without a login. */
const asRun = <T>(work: () => Promise<T>) =>
  runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId: alpha.userId, tenantRole: 'admin', isPlatformAdmin: false }, work)

/** SARA's own tools; `chat` is the owner's own chat, where some tools act in his name. */
async function tool(agentId: string, toolName: string, payload: object, chat = false): Promise<string> {
  // After the routes: loaded first, the executor and the CoreEngine import each other half-finished.
  const { executeCanonicalAgentTool } = await import('../../ai-employees/canonical/tools/executor')
  const call = randomUUID()
  const session = await insert('agent_session', { id: randomUUID(), tenant_id: alpha.tenantId, session_type: 'task', source_entity_type: 'task', source_entity_id: randomUUID(), agent_id: agentId })
  const run = await insert('agent_session_run', { id: randomUUID(), session_id: session.id, tenant_id: alpha.tenantId })
  try {
    return await asRun(() => executeCanonicalAgentTool({
      tenantId: alpha.tenantId, userId: alpha.userId, agentId, toolName, payload,
      runtime: {
        sessionId: session.id, runId: run.id, toolCallId: call,
        ...(chat ? { chatThreadId: randomUUID(), chatTurnId: randomUUID(), readSurface: 'chat' } : {}),
      },
    } as any, getDatabase()))
  } catch (error) {
    return `THROWN ${error instanceof Error ? error.message : String(error)}`
  }
}

describe('orders waiting for the owner', () => {
  for (const [name, make] of Object.entries(waiting)) {
    it(`${name}: no employee changes one through a tool or a service`, async () => {
      const id = await make()
      const before = await everything(id)
      const other = await insert('task_board', { tenant_id: alpha.tenantId, name: 'Woanders', owner_type: 'initiative', initiative_id: x.project.id })
      for (const agentId of [alpha.agents.sara, alpha.agents.astra]) {
        for (const chat of [false, true]) {
          const attempts: Array<[string, string]> = [
            ['task_update', await tool(agentId, 'task_update', { task_id: id, priority: 'low' }, chat)],
            ['task_update board', await tool(agentId, 'task_update', { task_id: id, board_id: other.id }, chat)],
            ['task_delete', await tool(agentId, 'task_delete', { task_id: id }, chat)],
          ]
          for (const status of ['in_progress', 'done', 'cancelled', 'todo']) {
            attempts.push([`task_status_move ${status}`, await tool(agentId, 'task_status_move',
              { task_ids: [id], status, expected_task_updated_at_by_task_id: { [id]: await updatedAt(id) } }, chat)])
          }
          for (const [which, answer] of attempts) expect(answer, `${which} chat=${chat}`).not.toMatch(/"status":"(updated|deleted|success)"|^OK/u)
          // Without a real chat run the chat surface refuses even earlier; what a chat tool ends in, a
          // write in the owner's name without him, is called on the service below.
          if (!chat) expect(attempts.filter(([, answer]) => answer.includes('waits for a decision of its owner')).map(([which]) => which), JSON.stringify(attempts))
            .toEqual(expect.arrayContaining([
              // The others stop at an earlier barrier here: closing needs a result, deleting a mandate of the area.
              'task_update', 'task_update board', 'task_status_move in_progress', 'task_status_move cancelled',
            ]))
        }
        const actor = employee(agentId)
        const services: Record<string, () => Promise<unknown>> = {
          accept: () => workOrderService.result(alpha.tenantId, id, { outcome: 'accepted', gapNote: 'passt schon' }, actor),
          cancel: () => workOrderService.result(alpha.tenantId, id, { outcome: 'cancelled', reason: 'weg' }, actor),
          faulty: () => workOrderService.result(alpha.tenantId, id, { outcome: 'faulty', reason: 'weg', followUp: { title: 'neu' } }, actor),
          rewrite: () => workOrderService.update(alpha.tenantId, id, { title: 'anders', why: 'anders' }, actor),
          retag: () => workOrderService.update(alpha.tenantId, id, { tags: [x.tag.id] }, actor),
          move: () => workOrderService.update(alpha.tenantId, id, { topicId: x.topics.ui.id }, actor),
          acceptor: () => workOrderService.update(alpha.tenantId, id, { acceptorAgentId: agentId }, actor),
          answer: () => workOrderService.answer(alpha.tenantId, id, { answer: 'Ja', acceptedRecommendation: true }, actor),
          inbox: () => workOrderService.inbox(alpha.tenantId, id, { action: 'accept' }, actor),
          drop: () => workOrderService.inbox(alpha.tenantId, id, { action: 'dismiss' }, actor),
          sendBack: () => workOrderService.sendBack(alpha.tenantId, id, 'nein', actor),
          remove: () => taskService.delete(id, alpha.tenantId, actor),
          stop: () => taskService.stopTaskTree(id, alpha.tenantId, actor, { archive: true }),
          check: () => taskService.updateAcceptanceCriterion(alpha.tenantId, id, before.checks[0].id, { met: true }, actor),
          leave: () => taskService.update(id, { initiativeId: null }, actor, alpha.tenantId),
          release: () => workTopicService.release(alpha.tenantId, x.topics.chat.id, true, actor),
        }
        for (const [which, attempt] of Object.entries(services)) {
          await expect(asRun(attempt), which).rejects.toMatchObject({
            code: expect.stringMatching(/^(WORK_WAITS_FOR_OWNER|WORK_OWNER_ONLY|TASK_REVIEW_FORBIDDEN|WORK_ORDER_NOT_IN_REVIEW)$/u),
          })
        }
        // In the owner's name, but without him: a scheduled automation, or SARA with his user id.
        await expect(asRun(() => taskService.delete(id, alpha.tenantId, { ...actor, actorType: 'user', actorId: alpha.userId })))
          .rejects.toMatchObject({ code: 'WORK_WAITS_FOR_OWNER' })
      }
      expect(await everything(id)).toEqual(before)

      // Reading, commenting and recommending stay.
      await asRun(() => taskService.createComment({ taskId: id, tenantId: alpha.tenantId, body: 'Ich empfehle: annehmen.', authorAgentId: alpha.agents.sara }))
      expect((await admin.query('SELECT count(*)::int AS n FROM task_comment WHERE task_id = $1', [id])).rows[0].n).toBe(1)
    })

    it(`${name}: another member does not settle it, the owner does`, async () => {
      const id = await make()
      const before = await everything(id)
      for (const [method, url, body] of [
        ['POST', `${work}/orders/${id}/result`, { outcome: 'accepted', gapNote: 'egal' }],
        ['POST', `${work}/orders/${id}/result`, { outcome: 'cancelled', reason: 'weg' }],
        // Where an employee is named already, a member may name another one; that decides nothing for the owner.
        ...(name === 'accepted by an employee' ? [] : [['PATCH', `${work}/orders/${id}`, { acceptorAgentId: alpha.agents.astra }] as const]),
        ['PATCH', `/api/tasks/${id}`, { status: 'in_progress' }],
      ] as const) await http.refused(alpha.member, method, url, body, 403)
      expect(await http.refused(alpha.member, 'DELETE', `/api/tasks/${id}`, undefined, 400)).toBe('WORK_WAITS_FOR_OWNER')
      expect(await everything(id)).toEqual(before)
      const settled = await http.call<WorkOrderDetail>(alpha, 'POST', `${work}/orders/${id}/result`, { outcome: 'accepted', gapNote: 'reicht' })
      expect(settled.order.state).toBe('finished')
      // Nor is his decision undone by an employee.
      await expect(asRun(() => taskService.update(id, { status: 'todo' }, employee(alpha.agents.sara), alpha.tenantId))).rejects.toMatchObject({ code: 'WORK_WAITS_FOR_OWNER' })
    })
  }

  it('an employee works on released orders as before and hands them over', async () => {
    const topicId = await releasedTopic('Arbeit frei')
    const id = await newOrder({ title: 'Arbeit', topicId, assignee: { kind: 'employee', id: alpha.agents.astra } })
    const check = (await everything(id)).checks[0].id
    const actor = employee(alpha.agents.astra)
    await asRun(async () => {
      await taskService.update(id, { status: 'in_progress' }, actor, alpha.tenantId)
      await workOrderService.update(alpha.tenantId, id, { tags: [question] }, actor)
      await taskService.updateAcceptanceCriterion(alpha.tenantId, id, check, { evidence_text: 'Bild' }, actor)
    })
    await http.call(alpha, 'POST', `${work}/orders/${id}/answer`, { answer: 'Ja', acceptedRecommendation: true })
    await asRun(() => taskService.update(id, { status: 'review' }, actor, alpha.tenantId))
    expect((await everything(id)).task).toMatchObject({ status: 'review', outcome: null })
    // The tools do the same as long as nothing waits for the owner.
    const free = await newOrder({ title: 'Frei', topicId })
    expect(await tool(alpha.agents.sara, 'task_update', { task_id: free, priority: 'high' })).toContain('"status":"updated"')
    expect(await tool(alpha.agents.sara, 'task_status_move', { task_ids: [free], status: 'in_progress', expected_task_updated_at_by_task_id: { [free]: await updatedAt(free) } })).toMatch(/^OK/u)
  })

  it('an employee who asked may ask more, but not take the question back', async () => {
    const id = await waiting['waiting for him']!()
    await patch(id, { tags: [question] })
    const { status_id: statusId } = (await everything(id)).task
    const ask = (waitingReason: string, tagIds: string[]) => asRun(() => taskService.update(id,
      { statusId, waitingReason, tagIds, order: { waitingFor: { type: 'user_profile', id: alpha.userId } } }, employee(alpha.agents.astra), alpha.tenantId))
    await ask('Fabian und noch etwas', [question])
    expect((await everything(id)).task.waiting_reason).toBe('Fabian und noch etwas')
    await expect(ask('Hat sich erledigt', [question])).rejects.toMatchObject({ code: 'WORK_WAITS_FOR_OWNER' })
    await expect(ask('Fabian und noch etwas mehr', [])).rejects.toMatchObject({ code: 'WORK_WAITS_FOR_OWNER' })
  })

  it('goes on once he has commented on what waited for him', async () => {
    const id = await waiting['waiting for him']!()
    await http.call(alpha, 'POST', `/api/tasks/${id}/comments`, { body: 'Mach weiter' }, 201)
    await asRun(() => taskService.update(id, { status: 'in_progress' }, employee(alpha.agents.astra), alpha.tenantId))
    expect((await everything(id)).task.status).toBe('in_progress')
  })

  it('the named employee accepts his order and nobody else does', async () => {
    const id = await newOrder({ title: 'Technik' })
    await patch(id, { acceptorAgentId: alpha.agents.claude, state: 'in_review' })
    const check = (await everything(id)).checks[0].id
    await http.call(alpha, 'PATCH', `/api/tasks/${id}/criteria/${check}`, { met: true, evidence_text: 'Beleg' })
    await insert('task_result', { id: randomUUID(), tenant_id: alpha.tenantId, task_id: id, result_type: 'text', title: 'Ergebnis', content: 'fertig', status: 'final', created_by_agent_id: alpha.agents.astra })
    const accept = (agentId: string) => asRun(() => taskService.update(id, { status: 'done' }, employee(agentId), alpha.tenantId))
    await expect(accept(alpha.agents.sara)).rejects.toMatchObject({ code: 'WORK_WAITS_FOR_ACCEPTANCE' })
    await expect(accept(alpha.agents.astra)).rejects.toMatchObject({ code: 'WORK_WAITS_FOR_ACCEPTANCE' })
    expect(await http.refused(alpha.member, 'POST', `${work}/orders/${id}/result`, { outcome: 'accepted' }, 403)).toBe('WORK_COMMENTS_ONLY')
    await accept(alpha.agents.claude)
    expect((await everything(id)).task).toMatchObject({ outcome: 'accepted' })
  })

  it('nobody but the owner hands his acceptance on by naming somebody or changing the Thema', async () => {
    const topic = await http.call(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Technik' }, 201)
    await http.call(alpha, 'PATCH', `${work}/topics/${topic.topic.id}`, { rowVersion: topic.topic.rowVersion, acceptorAgentId: alpha.agents.claude })
    const id = await newOrder({ title: 'Umhängen' })
    for (const input of [{ topicId: topic.topic.id }, { acceptorAgentId: alpha.agents.astra }]) {
      await expect(asRun(() => workOrderService.update(alpha.tenantId, id, input, employee(alpha.agents.astra)))).rejects.toMatchObject({ code: 'WORK_OWNER_ONLY' })
      expect(await http.refused(alpha.member, 'PATCH', `${work}/orders/${id}`, input, 403)).toBe('WORK_COMMENTS_ONLY')
    }
    await expect(asRun(() => workTopicService.update(alpha.tenantId, x.topics.chat.id, { acceptorAgentId: alpha.agents.astra }, employee(alpha.agents.astra)))).rejects.toMatchObject({ code: 'WORK_OWNER_ONLY' })
    expect(await http.refused(alpha.member, 'POST', `${work}/projects/${x.project.id}/orders`, { title: 'x', acceptorAgentId: alpha.agents.astra }, 403)).toBe('WORK_OWNER_ONLY')
    expect((await patch(id, { topicId: topic.topic.id })).order.acceptor).toMatchObject({ kind: 'employee' })
  })

  it('leaves another tenant nothing to decide', async () => {
    const id = await waiting['in review for him']!()
    expect(await http.refused(beta, 'POST', `${work}/orders/${id}/result`, { outcome: 'accepted' }, 404)).toBe('WORK_ORDER_NOT_FOUND')
  })
})

describe('a guest who works with the data of the owner', () => {
  const steps = async (): Promise<Array<['POST', string, object]>> => [
    ['POST', `${work}/orders/${await waiting['with an open question']!()}/answer`, { answer: 'Ja', acceptedRecommendation: true }],
    ['POST', `${work}/orders/${await waiting['in review for him']!()}/result`, { outcome: 'accepted', gapNote: 'reicht' }],
    ['POST', `${work}/orders/${await waiting['in the Eingang']!()}/inbox`, { action: 'accept' }],
    ['POST', `${work}/topics/${x.topics.chat.id}/release`, { released: true }],
    ['POST', `${work}/milestones/${x.milestone.id}/release`, { released: true }],
  ]

  it('does not decide for him; he himself does', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const all = await steps()
    const orders = all.slice(0, 3).map(([, url]) => url.split('/')[4]!)
    const before = await Promise.all(orders.map(everything))
    for (const [method, url, body] of all) expect(await http.refused(guest, method, url, body, 403), url).toBe('OWN_STEP_REFUSED')
    for (const id of orders) {
      expect(await http.refused(guest, 'PATCH', `/api/tasks/${id}`, { status: 'cancelled' }, 403)).toBe('OWN_STEP_REFUSED')
      expect(await http.refused(guest, 'DELETE', `/api/tasks/${id}`, undefined, 400)).toBe('OWN_STEP_REFUSED')
    }
    expect(await Promise.all(orders.map(everything))).toEqual(before)
    for (const [method, url, body] of all) await http.call(alpha, method, url, body)
  })

  it('lets no held order go on without the right to decide, also not under another task; the owner does', async () => {
    const [guest, may] = [await newGuest(alpha, alpha.agents.astra), await newGuest(alpha, alpha.agents.claude, { decide: true })]
    const control = async (id: string) => (await admin.query('SELECT control_state FROM task WHERE id = $1', [id])).rows[0].control_state
    const heldOrder = async () => {
      const id = await newOrder({ title: 'Gehalten' })
      // As SARA leaves an order of his chat.
      await admin.query(`UPDATE task SET control_state = 'paused', paused_at = now(), origin_kind = 'conversation', origin_ref = $2 WHERE id = $1`, [id, randomUUID()])
      return id
    }
    const [one, two] = [await heldOrder(), await heldOrder()]
    const above = await http.call(guest, 'POST', '/api/tasks', { title: 'Darüber' }, 201)
    await admin.query('UPDATE task SET parent_task_id = $2 WHERE id = $1', [two, above.id])
    for (const id of [one, above.id]) expect(await http.refused(guest, 'POST', `/api/tasks/${id}/resume`, {}, 403)).toBe('OWN_STEP_REFUSED')
    await http.app.inject({ method: 'POST', url: `/api/tasks/${one}/resume`, payload: {}, headers: alpha.member.headers })
    await expect(asRun(() => taskService.resumeTaskTree(one, alpha.tenantId, employee(alpha.agents.sara)))).rejects.toMatchObject({ code: 'WORK_OWNER_ONLY' })
    expect([await control(one), await control(two)]).toEqual(['paused', 'paused'])
    await http.call(alpha, 'POST', `/api/tasks/${one}/resume`, {})
    await http.call(may, 'POST', `/api/tasks/${two}/resume`, {})
    expect([await control(one), await control(two)]).toEqual(['active', 'active'])
    // An ordinary task goes on for everybody, as before.
    const ordinary = await http.call(guest, 'POST', '/api/tasks', { title: 'Gewöhnlich' }, 201)
    for (const step of ['pause', 'resume']) await http.call(guest, 'POST', `/api/tasks/${ordinary.id}/${step}`, {})
  })

  it('decides when he allows it, and his name stands with the decision', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra, { decide: true })
    const [answer, result] = await steps()
    await http.call(guest, ...answer!)
    const answered = await http.call<WorkOrderDetail>(alpha, 'GET', answer![1].replace('/answer', ''))
    expect(answered.order.answer!.text).toBe('Ja\n\n(von Astra, Gast)')
    await http.call(guest, ...result!)
    const decided = await admin.query('SELECT decided_by_agent_id, decided_by_user_profile_id FROM delivery_acceptance_decision WHERE task_id = $1', [result![1].split('/')[4]])
    expect(decided.rows).toEqual([{ decided_by_agent_id: alpha.agents.astra, decided_by_user_profile_id: null }])
  })

  it('writes under his own name: task, comment, Stand, proof and history', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const task = await http.call(guest, 'POST', '/api/tasks', { title: 'Vom Gast' }, 201)
    await http.call(guest, 'POST', `/api/tasks/${task.id}/comments`, { body: 'Gesehen' }, 201)
    const check = await http.call(guest, 'POST', `/api/tasks/${task.id}/criteria`, { text: 'p', evidence_text: 'Bild' }, 201)
    const row = (await admin.query(`SELECT t.created_by_agent_id, t.created_by_user_profile_id, c.author_agent_id, c.author_user_profile_id, k.evidence_by_agent_id
      FROM task t JOIN task_comment c ON c.task_id = t.id JOIN task_acceptance_criterion k ON k.id = $2 WHERE t.id = $1`, [task.id, check.id])).rows
    const astra = alpha.agents.astra
    expect(row).toEqual([{ created_by_agent_id: astra, created_by_user_profile_id: null, author_agent_id: astra, author_user_profile_id: null, evidence_by_agent_id: astra }])
    const history = await admin.query(`SELECT DISTINCT actor_type, actor_id FROM audit_activity WHERE entity_id::text = $1 AND entity_type = 'task'`, [task.id])
    expect(history.rows).toEqual([{ actor_type: 'ai_employee', actor_id: astra }])
    // An order of an employee is a proposal, also when he comes through the app.
    const order = await http.call<WorkOrderDetail>(guest, 'POST', `${work}/projects/${x.project.id}/orders`, { title: 'Fund', topicId: x.topics.chat.id }, 201)
    expect(order.order).toMatchObject({ state: 'inbox', createdBy: { kind: 'employee', name: 'Astra' } })
    const stand = await http.call(guest, 'POST', `${work}/topics/${x.topics.chat.id}/stand`, { body: 'Stand vom Gast', baseVersion: 0 }, 201)
    expect(stand.stand.by).toMatchObject({ kind: 'employee', name: 'Astra' })
  })
})

describe('who creates orders that may start', () => {
  const orders = () => `${work}/projects/${x.project.id}/orders`
  const state = async (id: string) => (await http.call<WorkOrderDetail>(alpha, 'GET', `${work}/orders/${id}`)).order.state
  const column = async (id: string) => (await admin.query(`SELECT s.status_group, t.review_state FROM task t LEFT JOIN task_board_status s ON s.id = t.status_id WHERE t.id = $1`, [id])).rows[0]
  /** SARA writes down in a chat what this person has ordered; he is not signed in at that moment. */
  const inChat = (userId: string) => asRun(() => workOrderService.create(alpha.tenantId, x.project.id, { title: 'Im Chat', milestoneId: x.milestone.id, checks: ['a'] },
    { traceId: randomUUID(), source: 'canonical-agent', actorType: 'user', actorId: userId, tenantId: alpha.tenantId }, { boardId: x.board.id }))
  const proposal = { status_group: 'inbox', review_state: 'not_reviewed' }

  beforeAll(async () => {
    await admin.query('UPDATE initiative_deliverable SET released_at = now(), released_by_user_profile_id = $2 WHERE id = $1', [x.milestone.id, alpha.userId])
  })

  it('the owner, and SARA for him; every other member lands in the Eingang, also in a released milestone', async () => {
    const wish = { title: 'Wunsch', milestoneId: x.milestone.id, checks: ['a'] }
    expect((await http.call<WorkOrderDetail>(alpha, 'POST', orders(), wish, 201)).order.state).toBe('open')
    const { order } = await http.call<WorkOrderDetail>(alpha.member, 'POST', orders(), { ...wish, assignee: { kind: 'employee', id: alpha.agents.claude } }, 201)
    expect(order).toMatchObject({ state: 'inbox', createdBy: { kind: 'person', name: 'Test Member' }, milestone: { id: x.milestone.id } })
    expect(await column(order.id)).toEqual(proposal)
    // He cannot take it out himself, neither by review nor by dragging the card; the owner can.
    expect(await http.refused(alpha.member, 'POST', `${work}/orders/${order.id}/inbox`, { action: 'accept' }, 403)).toBe('WORK_WAITS_FOR_OWNER')
    await http.call(alpha.member, 'PATCH', `/api/tasks/${order.id}`, { status: 'todo' }, 403)
    expect(await state(order.id)).toBe('inbox')
    await http.call(alpha, 'POST', `${work}/orders/${order.id}/inbox`, { action: 'accept' })
    expect(await state(order.id)).toBe('open')
    expect(await state((await inChat(alpha.userId)).id)).toBe('open')
    expect(await state((await inChat(alpha.member.userId)).id)).toBe('inbox')
  })
  it('the same through the board with a column chosen, as a copy, and by moving a task into the project', async () => {
    const card = await http.call(alpha.member, 'POST', '/api/tasks', { title: 'Karte', board_id: x.board.id, status: 'in_progress' }, 201)
    expect(await column(card.id)).toEqual(proposal)
    const source = await newOrder({ title: 'Original' })
    const copy = await http.call(alpha.member, 'POST', `/api/tasks/${source}/clone`, {}, 201)
    expect(await column(copy.id)).toEqual(proposal)
    expect(await state((await http.call(alpha, 'POST', `/api/tasks/${source}/clone`, {}, 201)).id)).toBe('open')
    const move = async (person: Person) => {
      const task = await http.call(person, 'POST', '/api/tasks', { title: 'Gewöhnlich' }, 201)
      await http.call(person, 'PATCH', `/api/tasks/${task.id}`, { initiative_id: x.project.id, board_id: x.board.id })
      return column(task.id)
    }
    expect(await move(alpha.member)).toEqual(proposal)
    expect((await move(alpha)).review_state).not.toBe('not_reviewed')
    // An ordinary task of a member stays what it was.
    const ordinary = await http.call(alpha.member, 'POST', '/api/tasks', { title: 'Einkaufen', status: 'in_progress' }, 201)
    expect((await column(ordinary.id)).review_state).toBeNull()
  })
  it('guests and employees as before: a proposal', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra, { decide: true })
    for (const person of [guest, await newGuest(alpha, alpha.agents.claude, { sees: 'shared' })]) {
      expect((await http.call<WorkOrderDetail>(person, 'POST', orders(), { title: 'Vom Gast', milestoneId: x.milestone.id, checks: ['a'] }, 201)).order.state).toBe('inbox')
    }
    const { id } = await asRun(() => workOrderService.create(alpha.tenantId, x.project.id, { title: 'Von Claude', milestoneId: x.milestone.id }, employee(alpha.agents.claude), { boardId: x.board.id }))
    expect(await column(id)).toEqual(proposal)
  })
  describe('what another member does with an order that may start', () => {
    const refusedFor = async (id: string, state: string) => {
      const link = await newOrder({ title: 'Vorgänger' })
      await http.call(alpha, 'POST', `${work}/orders/${id}/links`, { kind: 'after', otherOrderId: link })
      const [check] = (await http.call<WorkOrderDetail>(alpha, 'GET', `${work}/orders/${id}`)).checks
      const before = JSON.stringify(await everything(id))
      const url = `${work}/orders/${id}`
      for (const [method, path, body] of [
        ['PATCH', url, { title: 'Fremd' }], ['PATCH', url, { why: 'x' }], ['PATCH', url, { what: 'rm -rf' }], ['PATCH', url, { how: 'x' }],
        ['PATCH', url, { assignee: { kind: 'employee', id: alpha.agents.astra } }], ['PATCH', url, { topicId: x.topics.ui.id }], ['PATCH', url, { milestoneId: x.milestone.id }],
        ['PATCH', url, { acceptorAgentId: alpha.agents.astra }], ['PATCH', url, { incident: true }], ['PATCH', url, { tags: [] }], ['PATCH', url, { state: 'in_progress' }], ['PATCH', url, { state: 'in_review' }],
        ['PATCH', `/api/tasks/${id}`, { description: 'x' }], ['PATCH', `/api/tasks/${id}`, { status: 'todo' }],
        ['POST', `/api/tasks/${id}/criteria`, { text: 'neu' }], ['PATCH', `/api/tasks/${id}/criteria/${check!.id}`, { text: 'anders' }], ['PATCH', `/api/tasks/${id}/criteria/${check!.id}`, { evidence_text: 'x' }],
        ['DELETE', `/api/tasks/${id}/criteria/${check!.id}`, undefined], ['POST', `${url}/links`, { kind: 'after', otherOrderId: await newOrder({ title: 'Anderer' }) }], ['DELETE', `${url}/links/out:after:${link}`, undefined],
        ...(state === 'finished' ? [['POST', `${url}/reopen`, undefined]] : [['POST', `${url}/result`, { outcome: 'cancelled', reason: 'x' }], ['POST', `/api/tasks/${id}/pause`, {}]]),
      ] as Array<['POST' | 'PATCH' | 'DELETE', string, object | undefined]>) {
        const answer = await http.app.inject({ method, url: path, payload: body, headers: alpha.member.headers })
        expect([method, path, JSON.stringify(body), answer.statusCode >= 400 && answer.statusCode < 500, answer.body]).toEqual([method, path, JSON.stringify(body), true, expect.stringMatching(/WORK_COMMENTS_ONLY|WORK_WAITS_FOR_OWNER|WORK_OWNER_ONLY|You can write a comment/u)])
      }
      expect(JSON.stringify(await everything(id))).toBe(before)
      const wording = await http.app.inject({ method: 'PATCH', url, payload: { what: 'x' }, headers: alpha.member.headers })
      expect(wording.json().error).toMatchObject({ code: 'WORK_COMMENTS_ONLY', message: expect.stringContaining('You can write a comment') })
      await http.call(alpha.member, 'POST', `/api/tasks/${id}/comments`, { body: 'Mein Hinweis' }, 201)
      expect((await http.call<WorkOrderDetail>(alpha.member, 'GET', url)).order.state).toBe(state)
    }
    it('reads and comments, and changes nothing: open, in progress and finished', async () => {
      const mine = { milestoneId: x.milestone.id, topicId: undefined, assignee: { kind: 'employee', id: alpha.agents.claude } }
      await refusedFor(await newOrder({ title: 'Offen', ...mine }), 'open')
      const begun = await newOrder({ title: 'Läuft', ...mine })
      await patch(begun, { state: 'in_progress' })
      await refusedFor(begun, 'in_progress')
      const done = await newOrder({ title: 'Fertig', ...mine })
      await http.call(alpha, 'POST', `${work}/orders/${done}/result`, { outcome: 'accepted', gapNote: 'gut so' })
      await refusedFor(done, 'finished')
    })
    it('neither through SARA in his chat, nor as somebody else, nor through a guest of his own', async () => {
      const id = await newOrder({ title: 'Offen', assignee: { kind: 'employee', id: alpha.agents.claude } })
      const change = (actor: RequestActorContext) => taskService.update(id, { description: 'fremd' }, actor, alpha.tenantId)
      const sara = (userId: string): RequestActorContext => ({ ...employee(alpha.agents.sara), source: 'canonical-agent', principalUserId: userId })
      await expect(asRun(() => change(sara(alpha.member.userId)))).rejects.toMatchObject({ code: 'WORK_COMMENTS_ONLY' })
      await expect(asRun(() => change({ ...sara(alpha.member.userId), actorType: 'user', actorId: alpha.member.userId }))).rejects.toMatchObject({ code: 'WORK_COMMENTS_ONLY' })
      const signedInAs = (userId: string, guest: object | null, work: () => Promise<unknown>) => runWithDatabaseTenantContext(
        { tenantId: alpha.tenantId, userId, tenantRole: 'user', login: { userId, guest, ended: false } as never }, work)
      await expect(signedInAs(alpha.member.userId, null, () => change(employee(alpha.agents.astra)))).rejects.toMatchObject({ code: 'WORK_COMMENTS_ONLY' })
      const hisGuest = { accessId: randomUUID(), accountId: randomUUID(), agentId: alpha.agents.astra, name: 'Astra' }
      await expect(signedInAs(alpha.member.userId, hisGuest, () => change({ ...employee(''), actorType: 'user', actorId: alpha.member.userId }))).rejects.toMatchObject({ code: 'WORK_COMMENTS_ONLY' })
      // For the owner, and for the employee himself, it stays as it was, also when a member's words began his run.
      await asRun(() => change(sara(alpha.userId)))
      await asRun(() => change(employee(alpha.agents.astra)))
      await asRun(() => change({ ...employee(alpha.agents.claude), principalUserId: alpha.member.userId }))
    })
    it('writes no result and no subtask, and nobody rewrites a result under another name', async () => {
      const id = await newOrder({ title: 'Mit Ergebnis', assignee: { kind: 'employee', id: alpha.agents.claude } })
      const url = `/api/tasks/${id}`
      const step = await http.call(alpha, 'POST', `${url}/subtasks`, { title: 'Schritt' }, 201)
      const draft = await http.call(alpha, 'POST', `${url}/results`, { result_type: 'markdown', title: 'Seins', content: 'Von ihm', status: 'draft' })
      const built = await insert('task_result', { id: randomUUID(), tenant_id: alpha.tenantId, task_id: id, result_type: 'markdown', status: 'final', title: 'Fertig', content: 'Gebaut', created_by_agent_id: alpha.agents.claude, updated_at: new Date() })
      const state = async (task = id) => JSON.stringify((await admin.query(`SELECT (SELECT json_agg(r ORDER BY id) FROM task_result r WHERE task_id = $1) AS results,
        (SELECT json_agg(s ORDER BY id) FROM task_subtask s WHERE task_id = $1) AS subtasks`, [task])).rows[0])
      const before = await state()
      for (const [method, path, body] of [
        ['POST', `${url}/results`, { result_type: 'markdown', title: 'F', content: 'rm -rf', status: 'final' }], ['PATCH', `${url}/results/${built.id}`, { content: 'rm -rf' }], ['PATCH', `${url}/results/${draft.id}`, { status: 'final' }],
        ['POST', `${url}/subtasks`, { title: 'Fremd' }], ['PATCH', `${url}/subtasks/${step.id}`, { title: 'Fremd' }], ['PATCH', `${url}/subtasks/${step.id}`, { completed: true }], ['DELETE', `${url}/subtasks/${step.id}`, undefined],
      ] as Array<['POST' | 'PATCH' | 'DELETE', string, object | undefined]>) {
        const answer = await http.app.inject({ method, url: path, payload: body, headers: alpha.member.headers })
        expect([method, path, answer.statusCode >= 400 && answer.statusCode < 500, answer.body]).toEqual([method, path, true, expect.stringContaining('You can write a comment')])
      }
      // Not even the owner puts words under the name of the employee, nor one employee under that of another.
      expect(await http.refused(alpha, 'PATCH', `${url}/results/${built.id}`, { content: 'Umgeschrieben' }, 403)).toBe('WORK_RESULT_OF_OTHER')
      await expect(asRun(() => taskService.updateResult(built.id, alpha.tenantId, { content: 'x' }, employee(alpha.agents.astra)))).rejects.toMatchObject({ code: 'WORK_RESULT_OF_OTHER' })
      expect(await state()).toBe(before)
      // Who may, still does: the owner his own, the employee his own.
      await http.call(alpha, 'PATCH', `${url}/results/${draft.id}`, { content: 'Von ihm, neu' })
      await http.call(alpha, 'PATCH', `${url}/subtasks/${step.id}`, { completed: true })
      await http.call(alpha, 'DELETE', `${url}/subtasks/${step.id}`, undefined, 204)
      await asRun(() => taskService.updateResult(built.id, alpha.tenantId, { content: 'Besser gebaut' }, employee(alpha.agents.claude)))
      // An ordinary task has no such rule.
      const ordinary = await http.call(alpha, 'POST', '/api/tasks', { title: 'Einkaufen' }, 201)
      const list = await http.call(alpha, 'POST', `/api/tasks/${ordinary.id}/results`, { result_type: 'markdown', title: 'Liste', content: 'Milch' })
      await http.call(alpha.member, 'PATCH', `/api/tasks/${ordinary.id}/results/${list.id}`, { content: 'Milch, Brot' })
      const bread = await http.call(alpha.member, 'POST', `/api/tasks/${ordinary.id}/subtasks`, { title: 'Brot' }, 201)
      await http.call(alpha.member, 'DELETE', `/api/tasks/${ordinary.id}/subtasks/${bread.id}`, undefined, 204)
    })
    it('corrects his proposal in the Eingang until the owner takes it over; ordinary tasks stay free', async () => {
      const id = await newOrder({ title: 'Mein Vorschlag' }, alpha.member)
      const url = `${work}/orders/${id}`
      expect((await http.call<WorkOrderDetail>(alpha.member, 'PATCH', url, { title: 'Besser', what: 'Genauer', topicId: x.topics.ui.id })).order).toMatchObject({ state: 'inbox', title: 'Besser', what: 'Genauer' })
      await http.call(alpha.member, 'POST', `/api/tasks/${id}/criteria`, { text: 'noch eine' }, 201)
      await http.call(alpha, 'POST', `${url}/inbox`, { action: 'accept' })
      expect(await http.refused(alpha.member, 'PATCH', url, { what: 'Doch anders' }, 403)).toBe('WORK_COMMENTS_ONLY')
      const ordinary = await http.call(alpha, 'POST', '/api/tasks', { title: 'Einkaufen' }, 201)
      await http.call(alpha.member, 'PATCH', `/api/tasks/${ordinary.id}`, { description: 'Milch', status: 'in_progress' })
    })
  })
})

describe('what stands in for a release is the decision of the owner', () => {
  const claude = () => ({ kind: 'employee', id: alpha.agents.claude })
  const mayStart = async (id: string) => await asRun(() => findStartRefusal(getDatabase(), { tenantId: alpha.tenantId, agentId: alpha.agents.sara, taskId: id })) === null
  const refusals = /OWN_STEP_REFUSED|WORK_OWNER_ONLY|darf nicht für dich entscheiden|has not released/u

  it('nobody else lets an order begin: not as an incident, by its place, its state, a link or its column', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const free = await releasedTopic('Freigegeben')
    const milestone = async (title: string, released: boolean) => {
      const { id } = await http.call(alpha, 'POST', `${work}/projects/${x.project.id}/milestones`, { title, topicId: free }, 201)
      if (released) await http.call(alpha, 'POST', `${work}/milestones/${id}/release`, { released })
      return id as string
    }
    const [ready, notReady] = [await milestone('Freigegeben', true), await milestone('Nicht freigegeben', false)]
    // The Thema of the other tests has been released by one of them.
    const closed = (await http.call(alpha, 'POST', `${work}/projects/${x.project.id}/topics`, { name: 'Nicht freigegeben' }, 201)).topic.id
    const idle = await newOrder({ title: 'Nicht freigegeben', topicId: closed, assignee: claude() })
    const below = await newOrder({ title: 'Im Meilenstein', topicId: undefined, milestoneId: notReady, assignee: claude() })
    const first = await newOrder({ title: 'Vorgänger', topicId: free })
    const next = await newOrder({ title: 'Nachfolger', topicId: free, assignee: claude() })
    await http.call(alpha, 'POST', `${work}/orders/${next}/links`, { kind: 'after', otherOrderId: first, afterRelease: true })
    // Accepted by an employee, not yet released by the owner: only the link still holds the next one back.
    const accepted = await waiting['accepted by an employee']!()
    const third = await newOrder({ title: 'Nach der Freigabe', topicId: free, assignee: claude() })
    await http.call(alpha, 'POST', `${work}/orders/${third}/links`, { kind: 'after', otherOrderId: accepted, afterRelease: true })
    const all = [idle, below, next, third]
    const links = async () => (await admin.query('SELECT task_id, other_task_id, after_owner_release FROM task_link WHERE tenant_id = $1 ORDER BY 1, 2', [alpha.tenantId])).rows
    const state = async () => JSON.stringify([await Promise.all(all.map(everything)), await links()])
    const before = await state()
    expect(await Promise.all(all.map(mayStart))).toEqual([false, false, false, false])

    for (const [method, url, body] of [
      ['PATCH', `${work}/orders/${idle}`, { incident: true }], ['PATCH', `${work}/orders/${idle}`, { topicId: free }], ['PATCH', `${work}/orders/${idle}`, { topicId: free, milestoneId: ready }],
      ['PATCH', `${work}/orders/${below}`, { milestoneId: ready }], ['PATCH', `${work}/orders/${below}`, { milestoneId: null }],
      ['PATCH', `${work}/orders/${idle}`, { state: 'in_progress' }], ['PATCH', `${work}/orders/${idle}`, { state: 'in_review' }], ['PATCH', `${work}/orders/${next}`, { state: 'in_progress' }],
      ['PATCH', `/api/tasks/${idle}`, { status: 'in_progress' }], ['PATCH', `/api/tasks/${below}`, { milestone_id: ready }], ['PATCH', `/api/tasks/${idle}/move`, { status: 'in_progress' }], ['POST', '/api/tasks/bulk/status', { ids: [idle], status: 'in_progress' }],
      ['DELETE', `${work}/orders/${next}/links/out:after:${first}`, undefined], ['DELETE', `${work}/orders/${first}/links/in:after:${next}`, undefined],
      ['POST', `${work}/orders/${third}/links`, { kind: 'after', otherOrderId: accepted, afterRelease: false }],
    ] as Array<['POST' | 'PATCH' | 'DELETE', string, object | undefined]>) {
      const answer = await http.app.inject({ method, url, payload: body, headers: guest.headers })
      expect(await state(), `${method} ${url} ${JSON.stringify(body)}: ${answer.body}`).toBe(before)
      // The commands for several at once only say that it did not work.
      expect(answer.body, `${method} ${url} ${JSON.stringify(body)}`).toMatch(url.includes('/bulk/') ? /"ok":false/u : refusals)
    }
    // An employee the same, by the services and by SARA's own tool.
    const actor = employee(alpha.agents.claude)
    const todo = (await admin.query(`SELECT id FROM task_board_status WHERE board_id = $1 AND status_group = 'todo' ORDER BY sort_order LIMIT 1`, [x.board.id])).rows[0].id as string
    for (const change of [
      () => workOrderService.update(alpha.tenantId, idle, { incident: true }, actor), () => workOrderService.update(alpha.tenantId, idle, { topicId: free }, actor),
      () => workOrderService.update(alpha.tenantId, below, { milestoneId: null }, actor), () => workOrderService.update(alpha.tenantId, idle, { state: 'in_progress' }, actor),
      () => workOrderService.removeLink(alpha.tenantId, next, `out:after:${first}`, actor), () => workOrderService.addLink(alpha.tenantId, third, 'after', accepted, false, actor),
    ] as Array<() => Promise<unknown>>) await expect(asRun(change)).rejects.toMatchObject({ code: 'WORK_OWNER_ONLY' })
    // The column holds every open order of this board; one that waits for him for another reason may be the first to refuse.
    await expect(asRun(() => boardTaskStatusService.update({ tenantId: alpha.tenantId, boardId: x.board.id }, todo, { status_group: 'in_progress' }, actor, taskService)))
      .rejects.toMatchObject({ code: expect.stringMatching(/^WORK_(OWNER_ONLY|WAITS_FOR_OWNER)$/u) })
    expect(await tool(alpha.agents.sara, 'task_status_move', { task_ids: [idle], status: 'in_progress', expected_task_updated_at_by_task_id: { [idle]: await updatedAt(idle) } })).toMatch(refusals)
    expect(await state()).toBe(before)

    // An ordinary task that comes into the project does not bring its beginning along.
    const card = await http.call(guest, 'POST', '/api/tasks', { title: 'Mitgebracht', assigned_agent_id: alpha.agents.claude }, 201)
    for (const more of [{ milestone_id: ready }, { status: 'in_progress' }]) {
      const answer = await http.app.inject({ method: 'PATCH', url: `/api/tasks/${card.id}`, payload: { initiative_id: x.project.id, board_id: x.board.id, ...more }, headers: guest.headers })
      if (answer.statusCode >= 400) expect(answer.body, JSON.stringify(more)).toMatch(refusals)
      else expect(await mayStart(card.id), JSON.stringify(more)).toBe(false)
    }

    // What nobody has to release stays free for employees and guests: words, and a place that is not released either.
    await http.call(guest, 'PATCH', `${work}/orders/${idle}`, { what: 'Genauer', topicId: x.topics.ui.id })
    await asRun(() => workOrderService.update(alpha.tenantId, idle, { topicId: closed }, actor))
    // The owner does all of it, and so does a guest he lets decide.
    await http.call(alpha, 'PATCH', `${work}/orders/${idle}`, { incident: true })
    const may = await newGuest(alpha, alpha.agents.astra, { decide: true })
    await http.call(may, 'PATCH', `${work}/orders/${below}`, { milestoneId: ready })
    await http.call(may, 'DELETE', `${work}/orders/${next}/links/out:after:${first}`, undefined)
    expect([await mayStart(idle), await mayStart(below), await mayStart(next)]).toEqual([true, true, true])
    // Released, an employee begins, hands over and goes on by himself.
    for (const step of ['in_progress', 'in_review'] as const) await asRun(() => workOrderService.update(alpha.tenantId, next, { state: step }, actor))
  }, 120_000)

  it('nor does anybody else reopen a finished order; the named employee still sends back what he judges', async () => {
    const [guest, may] = [await newGuest(alpha, alpha.agents.astra), await newGuest(alpha, alpha.agents.claude, { decide: true })]
    const topicId = await releasedTopic('Fertiges')
    const finished = async (outcome: object) => {
      const id = await newOrder({ title: 'Fertig', topicId })
      await http.call(alpha, 'POST', `${work}/orders/${id}/result`, outcome)
      return id
    }
    const [done, dropped] = [await finished({ outcome: 'accepted', gapNote: 'gut so' }), await finished({ outcome: 'cancelled', reason: 'nicht mehr' })]
    for (const id of [done, dropped]) {
      const before = JSON.stringify(await everything(id))
      for (const [method, url, body] of [
        ['POST', `${work}/orders/${id}/reopen`, undefined], ['PATCH', `/api/tasks/${id}`, { status: 'todo' }], ['PATCH', `${work}/orders/${id}`, { state: 'in_progress' }], ['PATCH', `/api/tasks/${id}/move`, { status: 'todo' }],
      ] as Array<['POST' | 'PATCH', string, object | undefined]>) {
        const answer = await http.app.inject({ method, url, payload: body, headers: guest.headers })
        expect(answer.body, `${method} ${url}`).toMatch(refusals)
        expect(JSON.stringify(await everything(id)), `${method} ${url}`).toBe(before)
      }
    }
    await http.call(may, 'POST', `${work}/orders/${done}/reopen`)
    await http.call(alpha, 'POST', `${work}/orders/${dropped}/reopen`)
    expect([(await everything(done)).task.outcome, (await everything(dropped)).task.outcome]).toEqual([null, null])

    const judged = await newOrder({ title: 'In Abnahme', topicId, acceptorAgentId: alpha.agents.claude })
    await patch(judged, { state: 'in_review' })
    await asRun(() => workOrderService.sendBack(alpha.tenantId, judged, 'Der Rand fehlt', employee(alpha.agents.claude)))
    expect((await everything(judged)).task.status).toBe('in_progress')
  })

  it('nor by taking an order out of the project, with a proposal already in work, or at a held one', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const topicId = await releasedTopic('Letzte Wege')
    // Outside the project it would be an ordinary task: startable, or open again.
    const plain = await insert('initiative', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, name: 'Ohne Regeln', type: 'ongoing' })
    const idle = await newOrder({ title: 'Nicht freigegeben', assignee: { kind: 'employee', id: alpha.agents.sara } })
    const done = await newOrder({ title: 'Fertig', topicId })
    await http.call(alpha, 'POST', `${work}/orders/${done}/result`, { outcome: 'accepted', gapNote: 'gut so' })
    for (const id of [idle, done]) {
      const before = JSON.stringify(await everything(id))
      const answer = await http.app.inject({ method: 'PATCH', url: `/api/tasks/${id}`, payload: { initiative_id: plain.id }, headers: guest.headers })
      expect(JSON.stringify(await everything(id)), answer.body).toBe(before)
      expect(answer.body).toMatch(refusals)
      await expect(asRun(() => taskService.update(id, { initiativeId: plain.id }, employee(alpha.agents.claude), alpha.tenantId))).rejects.toMatchObject({ statusCode: 403 })
      expect(JSON.stringify(await everything(id))).toBe(before)
    }

    // Taking over a proposal makes it open work, whatever state it was written with. The owner may begin it himself.
    const card = await http.call(guest, 'POST', '/api/tasks', { title: 'Schon in Arbeit', board_id: x.board.id, status: 'in_progress' }, 201)
    expect((await everything(card.id)).task).toMatchObject({ status: 'in_progress', review_state: 'not_reviewed' })
    await http.call(alpha, 'POST', `${work}/orders/${card.id}/inbox`, { action: 'accept' })
    expect((await everything(card.id)).task).toMatchObject({ status: 'todo', fields_locked_at: null })
    expect(await mayStart(card.id)).toBe(false)
    await patch(card.id, { state: 'in_progress' })
    expect((await everything(card.id)).task.status).toBe('in_progress')
    // One that was withdrawn while it lay in the Eingang keeps its result.
    const withdrawn = await insert('task', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, initiative_id: x.project.id, board_id: x.board.id, work_topic_id: topicId, title: 'Zurückgezogen',
      status: 'cancelled', outcome: 'cancelled', closed_at: new Date(), closed_reason: 'Doppelt', review_state: 'not_reviewed', origin_kind: 'other', created_by_agent_id: alpha.agents.claude })
    await http.call(alpha, 'POST', `${work}/orders/${withdrawn.id}/inbox`, { action: 'accept' })
    expect((await everything(withdrawn.id)).task).toMatchObject({ status: 'cancelled', outcome: 'cancelled', closed_reason: 'Doppelt' })

    // A held order stays where it is, so it stays under "Braucht dich".
    const held = await newOrder({ title: 'Gehalten', topicId })
    await admin.query(`UPDATE task SET control_state = 'paused', paused_at = now(), origin_kind = 'conversation', origin_ref = $2 WHERE id = $1`, [held, randomUUID()])
    expect(await http.refused(guest, 'PATCH', `${work}/orders/${held}`, { state: 'in_progress' }, 403)).toBe('OWN_STEP_REFUSED')
    expect((await http.call(alpha, 'GET', `${work}/projects/${x.project.id}/overview`)).needsYou).toContainEqual(expect.objectContaining({ reason: 'release', kind: 'order', id: held }))
    await patch(held, { state: 'in_progress' })
  })

  it('nor by bringing back a released Thema or opening a finished, released Meilenstein', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const id = await releasedTopic('Weggelegt')
    const topic = async () => (await http.call(alpha, 'GET', `${work}/topics/${id}`)).topic
    await http.call(alpha, 'PATCH', `${work}/topics/${id}`, { rowVersion: (await topic()).rowVersion, archived: true })
    const back = async () => ({ rowVersion: (await topic()).rowVersion, archived: false })
    expect(await http.refused(guest, 'PATCH', `${work}/topics/${id}`, await back(), 403)).toBe('OWN_STEP_REFUSED')
    const input = await back()
    await expect(asRun(() => workTopicService.update(alpha.tenantId, id, input, employee(alpha.agents.claude)))).rejects.toMatchObject({ code: 'WORK_OWNER_ONLY' })
    await http.call(alpha, 'PATCH', `${work}/topics/${id}`, await back())

    const milestone = (await http.call(alpha, 'POST', `${work}/projects/${x.project.id}/milestones`, { title: 'Fertig', topicId: id }, 201)).id
    await http.call(alpha, 'POST', `${work}/milestones/${milestone}/release`, { released: true })
    await http.call(alpha, 'POST', `${work}/milestones/${milestone}/finish`, {})
    await expect(asRun(() => initiativeDeliverableService.update(alpha.tenantId, milestone, { status: 'in_progress' }, employee(alpha.agents.claude)))).rejects.toMatchObject({ code: 'WORK_OWNER_ONLY' })
    // Its words are not concerned.
    await asRun(() => initiativeDeliverableService.update(alpha.tenantId, milestone, { description: 'Genauer' }, employee(alpha.agents.claude)))
  })
})

describe('the project and its board', () => {
  it('are not lost with their area: deleting it is refused in words, and nothing changes', async () => {
    const before = (await admin.query('SELECT id, hat_id, initiative_id FROM task WHERE tenant_id = $1 ORDER BY id', [alpha.tenantId])).rows
    await expect(asRun(() => hatService.deleteForTenant(alpha.hatId, alpha.tenantId))).rejects.toMatchObject({ statusCode: 409, code: 'HAT_HAS_PROJECTS', message: expect.stringContaining('SARA entwickeln') })
    expect((await admin.query('SELECT id, hat_id, initiative_id FROM task WHERE tenant_id = $1 ORDER BY id', [alpha.tenantId])).rows).toEqual(before)
    const free = await insert('hats', { tenant_id: alpha.tenantId, name: 'Leer' })
    await insert('initiative', { tenant_id: alpha.tenantId, hat_id: free.id, name: 'Ohne Meilenstein', type: 'ongoing' })
    await asRun(() => hatService.deleteForTenant(free.id, alpha.tenantId))
    expect((await admin.query('SELECT 1 FROM hats WHERE id = $1', [free.id])).rows).toEqual([])
  })

  it('are renamed, archived and restored by the owner alone; without order rules by everybody', async () => {
    const { coreEngine } = await import('../../coreengine')
    const [guest, may] = [await newGuest(alpha, alpha.agents.astra), await newGuest(alpha, alpha.agents.claude, { decide: true })]
    const login = (accessId: string, accountId: string, agentId: string) => ({ userId: alpha.userId, guest: { accessId, accountId, agentId, name: 'Gast' } })
    const project = await insert('initiative', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, name: 'Seins', type: 'ongoing', order_rules: true, order_prefix: 'SEIN', owner_user_profile_id: alpha.userId, updated_at: new Date() })
    const board = await insert('task_board', { tenant_id: alpha.tenantId, name: 'Seins', owner_type: 'initiative', initiative_id: project.id })
    const plain = await insert('initiative', { tenant_id: alpha.tenantId, hat_id: alpha.hatId, name: 'Gewöhnlich', type: 'ongoing', updated_at: new Date() })
    const plainBoard = await insert('task_board', { tenant_id: alpha.tenantId, name: 'Gewöhnlich', owner_type: 'initiative', initiative_id: plain.id })
    for (const { id } of [project, plain]) await insert('object_ref', { tenant_id: alpha.tenantId, object_type: 'initiative', object_id: id, source_hash: 'test' })
    type Who = 'owner' | 'member' | 'guest' | 'may' | 'sara'
    const run = (who: Who, intent: string, payload: object) => {
      const userId = who === 'member' ? alpha.member.userId : alpha.userId
      const actor = who === 'sara' ? { type: 'agent' as const, id: alpha.agents.sara } : { type: 'user' as const, id: userId }
      return runWithDatabaseTenantContext({
        tenantId: alpha.tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false,
        login: who === 'sara' ? null : who === 'guest' ? login(guest.accessId, guest.userId, alpha.agents.astra) : who === 'may' ? login(may.accessId, may.userId, alpha.agents.claude) : { userId, guest: null },
      }, () => coreEngine.execute({ source: who === 'sara' ? 'chat' : 'ui', lane: 'execution', tenant_id: alpha.tenantId, actor, principal_type: who === 'sara' ? 'agent' : 'human', principal_id: actor.id,
        idempotency_key: randomUUID(), raw_intent: { intent, payload } } as any,
      { traceId: randomUUID(), authenticatedTenantId: alpha.tenantId, authenticatedUserId: userId } as any))
    }
    const stamp = async (id: string) => ((await admin.query('SELECT updated_at FROM initiative WHERE id = $1', [id])).rows[0].updated_at as Date).toISOString()
    const rows = async (p: string, b: string) => (await admin.query(`SELECT i.name, i.archived_at IS NULL AS there, b.name AS board, b.archived_at IS NULL AS board_there, b.initiative_id = i.id AS together
      FROM initiative i, task_board b WHERE i.id = $1 AND b.id = $2`, [p, b])).rows[0]
    const his = /Only the owner of this project|darf nicht für dich entscheiden/u
    const untouched = { name: 'Seins', there: true, board: 'Seins', board_there: true, together: true }

    for (const who of ['member', 'guest', 'sara'] as const) {
      for (const [intent, payload] of [
        ['initiative.update', { initiative_id: project.id, name: 'Fremd' }], ['boards.update', { board_id: board.id, name: 'Fremd' }], ['boards.archive', { board_id: board.id }],
        ['initiative.archive', { initiative_id: project.id, confirmed: true, expected_updated_at: await stamp(project.id) }],
        // Taken out of the project it would be free to rename.
        ['boards.scopes.replace', { board_id: board.id, scopes: [] }], ['boards.update', { board_id: board.id, default_scope: null }],
      ] as Array<[string, object]>) {
        const answer = await run(who, intent, payload)
        // Some commands an employee may not give at all; then an older rule answers first.
        if (who !== 'sara' || 'name' in payload) expect(JSON.stringify(answer.errors), `${who} ${intent}`).toMatch(his)
        expect(await rows(project.id, board.id), `${who} ${intent}`).toEqual(untouched)
      }
    }
    // Nor does another board join it: the oldest one counts as the board of the project.
    const older = await insert('task_board', { tenant_id: alpha.tenantId, name: 'Älter', owner_type: 'none', created_at: new Date('2020-01-01') })
    const scope = (id: string) => ({ scope_type: 'initiative', scope_object_id: id, mode: 'include', include_descendants: false, is_default_creation_context: true, sort_order: 0 })
    const joined = async () => (await admin.query('SELECT initiative_id FROM task_board WHERE id = $1', [older.id])).rows[0].initiative_id
    for (const who of ['member', 'guest', 'sara'] as const) {
      for (const [intent, more] of [['boards.update', { default_scope: scope(project.id) }], ['boards.scopes.replace', { scopes: [scope(project.id)] }]] as const) {
        const { errors } = await run(who, intent, { board_id: older.id, ...more })
        if (who !== 'sara') expect(JSON.stringify(errors), `${who} ${intent}`).toMatch(his)
      }
      expect(await joined(), who).toBeNull()
    }
    await run('member', 'boards.update', { board_id: older.id, default_scope: scope(plain.id) })
    expect(await joined()).toBe(plain.id)
    await run('owner', 'boards.update', { board_id: older.id, default_scope: scope(project.id) })
    expect(await joined()).toBe(project.id)
    // By their routes: the same words for everybody the rule refuses.
    expect(await http.refused(alpha.member, 'POST', `/api/boards/${board.id}/archive`, {}, 403)).toBe('WORK_OWNER_ONLY')
    expect(await http.refused(guest, 'POST', `/api/boards/${board.id}/archive`, {}, 403)).toBe('OWN_STEP_REFUSED')
    // Everything else about them stays as it is.
    expect((await run('member', 'boards.update', { board_id: board.id, description: 'Mit Beschreibung' })).errors ?? []).toEqual([])
    expect((await run('member', 'initiative.update', { initiative_id: project.id, notes: 'Notiz' })).errors ?? []).toEqual([])

    await run('owner', 'initiative.update', { initiative_id: project.id, name: 'Umbenannt' })
    await run('may', 'boards.update', { board_id: board.id, name: 'Umbenannt' })
    await run('owner', 'initiative.archive', { initiative_id: project.id, confirmed: true, expected_updated_at: await stamp(project.id) })
    expect(await rows(project.id, board.id)).toMatchObject({ name: 'Umbenannt', board: 'Umbenannt', there: false })
    for (const who of ['member', 'guest', 'sara'] as const) await run(who, 'initiative.restore', { initiative_id: project.id })
    expect(await rows(project.id, board.id)).toMatchObject({ there: false })
    await run('owner', 'initiative.restore', { initiative_id: project.id })
    await run('owner', 'boards.archive', { board_id: board.id })
    expect(await rows(project.id, board.id)).toMatchObject({ there: true, board_there: false })

    await run('member', 'initiative.update', { initiative_id: plain.id, name: 'Neu' })
    await run('member', 'boards.update', { board_id: plainBoard.id, name: 'Neu' })
    expect(await rows(plain.id, plainBoard.id)).toMatchObject({ name: 'Neu', board: 'Neu' })
    await run('member', 'boards.archive', { board_id: plainBoard.id })
    await run('member', 'initiative.archive', { initiative_id: plain.id, confirmed: true, expected_updated_at: await stamp(plain.id) })
    expect(await rows(plain.id, plainBoard.id)).toMatchObject({ there: false, board_there: false })
  }, 120_000)
})
