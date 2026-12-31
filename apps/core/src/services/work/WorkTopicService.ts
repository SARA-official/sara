import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'
import type { WorkActorInput } from '@sara/contracts'

import { getDatabase, type Database, type WorkTopicTable } from '../../config/database'
import { requireTags } from '../InitiativeDeliverableService'
import { recordedAuthor } from '../DatabaseTenantContext'
import { auditLogService } from '../logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from '../logging/types'
import { preparedObjectRegistrationService } from '../prepared-metadata'
import { requireOpenTopic } from './orderRules'
import { acceptorRule, ownerReleaseRule, type AcceptorRule, type OwnerReleaseRule } from './orderState'
import { assertMemberMayShape, decidesAsOwner } from './ownerDecides'
import { WorkError, withWorkRetry } from './workErrors'
import { workNeedsYouChanged } from './workNotifications'

type Topic = Selectable<WorkTopicTable>

export interface TopicFields {
  name?: string
  label?: string | null
  description?: string | null
  goal?: string | null
  responsible?: WorkActorInput | null
  /** null = as the main parent says, unless the owner accepts here himself. */
  acceptorAgentId?: string | null
  ownerAccepts?: boolean
  /** Does the owner still release what an employee accepts here? null = as the main parent says. */
  ownerRelease?: boolean | null
  sortOrder?: number
  tags?: string[]
}

const notFound = () => new WorkError('Thema not found', 'WORK_TOPIC_NOT_FOUND', 404)

/** The one writer of Themen: fields, places in the tree, Stand, release and archive. */
export class WorkTopicService {
  constructor(private readonly injectedDb?: Kysely<Database>) {}

  private get db(): Kysely<Database> {
    return this.injectedDb ?? getDatabase()
  }

  private async transaction<T>(
    tenantId: string, actor: RequestActorContext | null, work: (trx: Transaction<Database>) => Promise<T>
  ): Promise<T> {
    const value = await withWorkRetry(() => this.db.transaction().execute(async (trx) => {
      // null: the change asks for the owner himself, which says more.
      if (actor) await assertMemberMayShape(trx, tenantId, null, actor)
      return work(trx)
    }))
    // Another acceptor or another place can move what waits for the owner.
    workNeedsYouChanged(tenantId)
    return value
  }

  async create(
    tenantId: string,
    input: TopicFields & { name: string; parentIds?: string[] },
    actor: RequestActorContext,
    options: { id?: string } = {}
  ): Promise<Topic> {
    const topic = await this.transaction(tenantId, actor, async (trx) => {
      if (input.acceptorAgentId || input.ownerAccepts || input.ownerRelease != null) await this.assertOwner(trx, tenantId, actor)
      const parents = input.parentIds ?? []
      const last = input.sortOrder === undefined && !parents.length
        ? await trx.selectFrom('work_topic').select((eb) => eb.fn.max<number>('sort_order').as('value'))
            .where('tenant_id', '=', tenantId).executeTakeFirst()
        : undefined
      const created = await trx.insertInto('work_topic').values({
        ...(options.id ? { id: options.id } : {}),
        tenant_id: tenantId,
        name: input.name,
        ...(await this.columns(trx, tenantId, input)),
        sort_order: input.sortOrder ?? (last?.value == null ? 0 : last.value + 1),
      }).returningAll().executeTakeFirstOrThrow()
      if (input.tags) await this.replaceTags(trx, tenantId, created.id, input.tags)
      // The first place becomes the main one (trigger work_topic_link_main).
      for (const parentId of parents) await this.insertPlace(trx, tenantId, created.id, parentId, input.sortOrder)
      await this.audit(trx, tenantId, actor, null, created)
      return created
    })
    await preparedObjectRegistrationService.registerWorkTopic(topic)
    return topic
  }

