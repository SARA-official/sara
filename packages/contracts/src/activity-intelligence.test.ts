import { describe, expect, expectTypeOf, it } from 'vitest'

import * as activityIntelligenceExports from './activity-intelligence'
import {
  ACTIVITY_DESTINATION_TYPES,
  ACTIVITY_DESTINATION_TYPE_REGISTRY,
  ActivityEventsDiagnosticsResponseSchema,
  CompanyPulseResponseSchema,
  DAILY_METRICS_HISTORICAL_BACKLOG_UNAVAILABLE,
  ObjectContextGraphResponseSchema,
  activityDestinationEventType,
  isActivityDestinationType,
  type ActivityDestination,
  type ActivityDestinationEventType,
  type ActivityDestinationType,
  type ActivityEventPayload,
  type ActivityEventType,
} from './activity-intelligence'

describe('Activity Intelligence shared contract', () => {
  it('retains every legacy runtime export while adding aggregate-only exports', () => {
    const legacyRuntimeExports = [
      'ACTIVITY_DESTINATION_TYPE_REGISTRY',
      'ACTIVITY_DESTINATION_TYPES',
      'ACTIVITY_DESTINATION_LIFECYCLE_ACTIONS',
      'ACTIVITY_ACTOR_TYPES',
      'ACTIVITY_CLIENTS',
      'ACTIVITY_RESULTS',
      'ACTIVITY_DESTINATION_CLOSE_REASONS',
      'DAILY_METRICS_HISTORICAL_BACKLOG_UNAVAILABLE',
      'isActivityDestinationType',
      'activityDestinationEventType',
      'CompanyPulseResponseSchema',
      'ActivityEventDiagnosticRowSchema',
      'ActivityQualityDiagnosticsSchema',
      'ActivityEventsDiagnosticsResponseSchema',
      'ObjectRelationshipSchema',
      'ObjectContextGraphResponseSchema',
    ]

    expect(Object.keys(activityIntelligenceExports)).toEqual(
      expect.arrayContaining(legacyRuntimeExports)
    )
  })

  it('publishes the canonical destination registry and derives lifecycle events from it', () => {
    expect(ACTIVITY_DESTINATION_TYPES).toEqual([
      'task',
      'task_board',
      'note',
      'chat_thread',
      'contact',
      'company',
      'initiative',
      'approval',
    ])
    expect(ACTIVITY_DESTINATION_TYPE_REGISTRY).toEqual({
      task: { opened: 'task.opened', closed: 'task.closed' },
      task_board: { opened: 'task_board.opened', closed: 'task_board.closed' },
      note: { opened: 'note.opened', closed: 'note.closed' },
      chat_thread: { opened: 'chat_thread.opened', closed: 'chat_thread.closed' },
      contact: { opened: 'contact.opened', closed: 'contact.closed' },
      company: { opened: 'company.opened', closed: 'company.closed' },
      initiative: { opened: 'initiative.opened', closed: 'initiative.closed' },
      approval: { opened: 'approval.opened', closed: 'approval.closed' },
    })
    expect(activityDestinationEventType('chat_thread', 'closed')).toBe('chat_thread.closed')
  })

  it('recognizes only registered destination types', () => {
    for (const destinationType of ACTIVITY_DESTINATION_TYPES) {
      expect(isActivityDestinationType(destinationType)).toBe(true)
    }
    expect(isActivityDestinationType('email_thread')).toBe(false)
    expect(isActivityDestinationType(null)).toBe(false)
  })

  it('keeps legacy payloads valid while sharing destination-aware fields', () => {
    const legacyPayload = {
      event_type: 'surface.opened',
      occurred_at: '2026-09-16T10:00:00.000Z',
      action: 'opened',
    } satisfies ActivityEventPayload
    const destinationPayload = {
      client_event_id: '253e0ebd-5312-4ea8-9687-308dbb3b5a68',
      visit_id: '2c2e3f1f-67de-4d31-a85e-b44b163e66ef',
      timezone: 'Europe/Berlin',
      destination_href: '/tasks?task=1f2c3cf8-a45c-4989-8da8-306f329865b8',
      event_type: activityDestinationEventType('task', 'opened'),
      occurred_at: '2026-09-16T10:00:00.000Z',
      action: 'opened',
      object: {
        object_type: 'task',
        object_id: '1f2c3cf8-a45c-4989-8da8-306f329865b8',
      },
    } satisfies ActivityEventPayload

    expect(legacyPayload.event_type).toBe('surface.opened')
    expect(destinationPayload.event_type).toBe('task.opened')
  })

  it('exports precise destination types and an extension-friendly event name shape', () => {
    expectTypeOf<ActivityDestinationType>().toEqualTypeOf<
      | 'task'
      | 'task_board'
      | 'note'
      | 'chat_thread'
      | 'contact'
      | 'company'
      | 'initiative'
      | 'approval'
      | 'email_message'
    >()
    expectTypeOf<ActivityDestinationEventType>().toEqualTypeOf<
      | 'task.opened'
      | 'task.closed'
      | 'task_board.opened'
      | 'task_board.closed'
      | 'note.opened'
      | 'note.closed'
      | 'chat_thread.opened'
      | 'chat_thread.closed'
      | 'contact.opened'
      | 'contact.closed'
      | 'company.opened'
      | 'company.closed'
      | 'initiative.opened'
      | 'initiative.closed'
      | 'approval.opened'
      | 'approval.closed'
      | 'email_message.opened'
      | 'email_message.closed'
    >()
    expectTypeOf<'proposal.reviewed'>().toMatchTypeOf<ActivityEventType>()
    expectTypeOf<ActivityDestination>().toHaveProperty('canonicalHref')
  })

  it('publishes additive availability metadata for legacy daily backlog numbers', () => {
    expect(DAILY_METRICS_HISTORICAL_BACKLOG_UNAVAILABLE).toEqual({
      state: 'unavailable',
      reason: 'HISTORICAL_BACKLOG_NOT_MATERIALIZED',
    })
  })

  it('parses a bounded company pulse while preserving unavailable versus zero', () => {
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const viewerId = '00000000-0000-4000-8000-000000000002'
    const measuredAt = '2026-09-20T12:00:00.000Z'
    const pulse = CompanyPulseResponseSchema.parse({
      schema: 'sara.activity-intelligence.company-pulse.v1',
      scope: {
        kind: 'workspace',
        tenant_id: tenantId,
        workspace_id: tenantId,
        user_id: viewerId,
      },
      as_of: measuredAt,
      window: {
        basis: 'activity_events.occurred_at',
        days: 14,
        from: '2026-09-06T12:00:00.000Z',
        to: measuredAt,
      },
      freshness: {
        state: 'unavailable',
        measured_at: measuredAt,
        current_within_seconds: 86400,
        lag_seconds: null,
        latest_event_occurred_at: null,
        latest_event_received_at: null,
        latest_projection_calculated_at: null,
      },
      coverage: {
        state: 'partial',
        sources: {
          activity_events: 'complete',
          current_tasks: 'complete',
          friction_support: 'complete',
          authorized_links: 'complete',
          daily_projection: 'unavailable',
        },
        limitations: ['No daily projection has been calculated yet.'],
      },
      activity: {
        state: 'available',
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
      },
      backlog: {
        state: 'available',
        basis: 'current_task_rows',
        measured_at: measuredAt,
        open_count: 0,
        overdue_count: 0,
        blocked_count: 0,
        stale: {
          state: 'unavailable',
          count: null,
          reason: 'CANONICAL_STALE_PREDICATE_UNAVAILABLE',
        },
      },
      friction_support: {
        state: 'available',
        measured_at: measuredAt,
        tasks_needing_support: 0,
        elevated_support_count: 0,
        most_common_friction_reason: null,
      },
      links: [],
    })

    expect(pulse.activity.event_count).toBe(0)
    expect(pulse.freshness.state).toBe('unavailable')
    expect(pulse.backlog.stale.count).toBeNull()

    const legacyKeys = [
      'schema',
      'scope',
      'as_of',
      'window',
      'freshness',
      'coverage',
      'activity',
      'backlog',
      'friction_support',
      'links',
    ] as const
    const legacyProjection = (value: typeof pulse) =>
      Object.fromEntries(legacyKeys.map((key) => [key, value[key]]))
    const enrichedPulse = CompanyPulseResponseSchema.parse({
      ...pulse,
      block_scopes: {
        activity: { kind: 'workspace', tenant_id: tenantId, workspace_id: tenantId, user_id: null },
        backlog: { kind: 'tenant', tenant_id: tenantId, workspace_id: null, user_id: null },
        friction_support: {
          kind: 'tenant',
          tenant_id: tenantId,
          workspace_id: null,
          user_id: null,
        },
        links: { kind: 'viewer', tenant_id: tenantId, workspace_id: tenantId, user_id: viewerId },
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
      daily_series: {
        state: 'available',
        basis: 'activity_events.occurred_at',
        timezone: 'UTC',
        from: '2026-09-06T12:00:00.000Z',
        to: measuredAt,
        points: [],
        limitations: [],
      },
      quality: {
        state: 'unavailable',
        attribution: 'unattributed',
        basis: 'activity_events.occurred_at',
        measured_at: measuredAt,
        diagnostics: null,
        limitations: ['not tracked'],
      },
      aggregation: {
        state: 'unavailable',
        processing_state: 'unavailable',
        backlog_state: 'unavailable',
        worker_key: 'activity.aggregate.v1',
        measured_at: measuredAt,
        last_processed_event_created_at: null,
        last_processed_event_id: null,
        latest_event_created_at: null,
        pending_event_count: null,
        last_success_at: null,
        lag_seconds: null,
        next_retry_at: null,
        limitations: ['not tracked'],
      },
    })

    expect(legacyProjection(enrichedPulse)).toEqual(legacyProjection(pulse))

    const withDurationCoverage = CompanyPulseResponseSchema.parse({
      ...enrichedPulse,
      quality: {
        ...enrichedPulse.quality,
        duration_coverage: {
          state: 'complete',
          basis: 'recorded_destination_closes',
          recorded_close_count: 1,
          instrumented_close_count: 1,
          active_duration_ms: 0,
          idle_duration_ms: 0,
        },
      },
    })
    expect(withDurationCoverage.quality?.duration_coverage?.active_duration_ms).toBe(0)
    expect(
      CompanyPulseResponseSchema.safeParse({
        ...enrichedPulse,
        quality: {
          ...enrichedPulse.quality,
          duration_coverage: {
            state: 'complete',
            basis: 'full_human_day',
            recorded_close_count: 1,
            instrumented_close_count: 1,
            active_duration_ms: 0,
            idle_duration_ms: 0,
          },
        },
      }).success
    ).toBe(false)
  })

  it('rejects unbounded or falsely populated company pulse fields', () => {
    expect(
      CompanyPulseResponseSchema.shape.window.safeParse({
        basis: 'activity_events.occurred_at',
        days: 31,
        from: '2026-08-20T12:00:00.000Z',
        to: '2026-09-20T12:00:00.000Z',
      }).success
    ).toBe(false)
    expect(
      CompanyPulseResponseSchema.shape.backlog.shape.stale.safeParse({
        state: 'unavailable',
        count: 0,
        reason: 'CANONICAL_STALE_PREDICATE_UNAVAILABLE',
      }).success
    ).toBe(false)
  })

  it('parses full diagnostic quality and object graph responses', () => {
    const tenantId = '00000000-0000-4000-8000-000000000001'
    const objectId = '00000000-0000-4000-8000-000000000003'
    const timestamp = '2026-09-20T12:00:00.000Z'

    const diagnostics = ActivityEventsDiagnosticsResponseSchema.parse({
      events: [
        {
          id: '00000000-0000-4000-8000-000000000004',
          client_event_id: null,
          visit_id: null,
          timezone: 'Europe/Vienna',
          destination_href: '/tasks',
          event_type: 'task.opened',
          event_version: 1,
          occurred_at: timestamp,
          received_at: timestamp,
          workspace_id: tenantId,
          tenant_id: tenantId,
          user_id: '00000000-0000-4000-8000-000000000002',
          hat_id: null,
          actor_type: 'human_user',
          session_id: null,
          device_id: null,
          client: 'web',
          app_version: null,
          route: '/tasks',
          surface: 'tasks',
          entry_point: 'sidebar',
          referrer_surface: null,
          object_type: 'task',
          object_id: objectId,
          object_title: 'Prepare launch brief',
          parent_object_type: null,
          parent_object_id: null,
          action: 'opened',
          result: 'success',
          duration_ms: 1200,
          metadata: {},
          created_at: timestamp,
        },
      ],
      next_cursor: null,
      quality: {
        total: 1,
        missing_object_id: 0,
        missing_surface: 0,
        event_type_count: 1,
        destination_open_count: 1,
        destination_close_count: 0,
        missing_visit_id: 1,
        missing_destination_href: 0,
        missing_object_title: 0,
        orphan_close_count: 0,
        stale_open_visit_count: 0,
        duplicate_client_event_attempt_count: 0,
        invalid_event_count: 2,
        active_duration_ms: 600,
        idle_duration_ms: 300,
        visible_duration_ms: 1200,
      },
    })

    const graph = ObjectContextGraphResponseSchema.parse({
      ok: true,
      graph: {
        depth: 1,
        relationships: [
          {
            id: '00000000-0000-4000-8000-000000000005',
            tenant_id: tenantId,
            workspace_id: tenantId,
            user_id: null,
            hat_id: null,
            source_object_type: 'task',
            source_object_id: objectId,
            relationship_type: 'belongs_to',
            target_object_type: 'sprint',
            target_object_id: '00000000-0000-4000-8000-000000000006',
            confidence: '1.000',
            source: 'backend_lifecycle',
            confirmed_by_user: false,
            created_by_actor_type: 'system',
            created_by_user_id: null,
            metadata: {},
            created_at: timestamp,
            updated_at: timestamp,
            deleted_at: null,
          },
        ],
      },
    })

    expect(diagnostics.quality.invalid_event_count).toBe(2)
    expect(graph.graph.relationships[0]?.confidence).toBe(1)
  })
})
