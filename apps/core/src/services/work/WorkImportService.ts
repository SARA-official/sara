import { createHash } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { ensureDevelopmentObject } from '../atomic-units/KnowledgeDoorService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { initiativeDeliverableService } from '../InitiativeDeliverableService'
import { auditLogService } from '../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../logging/types'
import { ObjectRelationshipService } from '../ObjectRelationshipService'
import { preparedObjectRegistrationService } from '../prepared-metadata'
import { taskService } from '../TaskService'
import { WORK_IMPORT_SOURCE } from './ownerDecides'
import { withWorkRetry } from './workErrors'
import type { WorkImportFile } from './workImportFile'
import { workOrderService } from './WorkOrderService'
import { workTopicService } from './WorkTopicService'

type Kind = 'topic' | 'milestone' | 'order'

export interface WorkImportReport {
  created: Record<Kind, number>
  updated: Record<Kind, number>
  unchanged: Record<Kind, number>
  /** A person has changed, commented or decided them; the import leaves them alone. */
  kept: string[]
  /** Proposals taken back in this run, and how many an earlier run had taken back already. */
  withdrawn: string[]
  withdrawnBefore: number
  /** Keys to withdraw that no order has. */
  unknown: string[]
  /** Withdrawn into an order the file could not rewrite, so it may lack what was to be taken over. */
  intoKept: string[]
  /** `moved`: who waited for a withdrawn order waits for its successor. `refused`: a circle, or a deleted order. */
  links: { added: number; removed: number; moved: number; refused: string[] }
  tagsCreated: string[]
  /** Cards SARA had no object for until now, so there is no old knowledge behind them. */
  cardsWithoutKnowledge: string[]
}

