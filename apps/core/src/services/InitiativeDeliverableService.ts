import type { Kysely, Transaction } from 'kysely'
import type { Selectable } from 'kysely'

import { getDatabase, type Database, type InitiativeDeliverableTable } from '../config/database'
import { OperationError } from '../utils/errors'
import { recordedAuthor } from './DatabaseTenantContext'
import { auditLogService } from './logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from './logging/types'
import { followsOrderRules, requireOpenTopic } from './work/orderRules'
import { assertMemberMayShape, decidesAsOwner } from './work/ownerDecides'
import { WorkError, withReadableWorkErrors } from './work/workErrors'

type Deliverable = Selectable<InitiativeDeliverableTable>

export interface DeliverableFields {
  title?: string
  description?: string | null
  status?: Deliverable['status']
  due_date?: string | null
  owner_person_id?: string | null
  owner_agent_id?: string | null
  sort_order?: number
  /** Project management: Thema, target and current value. */
  work_topic_id?: string | null
  target_text?: string | null
  current_text?: string | null
  /** The complete list of tag ids. */
  tag_ids?: string[]
}

/**
 * The one writer of milestones (`initiative_deliverable`): the CoreEngine intents
 * `initiative.deliverable.*`, `/api/work` and the import all end here.
 */
export class InitiativeDeliverableService {
  constructor(private readonly injectedDb?: Kysely<Database>) {}

  private run<T>(trx: Transaction<Database> | undefined, work: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    return withReadableWorkErrors(() =>
      trx ? work(trx) : (this.injectedDb ?? getDatabase()).transaction().execute(work))
  }

  async create(
    tenantId: string,
    initiativeId: string,
    input: DeliverableFields & { title: string },
    actor: RequestActorContext | undefined,
    options: { id?: string; trx?: Transaction<Database> } = {}
  ): Promise<Deliverable> {
    return this.run(options.trx, async (trx) => {
      await this.assertMayShape(trx, tenantId, initiativeId, actor)
      const { tag_ids: tagIds, ...fields } = input
      if (fields.work_topic_id) await requireOpenTopic(trx, tenantId, fields.work_topic_id)
      const last = fields.sort_order === undefined && await followsOrderRules(trx, tenantId, initiativeId)
        ? await trx.selectFrom('initiative_deliverable').select((eb) => eb.fn.max<number>('sort_order').as('value'))
            .where('tenant_id', '=', tenantId).where('initiative_id', '=', initiativeId).executeTakeFirst()
        : undefined
      const now = new Date()
      const created = await trx.insertInto('initiative_deliverable').values({
        id: options.id ?? crypto.randomUUID(),
        tenant_id: tenantId,
        initiative_id: initiativeId,
        title: fields.title,
        description: fields.description ?? null,
        status: fields.status ?? 'planned',
        due_date: fields.due_date ?? null,
        owner_person_id: fields.owner_person_id ?? null,
        owner_agent_id: fields.owner_agent_id ?? null,
        sort_order: fields.sort_order ?? (last?.value == null ? 0 : last.value + 1),
        work_topic_id: fields.work_topic_id ?? null,
        target_text: fields.target_text ?? null,
        ...(fields.current_text ? await this.currentValue(trx, tenantId, fields.current_text, actor) : {}),
        created_at: now,
        updated_at: now,
      }).returningAll().executeTakeFirstOrThrow()
      if (tagIds) await this.replaceTags(trx, tenantId, created.id, tagIds)
      await this.audit(trx, tenantId, actor, null, created)
      return created
    })
  }

  async update(
    tenantId: string,
    deliverableId: string,
    input: DeliverableFields & { released?: boolean },
    actor: RequestActorContext | undefined,
    options: { initiativeId?: string; trx?: Transaction<Database> } = {}
  ): Promise<Deliverable> {
    return this.run(options.trx, async (trx) => {
      const existing = await trx.selectFrom('initiative_deliverable').selectAll()
        .where('id', '=', deliverableId).where('tenant_id', '=', tenantId)
        .$if(options.initiativeId !== undefined, (query) => query.where('initiative_id', '=', options.initiativeId!))
        .forUpdate().executeTakeFirst()
      if (!existing) throw new OperationError('Deliverable not found', 'NOT_FOUND', 404)
      const { tag_ids: tagIds, released, current_text: current, ...fields } = input
      // Releasing and finishing ask for the owner himself, further down.
      if (released === undefined && fields.status !== 'done') await this.assertMayShape(trx, tenantId, existing.initiative_id, actor)
      if (fields.work_topic_id && fields.work_topic_id !== existing.work_topic_id) {
        await requireOpenTopic(trx, tenantId, fields.work_topic_id)
      }
      // One that was released and finished sets its orders going again, so opening it is his as well.
      const opens = existing.status === 'done' && fields.status !== undefined && fields.status !== 'done' && existing.released_at !== null
      if (released !== undefined || opens || (fields.status === 'done' && existing.status !== 'done')) {
        await this.assertOwnerDecision(trx, tenantId, existing, fields.status === 'done', actor)
      }
      const updated = await trx.updateTable('initiative_deliverable').set({
        ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
        ...(current !== undefined && current !== existing.current_text
          ? await this.currentValue(trx, tenantId, current, actor) : {}),
        ...(released === undefined || released === (existing.released_at !== null) ? {} : {
          released_at: released ? new Date() : null,
          released_by_user_profile_id: released ? await this.profileId(trx, tenantId, actor) : null,
        }),
        updated_at: new Date(),
      }).where('id', '=', deliverableId).where('tenant_id', '=', tenantId)
        .returningAll().executeTakeFirstOrThrow()
      if (tagIds) await this.replaceTags(trx, tenantId, deliverableId, tagIds)
      await this.audit(trx, tenantId, actor, existing, updated)
      return updated
    })
  }

