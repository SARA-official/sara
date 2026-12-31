import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { activityEventService } from './ActivityEventService'

type SupportSource = 'user_explicit' | 'manual_admin' | 'sara_inferred' | 'system_rule'
type SupportDb = Kysely<Database> | Transaction<Database>

const sourceRank: Record<SupportSource, number> = {
  system_rule: 1,
  sara_inferred: 2,
  manual_admin: 3,
  user_explicit: 4,
}

function canOverwrite(existing: string | null | undefined, incoming: SupportSource) {
  const existingRank = existing && existing in sourceRank ? sourceRank[existing as SupportSource] : 0
  return sourceRank[incoming] >= existingRank
}

function sourcesAtOrBelow(incoming: SupportSource) {
  const incomingRank = sourceRank[incoming]
  return (Object.entries(sourceRank) as Array<[SupportSource, number]>)
    .filter(([, rank]) => rank <= incomingRank)
    .map(([source]) => source)
}

export interface SupportLevelTaskItem {
  object_type: 'task'
  object_id: string
  title: string
  href: string
  support_level: number
  friction_reason: string | null
  last_friction_check_at: string | null
}

export interface SupportLevelOverview {
  summary: {
    tasks_needing_support: number
    elevated_support_count: number
    most_common_friction_reason: string | null
  }
  items: SupportLevelTaskItem[]
}

