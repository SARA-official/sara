import Fastify, { type FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_A = '10000000-0000-4000-8000-000000000001'
const TENANT_B = '10000000-0000-4000-8000-000000000002'
const USER_ID = '10000000-0000-4000-8000-000000000003'
const EVENT_ID = '10000000-0000-4000-8000-000000000004'

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest) => {
    const role = request.headers['x-test-role'] === 'admin' ? 'admin' : 'user'
    request.tenantId = TENANT_A
    request.tenantRole = role
    request.isPlatformAdmin = false
    request.user = {
      id: USER_ID,
      email: 'activity-reader@example.test',
      tenant_id: TENANT_A,
      tenant_role: role,
      role,
      is_platform_admin: false,
    }
  },
  requirePlatformAdmin: vi.fn(),
  setProtectedResponseNoStore: vi.fn(),
}))

import { activityEventRoutes } from './activity-events'
import {
  ActivityEventCursorError,
  activityEventService,
  ActivityEventValidationError,
} from '../services/ActivityEventService'

describe('activity event debug route', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  async function buildApp() {
    const app = Fastify()
    await app.register(activityEventRoutes)
    return app
  }

  it('denies an ordinary authenticated member before reading tenant-wide diagnostics', async () => {
    const list = vi.spyOn(activityEventService, 'listEventsPage')
    const quality = vi.spyOn(activityEventService, 'getQualitySummary')
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/activity-events/debug',
      headers: { 'x-test-role': 'user' },
    })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({
      code: 'WORKSPACE_CAPABILITY_REQUIRED',
      capability: 'workspace.runtime_diagnostics.read',
    })
    expect(list).not.toHaveBeenCalled()
    expect(quality).not.toHaveBeenCalled()
    await app.close()
  })

  it('uses authenticated tenant scope, forwards one filter set, and returns receipt time', async () => {
    const receivedAt = new Date('2026-09-20T10:00:01.000Z')
    const list = vi.spyOn(activityEventService, 'listEventsPage').mockResolvedValue({
      events: [
        {
          id: EVENT_ID,
          client_event_id: null,
          visit_id: null,
          timezone: null,
          destination_href: null,
          event_type: 'task.opened',
          event_version: 1,
          occurred_at: new Date('2026-09-20T10:00:00.000Z'),
          received_at: receivedAt,
          workspace_id: TENANT_A,
          tenant_id: TENANT_A,
          user_id: USER_ID,
          hat_id: null,
          actor_type: 'human_user',
          session_id: null,
          device_id: null,
          client: 'web',
          app_version: null,
          route: '/tasks',
          surface: 'tasks',
          entry_point: null,
          referrer_surface: null,
          object_type: 'task',
          object_id: null,
          object_title: null,
          parent_object_type: null,
          parent_object_id: null,
          action: 'opened',
          result: 'success',
          duration_ms: null,
          metadata: {},
          created_at: receivedAt,
        },
      ],
      nextCursor: 'opaque-next-page',
    })
    const quality = vi
      .spyOn(activityEventService, 'getQualitySummary')
      .mockResolvedValue({ total: '1', event_type_count: '1' })
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: `/api/activity-events/debug?tenant_id=${TENANT_B}&event_type=task.opened&surface=tasks&limit=25`,
      headers: { 'x-test-role': 'admin' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      events: [{ id: EVENT_ID, received_at: receivedAt.toISOString() }],
      next_cursor: 'opaque-next-page',
      quality: { total: 1, event_type_count: 1 },
    })
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_A,
        workspaceId: TENANT_A,
        eventType: 'task.opened',
        surface: 'tasks',
        limit: 25,
      })
    )
    expect(quality).toHaveBeenCalledWith(list.mock.calls[0]?.[0])
    await app.close()
  })

  it('returns a bounded client error for an invalid opaque cursor', async () => {
    vi.spyOn(activityEventService, 'listEventsPage').mockRejectedValue(
      new ActivityEventCursorError()
    )
    const quality = vi.spyOn(activityEventService, 'getQualitySummary')
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: '/api/activity-events/debug?cursor=not-a-cursor',
      headers: { 'x-test-role': 'admin' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error_code: 'INVALID_CURSOR' })
    expect(quality).not.toHaveBeenCalled()
    await app.close()
  })

  it('records invalid payload dimensions under authenticated tenant and user scope', async () => {
    vi.spyOn(activityEventService, 'normalizeApiPayload').mockImplementation(() => {
      throw new ActivityEventValidationError('invalid event')
    })
    const record = vi
      .spyOn(activityEventService, 'recordInvalidEventAttempt')
      .mockResolvedValue(undefined)
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/activity-events',
      payload: {
        tenant_id: TENANT_B,
        client_event_id: EVENT_ID,
        event_type: 'task.opened',
        occurred_at: '2026-09-20T10:00:00.000Z',
        action: 'opened',
        context: { surface: 'tasks' },
        object: { object_type: 'task', object_id: EVENT_ID },
        session: { session_id: USER_ID },
      },
    })

    expect(response.statusCode).toBe(400)
    expect(record).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      workspaceId: TENANT_A,
      userId: USER_ID,
      clientEventId: EVENT_ID,
      eventType: 'task.opened',
      objectType: 'task',
      objectId: EVENT_ID,
      sessionId: USER_ID,
      surface: 'tasks',
    })
    await app.close()
  })
})
