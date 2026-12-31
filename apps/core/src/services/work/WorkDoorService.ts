import { createHash } from 'node:crypto'
import { sql } from 'kysely'
import type { WorkMilestone, WorkOrderBasis, WorkOrderDetail, WorkOrderRow, WorkProject, WorkStand } from '@sara/contracts'

import { getDatabase, type ExternalHarness } from '../../config/database'
import type { RequestActorContext } from '../logging/types'
import { taskService } from '../TaskService'
import { acceptanceTurns } from './acceptanceQueue'
import { isLockedForAi, LOCKED_FOR_AI } from './aiLock'
import { readOrderBasis } from './orderBasis'
import { orderComments, orderResults, type OrderComment, type OrderResult } from './orderTalk'
import { taskMayStartSql } from './orderStart'
import { ordersOfSession } from './sessionOrders'
import { currentAttempt, openAttempt, type Attempt, type AttemptPurpose } from './workAttempts'
import { WorkError } from './workErrors'
import * as text from './workDoorText'
import { workOrderService, QUESTION } from './WorkOrderService'
import { workReadService } from './WorkReadService'
import { workTopicService } from './WorkTopicService'

/** `session`: the id his harness gave the session he speaks from; null when it says nothing. */
export interface DoorEmployee { id: string; name: string; harness: ExternalHarness; session: string | null }
export interface DoorCommit { sha: string; subject: string }

/** A refusal: one German sentence that says why, and what is possible instead. */
export class DoorRefusal extends Error {
  constructor(message: string, readonly statusCode = 409) {
    super(message)
    this.name = 'DoorRefusal'
  }
}

/** What the rules need to know about an order beyond the detail the board shows. */
export interface OrderFacts {
  id: string
  mayStart: boolean
  controlState: string
  locked: boolean
  milestoneReleased: boolean | null
  milestoneDone: boolean
  topicReleased: boolean
  topicArchived: boolean
}

export interface DoorOrder {
  detail: WorkOrderDetail
  number: string
  role: 'builder' | 'acceptor'
  /** An acceptor before his verdict: what the builder says (comments, result, Stand) stays hidden. */
  withheld: boolean
  owner: WorkProject['owner']
  facts: OrderFacts
}

export interface DoorReading extends DoorOrder {
  topicGoal: string | null
  milestone: WorkMilestone | null
  stand: WorkStand | null
  comments: OrderComment[]
  result: OrderResult | null
  basis: WorkOrderBasis
  sentBack: { reason: string; author: string; at: Date } | null
  previous: Array<{ number: string; title: string; state: string; reason: string | null; result: OrderResult | null }>
}

export type Verdict = 'erfuellt' | 'nicht-erfuellt' | 'nicht-messbar' | 'abgenommen' | 'zurueck' | 'fehlerhaft'

/**
 * What an external employee can do with the orders of the board. He asks, SARA answers; nothing
 * here starts anybody. States, checks, acceptance and history belong to the services behind
 * `/api/work`; this class only knows who is asking and keeps a repeated write from counting twice.
 */
export class WorkDoorService {
  private readonly actor: RequestActorContext

  constructor(private readonly tenantId: string, private readonly me: DoorEmployee) {
    this.actor = { traceId: crypto.randomUUID(), actorType: 'ai_employee', actorId: me.id, source: 'work-door', tenantId }
  }

  async list(): Promise<string> {
    const turns = new Map((await acceptanceTurns(getDatabase(), { tenantId: this.tenantId, employeeId: this.me.id }))
      .map((turn) => [turn.orderId, turn]))
    const orders = await workReadService.listEmployeeOrders(this.tenantId, this.me.id, [...turns.keys()])
    const facts = await this.facts(orders.map((order) => order.id))
    const topics = await workReadService.topicNodes(this.tenantId)
    const place = new Map(topics.filter((node) => node.isMainPlace).map((node, index) => [node.id, index]))
    // Same order of work as `nextStartable` in scripts/test-db/work-orders/queries.mjs; the rows come sorted by rank and number.
    const sorted = [...orders].sort((a, b) => Number(b.incident) - Number(a.incident)
      || (place.get(a.topic?.id ?? '') ?? Infinity) - (place.get(b.topic?.id ?? '') ?? Infinity) || 0)
    const mine = sorted.filter((order) => order.assignee?.id === this.me.id)
    const startable = (order: WorkOrderRow) => {
      const fact = facts.get(order.id)!
      return fact.mayStart && fact.controlState === 'active'
    }
    return text.list({
      me: this.me.name,
      going: mine.filter((order) => ['in_progress', 'waiting', 'in_review', 'in_acceptance'].includes(order.state)),
      startable: mine.filter((order) => order.state === 'open' && startable(order)),
      later: mine.filter((order) => order.state === 'inbox' || (order.state === 'open' && !startable(order)))
        .map((order) => ({ order, reason: text.notStartable(order, facts.get(order.id)!) })),
      toAccept: sorted.flatMap((order) => (turns.has(order.id) ? [{ order, turn: turns.get(order.id)! }] : [])),
    })
  }