  async update(
    tenantId: string,
    topicId: string,
    input: TopicFields & { rowVersion?: number; state?: 'ok' | 'broken'; archived?: boolean; parentId?: string | null },
    actor: RequestActorContext
  ): Promise<Topic> {
    const topic = await this.transaction(tenantId, actor, async (trx) => {
      const existing = await this.lock(trx, tenantId, topicId)
      if (input.rowVersion !== undefined && Number(existing.row_version) !== input.rowVersion) {
        throw new WorkError('Somebody else has changed this Thema. Load it again.', 'WORK_TOPIC_CHANGED')
      }
      if ((input.acceptorAgentId !== undefined && input.acceptorAgentId !== existing.acceptor_agent_id)
        || (input.ownerAccepts !== undefined && input.ownerAccepts !== existing.owner_accepts)
        || (input.ownerRelease !== undefined && input.ownerRelease !== existing.owner_release_required)) {
        await this.assertOwner(trx, tenantId, actor)
      }
      // Its release would count again at once.
      if (input.archived === false && existing.archived_at && existing.released_at && !await decidesAsOwner(trx, tenantId, null, actor)) {
        throw new WorkError('Only the owner of a project brings back a Thema that was released.', 'WORK_OWNER_ONLY', 403)
      }
      if (input.archived === true && !existing.archived_at) await this.archive(trx, tenantId, topicId)
      const { parentId } = input
      if (parentId !== undefined) await this.placing(trx, tenantId, topicId, actor, () => this.move(trx, tenantId, topicId, parentId))
      if (input.tags) await this.replaceTags(trx, tenantId, topicId, input.tags)
      const updated = await trx.updateTable('work_topic').set({
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(await this.columns(trx, tenantId, input)),
        ...(input.sortOrder === undefined ? {} : { sort_order: input.sortOrder }),
        ...(input.state === undefined ? {} : { state: input.state }),
        ...(input.archived === undefined || input.archived === (existing.archived_at !== null)
          ? {} : { archived_at: input.archived ? new Date() : null }),
        row_version: Number(existing.row_version) + 1,
        updated_at: new Date(),
      }).where('tenant_id', '=', tenantId).where('id', '=', topicId).returningAll().executeTakeFirstOrThrow()
      await this.audit(trx, tenantId, actor, existing, updated)
      return updated
    })
    await preparedObjectRegistrationService.registerWorkTopic(topic)
    return topic
  }

  /** Who accepts the orders of a Thema instead of the owner, and whether he still releases them, is his choice. */
  private async assertOwner(trx: Transaction<Database>, tenantId: string, actor: RequestActorContext): Promise<void> {
    if (await decidesAsOwner(trx, tenantId, null, actor)) return
    throw new WorkError('Only the owner of a project names who accepts for him and what he releases himself.', 'WORK_OWNER_ONLY', 403)
  }

  /** Another main place can bring another answer to "who accepts, and does the owner release?"; only he gives either up. */
  private async placing(
    trx: Transaction<Database>, tenantId: string, topicId: string, actor: RequestActorContext, place: () => Promise<void>
  ): Promise<void> {
    const [tenant, topic] = [sql`${tenantId}::uuid`, sql`${topicId}::uuid`]
    const his = async () => {
      const { rows: [rule] } = await sql<{ release: OwnerReleaseRule; acceptor: AcceptorRule }>`SELECT
        ${ownerReleaseRule(tenant, topic)} AS release, ${acceptorRule(tenant, topic)} AS acceptor`.execute(trx)
      return { releases: rule!.release.required, accepts: rule!.acceptor.agentId === null }
    }
    const before = await his()
    await place()
    const after = await his()
    if ((before.releases && !after.releases) || (before.accepts && !after.accepts)) await this.assertOwner(trx, tenantId, actor)
  }

