import { sql, type Kysely, type Transaction } from 'kysely'
import {
  WORK_ANSWERED_TAG,
  WORK_QUESTION_TAG,
  type WorkActorInput,
  type WorkOrderAnswerInput,
  type WorkOrderCreateInput,
  type WorkOrderInboxInput,
  type WorkOrderLinkKind,
  type WorkOrderResultInput,
  type WorkOrderUpdateInput,
} from '@sara/contracts'

import { getDatabase, type Database } from '../../config/database'
import { boardTaskStatusService } from '../BoardTaskStatusService'
import { actingGuest, recordedAuthor } from '../DatabaseTenantContext'
import { auditLogService } from '../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../logging/types'
import { taskService, type CreateTaskInput, type UpdateTaskInput } from '../TaskService'
import { followsOrderRules, type OrderFieldsInput } from './orderRules'
import { taskMayStartSql } from './orderStart'
import { assertMemberMayChange, decidesAsOwner, keepingRelease } from './ownerDecides'
import { finishWork, resumeAcceptance, type Attempt } from './workAttempts'
import { WorkError, withWorkRetry } from './workErrors'
import { profileIdOf, requireActor } from './WorkTopicService'

type AfterCommit = () => Promise<void>

/** How the comment with the owner's answer begins; the read model finds it by this. */
export const ANSWER_OWN = 'Antwort: '
export const ANSWER_AGREED = 'Antwort (Empfehlung angenommen): '
/** How the comment with the question of an employee begins. */
export const QUESTION = 'Frage: '
/** How the comment with the words begins with which somebody ordered it in a chat. */
export const ORDERED_IN_CHAT = 'Im Chat beauftragt: '
/** Is comment `c` the one written together with order `t`? The same words from anybody later are only a comment. */
export const HOLDS_ORDERED_WORDS = sql<boolean>`(c.tenant_id = t.tenant_id AND c.task_id = t.id AND c.deleted_at IS NULL
  AND starts_with(c.body, ${ORDERED_IN_CHAT}) AND c.created_at = t.created_at
  AND c.author_agent_id IS NOT DISTINCT FROM t.created_by_agent_id
  AND c.author_user_profile_id IS NOT DISTINCT FROM t.created_by_user_profile_id)`

/**
 * Orders for people and for the import. It only puts steps together; what an order may do is
 * decided in TaskService (`orderRules.ts`), so a card moved on the board obeys the same rules.
 */
export class WorkOrderService {
  constructor(private readonly injectedDb?: Kysely<Database>) {}

  private get db(): Kysely<Database> {
    return this.injectedDb ?? getDatabase()
  }

  /** One transaction, repeated if the database picks it as deadlock victim; then the follow-ups. */
  private async transaction<T>(
    work: (trx: Transaction<Database>, afterCommit: AfterCommit[]) => Promise<T>
  ): Promise<T> {
    const { value, afterCommit } = await withWorkRetry(async () => {
      const afterCommit: AfterCommit[] = []
      const value = await this.db.transaction().execute((trx) => work(trx, afterCommit))
      return { value, afterCommit }
    })
    for (const step of afterCommit) await step()
    return value
  }

  private async requireOrder(db: Kysely<Database>, tenantId: string, orderId: string, lock = false) {
    const order = await db.selectFrom('task')
      .select(['id', 'title', 'initiative_id', 'board_id', 'milestone_id', 'work_topic_id', 'why', 'is_incident',
        'priority', 'status', 'outcome', 'review_state', 'order_no', 'assigned_agent_id', 'waiting_reason',
        'waiting_for_object_type', 'waiting_for_object_id', 'owner_release'])
      .where('tenant_id', '=', tenantId).where('id', '=', orderId)
      .where('order_no', 'is not', null).where('deleted_at', 'is', null)
      .$if(lock, (query) => query.forUpdate())
      .executeTakeFirst()
    if (!order) throw new WorkError('Order not found', 'WORK_ORDER_NOT_FOUND', 404)
    return order
  }

  private async assignee(tenantId: string, actor: WorkActorInput | null | undefined) {
    if (actor) await requireActor(this.db, tenantId, actor)
    return actor
  }

