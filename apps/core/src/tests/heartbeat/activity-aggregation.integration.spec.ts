import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import {
  ActivityAggregationLeaseLostError,
  ActivityAggregationService,
} from '../../services/ActivityAggregationService'
import { ActivityEventService } from '../../services/ActivityEventService'
import { cleanupTenant, createTestDb, ensureTenant, id } from './test-fixtures'

describe('ActivityAggregationService', () => {
  let db: Kysely<Database>
  let tenantId: string
  let userId: string
  let objectId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    userId = id()
    objectId = id()
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    await db.deleteFrom('user_object_engagement').where('tenant_id', '=', tenantId).execute()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('incrementally aggregates activity_events into metrics, profile, scores, and checkpoint', async () => {
    const openedEventId = id()
    const closedEventId = id()
    const surfaceClosedEventId = id()
    const visitId = id()
    const now = new Date()

    await db
      .insertInto('activity_events')
      .values([
        {
          id: openedEventId,
          visit_id: visitId,
          timezone: 'Europe/Berlin',
          destination_href: `/tasks?task=${objectId}`,
          event_type: 'task.opened',
          event_version: 1,
          occurred_at: now,
          received_at: now,
          workspace_id: tenantId,
          tenant_id: tenantId,
          user_id: userId,
          actor_type: 'human_user',
          client: 'web',
          surface: 'tasks',
          object_type: 'task',
          object_id: objectId,
          object_title: 'Aggregation smoke task',
          action: 'opened',
          result: 'success',
          metadata: {},
          created_at: now,
        },
        {
          id: closedEventId,
          visit_id: visitId,
          timezone: 'Europe/Berlin',
          destination_href: `/tasks?task=${objectId}`,
          event_type: 'task.closed',
          event_version: 1,
          occurred_at: new Date(now.getTime() + 1_200),
          received_at: new Date(now.getTime() + 1),
          workspace_id: tenantId,
          tenant_id: tenantId,
          user_id: userId,
          actor_type: 'human_user',
          client: 'web',
          surface: 'tasks',
          object_type: 'task',
          object_id: objectId,
          object_title: 'Aggregation smoke task',
          action: 'closed',
          result: 'success',
          duration_ms: 1200,
          metadata: { active_duration_ms: 1000, idle_duration_ms: 200 },
          created_at: new Date(now.getTime() + 1),
        },
        {
          id: surfaceClosedEventId,
          timezone: 'Europe/Berlin',
          event_type: 'surface.closed',
          event_version: 1,
          occurred_at: new Date(now.getTime() + 1_200),
          received_at: new Date(now.getTime() + 2),
          workspace_id: tenantId,
          tenant_id: tenantId,
          user_id: userId,
          actor_type: 'human_user',
          client: 'web',
          surface: 'tasks',
          action: 'closed',
          result: 'success',
          duration_ms: 1200,
          metadata: { active_duration_ms: 1000, idle_duration_ms: 200 },
          created_at: new Date(now.getTime() + 2),
        },
      ] as any)
      .execute()

    const service = new ActivityAggregationService(db)
    await service.claimCheckpoint({
      tenantId,
      workspaceId: tenantId,
      workerId: 'activity-aggregation-test',
      leaseSeconds: 60,
    })

    const result = await service.aggregateIncremental({
      tenantId,
      workspaceId: tenantId,
      leaseOwner: 'activity-aggregation-test',
      batchSize: 50,
    })

    expect(result.processed_event_count).toBe(3)
    expect(result.affected_daily_metric_count).toBe(1)
    expect(result.affected_object_count).toBe(1)
    expect(result.affected_user_object_count).toBe(1)

    const metric = await db
      .selectFrom('daily_user_metrics')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('user_id', '=', userId)
      .executeTakeFirstOrThrow()

    expect(metric.unique_objects_touched_count).toBe(1)
    expect(Number(metric.total_duration_ms)).toBe(1200)
    expect(Number(metric.total_active_ms)).toBe(1000)
    expect(Number(metric.total_idle_ms)).toBe(200)
    expect(metric.timezone).toBe('Europe/Berlin')

    const profile = await db
      .selectFrom('object_behavior_profile')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('object_type', '=', 'task')
      .where('object_id', '=', objectId)
      .executeTakeFirstOrThrow()

    expect(profile.open_count).toBe(1)
    expect(profile.view_count).toBe(1)
    expect(Number(profile.total_view_duration_ms)).toBe(1200)
    expect(profile.object_title).toBe('Aggregation smoke task')

    const engagement = await db
      .selectFrom('user_object_engagement')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('object_type', '=', 'task')
      .where('object_id', '=', objectId)
      .executeTakeFirstOrThrow()

    expect(engagement.open_count).toBe(1)
    expect(Number(engagement.total_view_duration_ms)).toBe(1200)

    const scores = await db
      .selectFrom('object_behavior_scores')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('object_type', '=', 'task')
      .where('object_id', '=', objectId)
      .execute()

    expect(scores.length).toBeGreaterThan(0)

    const checkpoint = await db
      .selectFrom('aggregation_checkpoints')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('worker_key', '=', 'activity.aggregate.v1')
      .executeTakeFirstOrThrow()

    expect(checkpoint.state).toBe('idle')
    expect(checkpoint.last_processed_event_id).toBe(surfaceClosedEventId)
    expect(checkpoint.lease_owner).toBeNull()

    const historicalDate = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    const historicalOccurredAt = new Date(`${historicalDate}T12:00:00.000Z`)
    const lateReceivedAt = new Date(now.getTime() + 60_000)
    const lateEventId = id()
    await db
      .insertInto('activity_events')
      .values({
        id: lateEventId,
        visit_id: id(),
        timezone: 'Europe/Berlin',
        destination_href: `/tasks?task=${objectId}`,
        event_type: 'task.closed',
        event_version: 1,
        occurred_at: historicalOccurredAt,
        received_at: lateReceivedAt,
        workspace_id: tenantId,
        tenant_id: tenantId,
        user_id: userId,
        actor_type: 'human_user',
        client: 'web',
        surface: 'tasks',
        object_type: 'task',
        object_id: objectId,
        object_title: 'Aggregation smoke task',
        action: 'closed',
        result: 'success',
        duration_ms: 300,
        metadata: { active_duration_ms: 250, idle_duration_ms: 50 },
        created_at: lateReceivedAt,
      })
      .execute()

    await service.claimCheckpoint({
      tenantId,
      workspaceId: tenantId,
      workerId: 'activity-aggregation-test',
      leaseSeconds: 60,
    })
    const lateResult = await service.aggregateIncremental({
      tenantId,
      workspaceId: tenantId,
      leaseOwner: 'activity-aggregation-test',
      batchSize: 50,
    })

    expect(lateResult.processed_event_count).toBe(1)
    expect(lateResult.late_event_count).toBe(1)
    expect(lateResult.latest_event_received_at).toBe(lateReceivedAt.toISOString())
    expect(lateResult.max_ingestion_lag_ms).toBe(
      lateReceivedAt.getTime() - historicalOccurredAt.getTime()
    )

    const historicalMetric = await db
      .selectFrom('daily_user_metrics')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('metric_date', '=', historicalDate)
      .executeTakeFirstOrThrow()
    expect(historicalMetric.unique_objects_touched_count).toBe(1)
    expect(historicalMetric.first_active_at).toEqual(historicalOccurredAt)
    expect(historicalMetric.last_active_at).toEqual(historicalOccurredAt)

    const updatedProfile = await db
      .selectFrom('object_behavior_profile')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('object_type', '=', 'task')
      .where('object_id', '=', objectId)
      .executeTakeFirstOrThrow()
    expect(Number(updatedProfile.total_view_duration_ms)).toBe(1500)

    const updatedEngagement = await db
      .selectFrom('user_object_engagement')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('user_id', '=', userId)
      .where('object_type', '=', 'task')
      .where('object_id', '=', objectId)
      .executeTakeFirstOrThrow()
    expect(Number(updatedEngagement.total_view_duration_ms)).toBe(1500)

    const lateCheckpoint = await db
      .selectFrom('aggregation_checkpoints')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('worker_key', '=', 'activity.aggregate.v1')
      .executeTakeFirstOrThrow()
    expect(lateCheckpoint.last_processed_event_id).toBe(lateEventId)
    expect(lateCheckpoint.metadata).toMatchObject({
      late_event_count: 1,
      last_batch_late_event_count: 1,
      latest_event_received_at: lateReceivedAt.toISOString(),
    })

    const staleWorker = 'activity-aggregation-stale-worker'
    const takeoverWorker = 'activity-aggregation-takeover-worker'
    expect(
      (
        await service.claimCheckpoint({
          tenantId,
          workspaceId: tenantId,
          workerId: staleWorker,
          leaseSeconds: 60,
        })
      ).claimed
    ).toBe(true)
    await db
      .updateTable('aggregation_checkpoints')
      .set({ lease_until: new Date(Date.now() - 1_000) })
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('worker_key', '=', 'activity.aggregate.v1')
      .execute()
    expect(
      (
        await service.claimCheckpoint({
          tenantId,
          workspaceId: tenantId,
          workerId: takeoverWorker,
          leaseSeconds: 60,
        })
      ).claimed
    ).toBe(true)

    await expect(
      service.markCheckpointSuccess({
        tenantId,
        workspaceId: tenantId,
        leaseOwner: staleWorker,
        lastProcessedEventCreatedAt: now,
        lastProcessedEventId: openedEventId,
        metadata: { stale_completion_probe: true },
      })
    ).rejects.toBeInstanceOf(ActivityAggregationLeaseLostError)
    const takeoverCheckpoint = await db
      .selectFrom('aggregation_checkpoints')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('worker_key', '=', 'activity.aggregate.v1')
      .executeTakeFirstOrThrow()
    expect(takeoverCheckpoint.lease_owner).toBe(takeoverWorker)
    expect(takeoverCheckpoint.last_processed_event_created_at).toEqual(lateReceivedAt)
    expect(takeoverCheckpoint.last_processed_event_id).toBe(lateEventId)
    expect(takeoverCheckpoint.metadata).not.toHaveProperty('stale_completion_probe')

    await service.markCheckpointSuccess({
      tenantId,
      workspaceId: tenantId,
      leaseOwner: takeoverWorker,
      lastProcessedEventCreatedAt: now,
      lastProcessedEventId: openedEventId,
      metadata: { idempotency_probe: true },
    })
    const idempotentCheckpoint = await db
      .selectFrom('aggregation_checkpoints')
      .select(['last_processed_event_created_at', 'last_processed_event_id'])
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('worker_key', '=', 'activity.aggregate.v1')
      .executeTakeFirstOrThrow()
    expect(idempotentCheckpoint.last_processed_event_created_at).toEqual(lateReceivedAt)
    expect(idempotentCheckpoint.last_processed_event_id).toBe(lateEventId)

    await service.claimCheckpoint({
      tenantId,
      workspaceId: tenantId,
      workerId: 'activity-aggregation-replay-worker',
      leaseSeconds: 60,
    })
    const replay = await service.aggregateIncremental({
      tenantId,
      workspaceId: tenantId,
      leaseOwner: 'activity-aggregation-replay-worker',
      batchSize: 50,
    })
    expect(replay.processed_event_count).toBe(0)
    expect(replay.last_processed_event_id).toBe(lateEventId)
  })

  it('counts late events identically across single-event and multi-event batches', async () => {
    const createdBase = new Date(Date.now() - 60_000)
    const occurredOffsets = [10_000, 5_000, 15_000, 7_000]
    await db
      .insertInto('activity_events')
      .values(
        occurredOffsets.map((offset, index) => ({
          id: id(),
          event_type: 'system.observed',
          event_version: 1,
          occurred_at: new Date(createdBase.getTime() + offset),
          received_at: new Date(createdBase.getTime() + 20_000 + index),
          workspace_id: tenantId,
          tenant_id: tenantId,
          user_id: null,
          actor_type: 'system' as const,
          client: 'worker' as const,
          action: 'observed',
          result: 'success' as const,
          metadata: {},
          created_at: new Date(createdBase.getTime() + index),
        }))
      )
      .execute()

    const service = new ActivityAggregationService(db)
    const runToCompletion = async (batchSize: number, workerId: string) => {
      let result
      do {
        const claim = await service.claimCheckpoint({
          tenantId,
          workspaceId: tenantId,
          workerId,
          leaseSeconds: 60,
        })
        expect(claim.claimed).toBe(true)
        result = await service.aggregateIncremental({
          tenantId,
          workspaceId: tenantId,
          leaseOwner: workerId,
          batchSize,
        })
      } while (result.has_more)

      const checkpoint = await db
        .selectFrom('aggregation_checkpoints')
        .select('metadata')
        .where('tenant_id', '=', tenantId)
        .where('workspace_id', '=', tenantId)
        .where('worker_key', '=', 'activity.aggregate.v1')
        .executeTakeFirstOrThrow()
      return Number(checkpoint.metadata.late_event_count)
    }

    const singleEventBatchLateCount = await runToCompletion(1, 'single-event-worker')
    await db
      .deleteFrom('aggregation_checkpoints')
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('worker_key', '=', 'activity.aggregate.v1')
      .execute()
    const multiEventBatchLateCount = await runToCompletion(50, 'multi-event-worker')

    expect(singleEventBatchLateCount).toBe(2)
    expect(multiEventBatchLateCount).toBe(singleEventBatchLateCount)
  })

  it('does not mutate projections after the checkpoint lease is taken over', async () => {
    const occurredAt = new Date()
    await db
      .insertInto('activity_events')
      .values({
        id: id(),
        visit_id: id(),
        timezone: 'UTC',
        destination_href: `/tasks?task=${objectId}`,
        event_type: 'task.opened',
        event_version: 1,
        occurred_at: occurredAt,
        received_at: occurredAt,
        workspace_id: tenantId,
        tenant_id: tenantId,
        user_id: userId,
        actor_type: 'human_user',
        client: 'web',
        surface: 'tasks',
        object_type: 'task',
        object_id: objectId,
        object_title: 'Stale worker fencing task',
        action: 'opened',
        result: 'success',
        metadata: {},
        created_at: occurredAt,
      } as any)
      .execute()

    const service = new ActivityAggregationService(db)
    const staleWorker = 'activity-aggregation-stale-worker'
    const takeoverWorker = 'activity-aggregation-takeover-worker'

    expect(
      (
        await service.claimCheckpoint({
          tenantId,
          workspaceId: tenantId,
          workerId: staleWorker,
          leaseSeconds: 60,
        })
      ).claimed
    ).toBe(true)

    await db
      .updateTable('aggregation_checkpoints')
      .set({ lease_until: new Date(Date.now() - 1_000) })
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('worker_key', '=', 'activity.aggregate.v1')
      .execute()

    expect(
      (
        await service.claimCheckpoint({
          tenantId,
          workspaceId: tenantId,
          workerId: takeoverWorker,
          leaseSeconds: 60,
        })
      ).claimed
    ).toBe(true)

    await expect(
      service.aggregateIncremental({
        tenantId,
        workspaceId: tenantId,
        leaseOwner: staleWorker,
        batchSize: 50,
      })
    ).rejects.toBeInstanceOf(ActivityAggregationLeaseLostError)

    const [metrics, profiles, scores, engagement] = await Promise.all([
      db
        .selectFrom('daily_user_metrics')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('workspace_id', '=', tenantId)
        .execute(),
      db
        .selectFrom('object_behavior_profile')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('workspace_id', '=', tenantId)
        .execute(),
      db
        .selectFrom('object_behavior_scores')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('workspace_id', '=', tenantId)
        .execute(),
      db
        .selectFrom('user_object_engagement')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('workspace_id', '=', tenantId)
        .execute(),
    ])

    expect(metrics).toHaveLength(0)
    expect(profiles).toHaveLength(0)
    expect(scores).toHaveLength(0)
    expect(engagement).toHaveLength(0)

    const checkpoint = await db
      .selectFrom('aggregation_checkpoints')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('workspace_id', '=', tenantId)
      .where('worker_key', '=', 'activity.aggregate.v1')
      .executeTakeFirstOrThrow()

    expect(checkpoint.lease_owner).toBe(takeoverWorker)
    expect(checkpoint.state).toBe('running')
    expect(checkpoint.metadata).toEqual({})
    expect(checkpoint.last_success_at).toBeNull()
  })
})