  /** Single orders of the Thema may start. Orders of a milestone need the release of the milestone. */
  async release(tenantId: string, topicId: string, released: boolean, actor: RequestActorContext): Promise<void> {
    await this.transaction(tenantId, null, async (trx) => {
      const existing = await this.lock(trx, tenantId, topicId)
      // A Thema belongs to no project, so its release is a matter of anybody who owns one.
      const owner = await trx.selectFrom('initiative')
        .innerJoin('user_profiles as profile', (join) => join
          .onRef('profile.id', '=', 'initiative.owner_user_profile_id')
          .onRef('profile.tenant_id', '=', 'initiative.tenant_id'))
        .select('profile.id')
        .where('initiative.tenant_id', '=', tenantId).where('initiative.order_rules', '=', true)
        .where('profile.user_id', '=', actor.actorId).executeTakeFirst()
      if (!owner || !await decidesAsOwner(trx, tenantId, null, actor)) {
        throw new WorkError('Only the owner of a project releases a Thema.', 'WORK_OWNER_ONLY', 403)
      }
      if (released === (existing.released_at !== null)) return
      const updated = await trx.updateTable('work_topic').set({
        released_at: released ? new Date() : null,
        released_by_user_profile_id: released ? owner.id : null,
        row_version: Number(existing.row_version) + 1,
        updated_at: new Date(),
      }).where('tenant_id', '=', tenantId).where('id', '=', topicId).returningAll().executeTakeFirstOrThrow()
      await this.audit(trx, tenantId, actor, existing, updated)
    })
  }

  async addPlace(tenantId: string, topicId: string, parentId: string, main: boolean, actor: RequestActorContext): Promise<void> {
    await this.transaction(tenantId, actor, async (trx) => {
      const topic = await this.lock(trx, tenantId, topicId)
      await this.placing(trx, tenantId, topicId, actor, async () => {
        await this.insertPlace(trx, tenantId, topicId, parentId)
        if (main) await this.setMain(trx, tenantId, topicId, parentId)
      })
      await this.audit(trx, tenantId, actor, topic, topic, { place_added: parentId, main })
    })
  }

  async setMainPlace(tenantId: string, topicId: string, parentId: string, actor: RequestActorContext): Promise<void> {
    await this.transaction(tenantId, actor, async (trx) => {
      const topic = await this.lock(trx, tenantId, topicId)
      await this.requirePlace(trx, tenantId, topicId, parentId)
      await this.placing(trx, tenantId, topicId, actor, () => this.setMain(trx, tenantId, topicId, parentId))
      await this.audit(trx, tenantId, actor, topic, topic, { main_place: parentId })
    })
  }

  async removePlace(tenantId: string, topicId: string, parentId: string, actor: RequestActorContext): Promise<void> {
    await this.transaction(tenantId, actor, async (trx) => {
      const topic = await this.lock(trx, tenantId, topicId)
      await this.requirePlace(trx, tenantId, topicId, parentId)
      await this.placing(trx, tenantId, topicId, actor, () => this.deletePlace(trx, tenantId, topicId, parentId))
      await this.audit(trx, tenantId, actor, topic, topic, { place_removed: parentId })
    })
  }

  /** Appends a version. A writer that did not see the newest one is refused instead of hiding it. */
  async writeStand(
    tenantId: string, topicId: string, body: string, baseVersion: number, actor: RequestActorContext
  ): Promise<void> {
    await this.transaction(tenantId, actor, async (trx) => {
      const topic = await this.lock(trx, tenantId, topicId)
      const latest = await trx.selectFrom('work_topic_stand').select((eb) => eb.fn.max<number>('version').as('version'))
        .where('tenant_id', '=', tenantId).where('work_topic_id', '=', topicId).executeTakeFirst()
      if ((latest?.version ?? 0) !== baseVersion) {
        throw new WorkError('There is a newer Stand. Load it first.', 'WORK_STAND_CHANGED', 409, { version: latest?.version ?? 0 })
      }
      const author = recordedAuthor(actor.actorType, actor.actorId)
      await trx.insertInto('work_topic_stand').values({
        tenant_id: tenantId, work_topic_id: topicId, version: baseVersion + 1, body,
        written_by_user_profile_id: author.actorType === 'user' ? await profileIdOf(trx, tenantId, author.actorId) : null,
        written_by_agent_id: author.actorType === 'ai_employee' ? author.actorId : null,
      }).execute()
      await this.audit(trx, tenantId, actor, topic, topic, { stand_version: baseVersion + 1 })
    })
  }

