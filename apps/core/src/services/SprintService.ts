import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { activityEventService } from './ActivityEventService'
import { objectRelationshipService } from './ObjectRelationshipService'

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value ?? {})} AS jsonb)`
}

export class SprintService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async createSprint(input: {
    tenantId: string
    userId?: string | null
    hatId?: string | null
    initiativeId?: string | null
    goalId?: string | null
    milestoneId?: string | null
    primaryObjectType?: string | null
    primaryObjectId?: string | null
    title: string
    sprintType?: string
    plannedDurationMinutes?: number | null
    supportMode?: string | null
    energyBefore?: string | null
    metadata?: Record<string, unknown>
  }) {
    const now = new Date()
    const sprint = await this.db
      .insertInto('sprint')
      .values({
        tenant_id: input.tenantId,
        workspace_id: input.tenantId,
        user_id: input.userId ?? null,
        hat_id: input.hatId ?? null,
        initiative_id: input.initiativeId ?? null,
        goal_id: input.goalId ?? null,
        milestone_id: input.milestoneId ?? null,
        primary_object_type: input.primaryObjectType ?? null,
        primary_object_id: input.primaryObjectId ?? null,
        title: input.title.trim(),
        sprint_type: input.sprintType ?? 'focus',
        status: 'planned',
        planned_duration_minutes: input.plannedDurationMinutes ?? null,
        support_mode: input.supportMode ?? null,
        energy_before: input.energyBefore ?? null,
        created_by: input.userId ? 'user' : 'system',
        metadata: jsonb(input.metadata ?? {}) as any,
        created_at: now,
        updated_at: now,
      } as any)
      .returningAll()
      .executeTakeFirstOrThrow()

    await activityEventService.emitObjectLifecycleEventBestEffort({
      eventType: 'sprint.created',
      tenantId: input.tenantId,
      workspaceId: input.tenantId,
      userId: input.userId ?? null,
      hatId: input.hatId ?? null,
      actorType: input.userId ? 'human_user' : 'system',
      objectType: 'sprint',
      objectId: sprint.id,
      objectTitle: sprint.title,
      parentObjectType: input.primaryObjectType ?? null,
      parentObjectId: input.primaryObjectId ?? null,
      action: 'created',
      result: 'success',
      metadata: {
        sprint_type: sprint.sprint_type,
        planned_duration_minutes: sprint.planned_duration_minutes,
      },
    })

    if (input.primaryObjectType && input.primaryObjectId) {
      await objectRelationshipService.createRelationship({
        tenantId: input.tenantId,
        userId: input.userId ?? null,
        hatId: input.hatId ?? null,
        sourceObjectType: 'sprint',
        sourceObjectId: sprint.id,
        relationshipType: 'advances',
        targetObjectType: input.primaryObjectType,
        targetObjectId: input.primaryObjectId,
        source: 'backend_lifecycle',
        createdByActorType: input.userId ? 'human_user' : 'system',
        confirmedByUser: Boolean(input.userId),
        metadata: { created_from_sprint_service: true },
      })
    }

    return sprint
  }

  async startSprint(input: { tenantId: string; userId?: string | null; sprintId: string }) {
    const now = new Date()
    const sprint = await this.db
      .updateTable('sprint')
      .set({ status: 'active', started_at: now, updated_at: now } as any)
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.sprintId)
      .where('deleted_at', 'is', null)
      .returningAll()
      .executeTakeFirstOrThrow()

    await this.emitSprintEvent(
      input.tenantId,
      input.userId ?? sprint.user_id,
      sprint,
      'sprint.started',
      'started'
    )
    return sprint
  }

  async completeSprint(input: {
    tenantId: string
    userId?: string | null
    sprintId: string
    outcome:
      | 'completed'
      | 'partially_completed'
      | 'blocked'
      | 'delegated'
      | 'waiting_for_someone'
      | 'no_progress'
      | 'cancelled'
    frictionReason?: string | null
    energyAfter?: string | null
  }) {
    const existing = await this.db
      .selectFrom('sprint')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.sprintId)
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow()

    const endedAt = new Date()
    const actualDurationMs = existing.started_at
      ? Math.max(0, endedAt.getTime() - existing.started_at.getTime())
      : null

    const status =
      input.outcome === 'cancelled'
        ? 'cancelled'
        : input.outcome === 'no_progress'
          ? 'abandoned'
          : 'completed'

    const sprint = await this.db
      .updateTable('sprint')
      .set({
        status,
        ended_at: endedAt,
        actual_duration_ms: actualDurationMs,
        outcome: input.outcome,
        friction_reason: input.frictionReason ?? existing.friction_reason,
        energy_after: input.energyAfter ?? existing.energy_after,
        updated_at: endedAt,
      } as any)
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.sprintId)
      .where('deleted_at', 'is', null)
      .returningAll()
      .executeTakeFirstOrThrow()

    await this.emitSprintEvent(
      input.tenantId,
      input.userId ?? sprint.user_id,
      sprint,
      status === 'abandoned'
        ? 'sprint.abandoned'
        : status === 'cancelled'
          ? 'sprint.cancelled'
          : 'sprint.completed',
      status
    )
    await this.emitSprintEvent(
      input.tenantId,
      input.userId ?? sprint.user_id,
      sprint,
      'sprint.outcome.recorded',
      'recorded'
    )
    if (input.frictionReason) {
      await this.emitSprintEvent(
        input.tenantId,
        input.userId ?? sprint.user_id,
        sprint,
        'sprint.friction.recorded',
        'recorded'
      )
    }

    return sprint
  }

  private async emitSprintEvent(
    tenantId: string,
    userId: string | null,
    sprint: any,
    eventType: string,
    action: string
  ) {
    await activityEventService.emitObjectLifecycleEventBestEffort({
      eventType,
      tenantId,
      workspaceId: tenantId,
      userId,
      hatId: sprint.hat_id,
      actorType: userId ? 'human_user' : 'system',
      objectType: 'sprint',
      objectId: sprint.id,
      objectTitle: sprint.title,
      parentObjectType: sprint.primary_object_type,
      parentObjectId: sprint.primary_object_id,
      action,
      result: 'success',
      durationMs: sprint.actual_duration_ms,
      metadata: {
        status: sprint.status,
        outcome: sprint.outcome,
        friction_reason: sprint.friction_reason,
        planned_duration_minutes: sprint.planned_duration_minutes,
      },
    })
  }
}

export const sprintService = new SprintService()