  async create(
    tenantId: string,
    projectId: string,
    input: WorkOrderCreateInput,
    actor: RequestActorContext,
    options: {
      id?: string; boardId: string | null; note?: string | null; tagIds?: string[]
      /**
       * Written down by SARA in a chat. `words`: what the person said there; null for an idea of
       * hers. It never begins by itself: where its place is released already, it is held until
       * the owner lets it go on.
       */
      chat?: { threadId: string; words: string | null }
    }
  ): Promise<{ id: string; created: boolean }> {
    if (!await followsOrderRules(this.db, tenantId, projectId)) {
      throw new WorkError('Project not found', 'WORK_PROJECT_NOT_FOUND', 404)
    }
    const assignee = await this.assignee(tenantId, input.assignee)
    return this.transaction(async (trx, afterCommit) => {
      const created = await this.createWithin(trx, afterCommit, {
        tenantId,
        initiativeId: projectId,
        boardId: options.boardId,
        title: input.title,
        description: input.what ?? undefined,
        milestoneId: input.milestoneId ?? null,
        priority: input.priority ?? (input.incident ? 'urgent' : 'medium'),
        assigneeUserProfileId: assignee?.kind === 'person' ? assignee.id : undefined,
        assignedAgentId: assignee?.kind === 'employee' ? assignee.id : undefined,
        // The note says what is unsure about a proposal; see `origin.note` in the contract.
        ...(options.chat ? { origin: { origin_kind: 'conversation', origin_ref: options.chat.threadId }, explicitOrigin: true }
          : options.note ? { origin: { origin_kind: 'other', origin_ref: options.note }, explicitOrigin: true } : {}),
        order: { ...orderFields(input), toInbox: input.toInbox },
      }, input.checks ?? [], actor, options.id)
      if (options.tagIds?.length) {
        await taskService.updateWithinTransaction(trx, created.id, { tagIds: options.tagIds }, actor, tenantId, undefined, true)
      }
      if (options.chat) {
        if (options.chat.words) {
          const author = recordedAuthor(actor.actorType, actor.actorId)
          const { created_at: at } = await trx.selectFrom('task').select('created_at')
            .where('tenant_id', '=', tenantId).where('id', '=', created.id).executeTakeFirstOrThrow()
          await this.insertComment(trx, tenantId, created.id, `${ORDERED_IN_CHAT}${options.chat.words}`,
            author.actorType === 'ai_employee' ? { agent: author.actorId } : { user: await profileIdOf(trx, tenantId, author.actorId) }, at)
        }
        if (assignee?.kind === 'employee') {
          await sql`UPDATE task SET control_state = 'paused', paused_at = now() WHERE tenant_id = ${tenantId}::uuid AND id = ${created.id}::uuid
            AND ${taskMayStartSql}`.execute(trx)
        }
      }
      return created
    })
  }

  private async createWithin(
    trx: Transaction<Database>, afterCommit: AfterCommit[], input: CreateTaskInput, checks: string[],
    actor: RequestActorContext, id?: string
  ) {
    const created = await taskService.createWithinTransaction(trx, input, actor, id ? { taskId: id } : {})
    for (const [index, text] of checks.entries()) {
      await taskService.createAcceptanceCriterion(input.tenantId, created.id, { text, sort_order: index }, actor, trx)
    }
    afterCommit.push(() => taskService.afterTaskCreateCommitted(created.id, input.tenantId, actor))
    return created
  }

