import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import { ActivityIntelligenceService } from './ActivityIntelligenceService'

const tenantId = '00000000-0000-4000-8000-000000000001'
const otherWorkspaceId = '00000000-0000-4000-8000-000000000004'
const userId = '00000000-0000-4000-8000-000000000002'
const objectId = '00000000-0000-4000-8000-000000000003'

function supportStub() {
  return {
    getSupportOverview: vi.fn().mockResolvedValue({
      summary: {
        tasks_needing_support: 0,
        elevated_support_count: 0,
        most_common_friction_reason: null,
      },
      items: [],
    }),
  }
}

function qualityStub(
  result: Record<string, number | string> | undefined = {
    total: 2,
    missing_object_id: 0,
    missing_surface: 0,
    event_type_count: 2,
    destination_open_count: 1,
    destination_close_count: 1,
    missing_visit_id: 0,
    missing_destination_href: 0,
    missing_object_title: 0,
    orphan_close_count: 0,
    stale_open_visit_count: 0,
    duplicate_client_event_attempt_count: 0,
    invalid_event_count: 0,
    active_duration_ms: 100,
    idle_duration_ms: 20,
    visible_duration_ms: 120,
  }
) {
  return {
    getQualitySummary: vi.fn().mockResolvedValue(result),
  }
}

function queryDatabase(
  respond: (query: CompiledQuery) => Record<string, unknown>[],
  queries: CompiledQuery[]
): Kysely<Database> {
  class QueryDriver extends DummyDriver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return {
        executeQuery: async <Row>(query: CompiledQuery) => {
          queries.push(query)
          return { rows: respond(query) as Row[] }
        },
        streamQuery: async function* <Row>() {
          yield { rows: [] as Row[] }
        },
      }
    }
  }

  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new QueryDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

it('counts the readable opened titles even without a hit and requests the page in the same statement', async () => {
  const queries: CompiledQuery[] = []
  const db = queryDatabase(() => [{ object_type: null, examined: '1320', matches: '0', shown: '0', withheld: '0' }], queries)
  const service = new ActivityIntelligenceService(db)
  const result = await service.searchRecents({ tenantId, workspaceId: otherWorkspaceId, userId,
    name: 'Missing%_', from: '2026-03-01T00:00:00Z', limit: 25, offset: 0 })
  expect(result).toEqual({ items: [], examined: 1320, matches: 0, shown: 0, remaining: 0, withheld: 0, nextOffset: null })
  expect(queries).toHaveLength(1)
  const statement = queries[0]!
  expect(statement.parameters).toEqual(expect.arrayContaining([tenantId, otherWorkspaceId, userId, 'missing%_']))
  for (const check of ['user_object_engagement', 'no_ai_usage', 'proactive_thread_bindings', 'owner_user_id',
    'c.is_archived', 'a.no_ai_usage', 'v.deleted_at', 'task_board', 'approval_state', 'strpos(', 'ORDER BY position LIMIT'])
    expect(statement.sql).toContain(check)
  expect(statement.sql).not.toContain('object_title')
})

