import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { ActivityEventService } from '../services/ActivityEventService'
import { cleanupTenant, createTestDb, ensureTenant, id } from './heartbeat/test-fixtures'

describe('ActivityEventService ingestion', () => {
  let db: Kysely<Database>
  let tenantId: string
  let userId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    userId = id()
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    await db.deleteFrom('user_object_engagement').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('activity_event_ingest_key').where('tenant_id', '=', tenantId).execute()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('treats a repeated client_event_id as one durable ledger event', async () => {
    const clientEventId = id()
    const service = new ActivityEventService(db)
    const event = service.normalizeApiPayload({
      tenantId,
      userId,
      payload: {
        client_event_id: clientEventId,
        event_type: 'surface.opened',
        occurred_at: '2026-09-16T08:00:00.000Z',
        actor_type: 'sara_ai',
        action: 'opened',
        result: 'success',
        context: { route: '/tasks?q=private&view=list', surface: 'tasks' },
      },
    })

    const firstId = await service.emitActivityEvent(event)
    const replayId = await service.emitActivityEvent(event)

    expect(replayId).toBe(firstId)
    const rows = await db
      .selectFrom('activity_events')
      .select(['id', 'actor_type', 'route'])
      .where('tenant_id', '=', tenantId)
      .where('client_event_id', '=', clientEventId)
      .execute()
    expect(rows).toEqual([{ id: firstId, actor_type: 'human_user', route: '/tasks?view=list' }])

    const ingestKeys = await db
      .selectFrom('activity_event_ingest_key')
      .select(['event_id'])
      .where('tenant_id', '=', tenantId)
      .where('client_event_id', '=', clientEventId)
      .execute()
    expect(ingestKeys).toEqual([{ event_id: firstId }])
  })

  it('commits a valid batch as one transaction', async () => {
    const service = new ActivityEventService(db)
    const normalized = [0, 1].map((offset) =>
      service.normalizeApiPayload({
        tenantId,
        userId,
        payload: {
          client_event_id: id(),
          event_type: 'surface.opened',
          occurred_at: new Date(Date.parse('2026-09-16T08:00:00.000Z') + offset).toISOString(),
          action: 'opened',
          context: { surface: 'tasks' },
        },
      })
    )

    const ids = await service.emitActivityEventBatch(normalized)
    const count = await db
      .selectFrom('activity_events')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', ids)
      .executeTakeFirstOrThrow()
    expect(ids).toHaveLength(2)
    expect(Number(count.count)).toBe(2)
  })
})
