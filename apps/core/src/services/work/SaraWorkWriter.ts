import { sql } from 'kysely'
import type { WorkMilestone, WorkOrderCreateInput, WorkOrderDetail, WorkOrderUpdateInput } from '@sara/contracts'

import { getDatabase } from '../../config/database'
import { actingGuest, recordedAuthor } from '../DatabaseTenantContext'
import { initiativeDeliverableService } from '../InitiativeDeliverableService'
import type { RequestActorContext } from '../logging/types'
import { preparedObjectRegistrationService } from '../prepared-metadata'
import { taskService } from '../TaskService'
import { RELEASED, taskMayStartSql } from './orderStart'
import { commentAuthor } from './ownerDecides'
import { idIn, pick, pickActor, pickOrder, pickProject, pickRule, pickTopic, plain, ruleWords } from './SaraWorkReader'
import type { WORK_ACTIONS } from './saraWorkActions'
import { linkRule, readTopicRules, unlinkRule } from './topicRules'
import { WorkError } from './workErrors'
import { workOrderService } from './WorkOrderService'
import { workReadService } from './WorkReadService'
import { workTopicService } from './WorkTopicService'

export interface WorkChangeRequest {
  action: (typeof WORK_ACTIONS)[number]
  owner_words?: string
  project?: string
  order?: string
  topic?: string
  milestone?: string
  name?: string
  why?: string
  what?: string
  how?: string
  checks?: string[]
  assignee?: string
  incident?: boolean
  goal?: string
  description?: string
  parent?: string
  target?: string
  current?: string
  due_date?: string
  text?: string
  after?: string
  follow_up_of?: string
  after_release?: boolean
  rule_ref?: string
}

/** Who speaks: the person whose present message contains these words, and in which conversation. */
export interface OrderedInChat { userId: string; words: string }
export interface SaraWorkContext {
  tenantId: string
  agentId: string
  userId: string | null
  threadId: string | null
  /** null: nobody has asked for it in this very message; then it is an idea of SARA's. */
  ordered: OrderedInChat | null
  /** What the project management has shown her in this conversation, and what she wrote there herself. */
  shown: () => Promise<ShownWords>
  /** The same for a repeated call, so nothing is created twice. */
  newId: string
}