  private async lock(trx: Transaction<Database>, tenantId: string, topicId: string): Promise<Topic> {
    const topic = await trx.selectFrom('work_topic').selectAll()
      .where('tenant_id', '=', tenantId).where('id', '=', topicId).forUpdate().executeTakeFirst()
    if (!topic) throw notFound()
    return topic
  }

  private async columns(trx: Transaction<Database>, tenantId: string, input: TopicFields) {
    if (input.responsible) await requireActor(trx, tenantId, input.responsible)
    if (input.acceptorAgentId) await requireActor(trx, tenantId, { kind: 'employee', id: input.acceptorAgentId })
    return {
      ...(input.label === undefined ? {} : { label: input.label }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.goal === undefined ? {} : { goal: input.goal }),
      ...(input.responsible === undefined ? {} : {
        responsible_user_profile_id: input.responsible?.kind === 'person' ? input.responsible.id : null,
        responsible_agent_id: input.responsible?.kind === 'employee' ? input.responsible.id : null,
      }),
      ...(input.acceptorAgentId === undefined ? {} : { acceptor_agent_id: input.acceptorAgentId }),
      // Either somebody is named or the owner accepts, never both.
      ...(input.acceptorAgentId ? { owner_accepts: false } : input.ownerAccepts === undefined ? {}
        : { owner_accepts: input.ownerAccepts, ...(input.ownerAccepts ? { acceptor_agent_id: null } : {}) }),
      ...(input.ownerRelease === undefined ? {} : { owner_release_required: input.ownerRelease }),
    }
  }

  private async insertPlace(
    trx: Transaction<Database>, tenantId: string, topicId: string, parentId: string, sortOrder?: number
  ): Promise<void> {
    await requireOpenTopic(trx, tenantId, parentId)
    await sql`INSERT INTO work_topic_link (tenant_id, parent_topic_id, child_topic_id, sort_order)
      SELECT ${tenantId}::uuid, ${parentId}::uuid, ${topicId}::uuid, coalesce(${sortOrder ?? null}::int,
        (SELECT max(sort_order) + 1 FROM work_topic_link WHERE tenant_id = ${tenantId}::uuid AND parent_topic_id = ${parentId}::uuid), 0)
      ON CONFLICT (tenant_id, parent_topic_id, child_topic_id) DO NOTHING`.execute(trx)
  }

  private async requirePlace(trx: Transaction<Database>, tenantId: string, topicId: string, parentId: string): Promise<void> {
    const link = await trx.selectFrom('work_topic_link').select('is_main')
      .where('tenant_id', '=', tenantId).where('child_topic_id', '=', topicId).where('parent_topic_id', '=', parentId)
      .executeTakeFirst()
    if (!link) throw new WorkError('The Thema has no place there.', 'WORK_TOPIC_PLACE_NOT_FOUND', 404)
  }

  /** One statement, so there is never a moment with two main places or none. */
  private async setMain(trx: Transaction<Database>, tenantId: string, topicId: string, parentId: string): Promise<void> {
    await sql`UPDATE work_topic_link SET is_main = (parent_topic_id = ${parentId}::uuid)
      WHERE tenant_id = ${tenantId}::uuid AND child_topic_id = ${topicId}::uuid
        AND is_main <> (parent_topic_id = ${parentId}::uuid)`.execute(trx)
  }

  private async deletePlace(trx: Transaction<Database>, tenantId: string, topicId: string, parentId: string): Promise<void> {
    await trx.deleteFrom('work_topic_link')
      .where('tenant_id', '=', tenantId).where('child_topic_id', '=', topicId).where('parent_topic_id', '=', parentId).execute()
  }

