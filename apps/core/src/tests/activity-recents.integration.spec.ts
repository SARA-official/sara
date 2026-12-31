import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { ActivityIntelligenceService } from '../services/ActivityIntelligenceService'
import { cleanupTenant, createTestDb, ensureTenant, id } from './heartbeat/test-fixtures'

describe('Activity Intelligence recents', () => {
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
    await db.deleteFrom('contact').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    await db.destroy()
  })

  it('isolates by user and resolves only current accessible destinations', async () => {
    const contactId = id()
    const missingContactId = id()
    const otherUserId = id()
    const now = new Date('2026-09-16T12:00:00.000Z')

    await db
      .insertInto('contact')
      .values({
        id: contactId,
        tenant_id: tenantId,
        first_name: 'Ada',
        last_name: 'Lovelace',
        formality: 'unknown',
        created_at: now,
        updated_at: now,
      } as any)
      .execute()

    await db
      .insertInto('user_object_engagement')
      .values([
        {
          tenant_id: tenantId,
          workspace_id: tenantId,
          user_id: userId,
          object_type: 'contact',
          object_id: missingContactId,
          last_opened_at: new Date(now.getTime() + 2_000),
        },
        {
          tenant_id: tenantId,
          workspace_id: tenantId,
          user_id: userId,
          object_type: 'contact',
          object_id: contactId,
          last_opened_at: new Date(now.getTime() + 1_000),
        },
        {
          tenant_id: tenantId,
          workspace_id: tenantId,
          user_id: otherUserId,
          object_type: 'contact',
          object_id: contactId,
          last_opened_at: new Date(now.getTime() + 3_000),
        },
      ] as any)
      .execute()

    const items = await new ActivityIntelligenceService(db).getRecents({
      tenantId,
      workspaceId: tenantId,
      userId,
      limit: 20,
    })

    expect(items).toEqual([
      {
        object_type: 'contact',
        object_id: contactId,
        title: 'Ada Lovelace',
        href: `/contacts/${contactId}`,
        last_opened_at: new Date(now.getTime() + 1_000).toISOString(),
      },
    ])
  })
})

describe('Activity Intelligence recorded-close duration aggregates', () => {
  let db: Kysely<Database>
  let tenantId: string
  let otherTenantId: string
  let userId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    otherTenantId = id()
    userId = id()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, otherTenantId)
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, otherTenantId)
    await db.destroy()
  })

  it('keeps unpaired active time out of daily, object, and quality totals', async () => {
    const objectId = id()
    const at = new Date('2026-09-19T22:30:00.000Z')
    const closeEvent = (eventType: 'surface.closed' | 'task.closed', metadata: object) => ({
      id: id(),
      tenant_id: tenantId,
      workspace_id: tenantId,
      user_id: userId,
      object_type: eventType === 'task.closed' ? 'task' : null,
      object_id: eventType === 'task.closed' ? objectId : null,
      object_title: eventType === 'task.closed' ? 'Task' : null,
      event_type: eventType,
      event_version: 1,
      occurred_at: at,
      received_at: at,
      created_at: at,
      timezone: 'Europe/Vienna',
      actor_type: 'human_user',
      client: 'web',
      surface: 'tasks',
      action: 'closed',
      result: 'success',
      duration_ms: 10,
      metadata,
    })
    await db
      .insertInto('activity_events')
      .values([
        closeEvent('surface.closed', { active_duration_ms: 0, idle_duration_ms: 0 }),
        closeEvent('surface.closed', { active_duration_ms: 8 }),
        closeEvent('task.closed', { active_duration_ms: 0, idle_duration_ms: 0 }),
        closeEvent('task.closed', { active_duration_ms: 8 }),
        {
          ...closeEvent('surface.closed', { active_duration_ms: 90, idle_duration_ms: 10 }),
          user_id: id(),
        },
        {
          ...closeEvent('task.closed', { active_duration_ms: 90, idle_duration_ms: 10 }),
          tenant_id: otherTenantId,
          workspace_id: otherTenantId,
        },
      ] as any)
      .execute()

    const service = new ActivityIntelligenceService(db, {
      clock: () => new Date('2026-09-20T12:00:00.000Z'),
      destinationResolver: { resolve: vi.fn().mockResolvedValue({ href: `/tasks/${objectId}` }) },
      activityEventService: { getQualitySummary: vi.fn().mockResolvedValue({ total: 4 }) },
      taskSupportService: {
        getSupportOverview: vi.fn().mockResolvedValue({
          summary: {
            tasks_needing_support: 0,
            elevated_support_count: 0,
            most_common_friction_reason: null,
          },
          items: [],
        }),
      },
    })

    await service.recalculateDailyMetrics({
      tenantId,
      workspaceId: tenantId,
      userId,
      from: new Date('2026-09-19T22:00:00.000Z'),
      to: new Date('2026-09-19T23:00:00.000Z'),
      timezone: 'Europe/Vienna',
      metricDate: '2026-09-20',
    })
    const daily = (
      await service.getDailyMetrics(
        tenantId,
        userId,
        new Date('2026-09-20T00:00:00.000Z'),
        new Date('2026-09-20T23:59:59.000Z'),
        tenantId
      )
    )[0]!
    expect(
      new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna' }).format(
        new Date(daily.metric_date)
      )
    ).toBe('2026-09-20')
    expect(daily.timezone).toBe('Europe/Vienna')
    expect(daily.total_active_ms).toBe(0)
    expect(daily.total_idle_ms).toBe(0)
    expect(daily.metadata.duration_coverage).toEqual({
      state: 'partial',
      basis: 'recorded_surface_closes',
      recorded_close_count: 2,
      instrumented_close_count: 1,
      active_duration_ms: 0,
      idle_duration_ms: 0,
    })

    await service.recalculateObjectProfile({
      tenantId,
      workspaceId: tenantId,
      objectType: 'task',
      objectId,
    })
    const profile = await service.getObjectBehavior(tenantId, 'task', objectId, userId, tenantId)
    expect(profile?.total_active_duration_ms).toBe(0)
    expect(profile?.total_idle_duration_ms).toBe(0)
    expect(profile?.metadata.duration_coverage).toMatchObject({
      state: 'partial',
      recorded_close_count: 2,
      instrumented_close_count: 1,
      active_duration_ms: 0,
      idle_duration_ms: 0,
    })

    const pulse = await service.getCompanyPulse({
      tenantId,
      workspaceId: tenantId,
      userId,
      windowDays: 1,
      linkLimit: 1,
    })
    expect(pulse.quality?.duration_coverage).toEqual({
      state: 'partial',
      basis: 'recorded_destination_closes',
      recorded_close_count: 2,
      instrumented_close_count: 1,
      active_duration_ms: 0,
      idle_duration_ms: 0,
    })
  })
})