/** Does every line of these words stand in the other text, however it is indented or headed there? */
const standsIn = (words: string, text: string) => words.split('\n').map((line) => plain(line.replace(/^[\s#]+/u, ''))).every((line) => text.includes(line))
export interface ShownWords { text: string; written: ReadonlySet<string> }
const knows = (shown: ShownWords, words: string) => shown.written.has(plain(words)) || standsIn(words, shown.text)

type Values = Array<[name: string, before: string | number | boolean | null | undefined, after: string | number | boolean | null | undefined]>
/** What a change did: each value before and after. Of the long texts only the names, and where they are read. */
function difference(values: Values, texts: Values, readAt: string) {
  const other = ([, before, after]: Values[number]) => (before ?? null) !== (after ?? null)
  const rewritten = texts.filter(other).map(([name]) => name)
  return {
    changed: Object.fromEntries(values.filter(other).map(([name, before, after]) => [name, { before: before ?? null, after: after ?? null }])),
    ...(rewritten.length ? { rewritten: `${rewritten.join(', ')}. The words are read with project_work_read, ${readAt}.` } : {}),
  }
}

/** An idea needs nobody's word: it waits in the Eingang. What only adds to an order or a Stand neither. */
const WITHOUT_WORD = new Set<WorkChangeRequest['action']>(['create_order', 'comment', 'write_stand'])

const given = <T extends object>(fields: T): T => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T
const missing = (what: string) => new WorkError(`Missing: ${what}.`, 'WORK_INVALID_REQUEST', 400)

/**
 * Writes for SARA through the same services as the screens. What waits for the owner is refused
 * there (`ownerDecides.ts`), not here. She never releases, accepts, answers or ends anything: there
 * is no action for it. Nothing she writes makes anybody begin.
 */
export class SaraWorkWriter {
  /** SARA writes; for whom stands beside it in the history. */
  private readonly sara: RequestActorContext

  constructor(private readonly of: SaraWorkContext) {
    this.sara = {
      traceId: crypto.randomUUID(), source: 'canonical-agent', actorType: 'ai_employee', actorId: of.agentId, tenantId: of.tenantId, principalUserId: of.userId,
    }
  }

  async change(request: WorkChangeRequest): Promise<Record<string, unknown>> {
    if (!this.of.ordered && !WITHOUT_WORD.has(request.action)) {
      throw new WorkError('Only on the word of the person in this chat: copy the words of the present message that ask for it into owner_words. '
        + 'An idea of your own goes into the Eingang with action=create_order without owner_words.', 'WORK_INVALID_REQUEST', 403)
    }
    switch (request.action) {
      case 'create_order': return this.createOrder(request)
      case 'change_order': return this.changeOrder(request)
      case 'comment': return this.comment(request)
      case 'add_check': return this.addChecks(request)
      case 'link_orders': return this.linkOrders(request)
      case 'create_topic': case 'change_topic': return this.topic(request)
      case 'create_milestone': case 'change_milestone': return this.milestone(request)
      case 'write_stand': return this.stand(request)
      case 'link_rule': case 'unlink_rule': return this.rule(request)
    }
  }

  private async createOrder(request: WorkChangeRequest) {
    const { tenantId, ordered, threadId, newId } = this.of
    if (!request.name) throw missing('name (title of the order)')
    const project = await pickProject(tenantId, request.project)
    const [topic, assignee, milestoneId, after, followUpOf] = await Promise.all([
      request.topic ? pickTopic(tenantId, request.topic) : null, request.assignee ? pickActor(tenantId, request.assignee) : null,
      request.milestone ? this.milestoneId(project.id, request.milestone) : undefined,
      request.after ? pickOrder(tenantId, request.after) : null, request.follow_up_of ? pickOrder(tenantId, request.follow_up_of) : null,
    ])
    const person: RequestActorContext | null = ordered && { traceId: this.sara.traceId, source: 'canonical-agent', actorType: 'user', actorId: ordered.userId, tenantId }
    // His own order only when he said so himself; a guest or another member proposes it with his words.
    const his = person !== null && project.mine && recordedAuthor(person.actorType, person.actorId).actorType === 'user'
    const known = await getDatabase().selectFrom('task').select('id').where('tenant_id', '=', tenantId).where('id', '=', newId).executeTakeFirst()
    if (!known) {
      const input: WorkOrderCreateInput = given({
        title: request.name, topicId: topic?.id, milestoneId, why: request.why, what: request.what, how: request.how,
        checks: request.checks, incident: request.incident, assignee: assignee ? { kind: assignee.kind, id: assignee.id } : undefined, toInbox: !his,
      })
      await workOrderService.create(tenantId, project.id, input, person ?? this.sara, {
        id: newId, boardId: project.boardId, ...(threadId ? { chat: { threadId, words: ordered?.words ?? null } } : {}),
      })
    }
    for (const [other, kind] of [[after, 'after'], [followUpOf, 'follow_up_of']] as const) if (other) await this.addLink(newId, kind, other, request.after_release)
    const { order } = await workReadService.getOrder(tenantId, newId)
    return {
      order: order.number, title: order.title, state: order.state, topic: order.topic?.name ?? null, assignee: order.assignee?.name ?? null, address: this.address(project.boardId, `task=${newId}`),
      note: order.state === 'inbox'
        ? `It is a proposal in the Eingang. Whether it becomes an order, ${project.owner.name} decides there.`
        : order.held ? `It is written down and held: ${order.assignee?.name} begins only when ${project.owner.name} lets it go on in the order.`
          : `It is written down as open. Nobody has begun and it is not released; ${await this.whatHoldsBack(newId, project.owner.name)}`,
    }
  }

  /** Why an open order does not begin yet, in words SARA can pass on. */
  private async whatHoldsBack(orderId: string, owner: string): Promise<string> {
    const { rows: [facts] } = await sql<{ start: boolean; topic: boolean; released: boolean; checks: boolean; assigned: boolean }>`
      SELECT ${taskMayStartSql} AS start, task.work_topic_id IS NOT NULL AS topic, task.assigned_agent_id IS NOT NULL AS assigned,
        coalesce(d.released_at, CASE WHEN task.milestone_id IS NULL THEN w.released_at END) IS NOT NULL OR task.is_incident AS released,
        EXISTS (SELECT 1 FROM task_acceptance_criterion c WHERE c.tenant_id = task.tenant_id AND c.task_id = task.id) AS checks
      FROM task LEFT JOIN work_topic w ON w.id = task.work_topic_id AND w.tenant_id = task.tenant_id
      LEFT JOIN initiative_deliverable d ON d.id = task.milestone_id AND d.tenant_id = task.tenant_id
      WHERE task.tenant_id = ${this.of.tenantId}::uuid AND task.id = ${orderId}::uuid`.execute(getDatabase())
    const open = [facts!.topic ? null : 'it has no Thema', facts!.topic && !facts!.released ? `${owner} has not released its Thema or Meilenstein` : null,
      facts!.checks ? null : 'it has no checks', facts!.assigned ? null : 'no employee is assigned'].filter(Boolean)
    return open.length ? `still open: ${open.join(', ')}.` : 'it waits for its predecessors.'
  }

  private async changeOrder(request: WorkChangeRequest) {
    const id = await this.order(request)
    const { tenantId } = this.of
    const was = await workReadService.getOrder(tenantId, id)
    const before = was.order
    const [topic, assignee, milestoneId] = await Promise.all([
      request.topic ? pickTopic(tenantId, request.topic) : null, request.assignee ? pickActor(tenantId, request.assignee) : null,
      request.milestone ? this.milestoneId(before.project.id, request.milestone) : undefined,
    ])
    const input: WorkOrderUpdateInput = given({
      title: request.name, why: request.why, what: request.what, how: request.how, incident: request.incident, topicId: topic?.id, milestoneId,
      assignee: assignee ? { kind: assignee.kind, id: assignee.id } : undefined,
    })
    if (!Object.keys(input).length) throw missing('at least one field to change')
    await this.assertAsShown(`# ${before.number}: `, `Order ${before.number}`, [['Warum', before.why, request.why], ['Was', before.what, request.what], ['Wie', before.how, request.how]])
    const update = () => workOrderService.update(tenantId, id, input, this.sara)
    // Only where it lies, who does it and whether it is urgent can make somebody begin; words cannot.
    if (['topicId', 'milestoneId', 'assignee', 'incident'].some((field) => field in input)) await this.withoutBeginning(id, update)
    else await update()
    return this.changed(id, was)
  }

  private async addChecks(request: WorkChangeRequest) {
    const id = await this.order(request)
    const texts = request.checks?.length ? request.checks : request.text ? [request.text] : []
    if (!texts.length) throw missing('checks')
    const { tenantId } = this.of
    const was = await workReadService.getOrder(tenantId, id)
    const present = new Set(was.checks.map((check) => check.text))
    await this.withoutBeginning(id, async () => {
      for (const text of texts) if (!present.has(text)) await taskService.createAcceptanceCriterion(tenantId, id, { text }, this.sara)
    })
    return this.changed(id, was)
  }

  /**
   * A change that makes an open order ready for its employee does not make him begin: the order is
   * held before the change, and goes on afterwards unless he could begin now and could not before.
   */
  private async withoutBeginning(id: string, change: () => Promise<unknown>): Promise<void> {
    const { tenantId } = this.of
    const facts = async () => (await sql<{ start: boolean; released: boolean; open: boolean; agent: string | null }>`SELECT ${taskMayStartSql} AS start, ${RELEASED} AS released,
        task.assigned_agent_id AS agent, task.control_state = 'active' AND task.status IN ('backlog', 'todo')
          AND task.review_state IS DISTINCT FROM 'not_reviewed' AND task.outcome IS NULL AS open
      FROM task WHERE task.tenant_id = ${tenantId}::uuid AND task.id = ${id}::uuid`.execute(getDatabase())).rows[0]!
    const before = await facts()
    if (!before.open) {
      await change()
      return
    }
    await taskService.pauseTaskTree(id, tenantId, this.sara, { ownHold: true })
    try {
      await change()
    } finally {
      const after = await facts()
      const begins = after.start && after.agent !== null && !(before.start && before.agent === after.agent)
      // On the word of a guest nothing counts as released either; the owner sees it held and decides.
      const releases = actingGuest(this.of.userId) !== null && after.released && !before.released
      if (!begins && !releases) await taskService.resumeTaskTree(id, tenantId, this.sara, { ownHold: true })
    }
  }

  private async comment(request: WorkChangeRequest) {
    const id = await this.order(request)
    if (!request.text) throw missing('text')
    const { tenantId, agentId } = this.of
    const author = await commentAuthor(getDatabase(), tenantId, id, agentId)
    const said = await getDatabase().selectFrom('task_comment').select('id').where('tenant_id', '=', tenantId).where('task_id', '=', id)
      .where('author_agent_id', 'is not distinct from', author.author_agent_id)
      .where('author_user_profile_id', 'is not distinct from', author.author_user_profile_id).where('body', '=', request.text).where('deleted_at', 'is', null).executeTakeFirst()
    if (!said) await taskService.createComment({ taskId: id, tenantId, authorAgentId: agentId, body: request.text })
    return { ...await this.changed(id), added: 'comment' }
  }

  private async linkOrders(request: WorkChangeRequest) {
    const id = await this.order(request)
    if (!request.after && !request.follow_up_of) throw missing('after or follow_up_of (number of the other order)')
    const was = await workReadService.getOrder(this.of.tenantId, id)
    if (request.after) await this.addLink(id, 'after', await pickOrder(this.of.tenantId, request.after), request.after_release)
    if (request.follow_up_of) await this.addLink(id, 'follow_up_of', await pickOrder(this.of.tenantId, request.follow_up_of))
    return this.changed(id, was)
  }

  private async addLink(id: string, kind: 'after' | 'follow_up_of', other: string, afterRelease?: boolean): Promise<void> {
    await workOrderService.addLink(this.of.tenantId, id, kind, other, kind === 'after' ? afterRelease : undefined, this.sara)
      .catch((error: unknown) => { if ((error as { code?: string }).code !== 'WORK_LINK_EXISTS') throw error })
  }

  private async topic(request: WorkChangeRequest) {
    const { tenantId, newId } = this.of
    const project = await pickProject(tenantId, request.project)
    const top = request.parent !== undefined && /^(oben|top|ganz oben)$/iu.test(request.parent.trim())
    const [parent, responsible] = await Promise.all([
      request.parent && !top ? pickTopic(tenantId, request.parent) : null, request.assignee ? pickActor(tenantId, request.assignee) : null,
    ])
    const fields = given({
      name: request.name, goal: request.goal, description: request.description,
      responsible: responsible ? { kind: responsible.kind, id: responsible.id } : undefined,
    })
    let id: string
    let was: Awaited<ReturnType<typeof workReadService.getTopic>> | undefined
    if (request.action === 'create_topic') {
      if (!request.name) throw missing('name')
      const known = await getDatabase().selectFrom('work_topic').select('id').where('tenant_id', '=', tenantId).where('id', '=', newId).executeTakeFirst()
      id = known?.id ?? (await workTopicService.create(tenantId, { ...fields, name: request.name, parentIds: parent ? [parent.id] : [] }, this.sara, { id: newId })).id
    } else {
      if (!request.topic) throw missing('topic')
      if (!Object.keys(fields).length && request.parent === undefined) throw missing('at least one field to change')
      id = (await pickTopic(tenantId, request.topic)).id
      was = await workReadService.getTopic(tenantId, id)
      const before = was.topic
      await this.assertAsShown(`# Thema ${before.name}`, `Thema ${before.name}`, [['Ziel', before.goal, request.goal], ['Beschreibung', before.description, request.description]])
      await workTopicService.update(tenantId, id, { ...fields, ...(request.parent === undefined ? {} : { parentId: parent?.id ?? null }) }, this.sara)
    }
    const { topic, places } = await workReadService.getTopic(tenantId, id)
    const under = (of: typeof places) => of.map((place) => place.path.join(' > ')).join('; ') || null
    return {
      topic: topic.name, under: places.map((place) => place.path.join(' > ')), released: topic.released, address: this.address(project.boardId, `topic=${id}`),
      ...(was ? difference([['name', was.topic.name, topic.name], ['under', under(was.places), under(places)], ['responsible', was.topic.responsible?.name, topic.responsible?.name]],
        [['goal', was.topic.goal, topic.goal], ['description', was.topic.description, topic.description]], `view=topic, topic=${topic.name}`) : {}),
    }
  }

  private async milestone(request: WorkChangeRequest) {
    const { tenantId, newId } = this.of
    const project = await pickProject(tenantId, request.project)
    const topic = request.topic ? await pickTopic(tenantId, request.topic) : null
    const fields = given({
      title: request.name, description: request.description, target_text: request.target, current_text: request.current, due_date: request.due_date, work_topic_id: topic?.id,
    })
    let id: string
    let was: WorkMilestone | undefined
    if (request.action === 'create_milestone') {
      if (!request.name || !topic) throw missing('name and topic')
      const known = await getDatabase().selectFrom('initiative_deliverable').select('id').where('tenant_id', '=', tenantId).where('id', '=', newId).executeTakeFirst()
      id = known?.id ?? (await initiativeDeliverableService.create(tenantId, project.id, { ...fields, title: request.name }, this.sara, { id: newId })).id
    } else {
      if (!request.milestone) throw missing('milestone')
      if (!Object.keys(fields).length) throw missing('at least one field to change')
      was = await this.pickMilestone(project.id, request.milestone)
      id = was.id
      await initiativeDeliverableService.update(tenantId, id, fields, this.sara)
    }
    void preparedObjectRegistrationService.registerInitiativeDeliverableById(tenantId, id)
    const milestone = await workReadService.getMilestone(tenantId, id)
    return { milestone: milestone.title, topic: milestone.topic?.name ?? null, target: milestone.target, current: milestone.current, released: milestone.released,
      ...(was ? difference([['name', was.title, milestone.title], ['topic', was.topic?.name, milestone.topic?.name], ['target', was.target, milestone.target],
        ['current', was.current, milestone.current], ['due_date', was.dueDate, milestone.dueDate]], [['description', was.description, milestone.description]], `view=topic, topic=${milestone.topic?.name}`) : {}) }
  }

  private async milestoneId(projectId: string, wanted: string): Promise<string> {
    return (await this.pickMilestone(projectId, wanted)).id
  }

  private async pickMilestone(projectId: string, wanted: string): Promise<WorkMilestone> {
    return pick((await workReadService.listMilestones(this.of.tenantId, projectId)).map((item) => ({ ...item, name: item.title })), wanted, 'Meilenstein')
  }

  private async stand(request: WorkChangeRequest) {
    const { tenantId, agentId } = this.of
    if (!request.topic || !request.text) throw missing('topic and text (the complete new Stand)')
    const { id, name } = await pickTopic(tenantId, request.topic)
    const [latest] = await workReadService.listStand(tenantId, id, true)
    const newer = (now: string) => new WorkError(`Nothing is written yet: you have not seen the present Stand of ${name}. It says:\n${now}\n`
      + 'Keep what still holds, add yours, and send the complete new Stand again.', 'WORK_STAND_CHANGED', 409)
    if (latest?.body === request.text && latest.by.id === agentId) return { topic: name, stand: 'written' }
    if (latest && !knows(await this.of.shown(), latest.body)) throw newer(latest.body)
    await workTopicService.writeStand(tenantId, id, request.text, latest?.version ?? 0, this.sara).catch(async (error: unknown) => {
      if ((error as { code?: string }).code !== 'WORK_STAND_CHANGED') throw error
      throw newer((await workReadService.listStand(tenantId, id, true))[0]!.body)
    })
    return { topic: name, stand: 'written' }
  }

  /**
   * Words somebody else changed after she read them in this conversation are not overwritten: she gets
   * what is valid now, and with that in view the same call goes through. She never names a version.
   */
  private async assertAsShown(heading: string, what: string, fields: Array<[label: string, now: string | null, wanted: string | undefined]>): Promise<void> {
    const replaced = fields.filter(([, now, wanted]) => now?.trim() && wanted !== undefined && wanted !== now)
    if (!replaced.length) return
    const shown = await this.of.shown()
    if (!standsIn(heading, shown.text)) return
    const changed = replaced.filter(([, now]) => !knows(shown, now!))
    if (changed.length) {
      throw new WorkError(`Nothing is changed yet: somebody changed ${what} after you read it here. Now it says:\n${changed.map(([label, now]) => `${label}: ${now}`).join('\n')}\n`
        + 'Keep what still holds, add yours, and send it again.', 'WORK_CONFLICT_RETRY', 409)
    }
  }

  private async rule(request: WorkChangeRequest) {
    const { tenantId } = this.of
    if (!request.topic || !request.rule_ref) throw missing('topic and rule_ref (its reference from view=rules, or its words)')
    const { id, name } = await pickTopic(tenantId, request.topic)
    const present = (await readTopicRules(tenantId, id)).items
    if (request.action === 'link_rule') {
      const unitId = await pickRule(tenantId, this.of.userId, request.rule_ref)
      if (present.find((rule) => rule.unitId === unitId)?.topic.id !== id) await linkRule(tenantId, id, unitId, this.sara)
    } else {
      const [unit, words] = [idIn(request.rule_ref), ruleWords(request.rule_ref)]
      const linked = present.find((rule) => (unit ? rule.unitId === unit || rule.id === unit : plain(rule.text) === words))
      if (!linked) {
        throw new WorkError(`"${request.rule_ref}" is not linked here. ${present.length ? `Linked are: ${present.map((rule) => rule.text).join('; ')}. Send the words of one of them.` : 'No rule is.'}`, 'WORK_RULE_NOT_FOUND', 404)
      }
      if (linked.topic.id !== id) throw new WorkError(`It applies here because it is linked to "${linked.topic.name}" above. Take it off there.`, 'WORK_RULE_NOT_FOUND', 409)
      await unlinkRule(tenantId, id, linked.id, this.sara)
    }
    const { items } = await readTopicRules(tenantId, id)
    return { topic: name, applies: items.map((rule) => ({ rule: rule.text, linked_to: rule.topic.name })) }
  }

  private async order(request: WorkChangeRequest): Promise<string> {
    if (!request.order) throw missing('order (its number, for example SARA-57)')
    return pickOrder(this.of.tenantId, request.order)
  }

  /** The order as it is now; `was`: read before the change, so that the answer names both values. */
  private async changed(id: string, was?: WorkOrderDetail) {
    const now = await workReadService.getOrder(this.of.tenantId, id)
    const { order, checks } = now
    const links = (of: WorkOrderDetail) => of.links.filter((link) => link.direction === 'out').map((link) => `${link.kind} ${link.order.number}`).sort().join(', ') || null
    return {
      order: order.number, title: order.title, state: order.state,
      ...(was ? difference([['name', was.order.title, order.title], ['topic', was.order.topic?.name, order.topic?.name], ['milestone', was.order.milestone?.name, order.milestone?.name],
        ['assignee', was.order.assignee?.name, order.assignee?.name], ['incident', was.order.incident, order.incident], ['checks', was.checks.length, checks.length], ['links', links(was), links(now)]],
      [['why', was.order.why, order.why], ['what', was.order.what, order.what], ['how', was.order.how, order.how]], `view=order, order=${order.number}`) : {}),
      checks: checks.length, assignee: order.assignee?.name ?? null, topic: order.topic?.name ?? null,
      address: this.address(order.boardId, `task=${id}`), ...(order.held ? { note: 'It is held; it begins only when the owner lets it go on in the order.' } : {}),
    }
  }

  private address = (boardId: string | null, target: string) => `/tasks?${boardId ? `board=${boardId}&` : ''}${target}`
}
