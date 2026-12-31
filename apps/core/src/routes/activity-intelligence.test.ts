import Fastify, { type FastifyRequest } from 'fastify'
import { CompanyPulseResponseSchema, type CompanyPulseResponse } from '@sara/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  activity: {
    getRecents: vi.fn(),
    getCompanyPulse: vi.fn(),
    getObjectBehavior: vi.fn(),
    getDailyMetrics: vi.fn(),
  },
  relationships: { getObjectContextGraph: vi.fn() },
  sprint: { createSprint: vi.fn() },
  support: {
    getSupportOverview: vi.fn(),
    getFrictionStateForTask: vi.fn(),
    updateTaskFrictionReason: vi.fn(),
    updateTaskSupportLevel: vi.fn(),
  },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest) => {
    const role = request.headers['x-test-role'] === 'user' ? 'user' : 'admin'
    request.tenantId = '00000000-0000-4000-8000-000000000001'
    request.tenantRole = role
    request.isPlatformAdmin = false
    request.user = {
      id: '00000000-0000-4000-8000-000000000002',
      email: 'activity-intelligence@example.test',
      tenant_id: '00000000-0000-4000-8000-000000000001',
      tenant_role: role,
      role,
      is_platform_admin: false,
    }
  },
  requirePlatformAdmin: vi.fn(),
  setProtectedResponseNoStore: vi.fn(),
}))
vi.mock('../services/ActivityIntelligenceService', () => ({
  activityIntelligenceService: mocks.activity,
}))
vi.mock('../services/ObjectRelationshipService', () => ({
  objectRelationshipService: mocks.relationships,
}))
vi.mock('../services/SprintService', () => ({ sprintService: mocks.sprint }))
vi.mock('../services/TaskSupportService', () => ({ taskSupportService: mocks.support }))

import { activityIntelligenceRoutes } from './activity-intelligence'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '00000000-0000-4000-8000-000000000002'
const objectId = '00000000-0000-4000-8000-000000000003'
const otherUserId = '00000000-0000-4000-8000-000000000004'
const otherUserObjectId = '00000000-0000-4000-8000-000000000005'
const asOf = '2026-09-20T12:00:00.000Z'

function companyPulse(): CompanyPulseResponse {
  return CompanyPulseResponseSchema.parse({
    schema: 'sara.activity-intelligence.company-pulse.v1',
    scope: { kind: 'workspace', tenant_id: tenantId, workspace_id: tenantId, user_id: userId },
    as_of: asOf,
    window: {
      basis: 'activity_events.occurred_at',
      days: 7,
      from: '2026-09-13T12:00:00.000Z',
      to: asOf,
    },
    freshness: {
      state: 'unavailable',
      measured_at: asOf,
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
        authorized_links: 'partial',
        daily_projection: 'unavailable',
      },
      limitations: ['No daily activity projection has been calculated yet.'],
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
      measured_at: asOf,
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
      measured_at: asOf,
      tasks_needing_support: 0,
      elevated_support_count: 0,
      most_common_friction_reason: null,
    },
    links: [],
  })
}

