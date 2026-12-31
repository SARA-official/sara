import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ActivityEventService } from './ActivityEventService'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'

describe('ActivityEventService filtered quality diagnostics', () => {
  const tenantId = id()
  const foreignWorkspaceId = id()
  const userId = id()
  const otherUserId = id()
  let db: ReturnType<typeof createTestDb>

  beforeEach(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, foreignWorkspaceId)
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, foreignWorkspaceId)
    await db.destroy()
  })

  it('includes no-event invalid attempts only when every persisted scope filter matches', async () => {
    const clientEventId = id()
    const objectId = id()
    const sessionId = id()
    const service = new ActivityEventService(db)
    const attemptedAfter = new Date(Date.now() - 1_000)
    const event = {
      ...service.normalizeApiPayload({
        tenantId,
        userId,
        payload: {
          client_event_id: clientEventId,
          visit_id: id(),
          timezone: 'Europe/Vienna',
          destination_href: `/tasks?task=${objectId}`,
          event_type: 'task.opened',
          occurred_at: '2026-09-20T09:00:00.000Z',
          action: 'opened',
          result: 'success',
          context: { surface: 'tasks' },
          object: { object_type: 'task', object_id: objectId, object_title: 'Task A' },
          session: { session_id: sessionId },
        },
      }),
      objectTitle: null,
    }
    await expect(service.emitActivityEvent(event)).rejects.toThrow(/object_title/)

    const duplicateClientEventId = id()
    const duplicateEvent = service.normalizeApiPayload({
      tenantId,
      userId,
      payload: {
        client_event_id: duplicateClientEventId,
        visit_id: id(),
        timezone: 'Europe/Vienna',
        destination_href: `/tasks?task=${objectId}`,
        event_type: 'task.opened',
        occurred_at: new Date().toISOString(),
        action: 'opened',
        result: 'success',
        context: { surface: 'tasks' },
        object: { object_type: 'task', object_id: objectId, object_title: 'Task A' },
        session: { session_id: sessionId },
      },
    })
    await service.emitActivityEvent(duplicateEvent)
    await service.emitActivityEvent(duplicateEvent)
    const attemptedBefore = new Date(Date.now() + 1_000)

    const persistedEvent = await db
      .selectFrom('activity_events')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('client_event_id', '=', clientEventId)
      .executeTakeFirst()
    expect(persistedEvent).toBeUndefined()

    const matching = await service.getQualitySummary({
      tenantId,
      workspaceId: tenantId,
      userId,
      eventType: 'task.opened',
      objectType: 'task',
      objectId,
      sessionId,
      surface: 'tasks',
      from: attemptedAfter,
      to: attemptedBefore,
    })
    expect(Number(matching?.invalid_event_count)).toBe(1)
    expect(Number(matching?.duplicate_client_event_attempt_count)).toBe(1)

    const unfiltered = await service.getQualitySummary({ tenantId })
    expect(Number(unfiltered?.invalid_event_count)).toBe(1)
    expect(Number(unfiltered?.duplicate_client_event_attempt_count)).toBe(1)

    const foreignQueries = [
      { ...matchingQuery(), tenantId: foreignWorkspaceId, workspaceId: foreignWorkspaceId },
      { ...matchingQuery(), workspaceId: foreignWorkspaceId },
      { ...matchingQuery(), userId: otherUserId },
      { ...matchingQuery(), eventType: 'task.closed' },
      { ...matchingQuery(), objectType: 'note' },
      { ...matchingQuery(), objectId: id() },
      { ...matchingQuery(), sessionId: id() },
      { ...matchingQuery(), surface: 'calendar' },
      { ...matchingQuery(), from: attemptedBefore },
    ]
    for (const query of foreignQueries) {
      const summary = await service.getQualitySummary(query)
      expect(Number(summary?.invalid_event_count)).toBe(0)
      expect(Number(summary?.duplicate_client_event_attempt_count)).toBe(0)
    }

    function matchingQuery() {
      return {
        tenantId,
        workspaceId: tenantId,
        userId,
        eventType: 'task.opened',
        objectType: 'task',
        objectId,
        sessionId,
        surface: 'tasks',
        from: attemptedAfter,
        to: attemptedBefore,
      }
    }
  })
})
