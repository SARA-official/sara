import Fastify, { type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'

const authScope = vi.hoisted(() => ({ tenantId: '', userId: '' }))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest) => {
    request.tenantId = authScope.tenantId
    request.tenantRole = 'user'
    request.isPlatformAdmin = false
    request.user = {
      id: authScope.userId,
      email: 'activity-acceptance@example.test',
      tenant_id: authScope.tenantId,
      tenant_role: 'user',
      role: 'user',
      is_platform_admin: false,
    }
  },
  requirePlatformAdmin: vi.fn(),
  setProtectedResponseNoStore: vi.fn(),
}))

import { activityEventRoutes } from '../routes/activity-events'
import { activityIntelligenceRoutes } from '../routes/activity-intelligence'
import { ActivityEventService, activityEventService } from '../services/ActivityEventService'
import {
  ActivityIntelligenceService,
  activityIntelligenceService,
} from '../services/ActivityIntelligenceService'
import { cleanupTenant, createTestDb, ensureTenant, id } from './heartbeat/test-fixtures'

describe('ACT-12 Core activity acceptance', () => {
  let db: Kysely<Database>
  let app: ReturnType<typeof Fastify>
  let tenantId: string
  let foreignTenantId: string
  let userId: string
  let taskId: string
  let foreignTaskId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    foreignTenantId = id()
    userId = id()
    taskId = id()
    foreignTaskId = id()
    authScope.tenantId = tenantId
    authScope.userId = userId
    await ensureTenant(db, tenantId)
    await ensureTenant(db, foreignTenantId)

    const hatId = id()
    const foreignHatId = id()
    await db
      .insertInto('hats')
      .values([
        { id: hatId, tenant_id: tenantId, name: 'Acceptance' },
        { id: foreignHatId, tenant_id: foreignTenantId, name: 'Foreign acceptance' },
      ] as any)
      .execute()
    await db
      .insertInto('task')
      .values([
        { id: taskId, tenant_id: tenantId, hat_id: hatId, title: 'Review launch', status: 'todo' },
        {
          id: foreignTaskId,
          tenant_id: foreignTenantId,
          hat_id: foreignHatId,
          title: 'Private task',
          status: 'todo',
        },
      ] as any)
      .execute()

    const events = new ActivityEventService(db)
    const intelligence = new ActivityIntelligenceService(db)
    vi.spyOn(activityEventService, 'emitActivityEvent').mockImplementation((event) =>
      events.emitActivityEvent(event)
    )
    vi.spyOn(activityIntelligenceService, 'getRecents').mockImplementation((scope) =>
      intelligence.getRecents(scope)
    )
    app = Fastify()
    await app.register(activityEventRoutes)
    await app.register(activityIntelligenceRoutes)
  })

  afterEach(async () => {
    await app?.close()
    vi.restoreAllMocks()
    if (db) {
      for (const scopedTenant of [tenantId, foreignTenantId]) {
        await db
          .deleteFrom('user_object_engagement')
          .where('tenant_id', '=', scopedTenant)
          .execute()
        await db
          .deleteFrom('activity_event_ingest_key')
          .where('tenant_id', '=', scopedTenant)
          .execute()
        await db.deleteFrom('task').where('tenant_id', '=', scopedTenant).execute()
        await db.deleteFrom('hats').where('tenant_id', '=', scopedTenant).execute()
        await cleanupTenant(db, scopedTenant)
      }
      await db.destroy()
    }
  })

  it('persists structured list and object activity, then returns only live authorized task links', async () => {
    const occurredAt = new Date(Date.now() - 10_000).toISOString()
    const post = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/api/activity-events',
        headers: { 'x-tenant-id': foreignTenantId },
        payload,
      })
    const listEvent = await post({
      client_event_id: id(),
      event_type: 'surface.opened',
      occurred_at: occurredAt,
      action: 'opened',
      result: 'success',
      context: { route: '/tasks?view=list&secret=discard-me', surface: 'tasks' },
    })
    expect(listEvent.statusCode).toBe(201)

    for (const [objectId, title] of [
      [taskId, 'Review launch'],
      [foreignTaskId, 'Private task'],
    ]) {
      const opened = await post({
        client_event_id: id(),
        visit_id: id(),
        timezone: 'Europe/Vienna',
        destination_href: `/tasks?task=${objectId}`,
        event_type: 'task.opened',
        occurred_at: occurredAt,
        action: 'opened',
        result: 'success',
        context: { route: `/tasks?task=${objectId}`, surface: 'tasks' },
        object: { object_type: 'task', object_id: objectId, object_title: title },
      })
      expect(opened.statusCode).toBe(201)
    }

    const ledger = await db
      .selectFrom('activity_events')
      .select(['tenant_id', 'user_id', 'event_type', 'object_type', 'object_id', 'route'])
      .where('tenant_id', '=', tenantId)
      .orderBy('event_type')
      .execute()
    expect(ledger).toHaveLength(3)
    expect(ledger.every((row) => row.tenant_id === tenantId && row.user_id === userId)).toBe(true)
    expect(ledger.find((row) => row.event_type === 'surface.opened')).toMatchObject({
      object_type: null,
      object_id: null,
      route: '/tasks?view=list',
    })
    expect(
      ledger.filter((row) => row.event_type === 'task.opened').map((row) => row.object_id)
    ).toEqual(expect.arrayContaining([taskId, foreignTaskId]))

    const recents = await app.inject({ method: 'GET', url: '/api/activity-intelligence/recents' })
    expect(recents.statusCode).toBe(200)
    expect(recents.json()).toEqual({
      items: [
        {
          object_type: 'task',
          object_id: taskId,
          title: 'Review launch',
          href: `/tasks?task=${taskId}`,
          last_opened_at: occurredAt,
        },
      ],
    })

    await db.updateTable('task').set({ deleted_at: new Date() }).where('id', '=', taskId).execute()
    const afterDeletion = await app.inject({
      method: 'GET',
      url: '/api/activity-intelligence/recents',
    })
    expect(afterDeletion.statusCode).toBe(200)
    expect(afterDeletion.json()).toEqual({ items: [] })
  })
})