describe('ActivityIntelligenceService object behavior reads', () => {
  it('uses the authenticated workspace when reading a behavior projection', async () => {
    const queries: CompiledQuery[] = []
    const db = queryDatabase(
      () => [
        {
          object_type: 'task',
          object_id: objectId,
          workspace_id: otherWorkspaceId,
          current_status: 'in_progress',
        },
      ],
      queries
    )
    const resolve = vi.fn().mockResolvedValue({
      objectType: 'task',
      objectId,
      title: 'Task',
      href: `/tasks/${objectId}`,
    })
    const service = new ActivityIntelligenceService(db, {
      destinationResolver: { resolve },
      taskSupportService: supportStub(),
    })

    await service.getObjectBehavior(tenantId, 'task', objectId, userId, otherWorkspaceId)

    const query = queries[0]!
    expect(query.sql).toContain('"workspace_id" = $2')
    expect(query.parameters).toContain(otherWorkspaceId)
    await db.destroy()
  })

  it('does not return or query a projection when the canonical destination is unauthorized', async () => {
    const selectFrom = vi.fn(() => {
      throw new Error('The projection must not be queried')
    })
    const resolve = vi.fn().mockResolvedValue(null)
    const service = new ActivityIntelligenceService({ selectFrom } as unknown as Kysely<Database>, {
      destinationResolver: { resolve },
      taskSupportService: supportStub(),
    })

    await expect(service.getObjectBehavior(tenantId, 'task', objectId, userId)).resolves.toBeNull()
    expect(resolve).toHaveBeenCalledWith({ tenantId, userId, objectType: 'task', objectId })
    expect(selectFrom).not.toHaveBeenCalled()
  })

  it('distinguishes an accessible destination without a projection from denied access', async () => {
    const queries: CompiledQuery[] = []
    const db = queryDatabase(() => [], queries)
    const resolve = vi.fn().mockResolvedValue({
      objectType: 'task',
      objectId,
      title: 'Task',
      href: `/tasks/${objectId}`,
    })
    const service = new ActivityIntelligenceService(db, {
      destinationResolver: { resolve },
      taskSupportService: supportStub(),
    })

    await expect(
      service.getObjectBehavior(tenantId, 'task', objectId, userId)
    ).resolves.toBeUndefined()
    expect(resolve).toHaveBeenCalledWith({ tenantId, userId, objectType: 'task', objectId })
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).toContain('"object_behavior_profile"')
    expect(queries[0]!.parameters).toContain(tenantId)
    expect(queries[0]!.parameters).toContain(objectId)
    await db.destroy()
  })

  it('rejects unregistered legacy identities before destination or projection access', async () => {
    const selectFrom = vi.fn()
    const resolve = vi.fn()
    const service = new ActivityIntelligenceService({ selectFrom } as unknown as Kysely<Database>, {
      destinationResolver: { resolve },
      taskSupportService: supportStub(),
    })

    await expect(
      service.getObjectBehavior(tenantId, 'ai_approval_request', objectId, userId)
    ).resolves.toBeNull()
    expect(resolve).not.toHaveBeenCalled()
    expect(selectFrom).not.toHaveBeenCalled()
  })

  it('marks an older authorized object projection as duration-unavailable', async () => {
    const queries: CompiledQuery[] = []
    const db = queryDatabase(
      () => [
        {
          object_type: 'task',
          object_id: objectId,
          total_active_duration_ms: 0,
          total_idle_duration_ms: 0,
          metadata: { event_count: 2 },
        },
      ],
      queries
    )
    const service = new ActivityIntelligenceService(db, {
      destinationResolver: { resolve: vi.fn().mockResolvedValue({ href: `/tasks/${objectId}` }) },
    })
    const profile = await service.getObjectBehavior(
      tenantId,
      'task',
      objectId,
      userId,
      otherWorkspaceId
    )
    expect(profile?.metadata.duration_coverage).toEqual({
      state: 'unavailable',
      basis: 'recorded_destination_closes',
      recorded_close_count: null,
      instrumented_close_count: null,
      active_duration_ms: null,
      idle_duration_ms: null,
    })
    expect(profile?.total_active_duration_ms).toBeNull()
    expect(profile?.total_idle_duration_ms).toBeNull()
    expect(queries[0]?.parameters).toEqual([tenantId, otherWorkspaceId, 'task', objectId])
    await db.destroy()
  })

  it('counts only valid active/idle pairs in an object profile recompute', async () => {
    const queries: CompiledQuery[] = []
    const event = (metadata: Record<string, unknown>, id: string) => ({
      id,
      tenant_id: tenantId,
      workspace_id: otherWorkspaceId,
      user_id: userId,
      object_type: 'task',
      object_id: objectId,
      object_title: 'Task',
      event_type: 'task.closed',
      duration_ms: 20,
      metadata,
      occurred_at: new Date('2026-09-20T12:00:00Z'),
    })
    const db = queryDatabase((query) => {
      if (query.sql.includes('from "activity_events"'))
        return [
          event({ active_duration_ms: 0, idle_duration_ms: 0 }, 'one'),
          event({ active_duration_ms: 8 }, 'two'),
        ]
      if (query.sql.includes('"object_behavior_profile"')) return [{ id: objectId }]
      return []
    }, queries)
    const service = new ActivityIntelligenceService(db)
    await service.recalculateObjectProfile({
      tenantId,
      workspaceId: otherWorkspaceId,
      objectType: 'task',
      objectId,
    })
    const insert = queries.find((query) =>
      query.sql.includes('insert into "object_behavior_profile"')
    )!
    const coverageParameter = insert.parameters.find(
      (value) => typeof value === 'string' && value.includes('"duration_coverage"')
    ) as string
    expect(JSON.parse(coverageParameter).duration_coverage).toEqual({
      state: 'partial',
      basis: 'recorded_destination_closes',
      recorded_close_count: 2,
      instrumented_close_count: 1,
      active_duration_ms: 0,
      idle_duration_ms: 0,
    })
    expect(queries[0]?.sql).toContain('"tenant_id" = $1')
    expect(queries[0]?.sql).toContain('"workspace_id" = $4')
    await db.destroy()
  })
})