  async read(number: string): Promise<string> {
    const order = await this.open(number)
    const { detail } = order
    const topicId = detail.order.topic?.id
    const [comments, results, sentBack, basis, milestone, stand, goal, previous] = await Promise.all([
      orderComments(this.tenantId, detail.order.id, order.owner.id), orderResults(this.tenantId, detail.order.id), this.lastVerdict(detail.order.id),
      readOrderBasis(this.tenantId, detail.order.id),
      detail.order.milestone ? workReadService.getMilestone(this.tenantId, detail.order.milestone.id) : null,
      topicId ? workReadService.listStand(this.tenantId, topicId, true) : [],
      topicId ? getDatabase().selectFrom('work_topic').select('goal')
        .where('tenant_id', '=', this.tenantId).where('id', '=', topicId).executeTakeFirst() : undefined,
      order.withheld ? [] : this.previousOrders(detail),
    ])
    const back = sentBack?.decision === 'rejected' && detail.order.state === 'in_progress' ? sentBack : null
    return text.reading({
      ...order, basis, milestone, comments: comments.filter((comment) => comment.body !== back?.reason),
      topicGoal: goal?.goal ?? null, stand: stand[0] ?? null, result: results[0] ?? null, sentBack: back, previous,
    })
  }

  async start(number: string): Promise<string> {
    const order = await this.open(number)
    const { detail } = order
    if (order.role === 'acceptor') {
      if (!inAcceptance(detail.order.state)) throw new DoorRefusal(text.notInReview(order))
      const running = await this.attempt(order, 'acceptance')
      await openAttempt(this.attemptOf(order, 'acceptance'), this.me.harness, this.me.session)
      return text.acceptanceStarted(order, running !== null)
    }
    if (order.facts.controlState !== 'active' || !order.facts.mayStart || !['open', 'in_progress'].includes(detail.order.state)) {
      throw new DoorRefusal(text.startRefused(order))
    }
    const running = await this.attempt(order, 'work')
    if (detail.order.state === 'open') {
      await workOrderService.update(this.tenantId, detail.order.id, { state: 'in_progress' }, this.actor)
    }
    await openAttempt(this.attemptOf(order, 'work'), this.me.harness, this.me.session)
    return text.started(order, running !== null)
  }

  /** Progress as a comment, or without words only a sign of life. */
  async report(number: string, body: string | null): Promise<string> {
    const order = await this.open(number)
    await this.requireAttempt(order, order.role === 'builder' ? 'work' : 'acceptance')
    const repeated = body !== null && await this.hasWritten(order.detail.order.id, body)
    if (body !== null && !repeated) {
      await taskService.createComment({ taskId: order.detail.order.id, tenantId: this.tenantId, authorAgentId: this.me.id, body })
    }
    return text.reported(order, body === null ? 'alive' : repeated ? 'repeated' : 'stored')
  }

  async evidence(number: string, check: number, evidence: { text: string | null; url: string | null }): Promise<string> {
    const order = await this.open(number)
    this.requireBuilder(order, 'evidence')
    const criterion = this.check(order, check)
    const attempt = await this.requireAttempt(order, 'work')
    await taskService.updateAcceptanceCriterion(this.tenantId, order.detail.order.id, criterion.id,
      { evidence_text: evidence.text, evidence_url: evidence.url }, this.actor, attempt.runId)
    return text.evidenced(await this.open(number), check)
  }

  /** `commits`: what carries the number of the order in the repository he works in; null when he is in none. */
  async result(number: string, body: string, commits: DoorCommit[] | null): Promise<string> {
    const order = await this.open(number)
    this.requireBuilder(order, 'result')
    const { state } = order.detail.order
    const [last] = await orderResults(this.tenantId, order.detail.order.id)
    if (!inAcceptance(state) || (last?.content !== body && !last?.content.startsWith(`${body}\n\n${text.COMMITS}`))) {
      const attempt = await this.requireAttempt(order, 'work', false)
      if (state !== 'in_progress') throw new DoorRefusal(text.handOverRefused(order))
      await workOrderService.handOver(this.tenantId, order.detail.order.id, { text: text.withCommits(body, commits), attempt }, this.actor)
    }
    return text.handedOver(await this.open(number), commits)
  }