describe('activity intelligence read routes', () => {
  let app: ReturnType<typeof Fastify>

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.activity.getRecents.mockResolvedValue([])
    mocks.activity.getObjectBehavior.mockResolvedValue(null)
    mocks.activity.getDailyMetrics.mockResolvedValue([])
    mocks.activity.getCompanyPulse.mockResolvedValue(companyPulse())
    mocks.relationships.getObjectContextGraph.mockResolvedValue({ depth: 1, relationships: [] })
    mocks.support.getSupportOverview.mockResolvedValue({ summary: {}, items: [] })
    mocks.support.updateTaskFrictionReason.mockResolvedValue({ changed: true, task: {} })
    mocks.support.updateTaskSupportLevel.mockResolvedValue({ changed: true, task: {} })
    app = Fastify()
    await activityIntelligenceRoutes(app)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
  })

  it('rejects GET-triggered recalculation without invoking a write path', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/activity-intelligence/daily-metrics?from=2026-09-01T00%3A00%3A00.000Z&to=2026-09-20T00%3A00%3A00.000Z&recalculate=true',
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ ok: false, error_code: 'INVALID_QUERY' })
    expect(mocks.activity.getDailyMetrics).not.toHaveBeenCalled()
    expect(Object.keys(mocks.activity)).not.toContain('recalculateDailyMetrics')
  })

  it('reports missing projections as unavailable rather than as zero or recalculating them', async () => {
    const daily = await app.inject({
      method: 'GET',
      url: '/api/activity-intelligence/daily-metrics?from=2026-09-01T00%3A00%3A00.000Z&to=2026-09-20T00%3A00%3A00.000Z',
    })
    expect(daily.statusCode).toBe(200)
    expect(daily.json()).toEqual({
      ok: true,
      state: 'unavailable',
      reason: 'PROJECTION_UNAVAILABLE_OR_PROCESSING',
      historical_backlog: {
        state: 'unavailable',
        reason: 'HISTORICAL_BACKLOG_NOT_MATERIALIZED',
      },
      metrics: [],
    })

    const behavior = await app.inject({
      method: 'GET',
      url: `/api/activity-intelligence/object-behavior?object_type=task&object_id=${objectId}`,
    })
    expect(behavior.statusCode).toBe(200)
    expect(behavior.json()).toEqual({
      ok: true,
      state: 'unavailable',
      reason: 'PROJECTION_UNAVAILABLE_OR_PROCESSING',
      profile: null,
    })
    expect(mocks.activity.getObjectBehavior).toHaveBeenCalledWith(
      tenantId,
      'task',
      objectId,
      userId,
      tenantId
    )
    expect(Object.keys(mocks.activity)).not.toContain('recalculateObjectProfile')
  })

  it('does not allow an ordinary user to select another user daily metrics scope', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/activity-intelligence/daily-metrics?user_id=${otherUserId}&from=2026-09-01T00%3A00%3A00.000Z&to=2026-09-20T00%3A00%3A00.000Z`,
    })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ ok: false, error_code: 'FORBIDDEN' })
    expect(mocks.activity.getDailyMetrics).not.toHaveBeenCalled()
  })

  it('binds object-graph reads to the authenticated user even for a known other-user UUID at depth two', async () => {
    const response = await app.inject({
      method: 'GET',
      url: `/api/activity-intelligence/object-graph?object_type=task&object_id=${otherUserObjectId}&depth=2`,
    })

    expect(response.statusCode).toBe(200)
    expect(mocks.relationships.getObjectContextGraph).toHaveBeenCalledWith(
      tenantId,
      userId,
      'task',
      otherUserObjectId,
      2,
      tenantId
    )
  })

  it('derives user_explicit for friction writes instead of accepting reserved source spoofing', async () => {
    for (const source of ['manual_admin', 'sara_inferred', 'system_rule']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/activity-intelligence/tasks/${objectId}/friction`,
        payload: { reason: 'too_big', source },
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.support.updateTaskFrictionReason).toHaveBeenLastCalledWith({
        tenantId,
        userId,
        taskId: objectId,
        reason: 'too_big',
        details: null,
        source: 'user_explicit',
      })
    }
  })

  it('derives user_explicit for support-level writes instead of accepting reserved source spoofing', async () => {
    for (const source of ['manual_admin', 'sara_inferred', 'system_rule']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/activity-intelligence/tasks/${objectId}/support-level`,
        payload: { support_level: 4, source },
      })

      expect(response.statusCode).toBe(200)
      expect(mocks.support.updateTaskSupportLevel).toHaveBeenLastCalledWith({
        tenantId,
        userId,
        taskId: objectId,
        supportLevel: 4,
        source: 'user_explicit',
        reason: null,
      })
    }
  })

  it('retains numeric daily backlog fields with explicit unavailable history metadata', async () => {
    mocks.activity.getDailyMetrics.mockResolvedValue([
      {
        metric_date: '2026-09-19',
        open_task_count: 6,
        overdue_task_count: 1,
        blocked_task_count: 0,
        stale_task_count: 2,
      },
    ])

    const response = await app.inject({
      method: 'GET',
      url: '/api/activity-intelligence/daily-metrics?from=2026-09-19T00%3A00%3A00.000Z&to=2026-09-19T23%3A59%3A59.999Z',
    })

    expect(response.statusCode).toBe(200)
    expect(mocks.activity.getDailyMetrics).toHaveBeenCalledWith(
      tenantId,
      userId,
      new Date('2026-09-19T00:00:00.000Z'),
      new Date('2026-09-19T23:59:59.999Z'),
      tenantId
    )
    expect(response.json()).toMatchObject({
      historical_backlog: {
        state: 'unavailable',
        reason: 'HISTORICAL_BACKLOG_NOT_MATERIALIZED',
      },
      metrics: [
        {
          open_task_count: 6,
          overdue_task_count: 1,
          blocked_task_count: 0,
          stale_task_count: 2,
        },
      ],
    })
  })

  it('derives company-pulse authority only from authenticated context and parses the response', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/activity-intelligence/company-pulse?window_days=7&link_limit=3',
    })

    expect(response.statusCode).toBe(200)
    expect(mocks.activity.getCompanyPulse).toHaveBeenCalledWith({
      tenantId,
      workspaceId: tenantId,
      userId,
      windowDays: 7,
      linkLimit: 3,
    })
    expect(CompanyPulseResponseSchema.safeParse(response.json()).success).toBe(true)

    const injectedScope = await app.inject({
      method: 'GET',
      url: `/api/activity-intelligence/company-pulse?tenant_id=${tenantId}&workspace_id=${tenantId}`,
    })
    expect(injectedScope.statusCode).toBe(400)
    expect(mocks.activity.getCompanyPulse).toHaveBeenCalledTimes(1)
  })

  it('requires the workspace diagnostics capability before reading Company Pulse', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/activity-intelligence/company-pulse',
      headers: { 'x-test-role': 'user' },
    })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({
      code: 'WORKSPACE_CAPABILITY_REQUIRED',
      capability: 'workspace.runtime_diagnostics.read',
    })
    expect(mocks.activity.getCompanyPulse).not.toHaveBeenCalled()
  })
})