describe('ActivityIntelligenceService company pulse', () => {
  it('scopes direct event history and current backlog at a deterministic as_of', async () => {
    const queries: CompiledQuery[] = []
    const asOf = new Date('2026-09-20T12:00:00.000Z')
    const db = queryDatabase((query) => {
      if (query.sql.includes('GROUP BY (occurred_at AT TIME ZONE')) {
        return [
          {
            metric_date: '2026-09-20',
            event_count: 2,
            active_user_count: 1,
            unique_object_count: 2,
            task_created_count: 1,
            task_completed_count: 1,
            task_blocked_count: 0,
            sprint_started_count: 0,
            sprint_completed_count: 0,
            suggestion_generated_count: 0,
            suggestion_accepted_count: 0,
            approval_requested_count: 0,
            approval_approved_count: 0,
            approval_denied_count: 0,
            latest_event_occurred_at: new Date('2026-09-20T11:30:00.000Z'),
            latest_event_received_at: new Date('2026-09-20T11:30:01.000Z'),
          },
        ]
      }
      if (query.sql.includes('FROM activity_events')) {
        return [
          {
            event_count: 2,
            active_user_count: 1,
            active_day_count: 1,
            unique_object_count: 2,
            task_created_count: 1,
            task_completed_count: 1,
            task_blocked_count: 0,
            sprint_started_count: 0,
            sprint_completed_count: 0,
            suggestion_generated_count: 0,
            suggestion_accepted_count: 0,
            approval_requested_count: 0,
            approval_approved_count: 0,
            approval_denied_count: 0,
            latest_event_occurred_at: new Date('2026-09-20T11:30:00.000Z'),
            latest_event_received_at: new Date('2026-09-20T11:30:01.000Z'),
          },
        ]
      }
      if (query.sql.includes('FROM task')) {
        return [{ open_count: 4, overdue_count: 2, blocked_count: 1 }]
      }
      if (query.sql.includes('FROM daily_user_metrics')) {
        return [{ latest_projection_calculated_at: null }]
      }
      if (query.sql.includes('FROM aggregation_checkpoints')) {
        return [
          {
            state: 'idle',
            last_processed_event_created_at: new Date('2026-09-20T11:30:02.000Z'),
            last_processed_event_id: objectId,
            last_success_at: new Date('2026-09-18T12:00:00.000Z'),
            next_retry_at: null,
            has_error: false,
            pending_event_count: 0,
            latest_event_created_at: new Date('2026-09-20T11:30:02.000Z'),
          },
        ]
      }
      if (query.sql.includes('FROM user_object_engagement')) return []
      throw new Error(`Unexpected query: ${query.sql}`)
    }, queries)
    const support = supportStub()
    const quality = qualityStub({
      total: 4,
      missing_object_id: 1,
      missing_surface: 1,
    })
    const service = new ActivityIntelligenceService(db, {
      clock: () => new Date(asOf),
      destinationResolver: { resolve: vi.fn() },
      activityEventService: quality,
      taskSupportService: support,
    })

    const pulse = await service.getCompanyPulse({
      tenantId,
      workspaceId: tenantId,
      userId,
      windowDays: 14,
      linkLimit: 5,
    })

    expect(pulse).toMatchObject({
      scope: { tenant_id: tenantId, workspace_id: tenantId, user_id: userId },
      as_of: asOf.toISOString(),
      activity: { state: 'available', event_count: 2, task_created_count: 1 },
      backlog: {
        state: 'available',
        open_count: 4,
        overdue_count: 2,
        blocked_count: 1,
        stale: { state: 'unavailable', count: null },
      },
      freshness: { state: 'current', latest_projection_calculated_at: null },
      block_scopes: {
        activity: { kind: 'workspace', tenant_id: tenantId, workspace_id: tenantId, user_id: null },
        backlog: { kind: 'tenant', tenant_id: tenantId, workspace_id: null, user_id: null },
        friction_support: {
          kind: 'tenant',
          tenant_id: tenantId,
          workspace_id: null,
          user_id: null,
        },
        links: { kind: 'viewer', tenant_id: tenantId, workspace_id: tenantId, user_id: userId },
        daily_series: {
          kind: 'workspace',
          tenant_id: tenantId,
          workspace_id: tenantId,
          user_id: null,
        },
        quality: {
          kind: 'partial',
          tenant_id: tenantId,
          workspace_id: tenantId,
          user_id: null,
        },
        freshness: {
          kind: 'workspace',
          tenant_id: tenantId,
          workspace_id: tenantId,
          user_id: null,
        },
        aggregation: {
          kind: 'workspace',
          tenant_id: tenantId,
          workspace_id: tenantId,
          user_id: null,
        },
      },
    })
    expect(pulse.daily_series).toMatchObject({
      state: 'available',
      timezone: 'UTC',
      points: [{ date: '2026-09-20', event_count: 2, active_user_count: 1 }],
    })
    expect(pulse.quality).toMatchObject({
      state: 'partial',
      attribution: 'partial',
      diagnostics: { total: 4, missing_object_id: 1, missing_surface: 1 },
    })
    expect(pulse.quality?.limitations).toContain(
      'Canonical quality diagnostics may include legacy NULL-workspace and other-workspace attempts that cannot be attributed to this workspace.'
    )
    expect(quality.getQualitySummary).toHaveBeenCalledWith({
      tenantId,
      workspaceId: tenantId,
      from: new Date('2026-09-06T12:00:00.000Z'),
      to: asOf,
    })
    expect(pulse.aggregation).toMatchObject({
      state: 'current',
      processing_state: 'stale',
      backlog_state: 'current',
      pending_event_count: 0,
      lag_seconds: 172800,
    })
    expect(support.getSupportOverview).toHaveBeenCalledWith({ tenantId, limit: 5 })

    const eventQuery = queries.find((query) => query.sql.includes('FROM activity_events'))!
    expect(eventQuery.sql).toContain('WHERE tenant_id = $1')
    expect(eventQuery.sql).toContain('AND workspace_id = $2')
    expect(eventQuery.sql).toContain('AND received_at <= $5')
    expect(eventQuery.parameters).toEqual([
      tenantId,
      tenantId,
      new Date('2026-09-06T12:00:00.000Z'),
      asOf,
      asOf,
    ])

    const backlogQuery = queries.find((query) => query.sql.includes('FROM task'))!
    expect(backlogQuery.sql).toContain('AND deleted_at IS NULL')
    expect(backlogQuery.parameters).toEqual(
      expect.arrayContaining(['todo', 'in_progress', 'review', 'backlog', tenantId, asOf])
    )
    await db.destroy()
  })

  it('keeps another workspace quality attribution complete', async () => {
    const queries: CompiledQuery[] = []
    const asOf = new Date('2026-09-20T12:00:00.000Z')
    const db = queryDatabase((query) => {
      if (query.sql.includes('GROUP BY (occurred_at AT TIME ZONE')) {
        return [
          {
            metric_date: '2026-09-20',
            event_count: 1,
            active_user_count: 1,
            unique_object_count: 1,
            task_created_count: 0,
            task_completed_count: 0,
            task_blocked_count: 0,
            sprint_started_count: 0,
            sprint_completed_count: 0,
            suggestion_generated_count: 0,
            suggestion_accepted_count: 0,
            approval_requested_count: 0,
            approval_approved_count: 0,
            approval_denied_count: 0,
            latest_event_occurred_at: new Date('2026-09-20T11:00:00.000Z'),
            latest_event_received_at: new Date('2026-09-20T11:00:01.000Z'),
          },
        ]
      }
      if (query.sql.includes('FROM activity_events')) {
        return [
          {
            event_count: 1,
            active_user_count: 1,
            active_day_count: 1,
            unique_object_count: 1,
            task_created_count: 0,
            task_completed_count: 0,
            task_blocked_count: 0,
            sprint_started_count: 0,
            sprint_completed_count: 0,
            suggestion_generated_count: 0,
            suggestion_accepted_count: 0,
            approval_requested_count: 0,
            approval_approved_count: 0,
            approval_denied_count: 0,
            latest_event_occurred_at: new Date('2026-09-20T11:00:00.000Z'),
            latest_event_received_at: new Date('2026-09-20T11:00:01.000Z'),
          },
        ]
      }
      if (query.sql.includes('FROM task')) {
        return [{ open_count: 0, overdue_count: 0, blocked_count: 0 }]
      }
      if (query.sql.includes('FROM daily_user_metrics')) {
        return [{ latest_projection_calculated_at: null }]
      }
      if (query.sql.includes('FROM aggregation_checkpoints')) {
        return [
          {
            state: 'idle',
            last_processed_event_created_at: new Date('2026-09-20T11:00:02.000Z'),
            last_processed_event_id: objectId,
            last_success_at: asOf,
            next_retry_at: null,
            has_error: false,
            pending_event_count: 0,
            latest_event_created_at: new Date('2026-09-20T11:00:02.000Z'),
          },
        ]
      }
      if (query.sql.includes('FROM user_object_engagement')) return []
      throw new Error(`Unexpected query: ${query.sql}`)
    }, queries)
    const quality = qualityStub()
    const service = new ActivityIntelligenceService(db, {
      clock: () => new Date(asOf),
      destinationResolver: { resolve: vi.fn() },
      activityEventService: quality,
      taskSupportService: supportStub(),
    })

    const pulse = await service.getCompanyPulse({
      tenantId,
      workspaceId: otherWorkspaceId,
      userId,
      windowDays: 14,
      linkLimit: 5,
    })

    expect(pulse.quality).toMatchObject({
      state: 'available',
      attribution: 'workspace',
      diagnostics: { total: 2 },
    })
    expect(pulse.quality?.limitations).toEqual([])
    expect(quality.getQualitySummary).toHaveBeenCalledWith({
      tenantId,
      workspaceId: otherWorkspaceId,
      from: new Date('2026-09-06T12:00:00.000Z'),
      to: asOf,
    })
    await db.destroy()
  })

  it('preserves measured zero while reporting freshness and stale backlog as unavailable', async () => {
    const queries: CompiledQuery[] = []
    const db = queryDatabase((query) => {
      if (query.sql.includes('GROUP BY (occurred_at AT TIME ZONE')) return []
      if (query.sql.includes('FROM activity_events')) {
        return [
          {
            event_count: 0,
            active_user_count: 0,
            active_day_count: 0,
            unique_object_count: 0,
            task_created_count: 0,
            task_completed_count: 0,
            task_blocked_count: 0,
            sprint_started_count: 0,
            sprint_completed_count: 0,
            suggestion_generated_count: 0,
            suggestion_accepted_count: 0,
            approval_requested_count: 0,
            approval_approved_count: 0,
            approval_denied_count: 0,
            latest_event_occurred_at: null,
            latest_event_received_at: null,
          },
        ]
      }
      if (query.sql.includes('FROM task')) {
        return [{ open_count: 0, overdue_count: 0, blocked_count: 0 }]
      }
      if (query.sql.includes('FROM daily_user_metrics')) {
        return [{ latest_projection_calculated_at: null }]
      }
      if (query.sql.includes('FROM aggregation_checkpoints')) return []
      if (query.sql.includes('FROM user_object_engagement')) return []
      throw new Error(`Unexpected query: ${query.sql}`)
    }, queries)
    const service = new ActivityIntelligenceService(db, {
      clock: () => new Date('2026-09-20T12:00:00.000Z'),
      destinationResolver: { resolve: vi.fn() },
      activityEventService: {
        getQualitySummary: vi.fn().mockResolvedValue(undefined),
      },
      taskSupportService: supportStub(),
    })

    const pulse = await service.getCompanyPulse({
      tenantId,
      workspaceId: tenantId,
      userId,
      windowDays: 14,
      linkLimit: 5,
    })

    expect(pulse.activity).toMatchObject({ state: 'available', event_count: 0 })
    expect(pulse.freshness).toMatchObject({ state: 'unavailable', lag_seconds: null })
    expect(pulse.backlog).toMatchObject({ open_count: 0, stale: { state: 'unavailable' } })
    expect(pulse.daily_series).toMatchObject({ state: 'available', points: [] })
    expect(pulse.quality).toMatchObject({ state: 'unavailable', diagnostics: null })
    expect(pulse.aggregation).toMatchObject({
      state: 'unavailable',
      processing_state: 'unavailable',
      backlog_state: 'unavailable',
      pending_event_count: null,
      last_success_at: null,
    })
    await db.destroy()
  })

  it('preserves legacy numeric backlog columns without rewriting them', async () => {
    const queries: CompiledQuery[] = []
    const db = queryDatabase(
      () => [
        {
          metric_date: '2026-09-19',
          task_created_count: 0,
          open_task_count: 99,
          overdue_task_count: 98,
          blocked_task_count: 97,
          stale_task_count: 96,
        },
      ],
      queries
    )
    const service = new ActivityIntelligenceService(db)

    const rows = await service.getDailyMetrics(
      tenantId,
      userId,
      new Date('2026-09-19T00:00:00.000Z'),
      new Date('2026-09-19T23:59:59.999Z'),
      otherWorkspaceId
    )

    expect(rows).toEqual([
      expect.objectContaining({
        metric_date: '2026-09-19',
        task_created_count: 0,
        open_task_count: 99,
        overdue_task_count: 98,
        blocked_task_count: 97,
        stale_task_count: 96,
      }),
    ])
    expect(queries).toHaveLength(1)
    expect(queries[0]?.sql).toContain('"tenant_id" = $1')
    expect(queries[0]?.sql).toContain('"workspace_id" = $2')
    expect(queries[0]?.sql).toContain('"user_id" = $3')
    expect(queries[0]?.parameters.slice(0, 3)).toEqual([tenantId, otherWorkspaceId, userId])
    await db.destroy()
  })

  it.each([
    ['old projection', undefined, 0, 0, 'unavailable', null, null],
    [
      'counts-only projection',
      { recorded_close_count: 2, instrumented_close_count: 1 },
      8,
      0,
      'unavailable',
      2,
      1,
    ],
    [
      'no recorded closes',
      { recorded_close_count: 0, instrumented_close_count: 0 },
      0,
      0,
      'unavailable',
      0,
      0,
    ],
    [
      'missing pair',
      { recorded_close_count: 1, instrumented_close_count: 0 },
      0,
      0,
      'unavailable',
      1,
      0,
    ],
    [
      'mixed pairs',
      {
        recorded_close_count: 2,
        instrumented_close_count: 1,
        paired_active_duration_ms: 7,
        paired_idle_duration_ms: 3,
      },
      15,
      3,
      'partial',
      2,
      1,
    ],
    [
      'valid zero',
      {
        recorded_close_count: 1,
        instrumented_close_count: 1,
        paired_active_duration_ms: 0,
        paired_idle_duration_ms: 0,
      },
      0,
      0,
      'complete',
      1,
      1,
    ],
    [
      'valid nonzero',
      {
        recorded_close_count: 1,
        instrumented_close_count: 1,
        paired_active_duration_ms: 7,
        paired_idle_duration_ms: 3,
      },
      7,
      3,
      'complete',
      1,
      1,
    ],
  ] as const)(
    'reports %s daily recorded-close coverage without exposing unpaired totals',
    async (_case, stored, active, idle, state, recorded, instrumented) => {
      const queries: CompiledQuery[] = []
      const db = queryDatabase(
        () => [
          {
            metric_date: '2026-09-20',
            total_active_ms: active,
            total_idle_ms: idle,
            metadata: stored ? { duration_coverage: stored } : {},
          },
        ],
        queries
      )
      const service = new ActivityIntelligenceService(db)
      const rows = await service.getDailyMetrics(
        tenantId,
        userId,
        new Date('2026-09-20T00:00:00Z'),
        new Date('2026-09-20T23:59:59Z'),
        otherWorkspaceId
      )
      const paired = stored as
        | { paired_active_duration_ms?: number; paired_idle_duration_ms?: number }
        | undefined
      const measuredActive = state === 'unavailable' ? null : paired?.paired_active_duration_ms
      const measuredIdle = state === 'unavailable' ? null : paired?.paired_idle_duration_ms
      expect(rows[0]).toMatchObject({
        total_active_ms: measuredActive,
        total_idle_ms: measuredIdle,
      })
      expect(rows[0]?.metadata.duration_coverage).toMatchObject({
        state,
        basis: 'recorded_surface_closes',
        recorded_close_count: recorded,
        instrumented_close_count: instrumented,
        active_duration_ms: measuredActive,
        idle_duration_ms: measuredIdle,
      })
      expect(queries[0]?.parameters).toEqual([
        tenantId,
        otherWorkspaceId,
        userId,
        '2026-09-20',
        '2026-09-20',
      ])
      await db.destroy()
    }
  )

  it('recomputes close-pair counts in the local metric date and persists them on conflict', async () => {
    const queries: CompiledQuery[] = []
    const db = queryDatabase(
      (query) => (query.sql.includes('INSERT INTO daily_user_metrics') ? [] : []),
      queries
    )
    const service = new ActivityIntelligenceService(db)
    await service.recalculateDailyMetrics({
      tenantId,
      workspaceId: otherWorkspaceId,
      userId,
      from: new Date('2026-09-19T22:00:00Z'),
      to: new Date('2026-09-20T22:00:00Z'),
      timezone: 'Europe/Vienna',
      metricDate: '2026-09-20',
    })
    const query = queries[0]!
    expect(query.sql).toContain("event_type = 'surface.closed'")
    expect(query.sql).toContain("metadata->>'active_duration_ms' ~ '^[0-9]+$'")
    expect(query.sql).toContain("metadata->>'idle_duration_ms' ~ '^[0-9]+$'")
    expect(query.sql).toContain('metadata = EXCLUDED.metadata')
    expect(query.sql).toContain('occurred_at AT TIME ZONE')
    expect(query.sql).toContain('metric_date =')
    expect(query.parameters).toEqual(
      expect.arrayContaining([tenantId, otherWorkspaceId, userId, 'Europe/Vienna', '2026-09-20'])
    )
    await db.destroy()
  })

  it.each([
    [0, 0, 0, 0, 'unavailable'],
    [1, 0, 0, 0, 'unavailable'],
    [2, 1, 8, 2, 'partial'],
    [1, 1, 0, 0, 'complete'],
    [1, 1, 8, 2, 'complete'],
  ] as const)(
    'scopes quality coverage for %i closes and %i valid pairs',
    async (recorded, instrumented, active, idle, state) => {
      const queries: CompiledQuery[] = []
      const asOf = new Date('2026-09-20T12:00:00Z')
      const db = queryDatabase((query) => {
        if (query.sql.includes('GROUP BY (occurred_at AT TIME ZONE')) return []
        if (query.sql.includes('FROM activity_events'))
          return [
            {
              event_count: recorded,
              recorded_close_count: recorded,
              instrumented_close_count: instrumented,
              instrumented_active_duration_ms: active,
              instrumented_idle_duration_ms: idle,
              latest_event_received_at: null,
              latest_event_occurred_at: null,
            },
          ]
        if (query.sql.includes('FROM task'))
          return [{ open_count: 0, overdue_count: 0, blocked_count: 0 }]
        if (query.sql.includes('FROM daily_user_metrics'))
          return [{ latest_projection_calculated_at: null }]
        if (query.sql.includes('FROM aggregation_checkpoints')) return []
        if (query.sql.includes('FROM user_object_engagement')) return []
        throw new Error(`Unexpected query: ${query.sql}`)
      }, queries)
      const service = new ActivityIntelligenceService(db, {
        clock: () => asOf,
        activityEventService: qualityStub(),
        taskSupportService: supportStub(),
      })
      const pulse = await service.getCompanyPulse({
        tenantId,
        workspaceId: otherWorkspaceId,
        userId,
        windowDays: 1,
        linkLimit: 1,
      })
      expect(pulse.quality?.duration_coverage).toEqual({
        state,
        basis: 'recorded_destination_closes',
        recorded_close_count: recorded,
        instrumented_close_count: instrumented,
        active_duration_ms: instrumented ? active : null,
        idle_duration_ms: instrumented ? idle : null,
      })
      const eventQuery = queries.find((query) => query.sql.includes('FROM activity_events'))!
      expect(eventQuery.sql).toContain('WHERE tenant_id = $1')
      expect(eventQuery.sql).toContain('AND workspace_id = $2')
      expect(eventQuery.sql).toContain('AND occurred_at >= $3')
      expect(eventQuery.sql).toContain('AND occurred_at <= $4')
      expect(eventQuery.sql).toContain("event_type = object_type || '.closed'")
      expect(eventQuery.parameters.slice(0, 2)).toEqual([tenantId, otherWorkspaceId])
      await db.destroy()
    }
  )
})