describe('ActivityEventService diagnostic reads', () => {
  let db: Kysely<Database>
  let tenantA: string
  let tenantB: string
  let userId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantA = id()
    tenantB = id()
    userId = id()
    await ensureTenant(db, tenantA)
    await ensureTenant(db, tenantB)
  })

  afterEach(async () => {
    for (const tenantId of [tenantA, tenantB]) {
      await db
        .deleteFrom('activity_event_quality_attempt')
        .where('tenant_id', '=', tenantId)
        .execute()
      await db.deleteFrom('activity_event_ingest_key').where('tenant_id', '=', tenantId).execute()
      await db.deleteFrom('user_object_engagement').where('tenant_id', '=', tenantId).execute()
      await cleanupTenant(db, tenantId)
    }
    await db.destroy()
  })

  it('paginates timestamp collisions completely while preserving tenant and filter scope', async () => {
    const occurredAt = new Date('2026-09-20T09:00:00.123Z')
    const receivedAt = new Date('2026-09-20T09:00:01.456Z')
    const ids = [1, 2, 3, 4, 5].map(
      (suffix) => `20000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`
    )

    await db
      .insertInto('activity_events')
      .values(
        ids.map((eventId, index) => ({
          id: eventId,
          event_type: 'surface.opened',
          event_version: 1,
          occurred_at: occurredAt,
          received_at: receivedAt,
          workspace_id: tenantA,
          tenant_id: tenantA,
          user_id: userId,
          actor_type: 'human_user' as const,
          client: 'web' as const,
          surface: index < 3 ? 'tasks' : 'notes',
          action: 'opened',
          result: 'success' as const,
          metadata:
            index === 0
              ? { safe_code: 'OPENED', body: 'private', nested: { provider_payload: 'private' } }
              : {},
          created_at: receivedAt,
        }))
      )
      .execute()

    await db
      .insertInto('activity_events')
      .values({
        id: '30000000-0000-4000-8000-000000000001',
        event_type: 'surface.opened',
        event_version: 1,
        occurred_at: occurredAt,
        received_at: receivedAt,
        workspace_id: tenantB,
        tenant_id: tenantB,
        user_id: userId,
        actor_type: 'human_user',
        client: 'web',
        surface: 'tasks',
        action: 'opened',
        result: 'success',
        metadata: {},
        created_at: receivedAt,
      })
      .execute()

    const service = new ActivityEventService(db)
    const collected: Array<Record<string, unknown>> = []
    let cursor: string | undefined
    do {
      const page = await service.listEventsPage({ tenantId: tenantA, limit: 2, cursor })
      collected.push(...page.events)
      cursor = page.nextCursor ?? undefined
    } while (cursor)

    expect(collected.map((event) => event.id)).toEqual([...ids].reverse())
    expect(new Set(collected.map((event) => event.id)).size).toBe(ids.length)
    expect(collected.every((event) => event.tenant_id === tenantA)).toBe(true)
    expect(collected[0]?.received_at).toEqual(receivedAt)
    expect(collected.at(-1)?.metadata).toEqual({ safe_code: 'OPENED', nested: {} })

    const quality = await service.getQualitySummary({ tenantId: tenantA, surface: 'tasks' })
    expect(Number(quality?.total)).toBe(3)
    expect(Number(quality?.event_type_count)).toBe(1)
  })

  it('keeps a duplicate retry idempotent and exposes the persisted receipt timestamp', async () => {
    const service = new ActivityEventService(db)
    const clientEventId = id()
    const normalized = service.normalizeApiPayload({
      tenantId: tenantA,
      userId,
      payload: {
        client_event_id: clientEventId,
        event_type: 'surface.opened',
        occurred_at: '2026-09-20T09:00:00.000Z',
        action: 'opened',
        context: { surface: 'tasks' },
      },
    })

    const firstId = await service.emitActivityEvent(normalized)
    const retryId = await service.emitActivityEvent(normalized)
    expect(retryId).toBe(firstId)

    const page = await service.listEventsPage({ tenantId: tenantA })
    expect(page.events).toHaveLength(1)
    expect(page.events[0]).toMatchObject({ id: firstId })
    expect(page.events[0]?.received_at).toBeInstanceOf(Date)

    const duplicates = await db
      .selectFrom('activity_event_quality_attempt')
      .selectAll()
      .where('tenant_id', '=', tenantA)
      .where('attempt_kind', '=', 'duplicate')
      .execute()
    expect(duplicates).toHaveLength(1)
  })
})