/** The key is the identity of an entry: the same key always becomes the same id. */
export function workImportId(tenantId: string, project: string, kind: Kind, key: string): string {
  const hex = createHash('sha256').update(`sara.work-import:${tenantId}:${project}:${kind}:${key}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null)

type Withdrawal = WorkImportFile['withdrawn'][number]

/** Orders somebody besides their author has changed, commented, answered, worked on or judged. */
async function touchedOrders(db: Kysely<Database>, tenantId: string, author: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  const { rows } = await sql<{ id: string }>`
    SELECT entity_id AS id FROM audit_activity WHERE tenant_id = ${tenantId}::uuid AND entity_type = 'task'
      AND entity_id = ANY (${ids}::text[]) AND (actor_type = 'user' OR (actor_type = 'ai_employee' AND actor_id <> ${author}::uuid))
    UNION SELECT task_id::text FROM task_comment WHERE tenant_id = ${tenantId}::uuid AND task_id = ANY (${ids}::uuid[])
      AND author_agent_id IS DISTINCT FROM ${author}::uuid
    UNION SELECT task_id::text FROM task_result WHERE tenant_id = ${tenantId}::uuid AND task_id = ANY (${ids}::uuid[])
      AND created_by_agent_id IS DISTINCT FROM ${author}::uuid
    UNION SELECT task_id::text FROM delivery_acceptance_decision
      WHERE tenant_id = ${tenantId}::uuid AND task_id = ANY (${ids}::uuid[])
    UNION SELECT source_entity_id::text FROM agent_session WHERE tenant_id = ${tenantId}::uuid AND source_entity_type = 'task'
      AND source_entity_id = ANY (${ids}::uuid[]) AND agent_id IS DISTINCT FROM ${author}::uuid`.execute(db)
  return new Set(rows.map((row) => row.id))
}

/** Does `from` wait for `to`, directly or over others? Asked before a link that would then close a circle. */
async function waitsFor(db: Kysely<Database>, tenantId: string, from: string, to: string): Promise<boolean> {
  const { rows } = await sql`WITH RECURSIVE ahead(id) AS (
      VALUES (${from}::uuid)
      UNION SELECT l.other_task_id FROM ahead JOIN task_link l
        ON l.tenant_id = ${tenantId}::uuid AND l.task_id = ahead.id AND l.kind = 'after')
    SELECT 1 FROM ahead WHERE id = ${to}::uuid`.execute(db)
  return rows.length > 0
}

/**
 * Writes a file through the same services a person uses, as an external employee. Orders of an
 * employee land in the Eingang by the rule of TaskService. Nothing is released or assigned.
 */
export async function importWork(
  tenantId: string, file: WorkImportFile, employeeKey = 'external_claude'
): Promise<WorkImportReport> {
  return runWithDatabaseTenantContext(
    { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
    () => new WorkImport(tenantId, file).run(employeeKey)
  )
}

class WorkImport {
  private readonly db = getDatabase()
  private readonly report: WorkImportReport = {
    created: { topic: 0, milestone: 0, order: 0 }, updated: { topic: 0, milestone: 0, order: 0 },
    unchanged: { topic: 0, milestone: 0, order: 0 }, kept: [], tagsCreated: [], cardsWithoutKnowledge: [],
    withdrawn: [], withdrawnBefore: 0, unknown: [], intoKept: [], links: { added: 0, removed: 0, moved: 0, refused: [] },
  }
  private readonly tagIds = new Map<string, string>()
  private actor!: RequestActorContext
  private author!: string
  private project!: { id: string; board_id: string | null; owner_user_id: string }
  private touched = new Set<string>()

  constructor(private readonly tenantId: string, private readonly file: WorkImportFile) {}

  private id(kind: Kind, key: string): string {
    return workImportId(this.tenantId, this.file.project, kind, key)
  }

  async run(employeeKey: string): Promise<WorkImportReport> {
    const { rows: [project] } = await sql<{ id: string; board_id: string | null; owner_user_id: string }>`
      SELECT i.id, p.user_id AS owner_user_id, (SELECT b.id FROM task_board b WHERE b.tenant_id = i.tenant_id
        AND b.initiative_id = i.id AND b.archived_at IS NULL ORDER BY b.created_at, b.id LIMIT 1) AS board_id
      FROM initiative i JOIN user_profiles p ON p.id = i.owner_user_profile_id AND p.tenant_id = i.tenant_id
      WHERE i.tenant_id = ${this.tenantId}::uuid AND i.order_prefix = ${this.file.project} AND i.order_rules`.execute(this.db)
    const employee = await this.db.selectFrom('agent').select(['id', 'harness', 'name', 'display_name'])
      .where('tenant_id', '=', this.tenantId).where('agent_key', '=', employeeKey).executeTakeFirst()
    if (!project || !employee || employee.harness === 'sara') {
      throw new OperationError('Run the setup command first: project or employee is missing.', 'WORK_IMPORT_NOT_SET_UP', 409)
    }
    this.project = project
    this.author = employee.id
    this.actor = {
      traceId: crypto.randomUUID(), actorType: 'ai_employee', actorId: employee.id, source: WORK_IMPORT_SOURCE, tenantId: this.tenantId,
    }
    await this.loadTouched()
    await this.ensureTags()
    await this.importTopics()
    for (const [index, milestone] of this.file.milestones.entries()) await this.importMilestone(milestone, index)
    for (const order of this.file.orders) await this.importOrder(order)
    // Links come in later passes, so that an order may name one that comes later in the file. First every
    // link the file no longer names goes, then the withdrawals, then the new ones: no circle in between.
    const open = this.file.orders.filter((order) => !this.report.kept.includes(`order ${order.key}`))
    for (const order of open) await this.unlinkPredecessors(order)
    await this.withdraw(employee.display_name?.trim() || employee.name)
    for (const order of open) await this.linkPredecessors(order)
    return this.report
  }

  private async loadTouched(): Promise<void> {
    const ids = [
      ...this.file.topics.map((item) => this.id('topic', item.key)),
      ...this.file.milestones.map((item) => this.id('milestone', item.key)),
      ...this.file.orders.map((item) => this.id('order', item.key)),
    ]
    const { rows } = await sql<{ entity_id: string }>`SELECT DISTINCT entity_id::text FROM audit_activity
      WHERE tenant_id = ${this.tenantId}::uuid AND actor_type = 'user' AND entity_id::text = ANY (${ids}::text[])
        AND entity_type IN ('work_topic', 'initiative_deliverable')`.execute(this.db)
    const orders = await touchedOrders(this.db, this.tenantId, this.author, this.file.orders.map((item) => this.id('order', item.key)))
    this.touched = new Set([...rows.map((row) => row.entity_id), ...orders])
  }

  private async ensureTags(): Promise<void> {
    const names = [...new Set([...this.file.topics, ...this.file.milestones, ...this.file.orders].flatMap((item) => item.tags))]
    if (!names.length) return
    const existing = await this.db.selectFrom('tag').select(['id', 'name']).where('tenant_id', '=', this.tenantId).execute()
    for (const name of names) {
      const found = existing.find((tag) => tag.name.toLowerCase() === name.toLowerCase())
      if (found) {
        this.tagIds.set(name, found.id)
        continue
      }
      const created = await this.db.insertInto('tag')
        .values({ id: crypto.randomUUID(), tenant_id: this.tenantId, name, color: null, created_at: new Date() })
        .returning(['id', 'name']).executeTakeFirstOrThrow()
      existing.push(created)
      this.tagIds.set(name, created.id)
      this.report.tagsCreated.push(name)
    }
  }

  private tags(names: string[]): string[] {
    return [...new Set(names.map((name) => this.tagIds.get(name)!))].sort()
  }

  private count(kind: Kind, how: 'created' | 'updated' | 'unchanged'): void {
    this.report[how][kind] += 1
  }

  private async importTopics(): Promise<void> {
    // Parents first: a place needs its parent to exist.
    const open = new Map(this.file.topics.map((topic, index) => [topic.key, { topic, index }]))
    const visit = async (key: string): Promise<void> => {
      const entry = open.get(key)
      if (!entry) return
      open.delete(key)
      for (const parent of entry.topic.places) await visit(parent)
      await this.importTopic(entry.topic, entry.index)
    }
    for (const { key } of this.file.topics) await visit(key)
  }

  private async importTopic(topic: WorkImportFile['topics'][number], index: number): Promise<void> {
    const id = this.id('topic', topic.key)
    const parents = topic.places.map((key) => this.id('topic', key))
    const fields = {
      name: topic.name, label: topic.label ?? null, description: topic.description ?? null, goal: topic.goal ?? null,
      tags: this.tags(topic.tags),
    }
    const existing = await this.db.selectFrom('work_topic').selectAll()
      .where('tenant_id', '=', this.tenantId).where('id', '=', id).executeTakeFirst()
    if (!existing) {
      await workTopicService.create(this.tenantId, { ...fields, parentIds: parents, sortOrder: topic.sort ?? index }, this.actor, { id })
      this.count('topic', 'created')
    } else if (this.touched.has(id)) {
      this.report.kept.push(`topic ${topic.key}`)
      return
    } else {
      const present = await this.db.selectFrom('work_topic_link').select(['parent_topic_id', 'is_main'])
        .where('tenant_id', '=', this.tenantId).where('child_topic_id', '=', id).execute()
      const tagIds = (await this.db.selectFrom('work_topic_tag').select('tag_id')
        .where('tenant_id', '=', this.tenantId).where('work_topic_id', '=', id).execute()).map((row) => row.tag_id).sort()
      const main = present.find((link) => link.is_main)?.parent_topic_id
      const changed = !same(
        [existing.name, existing.label, existing.description, existing.goal, tagIds],
        [fields.name, fields.label, fields.description, fields.goal, fields.tags]
      )
      const moved = !same([...present.map((link) => link.parent_topic_id)].sort(), [...parents].sort()) || main !== parents[0]
      if (changed) await workTopicService.update(this.tenantId, id, fields, this.actor)
      if (moved) {
        for (const parent of parents) {
          if (!present.some((link) => link.parent_topic_id === parent)) {
            await workTopicService.addPlace(this.tenantId, id, parent, false, this.actor)
          }
        }
        if (parents[0] && main !== parents[0]) await workTopicService.setMainPlace(this.tenantId, id, parents[0], this.actor)
        for (const link of present) {
          if (!parents.includes(link.parent_topic_id)) {
            await workTopicService.removePlace(this.tenantId, id, link.parent_topic_id, this.actor)
          }
        }
      }
      this.count('topic', changed || moved ? 'updated' : 'unchanged')
    }
    await this.linkCards(topic.cards, 'work_topic', id)
    if (topic.stand) {
      const stand = await this.db.selectFrom('work_topic_stand').select('id')
        .where('tenant_id', '=', this.tenantId).where('work_topic_id', '=', id).executeTakeFirst()
      if (!stand) await workTopicService.writeStand(this.tenantId, id, topic.stand, 0, this.actor)
    }
  }

  private async importMilestone(milestone: WorkImportFile['milestones'][number], index: number): Promise<void> {
    const id = this.id('milestone', milestone.key)
    const fields = {
      title: milestone.title, description: milestone.description ?? null, work_topic_id: this.id('topic', milestone.topic),
      target_text: milestone.target ?? null, current_text: milestone.current ?? null, due_date: milestone.dueDate ?? null,
      tag_ids: this.tags(milestone.tags),
    }
    const existing = await this.db.selectFrom('initiative_deliverable')
      .select(['title', 'description', 'work_topic_id', 'target_text', 'current_text', sql<string | null>`due_date::text`.as('due_date')])
      .where('tenant_id', '=', this.tenantId).where('id', '=', id).executeTakeFirst()
    if (!existing) {
      await initiativeDeliverableService.create(this.tenantId, this.project.id, { ...fields, sort_order: index }, this.actor, { id })
      this.count('milestone', 'created')
    } else if (this.touched.has(id)) {
      this.report.kept.push(`milestone ${milestone.key}`)
      return
    } else {
      const tagIds = (await this.db.selectFrom('initiative_deliverable_tag').select('tag_id').where('tenant_id', '=', this.tenantId)
        .where('initiative_deliverable_id', '=', id).execute()).map((row) => row.tag_id).sort()
      const { tag_ids: wanted, ...columns } = fields
      if (same([tagIds, ...Object.keys(columns).map((key) => existing[key as keyof typeof existing])], [wanted, ...Object.values(columns)])) {
        this.count('milestone', 'unchanged')
        return this.linkCards(milestone.cards, 'milestone', id)
      }
      await initiativeDeliverableService.update(this.tenantId, id, fields, this.actor)
      this.count('milestone', 'updated')
    }
    // Quiet like the proposals: a reference for knowledge, but no model reads it.
    await preparedObjectRegistrationService.registerInitiativeDeliverableById(this.tenantId, id, {
      sourceKind: 'agent_created', referenceOnly: true,
    })
    await this.linkCards(milestone.cards, 'milestone', id)
  }

  private async importOrder(order: WorkImportFile['orders'][number]): Promise<void> {
    const id = this.id('order', order.key)
    const fields = {
      title: order.title, why: order.why ?? null, what: order.what ?? null, how: order.how ?? null,
      topicId: order.topic ? this.id('topic', order.topic) : null,
      milestoneId: order.milestone ? this.id('milestone', order.milestone) : null,
      incident: order.incident ?? false,
      priority: order.priority ?? (order.incident ? 'urgent' as const : 'medium' as const),
    }
    const tagIds = this.tags(order.tags)
    const existing = await this.db.selectFrom('task')
      .select(['title', 'why', 'description', 'how', 'work_topic_id', 'milestone_id', 'is_incident', 'priority', 'review_state',
        'origin_ref', 'outcome', 'deleted_at'])
      .where('tenant_id', '=', this.tenantId).where('id', '=', id).executeTakeFirst()
    if (!existing) {
      await workOrderService.create(this.tenantId, this.project.id, { ...fields, checks: order.checks }, this.actor, {
        id, boardId: this.project.board_id, note: order.note ?? null, tagIds,
      })
      this.count('order', 'created')
    } else if (this.touched.has(id) || existing.review_state !== 'not_reviewed' || existing.outcome || existing.deleted_at) {
      this.report.kept.push(`order ${order.key}`)
      return
    } else {
      const checks = await taskService.listAcceptanceCriteria(this.tenantId, id)
      const presentTags = (await this.db.selectFrom('task_tag').select('tag_id')
        .where('tenant_id', '=', this.tenantId).where('task_id', '=', id).execute()).map((row) => row.tag_id).sort()
      // Without a topic of its own the order has taken over the topic of its milestone.
      const topicId = fields.topicId ?? (fields.milestoneId ? existing.work_topic_id : null)
      const changed = !same(
        [existing.title, existing.why, existing.description, existing.how, existing.work_topic_id, existing.milestone_id,
          existing.is_incident, existing.priority, existing.origin_ref, presentTags],
        [fields.title, fields.why, fields.what, fields.how, topicId, fields.milestoneId, fields.incident, fields.priority,
          order.note ?? null, tagIds]
      )
      const recheck = !same(checks.map((check) => check.text), order.checks)
      if ((changed || recheck) && !await this.rewriteOrder(id, order, { ...fields, topicId }, tagIds, recheck ? checks : null)) {
        this.report.kept.push(`order ${order.key}`)
        return
      }
      this.count('order', changed || recheck ? 'updated' : 'unchanged')
    }
    await this.linkCards(order.cards, 'task', id)
  }

  private async rewriteOrder(
    id: string, order: WorkImportFile['orders'][number],
    fields: { title: string; why: string | null; what: string | null; how: string | null; topicId: string | null
      milestoneId: string | null; incident: boolean; priority: 'low' | 'medium' | 'high' | 'urgent' },
    tagIds: string[], oldChecks: Array<{ id: string }> | null
  ): Promise<boolean> {
    return this.ifUntouched(id, async (trx) => {
      await taskService.updateWithinTransaction(trx, id, {
        title: fields.title, description: fields.what ?? '', milestoneId: fields.milestoneId, priority: fields.priority, tagIds,
        order: { workTopicId: fields.topicId, why: fields.why, how: fields.how, isIncident: fields.incident, originNote: order.note ?? null },
      }, this.actor, this.tenantId)
      if (!oldChecks) return
      for (const check of oldChecks) await taskService.deleteAcceptanceCriterion(this.tenantId, id, check.id, this.actor, trx)
      for (const [index, check] of order.checks.entries()) {
        await taskService.createAcceptanceCriterion(this.tenantId, id, { text: check, sort_order: index }, this.actor, trx)
      }
    })
  }

  /** One transaction on a locked order, so that an answer given while the import runs is not overwritten. */
  private ifUntouched(id: string, work: (trx: Transaction<Database>) => Promise<void>): Promise<boolean> {
    return withWorkRetry(() => this.db.transaction().execute(async (trx) => {
      const row = await this.lockOrder(trx, id)
      if (!row || row.review_state !== 'not_reviewed' || row.outcome || row.deleted_at) return false
      if ((await touchedOrders(trx, this.tenantId, this.author, [id])).size) return false
      await work(trx)
      return true
    }))
  }

  private lockOrder(trx: Transaction<Database>, id: string) {
    return trx.selectFrom('task').select(['review_state', 'outcome', 'deleted_at', 'created_by_agent_id', 'initiative_id'])
      .where('tenant_id', '=', this.tenantId).where('id', '=', id).forUpdate().executeTakeFirst()
  }

  /**
   * Removes the predecessor links the import itself once wrote and `wanted` no longer names. It wrote
   * a link if it recorded it. Releases before this one did not record: a link older than the first
   * record counts if a write of the import came just before. A link a person has made or switched to
   * "after the release" stays.
   */
  private async removeImportLinks(trx: Transaction<Database>, id: string, wanted: string[]): Promise<void> {
    const { rows } = await sql`DELETE FROM task_link l USING task p
      WHERE l.tenant_id = ${this.tenantId}::uuid AND l.task_id = ${id}::uuid AND l.kind = 'after' AND NOT l.after_owner_release
        AND NOT l.other_task_id = ANY (${wanted}::uuid[])
        AND p.tenant_id = l.tenant_id AND p.id = l.other_task_id AND p.created_by_agent_id = ${this.author}::uuid
        AND (EXISTS (SELECT 1 FROM audit_activity a WHERE a.tenant_id = l.tenant_id AND a.entity_type = 'task_link'
            AND a.entity_id = l.task_id::text || ':after:' || l.other_task_id::text AND a.source = ${WORK_IMPORT_SOURCE}
            AND a.created_at BETWEEN l.created_at - interval '1 second' AND l.created_at + interval '1 minute')
          OR (NOT EXISTS (SELECT 1 FROM audit_activity a WHERE a.tenant_id = l.tenant_id AND a.entity_type = 'task_link'
              AND a.created_at < l.created_at)
            AND EXISTS (SELECT 1 FROM audit_activity a WHERE a.tenant_id = l.tenant_id AND a.source = ${WORK_IMPORT_SOURCE}
              AND a.created_at BETWEEN l.created_at - interval '30 seconds' AND l.created_at)))
      RETURNING l.other_task_id`.execute(trx)
    this.report.links.removed += rows.length
  }

  private async unlinkPredecessors(order: WorkImportFile['orders'][number]): Promise<void> {
    const id = this.id('order', order.key)
    await this.ifUntouched(id, (trx) => this.removeImportLinks(trx, id, order.after.map((key) => this.id('order', key))))
  }

  private async linkPredecessors(order: WorkImportFile['orders'][number]): Promise<void> {
    const id = this.id('order', order.key)
    if (!order.after.length) return
    await this.ifUntouched(id, async (trx) => {
      for (const key of order.after) {
        const other = this.id('order', key)
        const present = await trx.selectFrom('task').select('id')
          .where('tenant_id', '=', this.tenantId).where('id', '=', other).where('deleted_at', 'is', null).executeTakeFirst()
        if (!present || await waitsFor(trx, this.tenantId, other, id)) {
          this.report.links.refused.push(`${order.key} after ${key}`)
          continue
        }
        const written = await trx.insertInto('task_link')
          .values({ tenant_id: this.tenantId, task_id: id, kind: 'after', other_task_id: other, after_owner_release: false })
          .onConflict((conflict) => conflict.doNothing()).returning('task_id').executeTakeFirst()
        if (!written) continue
        // The record by which a later file may take this link away again.
        const recordPk = `${id}:after:${other}`
        await auditLogService.logMutation(trx, resolveMutationContext(this.tenantId, this.actor), {
          action: 'create', entityType: 'task_link', entityId: recordPk,
          revisions: [{ tableName: 'task_link', recordPk, op: 'I', after: { task_id: id, kind: 'after', other_task_id: other } }],
        })
        this.report.links.added += 1
      }
    })
  }

  /**
   * May this proposal be taken back? Only its author's, still in the Eingang and touched by nobody
   * else; and what takes it over must still be there.
   */
  private async withdrawable(trx: Transaction<Database>, entry: Withdrawal): Promise<'yes' | 'before' | 'kept' | 'unknown'> {
    const id = this.id('order', entry.key)
    const row = await this.lockOrder(trx, id)
    if (!row) return 'unknown'
    // Only a withdrawal gives a proposal a result and leaves it unreviewed: a person who settles it has reviewed it.
    if ((row.outcome === 'replaced' || row.outcome === 'retired') && row.review_state === 'not_reviewed') return 'before'
    if (row.review_state !== 'not_reviewed' || row.outcome || row.deleted_at || row.created_by_agent_id !== this.author
      || row.initiative_id !== this.project.id || (await touchedOrders(trx, this.tenantId, this.author, [id])).size) return 'kept'
    if (entry.into) {
      const other = await trx.selectFrom('task').select(['outcome', 'deleted_at'])
        .where('tenant_id', '=', this.tenantId).where('id', '=', this.id('order', entry.into)).executeTakeFirst()
      if (!other || other.deleted_at || (other.outcome && other.outcome !== 'accepted')) return 'kept'
    }
    return 'yes'
  }

  private async withdraw(author: string): Promise<void> {
    const open: Withdrawal[] = []
    // First the links of all of them, so that none of them is moved along with another.
    for (const entry of this.file.withdrawn) {
      const state = await withWorkRetry(() => this.db.transaction().execute(async (trx) => {
        const found = await this.withdrawable(trx, entry)
        if (found === 'yes') await this.removeImportLinks(trx, this.id('order', entry.key), [])
        return found
      }))
      if (state === 'yes') open.push(entry)
      else if (state === 'before') this.report.withdrawnBefore += 1
      else if (state === 'kept') this.report.kept.push(`order ${entry.key}`)
      else this.report.unknown.push(entry.key)
    }
    for (const entry of open) await this.withdrawOne(entry, author)
  }

  /** The result of an order, written here and nowhere else for a proposal: no verdict, no notification. */
  private async withdrawOne(entry: Withdrawal, author: string): Promise<void> {
    const id = this.id('order', entry.key)
    const task = await withWorkRetry(() => this.db.transaction().execute(async (trx) => {
      if (await this.withdrawable(trx, entry) !== 'yes') return null
      const { task } = await taskService.updateWithinTransaction(trx, id, {
        status: 'cancelled',
        order: { result: {
          outcome: entry.into ? 'replaced' : 'retired', reason: `Von ${author} zurückgezogen: ${entry.reason}`, gapNote: null,
        } },
      }, this.actor, this.tenantId)
      if (entry.into) await this.handOn(trx, entry.key, id, this.id('order', entry.into))
      return task
    }))
    if (!task) {
      this.report.kept.push(`order ${entry.key}`)
      return
    }
    this.report.withdrawn.push(entry.key)
    if (entry.into && this.report.kept.includes(`order ${entry.into}`)) this.report.intoKept.push(`${entry.key} -> ${entry.into}`)
    await preparedObjectRegistrationService.registerTask(task)
  }

  /** As for every replacement: who still waits for the order now waits for its successor. */
  private async handOn(trx: Transaction<Database>, key: string, from: string, to: string): Promise<void> {
    await trx.insertInto('task_link')
      .values({ tenant_id: this.tenantId, task_id: from, kind: 'replaced_by', other_task_id: to, after_owner_release: false })
      .onConflict((conflict) => conflict.doNothing()).execute()
    const links = () => trx.selectFrom('task_link')
      .where('task_link.tenant_id', '=', this.tenantId).where('task_link.kind', '=', 'after')
    const waiting = await links().innerJoin('task', (join) => join
      .onRef('task.id', '=', 'task_link.task_id').onRef('task.tenant_id', '=', 'task_link.tenant_id'))
      .select(['task_link.task_id', 'task.order_no']).where('task_link.other_task_id', '=', from)
      .where('task.closed_at', 'is', null).execute()
    for (const { task_id: taskId, order_no: number } of waiting) {
      // The successor may have waited for the order it now replaces.
      const drop = taskId === to || await links().select('task_id').where('task_id', '=', taskId)
        .where('other_task_id', '=', to).executeTakeFirst() !== undefined
      if (!drop && await waitsFor(trx, this.tenantId, to, taskId)) {
        this.report.links.refused.push(`order number ${number} after the successor of ${key}`)
        continue
      }
      // The copy keeps age and release switch: it stays the link of whoever made it.
      if (!drop) {
        await sql`INSERT INTO task_link (tenant_id, task_id, kind, other_task_id, after_owner_release, created_at)
          SELECT tenant_id, task_id, kind, ${to}::uuid, after_owner_release, created_at FROM task_link
          WHERE tenant_id = ${this.tenantId}::uuid AND task_id = ${taskId}::uuid AND kind = 'after' AND other_task_id = ${from}::uuid`.execute(trx)
      }
      await trx.deleteFrom('task_link').where('tenant_id', '=', this.tenantId).where('task_id', '=', taskId)
        .where('kind', '=', 'after').where('other_task_id', '=', from).execute()
      this.report.links.moved += 1
    }
  }

  /** `card converted_to target`: makes the knowledge of the old card findable at its successor. */
  private async linkCards(items: Array<{ id: string; title: string | null }>, type: string, targetId: string): Promise<void> {
    if (!items.length) return
    const relationships = new ObjectRelationshipService(this.db)
    for (const item of items) {
      const before = await this.db.selectFrom('object_ref').select('object_id').where('tenant_id', '=', this.tenantId)
        .where('object_type', '=', 'dev_card').where('source_external_id', '=', item.id).executeTakeFirst()
      if (!before && !this.report.cardsWithoutKnowledge.includes(item.id)) this.report.cardsWithoutKnowledge.push(item.id)
      const cardId = before?.object_id
        ?? (await ensureDevelopmentObject(this.db, this.tenantId, this.project.owner_user_id, { object_type: 'dev_card', key: item.id })).objectId
      const linked = await this.db.selectFrom('object_relationships').select('metadata')
        .where('tenant_id', '=', this.tenantId).where('workspace_id', '=', this.tenantId).where('deleted_at', 'is', null)
        .where('source_object_type', '=', 'dev_card').where('source_object_id', '=', cardId)
        .where('relationship_type', '=', 'converted_to')
        .where('target_object_type', '=', type).where('target_object_id', '=', targetId).executeTakeFirst()
      if (linked && same(linked.metadata?.title, item.title)) continue
      await relationships.createRelationship({
        tenantId: this.tenantId, sourceObjectType: 'dev_card', sourceObjectId: cardId, relationshipType: 'converted_to',
        targetObjectType: type, targetObjectId: targetId, source: 'import', createdByActorType: 'system',
        metadata: { card: item.id, ...(item.title ? { title: item.title } : {}) },
      })
    }
  }
}