  private async move(trx: Transaction<Database>, tenantId: string, topicId: string, parentId: string | null): Promise<void> {
    const present = await trx.selectFrom('work_topic_link').select(['parent_topic_id', 'is_main'])
      .where('tenant_id', '=', tenantId).where('child_topic_id', '=', topicId).execute()
    if (parentId === null) {
      for (const link of present) await this.deletePlace(trx, tenantId, topicId, link.parent_topic_id)
      return
    }
    const main = present.find((link) => link.is_main)?.parent_topic_id
    if (main === parentId) return
    await this.insertPlace(trx, tenantId, topicId, parentId)
    await this.setMain(trx, tenantId, topicId, parentId)
    if (main) await this.deletePlace(trx, tenantId, topicId, main)
  }

  private async archive(trx: Transaction<Database>, tenantId: string, topicId: string): Promise<void> {
    const { count } = await trx.selectFrom('task').select((eb) => eb.fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId).where('work_topic_id', '=', topicId)
      .where('order_no', 'is not', null).where('closed_at', 'is', null).where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow()
    if (Number(count) > 0) {
      throw new WorkError(
        `${count} open orders belong to this Thema. Move or close them first.`,
        'WORK_TOPIC_HAS_OPEN_ORDERS', 409, { open: Number(count) }
      )
    }
    // Children keep their place in the tree: another living parent becomes their main place.
    await sql`WITH next AS (
        SELECT DISTINCT ON (l.child_topic_id) l.child_topic_id, l.parent_topic_id
        FROM work_topic_link l JOIN work_topic p ON p.id = l.parent_topic_id AND p.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${tenantId}::uuid AND l.parent_topic_id <> ${topicId}::uuid AND p.archived_at IS NULL
          AND EXISTS (SELECT 1 FROM work_topic_link m WHERE m.tenant_id = l.tenant_id
            AND m.child_topic_id = l.child_topic_id AND m.parent_topic_id = ${topicId}::uuid AND m.is_main)
        ORDER BY l.child_topic_id, l.created_at, l.parent_topic_id
      )
      UPDATE work_topic_link l SET is_main = (l.parent_topic_id = next.parent_topic_id) FROM next
      WHERE l.tenant_id = ${tenantId}::uuid AND l.child_topic_id = next.child_topic_id
        AND l.is_main <> (l.parent_topic_id = next.parent_topic_id)`.execute(trx)
  }

  private async replaceTags(trx: Transaction<Database>, tenantId: string, topicId: string, tagIds: string[]): Promise<void> {
    const unique = await requireTags(trx, tenantId, tagIds)
    await trx.deleteFrom('work_topic_tag').where('tenant_id', '=', tenantId).where('work_topic_id', '=', topicId).execute()
    if (!unique.length) return
    await trx.insertInto('work_topic_tag')
      .values(unique.map((tagId) => ({ tenant_id: tenantId, work_topic_id: topicId, tag_id: tagId }))).execute()
  }

  private async audit(
    trx: Transaction<Database>, tenantId: string, actor: RequestActorContext, before: Topic | null, after: Topic,
    change: Record<string, unknown> = {}
  ): Promise<void> {
    await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
      action: before ? 'update' : 'create',
      entityType: 'work_topic',
      entityId: after.id,
      revisions: [{
        tableName: 'work_topic', recordPk: after.id, op: before ? 'U' : 'I',
        ...(before ? { before: before as unknown as Record<string, unknown> } : {}),
        after: { ...after, ...change } as unknown as Record<string, unknown>,
      }],
    })
  }
}

export async function profileIdOf(db: Kysely<Database>, tenantId: string, userId: string): Promise<string> {
  const profile = await db.selectFrom('user_profiles').select('id')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst()
  if (!profile) throw new WorkError('Person not found', 'WORK_ACTOR_NOT_FOUND', 404)
  return profile.id
}

export async function requireActor(db: Kysely<Database>, tenantId: string, actor: WorkActorInput): Promise<void> {
  const found = await db.selectFrom(actor.kind === 'person' ? 'user_profiles' : 'agent').select('id')
    .where('tenant_id', '=', tenantId).where('id', '=', actor.id).executeTakeFirst()
  if (!found) throw new WorkError('Person or employee not found', 'WORK_ACTOR_NOT_FOUND', 404)
}

export const workTopicService = new WorkTopicService()