  /** The orders this session builds, one number per line. Asked by the hook that puts the number into a commit. */
  async session(): Promise<string> {
    return this.me.session === null ? ''
      : (await ordersOfSession(getDatabase(), this.tenantId, { harness: this.me.harness, externalId: this.me.session })).join('\n')
  }

  async stand(number: string, base: number, body: string): Promise<string> {
    const order = await this.open(number)
    this.requireBuilder(order, 'stand')
    const topic = order.detail.order.topic
    if (!topic) throw new DoorRefusal(text.noTopic(order))
    const [latest] = await workReadService.listStand(this.tenantId, topic.id, true)
    const repeated = latest?.version === base + 1 && latest.body === body && latest.by.id === this.me.id
    if (!repeated) {
      if ((latest?.version ?? 0) !== base) throw new DoorRefusal(text.standChanged(order, latest ?? null))
      await workTopicService.writeStand(this.tenantId, topic.id, body, base, this.actor)
    }
    return text.standWritten(topic.name, base + 1)
  }

  /** A finding is a proposal in the Eingang of the project. The same finding never arrives twice. */
  async finding(number: string, title: string, body: string): Promise<string> {
    const order = await this.open(number)
    const { project, boardId, topic } = order.detail.order
    const id = findingId(this.tenantId, this.me.id, order.detail.order.id, title, body)
    const known = await getDatabase().selectFrom('task').select('id')
      .where('tenant_id', '=', this.tenantId).where('id', '=', id).executeTakeFirst()
    if (!known) {
      await workOrderService.create(this.tenantId, project.id, { title, why: body, topicId: topic?.id ?? null, toInbox: true },
        this.actor, { id, boardId, note: `Gefunden von ${this.me.name} bei ${order.number}.` })
    }
    return text.found((await workReadService.getOrder(this.tenantId, id)).order.number, known !== undefined)
  }

  async ask(number: string, question: string): Promise<string> {
    const order = await this.open(number)
    const purpose = order.role === 'builder' ? 'work' : 'acceptance'
    const repeated = order.detail.order.state === 'waiting'
      && await this.hasWritten(order.detail.order.id, `${QUESTION}${question}`)
    if (!repeated) {
      await this.requireAttempt(order, purpose)
      await workOrderService.ask(this.tenantId, order.detail.order.id, question, this.actor)
    }
    return text.asked(order)
  }