  async update(tenantId: string, orderId: string, input: WorkOrderUpdateInput, actor: RequestActorContext): Promise<void> {
    const order = await this.requireOrder(this.db, tenantId, orderId)
    const assignee = await this.assignee(tenantId, input.assignee)
    const waitingFor = await this.assignee(tenantId, input.waitingFor)
    const update: UpdateTaskInput = {
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.what === undefined ? {} : { description: input.what ?? '' }),
      ...(input.milestoneId === undefined ? {} : { milestoneId: input.milestoneId }),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.tags === undefined ? {} : { tagIds: input.tags }),
      ...(assignee === undefined ? {} : assignee === null
        ? { assignedAgentId: null, assigneeUserProfileId: null }
        : assignee.kind === 'person'
          ? { assigneeUserProfileId: assignee.id, assignedAgentId: null }
          : { assignedAgentId: assignee.id, assigneeUserProfileId: null }),
      order: {
        ...orderFields(input),
        ...(waitingFor === undefined ? {} : {
          waitingFor: waitingFor && { type: waitingFor.kind === 'person' ? 'user_profile' as const : 'agent' as const, id: waitingFor.id },
        }),
      },
    }
    if (input.state === 'waiting') {
      const waiting = await boardTaskStatusService.findByGroup(this.db, { tenantId, boardId: order.board_id, group: 'waiting' })
      if (!waiting) throw new WorkError('The board of this order has no column for waiting.', 'WORK_INVALID_REQUEST', 400)
      update.statusId = waiting.id
    } else if (input.state) {
      update.status = ({ open: 'todo', in_progress: 'in_progress', in_review: 'review' } as const)[input.state]
    }
    if (input.waitingOn !== undefined) update.waitingReason = input.waitingOn
    await withWorkRetry(() => taskService.update(orderId, update, actor, tenantId))
  }

  /** Accepts, drops or puts back a proposal; the same review as everywhere else in SARA. */
  async inbox(tenantId: string, orderId: string, input: WorkOrderInboxInput, actor: RequestActorContext): Promise<void> {
    await this.requireOrder(this.db, tenantId, orderId)
    await withWorkRetry(() => taskService.review(orderId, input.action === 'accept'
      ? { action: 'accept', work_topic_id: input.topicId, milestone_id: input.milestoneId }
      : input.action === 'dismiss' ? { action: 'dismiss', reason: input.reason } : { action: 'restore' }, actor, tenantId))
  }

  /**
   * The owner answers the question of an order: the answer is his comment, which whoever works on
   * the order reads, and the question tag gives way to "Beantwortet". State and review stay as they
   * are, so nothing starts. Only an order that waited for this answer on behalf of an external
   * employee goes back to where he asked: into the acceptance if the acceptor did, else into the
   * work. That employee is never started by SARA. A later answer is a further comment; the last
   * one counts.
   */
  async answer(tenantId: string, orderId: string, input: WorkOrderAnswerInput, actor: RequestActorContext): Promise<void> {
    await this.transaction(async (trx, afterCommit) => {
      const order = await this.requireOrder(trx, tenantId, orderId, true)
      if (!await decidesAsOwner(trx, tenantId, order.initiative_id, actor)) {
        throw new WorkError('Only the owner of the project answers its questions.', 'WORK_OWNER_ONLY', 403)
      }
      const owner = (await this.ownerOf(trx, tenantId, order.initiative_id))!
      // It counts as his answer, because he lets this guest decide; whose words they are stands with it.
      const guest = actingGuest(actor.actorId)
      await this.insertComment(trx, tenantId, orderId,
        `${input.acceptedRecommendation ? ANSWER_AGREED : ANSWER_OWN}${input.answer}${guest ? `\n\n(von ${guest.name}, Gast)` : ''}`, { user: owner.id })
      const tags = await this.orderTags(trx, tenantId, orderId)
      const waited = tags.question && order.waiting_for_object_type === 'user_profile' && order.waiting_for_object_id === owner.id
      const goesOn = !waited ? undefined : await resumeAcceptance(trx, tenantId, orderId) ? 'review' as const
        : order.assigned_agent_id !== null && (await trx.selectFrom('agent').select('id')
          .where('tenant_id', '=', tenantId).where('id', '=', order.assigned_agent_id).where('harness', '<>', 'sara')
          .executeTakeFirst()) !== undefined ? 'in_progress' as const : undefined
      const result = await taskService.updateWithinTransaction(trx, orderId, {
        tagIds: [...new Set([...tags.others, await this.tagNamed(trx, tenantId, WORK_ANSWERED_TAG)])],
        ...(goesOn ? { status: goesOn } : {}),
      }, actor, tenantId)
      afterCommit.push(() => taskService.afterTaskUpdateCommitted(result.task, result.previousStatus, actor))
    })
  }

  /**
   * An employee asks the owner: the question is a comment of the employee, the order waits for the
   * owner and stands under "Braucht dich". A second question joins one that is still open.
   */
  async ask(tenantId: string, orderId: string, question: string, actor: RequestActorContext): Promise<void> {
    await this.transaction(async (trx, afterCommit) => {
      const order = await this.requireOrder(trx, tenantId, orderId, true)
      const owner = (await this.ownerOf(trx, tenantId, order.initiative_id))!
      const waiting = await boardTaskStatusService.findByGroup(trx, { tenantId, boardId: order.board_id, group: 'waiting' })
      if (!waiting) throw new WorkError('The board of this order has no column for waiting.', 'WORK_INVALID_REQUEST', 400)
      await this.insertComment(trx, tenantId, orderId, `${QUESTION}${question}`, { agent: actor.actorId })
      const tags = await this.orderTags(trx, tenantId, orderId)
      const open = order.waiting_for_object_id === owner.id ? order.waiting_reason : null
      const result = await taskService.updateWithinTransaction(trx, orderId, {
        statusId: waiting.id, waitingReason: open ? `${open}\n\n${question}` : question,
        tagIds: [...new Set([...tags.others, await this.tagNamed(trx, tenantId, WORK_QUESTION_TAG)])],
        order: { waitingFor: { type: 'user_profile', id: owner.id } },
      }, actor, tenantId)
      afterCommit.push(() => taskService.afterTaskUpdateCommitted(result.task, result.previousStatus, actor))
    })
  }

  /** The employee hands over: his result is stored, his attempt ends and the order is in review. */
  async handOver(
    tenantId: string, orderId: string, input: { text: string; attempt: Attempt }, actor: RequestActorContext
  ): Promise<void> {
    await this.transaction(async (trx, afterCommit) => {
      const order = await this.requireOrder(trx, tenantId, orderId, true)
      if (order.outcome) throw new WorkError('The order already has a result. Reopen it first.', 'WORK_ORDER_HAS_RESULT')
      const stored = await taskService.createResultWithinTransaction(trx, {
        taskId: orderId, tenantId, resultType: 'markdown', status: 'final', title: order.title, content: input.text,
        agentSessionId: input.attempt.sessionId, agentSessionRunId: input.attempt.runId,
      }, actor)
      await finishWork(trx, tenantId, input.attempt)
      const result = await taskService.updateWithinTransaction(trx, orderId, { status: 'review' }, actor, tenantId)
      afterCommit.push(async () => {
        taskService.publishResultEventAfterCommit(stored, 'created')
        await taskService.afterTaskUpdateCommitted(result.task, result.previousStatus, actor)
      })
    })
  }

  private ownerOf(db: Kysely<Database>, tenantId: string, projectId: string | null) {
    return db.selectFrom('initiative')
      .innerJoin('user_profiles as profile', (join) => join
        .onRef('profile.id', '=', 'initiative.owner_user_profile_id')
        .onRef('profile.tenant_id', '=', 'initiative.tenant_id'))
      .select(['profile.id', 'profile.user_id'])
      .where('initiative.tenant_id', '=', tenantId).where('initiative.id', '=', projectId).executeTakeFirst()
  }

  private async insertComment(
    trx: Transaction<Database>, tenantId: string, orderId: string, body: string, author: { user: string } | { agent: string }, now = new Date()
  ): Promise<void> {
    await trx.insertInto('task_comment').values({
      id: crypto.randomUUID(), tenant_id: tenantId, task_id: orderId, parent_comment_id: null, body,
      author_user_profile_id: 'user' in author ? author.user : null, author_agent_id: 'agent' in author ? author.agent : null,
      created_at: now, updated_at: now, deleted_at: null,
    }).execute()
  }

  private async orderTags(trx: Transaction<Database>, tenantId: string, orderId: string) {
    const tags = await trx.selectFrom('task_tag').innerJoin('tag', (join) => join
      .onRef('tag.id', '=', 'task_tag.tag_id').onRef('tag.tenant_id', '=', 'task_tag.tenant_id'))
      .select(['tag.id', 'tag.name'])
      .where('task_tag.tenant_id', '=', tenantId).where('task_tag.task_id', '=', orderId).execute()
    const others = tags.filter((tag) => tag.name !== WORK_QUESTION_TAG).map((tag) => tag.id)
    return { others, question: others.length < tags.length }
  }

  private async tagNamed(trx: Transaction<Database>, tenantId: string, name: string): Promise<string> {
    const existing = await trx.selectFrom('tag').select('id')
      .where('tenant_id', '=', tenantId).where('name', '=', name).orderBy('created_at').executeTakeFirst()
    return existing?.id ?? (await trx.insertInto('tag')
      .values({ id: crypto.randomUUID(), tenant_id: tenantId, name, color: null, created_at: new Date() })
      .returning('id').executeTakeFirstOrThrow()).id
  }

  async result(tenantId: string, orderId: string, input: WorkOrderResultInput, actor: RequestActorContext): Promise<void> {
    if (['faulty', 'cancelled', 'retired'].includes(input.outcome) && !input.reason) {
      throw new WorkError('Please say why.', 'WORK_ORDER_REASON_REQUIRED', 400)
    }
    if (input.outcome === 'replaced' && !input.otherOrderId) {
      throw new WorkError('Please name the order that replaces this one.', 'WORK_ORDER_OTHER_REQUIRED', 400)
    }
    await this.transaction(async (trx, afterCommit) => {
      const order = await this.requireOrder(trx, tenantId, orderId, true)
      // One that waits for the release goes on: the rules know whose it is, and what "accepted" by him means.
      if (order.outcome && order.owner_release !== 'pending') {
        throw new WorkError('The order already has a result. Reopen it first.', 'WORK_ORDER_HAS_RESULT')
      }
      const other = input.otherOrderId ? await this.requireOrder(trx, tenantId, input.otherOrderId) : null
      if (other?.id === orderId) throw new WorkError('An order cannot be linked to itself.', 'WORK_LINK_SELF', 400)
      const result = await taskService.updateWithinTransaction(trx, orderId, {
        status: input.outcome === 'accepted' ? 'done' : 'cancelled',
        order: { result: { outcome: input.outcome, reason: input.reason ?? null, gapNote: input.gapNote ?? null } },
      }, actor, tenantId)
      afterCommit.push(() => taskService.afterTaskUpdateCommitted(result.task, result.previousStatus, actor))

      let successor: string | null = null
      if (input.outcome === 'replaced') {
        successor = other!.id
        await this.insertLink(trx, tenantId, orderId, 'replaced_by', successor)
      } else if (input.outcome === 'faulty' && (input.followUp || other)) {
        successor = other?.id ?? (await this.createWithin(trx, afterCommit, {
          tenantId, initiativeId: order.initiative_id!, boardId: order.board_id, title: input.followUp!.title,
          milestoneId: order.milestone_id, priority: order.priority as CreateTaskInput['priority'],
          order: { workTopicId: order.work_topic_id, why: order.why, isIncident: order.is_incident },
        }, [], actor)).id
        await this.insertLink(trx, tenantId, successor, 'follow_up_of', orderId)
      }
      if (successor) await this.moveWaitingOrders(trx, tenantId, orderId, successor, actor)
    })
  }

  /** Who waited for this order now waits for its follow-up or replacement. */
  private async moveWaitingOrders(trx: Transaction<Database>, tenantId: string, from: string, to: string, actor: RequestActorContext): Promise<void> {
    const waiting = await trx.selectFrom('task_link').innerJoin('task', (join) => join
      .onRef('task.id', '=', 'task_link.task_id').onRef('task.tenant_id', '=', 'task_link.tenant_id'))
      .select(['task_link.task_id', 'task_link.after_owner_release'])
      .where('task_link.tenant_id', '=', tenantId).where('task_link.other_task_id', '=', from)
      .where('task_link.kind', '=', 'after').where('task.closed_at', 'is', null).execute()
    await keepingRelease(trx, tenantId, waiting.map((link) => link.task_id), actor, async () => {
      for (const { task_id: taskId, after_owner_release: afterRelease } of waiting) {
        await trx.deleteFrom('task_link').where('tenant_id', '=', tenantId)
          .where('task_id', '=', taskId).where('kind', '=', 'after').where('other_task_id', '=', from).execute()
        // The successor itself may have waited for the order it now replaces.
        if (taskId !== to) await this.insertLink(trx, tenantId, taskId, 'after', to, { mayExist: true, afterRelease })
      }
    })
  }

  /**
   * The owner has looked at what an employee accepted: the order is finished. Several at once are
   * one decision, so either all of them are released or none. One that is released already counts
   * as done, so the same request may arrive twice.
   */
  async release(tenantId: string, orderIds: readonly string[], actor: RequestActorContext): Promise<void> {
    await this.transaction(async (trx, afterCommit) => {
      // Always in the same order, so two requests with the same orders cannot block each other.
      for (const orderId of [...new Set(orderIds)].sort()) {
        const order = await this.requireOrder(trx, tenantId, orderId, true)
        if (!await decidesAsOwner(trx, tenantId, order.initiative_id, actor)) {
          throw new WorkError('Only the owner of the project releases an accepted order.', 'WORK_OWNER_ONLY', 403)
        }
        if (order.owner_release === 'released') continue
        if (order.outcome !== 'accepted' || order.owner_release !== 'pending') {
          throw new WorkError('The order does not wait for a release.', 'WORK_ORDER_NOT_ACCEPTED')
        }
        const result = await taskService.updateWithinTransaction(trx, orderId, {
          status: 'done', order: { result: { outcome: 'accepted', reason: null, gapNote: null } },
        }, actor, tenantId)
        afterCommit.push(() => taskService.afterTaskUpdateCommitted(result.task, result.previousStatus, actor))
      }
    })
  }

  /** May the named acceptors begin without being asked? Only the owner says so. It starts nobody. */
  async setAutomaticAcceptance(tenantId: string, projectId: string, on: boolean, actor: RequestActorContext): Promise<void> {
    await this.transaction(async (trx) => {
      if (!await decidesAsOwner(trx, tenantId, projectId, actor)) {
        throw new WorkError('Only the owner of the project switches the automatic acceptance.', 'WORK_OWNER_ONLY', 403)
      }
      const before = await trx.selectFrom('initiative').selectAll()
        .where('tenant_id', '=', tenantId).where('id', '=', projectId).forUpdate().executeTakeFirstOrThrow()
      if (before.automatic_acceptance === on) return
      const after = await trx.updateTable('initiative').set({ automatic_acceptance: on, updated_at: new Date() })
        .where('tenant_id', '=', tenantId).where('id', '=', projectId).returningAll().executeTakeFirstOrThrow()
      await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
        action: 'update', entityType: 'initiative', entityId: projectId,
        revisions: [{ tableName: 'initiative', recordPk: projectId, op: 'U',
          before: before as unknown as Record<string, unknown>, after: after as unknown as Record<string, unknown> }],
      })
    })
  }

  async reopen(tenantId: string, orderId: string, actor: RequestActorContext): Promise<void> {
    const order = await this.requireOrder(this.db, tenantId, orderId)
    if (!order.outcome) throw new WorkError('The order is still open.', 'WORK_ORDER_NOT_CLOSED')
    await withWorkRetry(() => taskService.update(orderId, { status: 'todo' }, actor, tenantId))
  }

  /**
   * The way is right, but something is missing: back to work, with the verdict and its reason kept.
   * From the acceptance, and by the owner also from an order an employee has accepted.
   */
  async sendBack(tenantId: string, orderId: string, reason: string, actor: RequestActorContext): Promise<void> {
    await this.transaction(async (trx, afterCommit) => {
      const order = await this.requireOrder(trx, tenantId, orderId, true)
      if (order.status !== 'review' && order.owner_release !== 'pending') {
        throw new WorkError('The order is not in review.', 'WORK_ORDER_NOT_IN_REVIEW')
      }
      const result = await taskService.updateWithinTransaction(trx, orderId,
        { status: 'in_progress', order: { returned: { reason } } }, actor, tenantId)
      afterCommit.push(() => taskService.afterTaskUpdateCommitted(result.task, result.previousStatus, actor))
    })
    // The comment is what the builder reads.
    await taskService.createComment({
      taskId: orderId, tenantId, body: reason,
      userId: actor.actorType === 'user' ? actor.actorId : null,
      authorAgentId: actor.actorType === 'ai_employee' ? actor.actorId : null,
    })
  }

  /** The same "after" link again only changes for what it waits. */
  async addLink(
    tenantId: string, orderId: string, kind: WorkOrderLinkKind, otherOrderId: string, afterRelease?: boolean, actor?: RequestActorContext
  ): Promise<void> {
    await this.transaction(async (trx) => {
      await assertMemberMayChange(trx, tenantId, orderId, actor, 'wording')
      await this.requireOrder(trx, tenantId, orderId)
      await this.requireOrder(trx, tenantId, otherOrderId)
      if (kind === 'after' && afterRelease !== undefined) {
        const changed = await keepingRelease(trx, tenantId, [orderId], actor, () => trx.updateTable('task_link').set({ after_owner_release: afterRelease })
          .where('tenant_id', '=', tenantId).where('task_id', '=', orderId).where('kind', '=', kind)
          .where('other_task_id', '=', otherOrderId).returning('task_id').executeTakeFirst())
        if (changed) return
      }
      await this.insertLink(trx, tenantId, orderId, kind, otherOrderId, { afterRelease })
    })
  }

  /** Without its predecessor an order may start, so it counts as a change of the one that waits. */
  async removeLink(tenantId: string, orderId: string, linkId: string, actor?: RequestActorContext): Promise<void> {
    const [, direction, kind, other] = /^(out|in):(after|follow_up_of|replaced_by):([0-9a-f-]{36})$/u.exec(linkId) ?? []
    const [from, to] = direction === 'out' ? [orderId, other] : [other, orderId]
    const deleted = kind && other && await this.transaction(async (trx) => {
      await this.requireOrder(trx, tenantId, orderId)
      await assertMemberMayChange(trx, tenantId, from!, actor, 'wording')
      return keepingRelease(trx, tenantId, [from!], actor, () => trx.deleteFrom('task_link')
        .where('tenant_id', '=', tenantId).where('task_id', '=', from!).where('kind', '=', kind as WorkOrderLinkKind)
        .where('other_task_id', '=', to!).returning('task_id').executeTakeFirst())
    })
    if (!deleted) throw new WorkError('Link not found', 'WORK_LINK_NOT_FOUND', 404)
  }

  private async insertLink(
    trx: Transaction<Database>, tenantId: string, orderId: string, kind: WorkOrderLinkKind, otherId: string,
    { mayExist = false, afterRelease = false }: { mayExist?: boolean; afterRelease?: boolean } = {}
  ): Promise<void> {
    if (orderId === otherId) throw new WorkError('An order cannot be linked to itself.', 'WORK_LINK_SELF', 400)
    const inserted = await trx.insertInto('task_link')
      .values({ tenant_id: tenantId, task_id: orderId, kind, other_task_id: otherId, after_owner_release: afterRelease })
      .onConflict((conflict) => conflict.doNothing()).returning('task_id').executeTakeFirst()
    if (!inserted && !mayExist) throw new WorkError('The two orders are linked like this already.', 'WORK_LINK_EXISTS')
  }
}

function orderFields(input: WorkOrderUpdateInput | WorkOrderCreateInput): OrderFieldsInput {
  return {
    workTopicId: input.topicId,
    why: input.why,
    how: input.how,
    isIncident: input.incident,
    sessionMode: input.sessionMode,
    acceptanceBy: input.acceptanceBy,
    acceptorAgentId: input.acceptorAgentId,
    ownerReleaseRequired: input.ownerRelease,
  }
}

export const workOrderService = new WorkOrderService()