export class TaskSupportService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /**
   * Tenant-wide "how much hand-holding has work needed" signal, built from the same
   * `task.support_level` / `friction_reason` columns TaskSupportService already reads and
   * writes per task. No new schema: this only aggregates and lists what those columns already
   * hold, the way `recents` and `daily-metrics` aggregate other existing activity data.
   */
  async getSupportOverview(input: {
    tenantId: string
    limit: number
  }): Promise<SupportLevelOverview> {
    const limit = Math.max(1, Math.min(20, input.limit))

    const needsSupport = () =>
      this.db
        .selectFrom('task')
        .where('tenant_id', '=', input.tenantId)
        .where('deleted_at', 'is', null)
        .where((eb) => eb.or([eb('support_level', '>', 0), eb('friction_reason', 'is not', null)]))

    const summaryRow = await needsSupport()
      .select((eb) => [
        eb.fn.countAll<number>().as('tasks_needing_support'),
        eb.fn
          .count<number>('id')
          .filterWhere('support_level', '>=', 4)
          .as('elevated_support_count'),
      ])
      .executeTakeFirst()

    const topReasonRow = await needsSupport()
      .where('friction_reason', 'is not', null)
      .select(['friction_reason'])
      .groupBy('friction_reason')
      .orderBy((eb) => eb.fn.countAll(), 'desc')
      .limit(1)
      .executeTakeFirst()

    const rows = await needsSupport()
      .select(['id', 'title', 'support_level', 'friction_reason', 'last_friction_check_at'])
      .orderBy('support_level', 'desc')
      .orderBy('last_friction_check_at', 'desc')
      .orderBy('updated_at', 'desc')
      .limit(limit)
      .execute()

    return {
      summary: {
        tasks_needing_support: Number(summaryRow?.tasks_needing_support ?? 0),
        elevated_support_count: Number(summaryRow?.elevated_support_count ?? 0),
        most_common_friction_reason: topReasonRow?.friction_reason ?? null,
      },
      items: rows.map((row) => ({
        object_type: 'task' as const,
        object_id: row.id,
        title: row.title?.trim() || 'Untitled task',
        href: `/tasks?task=${row.id}`,
        support_level: row.support_level ?? 0,
        friction_reason: row.friction_reason,
        last_friction_check_at: row.last_friction_check_at
          ? row.last_friction_check_at.toISOString()
          : null,
      })),
    }
  }

  async getFrictionStateForTask(tenantId: string, taskId: string) {
    const task = await this.db
      .selectFrom('task')
      .select([
        'id',
        'tenant_id',
        'hat_id',
        'title',
        'status',
        'priority',
        'energy_required',
        'cognitive_load',
        'emotional_friction',
        'support_level',
        'support_source',
        'friction_reason',
        'friction_source',
        'friction_reason_details',
        'blocked_reason',
        'blocked_by_text',
        'waiting_for_object_type',
        'waiting_for_object_id',
        'waiting_for_person_name',
        'waiting_since',
        'follow_up_at',
        'definition_of_done',
        'next_action',
        'last_friction_check_at',
        'last_support_offered_at',
        'last_support_accepted_at',
        'last_support_rejected_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!task) return null

    return {
      ...task,
      support_options: this.getSupportOptions(task.friction_reason, task.support_level ?? 0),
    }
  }

  async updateTaskFrictionReason(input: {
    tenantId: string
    userId?: string | null
    taskId: string
    reason: string
    details?: string | null
    source: SupportSource
  }) {
    const result = await this.db.transaction().execute(async (trx) => {
      const existing = await this.selectFrictionTask(trx, input.tenantId, input.taskId)

      if (!existing) throw new Error('Task not found')
      if (!canOverwrite(existing.friction_source, input.source)) {
        return { changed: false as const, task: existing }
      }

      const eventType = existing.friction_reason
        ? 'task.friction_reason.updated'
        : 'task.friction_reason.added'
      const updated = await trx
        .updateTable('task')
        .set({
          friction_reason: input.reason,
          friction_source: input.source,
          friction_reason_details: input.details ?? null,
          last_friction_check_at: new Date(),
          updated_at: new Date(),
        } as any)
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.taskId)
        .where('deleted_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb('friction_source', 'is', null),
            eb('friction_source', 'in', sourcesAtOrBelow(input.source)),
          ])
        )
        .returningAll()
        .executeTakeFirst()

      if (!updated) throw new Error('Task not found')
      return { changed: true as const, task: updated, existing, eventType }
    })

    if (!result.changed) return result

    await activityEventService.emitObjectLifecycleEventBestEffort({
      eventType: result.eventType,
      tenantId: input.tenantId,
      workspaceId: input.tenantId,
      userId: input.userId ?? null,
      hatId: result.task.hat_id,
      actorType:
        input.source === 'user_explicit' || input.source === 'manual_admin'
          ? 'human_user'
          : 'sara_ai',
      objectType: 'task',
      objectId: result.task.id,
      objectTitle: result.task.title,
      action: result.eventType.endsWith('.added') ? 'added' : 'updated',
      result: 'success',
      metadata: {
        friction_reason: input.reason,
        friction_source: input.source,
        previous_friction_reason: result.existing.friction_reason,
        previous_friction_source: result.existing.friction_source,
      },
    })

    return { changed: true, task: result.task }
  }

  async updateTaskSupportLevel(input: {
    tenantId: string
    userId?: string | null
    taskId: string
    supportLevel: number
    source: SupportSource
    reason?: string | null
  }) {
    const result = await this.db.transaction().execute(async (trx) => {
      const existing = await this.selectSupportTask(trx, input.tenantId, input.taskId)

      if (!existing) throw new Error('Task not found')
      if (!canOverwrite(existing.support_source, input.source)) {
        return { changed: false as const, task: existing }
      }

      const nextLevel = Math.max(0, Math.min(5, Math.trunc(input.supportLevel)))
      const updated = await trx
        .updateTable('task')
        .set({
          support_level: nextLevel,
          support_source: input.source,
          updated_at: new Date(),
        } as any)
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.taskId)
        .where('deleted_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb('support_source', 'is', null),
            eb('support_source', 'in', sourcesAtOrBelow(input.source)),
          ])
        )
        .returningAll()
        .executeTakeFirst()

      if (!updated) throw new Error('Task not found')
      return { changed: true as const, task: updated, existing, nextLevel }
    })

    if (!result.changed) return result

    await activityEventService.emitObjectLifecycleEventBestEffort({
      eventType: 'task.support_level.changed',
      tenantId: input.tenantId,
      workspaceId: input.tenantId,
      userId: input.userId ?? null,
      hatId: result.task.hat_id,
      actorType:
        input.source === 'user_explicit' || input.source === 'manual_admin'
          ? 'human_user'
          : 'sara_ai',
      objectType: 'task',
      objectId: result.task.id,
      objectTitle: result.task.title,
      action: 'changed',
      result: 'success',
      metadata: {
        support_level_before: result.existing.support_level,
        support_level_after: result.nextLevel,
        support_source: input.source,
        reason: input.reason ?? null,
      },
    })

    return { changed: true, task: result.task }
  }

  private selectFrictionTask(db: SupportDb, tenantId: string, taskId: string) {
    return db
      .selectFrom('task')
      .select(['id', 'title', 'hat_id', 'friction_reason', 'friction_source'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
  }

  private selectSupportTask(db: SupportDb, tenantId: string, taskId: string) {
    return db
      .selectFrom('task')
      .select(['id', 'title', 'hat_id', 'support_level', 'support_source'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
  }

  async recordSupportOutcome(input: {
    tenantId: string
    userId?: string | null
    taskId: string
    eventType:
      | 'sara.support.offered'
      | 'sara.support.accepted'
      | 'sara.support.rejected'
      | 'sara.support.ignored'
    supportType: string
    supportLevel: number
    reason?: string | null
  }) {
    const task = await this.db
      .selectFrom('task')
      .select(['id', 'title', 'hat_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.taskId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()

    if (!task) throw new Error('Task not found')
    const timestampField =
      input.eventType === 'sara.support.offered'
        ? 'last_support_offered_at'
        : input.eventType === 'sara.support.accepted'
          ? 'last_support_accepted_at'
          : input.eventType === 'sara.support.rejected'
            ? 'last_support_rejected_at'
            : null

    const guardedUpdate = this.db
      .updateTable('task')
      .set(
        timestampField
          ? ({ [timestampField]: new Date(), updated_at: new Date() } as any)
          : ({ updated_at: sql`updated_at` } as any)
      )
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.taskId)
      .where('deleted_at', 'is', null)
      .returning('id')
    const updated = await guardedUpdate.executeTakeFirst()
    if (!updated) throw new Error('Task not found')

    await activityEventService.emitActivityEventBestEffort({
      eventType: input.eventType,
      eventVersion: 1,
      occurredAt: new Date(),
      tenantId: input.tenantId,
      workspaceId: input.tenantId,
      userId: input.userId ?? null,
      hatId: task.hat_id,
      actorType: input.eventType === 'sara.support.offered' ? 'sara_ai' : 'human_user',
      client: 'backend',
      objectType: 'task',
      objectId: task.id,
      objectTitle: task.title,
      action: input.eventType.split('.').pop() ?? 'support',
      result:
        input.eventType === 'sara.support.accepted'
          ? 'accepted'
          : input.eventType === 'sara.support.rejected'
            ? 'rejected'
            : input.eventType === 'sara.support.ignored'
              ? 'ignored'
              : 'success',
      metadata: {
        support_type: input.supportType,
        support_level: input.supportLevel,
        reason: input.reason ?? null,
      },
    })

    return { ok: true }
  }

  getSupportOptionsForTask(frictionReason: string | null, currentSupportLevel = 0) {
    return this.getSupportOptions(frictionReason, currentSupportLevel)
  }

  private getSupportOptions(frictionReason: string | null, currentSupportLevel: number) {
    const mapping: Record<
      string,
      Array<{ support_type: string; label: string; support_level: number }>
    > = {
      forgot: [
        { support_type: 'reminder', label: 'Create reminder', support_level: 1 },
        { support_type: 'calendar_block', label: 'Schedule task', support_level: 1 },
      ],
      hate_this: [
        { support_type: 'guided_sprint', label: 'Start guided sprint', support_level: 4 },
        { support_type: 'checklist', label: 'Prepare first checklist', support_level: 3 },
      ],
      unclear: [
        { support_type: 'breakdown', label: 'Define done state', support_level: 2 },
        { support_type: 'checklist', label: 'Create first concrete steps', support_level: 3 },
      ],
      too_big: [
        { support_type: 'breakdown', label: 'Split into smaller tasks', support_level: 2 },
        { support_type: 'guided_sprint', label: 'Start 15-minute sprint', support_level: 4 },
      ],
      missing_information: [
        { support_type: 'draft', label: 'Draft information request', support_level: 3 },
        { support_type: 'mark_waiting_for', label: 'Mark as waiting', support_level: 2 },
      ],
      waiting_for_someone: [
        { support_type: 'follow_up', label: 'Prepare follow-up', support_level: 3 },
        { support_type: 'mark_waiting_for', label: 'Mark waiting state', support_level: 2 },
      ],
    }
    const options = mapping[frictionReason ?? ''] ?? [
      { support_type: 'breakdown', label: 'Find next action', support_level: 2 },
      { support_type: 'checklist', label: 'Prepare checklist', support_level: 3 },
    ]
    return options.map((option) => ({
      ...option,
      recommended: option.support_level > currentSupportLevel,
    }))
  }
}

export const taskSupportService = new TaskSupportService()