  /** In a project with order rules only its owner and the employees change the Meilensteine. */
  async assertMayShape(db: Kysely<Database>, tenantId: string, initiativeId: string, actor: RequestActorContext | undefined): Promise<void> {
    if (await followsOrderRules(db, tenantId, initiativeId)) await assertMemberMayShape(db, tenantId, initiativeId, actor)
  }

  async delete(tenantId: string, initiativeId: string, deliverableId: string, actor: RequestActorContext | undefined): Promise<void> {
    await this.run(undefined, async (trx) => {
      await this.assertMayShape(trx, tenantId, initiativeId, actor)
      await trx.deleteFrom('initiative_deliverable')
        .where('id', '=', deliverableId).where('tenant_id', '=', tenantId).where('initiative_id', '=', initiativeId)
        .execute()
    })
  }

  /** In a project with order rules its owner releases and finishes a milestone; open orders come first. */
  private async assertOwnerDecision(
    trx: Transaction<Database>, tenantId: string, milestone: Deliverable, finishes: boolean,
    actor: RequestActorContext | undefined
  ): Promise<void> {
    if (!await followsOrderRules(trx, tenantId, milestone.initiative_id)) return
    if (!await decidesAsOwner(trx, tenantId, milestone.initiative_id, actor)) {
      throw new WorkError('Only the owner of the project releases and finishes a milestone.', 'WORK_OWNER_ONLY', 403)
    }
    if (!finishes) return
    const { count } = await trx.selectFrom('task').select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId).where('milestone_id', '=', milestone.id)
      .where('order_no', 'is not', null).where('closed_at', 'is', null).where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow()
    if (Number(count) > 0) {
      throw new WorkError(
        `The milestone still has ${count} open orders. Move or close them first.`,
        'WORK_MILESTONE_HAS_OPEN_ORDERS', 409, { open: Number(count) }
      )
    }
  }

  private async currentValue(
    trx: Transaction<Database>, tenantId: string, text: string | null, actor: RequestActorContext | undefined
  ) {
    const author = actor && recordedAuthor(actor.actorType, actor.actorId)
    return {
      current_text: text,
      current_at: text === null ? null : new Date(),
      current_by_user_profile_id: text !== null && author?.actorType === 'user'
        ? await this.profileId(trx, tenantId, { ...actor!, actorId: author.actorId }) : null,
      current_by_agent_id: text !== null && author?.actorType === 'ai_employee' ? author.actorId : null,
    }
  }

  private async profileId(
    trx: Transaction<Database>, tenantId: string, actor: RequestActorContext | undefined
  ): Promise<string | null> {
    if (actor?.actorType !== 'user') return null
    const profile = await trx.selectFrom('user_profiles').select('id')
      .where('tenant_id', '=', tenantId).where('user_id', '=', actor.actorId).executeTakeFirst()
    return profile?.id ?? null
  }

  private async replaceTags(trx: Transaction<Database>, tenantId: string, id: string, tagIds: string[]): Promise<void> {
    await trx.deleteFrom('initiative_deliverable_tag')
      .where('tenant_id', '=', tenantId).where('initiative_deliverable_id', '=', id).execute()
    const unique = await requireTags(trx, tenantId, tagIds)
    if (!unique.length) return
    await trx.insertInto('initiative_deliverable_tag')
      .values(unique.map((tagId) => ({ tenant_id: tenantId, initiative_deliverable_id: id, tag_id: tagId }))).execute()
  }

  private async audit(
    trx: Transaction<Database>, tenantId: string, actor: RequestActorContext | undefined,
    before: Deliverable | null, after: Deliverable
  ): Promise<void> {
    await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
      action: before ? 'update' : 'create',
      entityType: 'initiative_deliverable',
      entityId: after.id,
      revisions: [{
        tableName: 'initiative_deliverable', recordPk: after.id, op: before ? 'U' : 'I',
        ...(before ? { before: before as unknown as Record<string, unknown> } : {}),
        after: after as unknown as Record<string, unknown>,
      }],
    })
  }
}

/** The distinct ids, all of them tags of this tenant. */
export async function requireTags(db: Kysely<Database>, tenantId: string, tagIds: string[]): Promise<string[]> {
  const unique = [...new Set(tagIds.map((id) => id.toLowerCase()))]
  if (!unique.length) return []
  const found = await db.selectFrom('tag').select('id')
    .where('tenant_id', '=', tenantId).where('id', 'in', unique).execute()
  if (found.length !== unique.length) throw new WorkError('Tag not found', 'WORK_TAG_NOT_FOUND', 404)
  return unique
}

export const initiativeDeliverableService = new InitiativeDeliverableService()