  async verdict(number: string, check: number | null, verdict: Verdict, note: string | null): Promise<string> {
    const order = await this.open(number)
    if (order.detail.order.acceptor?.id !== this.me.id) throw new DoorRefusal(text.notNamed(order))
    if (!inAcceptance(order.detail.order.state)) {
      if (check === null && await this.alreadyJudged(order, verdict, note)) return text.judged(order, verdict)
      throw new DoorRefusal(text.notInReview(order))
    }
    const orderId = order.detail.order.id
    if (check !== null) {
      const criterion = this.check(order, check)
      await openAttempt(this.attemptOf(order, 'acceptance'), this.me.harness, this.me.session)
      const unmet = verdict === 'erfuellt' ? null : verdict === 'nicht-erfuellt' ? 'failed' : 'not_measurable_yet'
      if (criterion.met !== (unmet === null) || criterion.unmetState !== unmet || criterion.note !== note) {
        await taskService.updateAcceptanceCriterion(this.tenantId, orderId, criterion.id,
          { met: unmet === null, unmet_state: unmet, note }, this.actor)
      }
      return text.checkJudged(await this.open(number), check)
    }
    // The verdict ends this acceptance in the same transaction (`orderStatusColumns`).
    await openAttempt(this.attemptOf(order, 'acceptance'), this.me.harness, this.me.session)
    try {
      if (verdict === 'zurueck') await workOrderService.sendBack(this.tenantId, orderId, note!, this.actor)
      else if (verdict === 'fehlerhaft') await workOrderService.result(this.tenantId, orderId, { outcome: 'faulty', reason: note }, this.actor)
      else await workOrderService.result(this.tenantId, orderId, { outcome: 'accepted' }, this.actor)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'WORK_ORDER_CHECKS_OPEN') throw new DoorRefusal(text.checksOpen(order, await this.uncounted(order)))
      if (code === 'ACCEPTANCE_PRODUCER_UNKNOWN') throw new DoorRefusal(text.noResult(order))
      throw error
    }
    return text.judged(await this.open(number), verdict)
  }

  /** The order, if it exists in this tenant and concerns the employee who asks. */
  private async open(number: string): Promise<DoorOrder> {
    const orderId = await workReadService.findOrderId(this.tenantId, number)
    if (!orderId) throw new DoorRefusal(text.unknownOrder(number), 404)
    const detail = await workReadService.getOrder(this.tenantId, orderId)
    const facts = (await this.facts([orderId])).get(orderId)!
    const { assignee, acceptor, state } = detail.order
    const named = acceptor?.id === this.me.id
    if (assignee?.id !== this.me.id && !named) throw new DoorRefusal(text.foreignOrder(detail.order), 403)
    // Who is named for his own order builds it until it is handed over, then he accepts it.
    const isAcceptor = named && (assignee?.id !== this.me.id || inAcceptance(state) || (state === 'waiting'
      && await currentAttempt(getDatabase(), { tenantId: this.tenantId, orderId, employeeId: this.me.id, purpose: 'acceptance' }) !== null))
    // An acceptance that waits for an answer goes on, also if it was closed for being silent.
    const judged = isAcceptor && !inAcceptance(state) && detail.attempts.some((attempt) =>
      attempt.employee.id === this.me.id && attempt.purpose === 'acceptance')
      && await currentAttempt(getDatabase(), { tenantId: this.tenantId, orderId, employeeId: this.me.id, purpose: 'acceptance' }) === null
    return {
      detail, number: detail.order.number, role: isAcceptor ? 'acceptor' : 'builder', withheld: isAcceptor && !judged,
      owner: (await workReadService.requireProject(this.tenantId, detail.order.project.id)).owner,
      facts,
    }
  }

  private async facts(ids: string[]): Promise<Map<string, OrderFacts>> {
    const { rows } = await sql<OrderFacts>`SELECT task.id, ${taskMayStartSql} AS "mayStart",
        task.control_state AS "controlState", ${isLockedForAi('task')} AS locked,
        CASE WHEN d.id IS NOT NULL THEN d.released_at IS NOT NULL END AS "milestoneReleased",
        coalesce(d.status = 'done', false) AS "milestoneDone", w.released_at IS NOT NULL AS "topicReleased",
        w.archived_at IS NOT NULL AS "topicArchived"
      FROM task LEFT JOIN initiative_deliverable d ON d.id = task.milestone_id AND d.tenant_id = task.tenant_id
      LEFT JOIN work_topic w ON w.id = task.work_topic_id AND w.tenant_id = task.tenant_id
      WHERE task.tenant_id = ${this.tenantId}::uuid AND task.id = ANY (${ids}::uuid[])`.execute(getDatabase())
    return new Map(rows.map((row) => [row.id, row]))
  }

  private attemptOf(order: DoorOrder, purpose: AttemptPurpose) {
    return { tenantId: this.tenantId, orderId: order.detail.order.id, employeeId: this.me.id, purpose }
  }
  private attempt(order: DoorOrder, purpose: AttemptPurpose): Promise<Attempt | null> {
    return currentAttempt(getDatabase(), this.attemptOf(order, purpose))
  }

  /** The attempt this write belongs to; while the order is being worked on, the write is a sign of life as well. */
  private async requireAttempt(order: DoorOrder, purpose: AttemptPurpose, alive = true): Promise<Attempt> {
    const state = order.detail.order.state
    if (text.isClosed(state)) throw new DoorRefusal(text.closed(order))
    const attempt = await this.attempt(order, purpose)
    if (!attempt) throw new DoorRefusal(text.notBegun(order))
    const active = purpose === 'work' ? state === 'in_progress' || state === 'waiting' : inAcceptance(state) || state === 'waiting'
    return alive && active ? openAttempt(this.attemptOf(order, purpose), this.me.harness, this.me.session) : attempt
  }

  private requireBuilder(order: DoorOrder, command: string): void {
    // His own order stays his to work on, also while it is also his to accept.
    if (order.role !== 'builder' && order.detail.order.assignee?.id !== this.me.id) {
      throw new DoorRefusal(text.onlyBuilder(order, command), 403)
    }
  }

  private check(order: DoorOrder, check: number) {
    const found = order.detail.checks[check - 1]
    if (!found) throw new DoorRefusal(text.unknownCheck(order, check), 404)
    return found
  }

  /** The same words to the same order again are a repetition, also after a restart or other writes in between. */
  private async hasWritten(orderId: string, body: string): Promise<boolean> {
    return await getDatabase().selectFrom('task_comment').select('id')
      .where('tenant_id', '=', this.tenantId).where('task_id', '=', orderId).where('author_agent_id', '=', this.me.id)
      .where('body', '=', body).where('deleted_at', 'is', null).limit(1).executeTakeFirst() !== undefined
  }

  private async lastVerdict(orderId: string) {
    const { rows: [last] } = await sql<{ decision: string; reason: string; author: string; agentId: string | null; at: Date }>`
      SELECT d.decision, coalesce(d.reason, '') AS reason, d.decided_by_agent_id AS "agentId", d.decided_at AS at,
        coalesce(a.display_name, a.name, p.display_name, p.full_name, '?') AS author
      FROM delivery_acceptance_decision d LEFT JOIN agent a ON a.id = d.decided_by_agent_id AND a.tenant_id = d.tenant_id
      LEFT JOIN user_profiles p ON p.id = d.decided_by_user_profile_id AND p.tenant_id = d.tenant_id
      WHERE d.tenant_id = ${this.tenantId}::uuid AND d.task_id = ${orderId}::uuid
      ORDER BY d.decided_at DESC, d.id LIMIT 1`.execute(getDatabase())
    return last ?? null
  }

  /** The orders this one follows, with why they failed. */
  private async previousOrders(detail: WorkOrderDetail): Promise<DoorReading['previous']> {
    return Promise.all(detail.links.filter((link) => link.kind === 'follow_up_of' && link.direction === 'out').map(async ({ order }) => {
      const locked = (await this.facts([order.id])).get(order.id)!.locked
      return {
        number: order.number, title: order.title, state: order.state,
        reason: locked ? LOCKED_FOR_AI : (await workReadService.getOrder(this.tenantId, order.id)).order.closedReason,
        result: locked ? null : (await orderResults(this.tenantId, order.id))[0] ?? null,
      }
    }))
  }

  /** A final verdict that was given already and only arrives a second time. */
  private async alreadyJudged(order: DoorOrder, verdict: Verdict, note: string | null): Promise<boolean> {
    const { state, closedReason } = order.detail.order
    if (verdict === 'fehlerhaft') return state === 'faulty' && closedReason === note
    const last = await this.lastVerdict(order.detail.order.id)
    if (last?.agentId !== this.me.id) return false
    return verdict === 'abgenommen' ? state === 'accepted' || state === 'finished' : last.decision === 'rejected' && last.reason === note
  }

  /** Numbers of the checks whose evidence comes from an earlier attempt. */
  private async uncounted(order: DoorOrder): Promise<number[]> {
    const latest = order.detail.attempts.find((attempt) => attempt.purpose !== 'acceptance')?.id
    const { rows } = await sql<{ id: string }>`SELECT id FROM task_acceptance_criterion
      WHERE tenant_id = ${this.tenantId}::uuid AND task_id = ${order.detail.order.id}::uuid
        AND evidence_run_id <> ${latest ?? null}::uuid`.execute(getDatabase())
    return order.detail.checks.flatMap((check, index) => (rows.some((row) => row.id === check.id) ? [index + 1] : []))
  }
}

/** Ready for acceptance, or being accepted. */
const inAcceptance = (state: WorkOrderRow['state']) => state === 'in_review' || state === 'in_acceptance'

function findingId(...parts: string[]): string {
  const hex = createHash('sha256').update(`sara.work-door.finding:${JSON.stringify(parts)}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** Runs a write of an employee alone, also across two running Cores; a second one is asked to come back. */
export async function oneWriteAtATime<T>(tenantId: string, employeeId: string, write: () => Promise<T>): Promise<T> {
  return getDatabase().transaction().execute(async (trx) => {
    const { rows } = await sql<{ free: boolean }>`SELECT pg_try_advisory_xact_lock(
      hashtextextended(${`sara:work-door:${tenantId}:${employeeId}`}, 0)) AS free`.execute(trx)
    if (!rows[0]?.free) throw new WorkError('Another write of this employee is still running.', 'WORK_CONFLICT_RETRY')
    return write()
  })
}
