import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type RawBuilder,
} from 'kysely'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))

import {
  NOTIFICATION_DELIVERY_PAUSE_KEY,
  NOTIFICATION_QUIET_HOURS_KEY,
  NotificationService,
  type NotificationQuietHours,
} from './NotificationService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const NOW = new Date('2026-09-28T12:00:00.000Z')
const rawCompiler = new Kysely<Record<string, never>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

function notification() {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenant_id: TENANT_ID,
    user_id: USER_ID,
    user_profile_id: null,
    type: 'task.review_ready',
    severity: 'info' as const,
    title: 'Review ready',
    body: null,
    href: null,
    entity_type: null,
    entity_id: null,
    metadata: {},
    dedupe_key: 'task:review-ready',
    read_at: null,
    dismissed_at: null,
    resolved_at: null,
    toast_shown_at: null,
    created_at: NOW,
    updated_at: NOW,
  }
}

function fakeDatabase(settings: Record<string, unknown> = {}) {
  const state = {
    settings: new Map(Object.entries(settings)),
    notifications: [notification()],
    settingScopes: [] as Array<Array<[string, string, unknown]>>,
    writes: [] as Array<Record<string, unknown>>,
    conflicts: [] as Array<{ columns: string[]; update: Record<string, unknown> }>,
    notificationListExecutions: 0,
    cursorPredicates: [] as RawBuilder<unknown>[],
  }

  const db = {
    selectFrom(table: string) {
      const predicates: Array<[string, string, unknown]> = []
      const query: any = {
        select: () => query,
        selectAll: () => query,
        where: (...args: unknown[]) => {
          if (args.length === 1) state.cursorPredicates.push(args[0] as RawBuilder<unknown>)
          else predicates.push(args as [string, string, unknown])
          return query
        },
        orderBy: () => query,
        limit: () => query,
        executeTakeFirst: async () => {
          state.settingScopes.push(predicates)
          if (table !== 'user_settings') return undefined
          const key = predicates.find(([column]) => column === 'key')?.[2]
          if (typeof key !== 'string' || !state.settings.has(key)) return undefined
          return { value: state.settings.get(key) }
        },
        execute: async () => {
          if (table !== 'user_notification') return []
          state.notificationListExecutions += 1
          return state.notifications.filter((row) =>
            predicates.every(([column, operator, value]) => {
              if (!(column in row)) return true
              const current = (row as any)[column]
              if (operator === 'is' && value === null) return current === null
              if (operator === '=') return current === value
              return true
            })
          )
        },
      }
      return query
    },
    insertInto(table: string) {
      const query: any = {
        values: (values: Record<string, unknown>) => {
          state.writes.push(values)
          const key = values.key
          if (typeof key === 'string') state.settings.set(key, values.value)
          return query
        },
        onConflict: (callback: (builder: any) => unknown) => {
          callback({
            columns: (columns: string[]) => ({
              doUpdateSet: (update: Record<string, unknown>) => {
                state.conflicts.push({ columns, update })
              },
            }),
          })
          return query
        },
        execute: async () => undefined,
      }
      expect(table).toBe('user_settings')
      return query
    },
  }

  return { db, state }
}

const overnight: NotificationQuietHours = {
  timezone: 'UTC',
  start_local: '22:00',
  end_local: '06:00',
  days_of_week: [1], // Monday owns Monday night into Tuesday morning.
}

describe('NotificationService recurring quiet hours', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stores a versioned user-scoped policy and applies overnight start-day boundaries', async () => {
    const { db, state } = fakeDatabase()
    const service = new NotificationService(db as any)

    await service.setQuietHours(TENANT_ID, USER_ID, overnight)
    expect(state.writes[0]).toMatchObject({
      tenant_id: TENANT_ID,
      user_id: USER_ID,
      key: NOTIFICATION_QUIET_HOURS_KEY,
      value: { version: 1, quiet_hours: overnight },
      is_encrypted: false,
    })
    expect(state.conflicts[0]).toMatchObject({
      columns: ['tenant_id', 'user_id', 'key'],
      update: { value: { version: 1, quiet_hours: overnight }, updated_at: NOW },
    })

    vi.setSystemTime(new Date('2026-09-28T22:00:00.000Z'))
    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toMatchObject({ active: true })
    vi.setSystemTime(new Date('2026-09-29T05:59:59.999Z'))
    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toMatchObject({ active: true })
    vi.setSystemTime(new Date('2026-09-29T06:00:00.000Z'))
    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toMatchObject({
      active: false,
    })
  })

  it('evaluates repeated and skipped local times from the instant in the selected IANA zone', async () => {
    const { db } = fakeDatabase()
    const service = new NotificationService(db as any)
    const newYorkSunday: NotificationQuietHours = {
      timezone: 'America/New_York',
      start_local: '01:00',
      end_local: '03:30',
      days_of_week: [0],
    }
    await service.setQuietHours(TENANT_ID, USER_ID, newYorkSunday)

    // Both 01:30 occurrences at the fall-back transition are in the same wall-clock window.
    vi.setSystemTime(new Date('2026-11-01T05:30:00.000Z'))
    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toMatchObject({ active: true })
    vi.setSystemTime(new Date('2026-11-01T06:30:00.000Z'))
    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toMatchObject({ active: true })
    vi.setSystemTime(new Date('2026-11-01T08:30:00.000Z'))
    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toMatchObject({
      active: false,
    })

    // The spring-forward gap has no instants; the next real local time is evaluated normally.
    vi.setSystemTime(new Date('2026-03-08T06:30:00.000Z'))
    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toMatchObject({ active: true })
    vi.setSystemTime(new Date('2026-03-08T07:00:00.000Z'))
    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toMatchObject({ active: true })
    vi.setSystemTime(new Date('2026-03-08T07:30:00.000Z'))
    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toMatchObject({
      active: false,
    })
  })

  it('suppresses only toast_pending and releases the same unacknowledged item when quiet hours end', async () => {
    const { db, state } = fakeDatabase()
    const service = new NotificationService(db as any)
    vi.setSystemTime(new Date('2026-09-28T23:00:00.000Z'))
    await service.setQuietHours(TENANT_ID, USER_ID, overnight)

    const suppressed = await service.listForUser({
      tenantId: TENANT_ID,
      userId: USER_ID,
      state: 'toast_pending',
    })
    expect(suppressed).toEqual({ notifications: [], next_cursor: null })
    expect(state.notificationListExecutions).toBe(0)
    expect(state.notifications[0]).toMatchObject({
      read_at: null,
      dismissed_at: null,
      resolved_at: null,
      toast_shown_at: null,
    })

    // Other notification surfaces and the stored pause setting remain unaffected.
    expect(
      (await service.listForUser({ tenantId: TENANT_ID, userId: USER_ID, state: 'active' }))
        .notifications
    ).toHaveLength(1)
    expect(state.settings.has(NOTIFICATION_DELIVERY_PAUSE_KEY)).toBe(false)

    vi.setSystemTime(new Date('2026-09-29T06:00:00.000Z'))
    const resumed = await service.listForUser({
      tenantId: TENANT_ID,
      userId: USER_ID,
      state: 'toast_pending',
    })
    expect(resumed.notifications).toHaveLength(1)
    expect(resumed.notifications[0]?.id).toBe(state.notifications[0]?.id)
    expect(resumed.notifications[0]?.toast_shown_at).toBeNull()
    expect(
      (
        await service.listForUser({
          tenantId: TENANT_ID,
          userId: USER_ID,
          state: 'toast_pending',
        })
      ).notifications
    ).toHaveLength(1)
  })

  it('pages resumed pending toasts forward while other notification lists page backward', async () => {
    const { db, state } = fakeDatabase()
    const service = new NotificationService(db as any)
    const cursor = `${NOW.toISOString()}|${notification().id}`

    await service.listForUser({ tenantId: TENANT_ID, userId: USER_ID, state: 'toast_pending', cursor })
    await service.listForUser({ tenantId: TENANT_ID, userId: USER_ID, state: 'all', cursor })

    const [pending, all] = state.cursorPredicates.map((predicate) => predicate.compile(rawCompiler))
    expect(pending?.sql).toContain('(created_at, id) > (')
    expect(all?.sql).toContain('(created_at, id) < (')
    expect(pending?.parameters).toEqual([NOW.toISOString(), notification().id])
    expect(all?.parameters).toEqual(pending?.parameters)
  })

  it('fails closed for malformed stored policy but allows explicit reset to release pending toasts', async () => {
    const { db } = fakeDatabase({
      [NOTIFICATION_DELIVERY_PAUSE_KEY]: { pause_until: '2026-09-29T12:00:00.000Z' },
      [NOTIFICATION_QUIET_HOURS_KEY]: { version: 99, quiet_hours: overnight },
    })
    const service = new NotificationService(db as any)

    await expect(service.getQuietHours(TENANT_ID, USER_ID)).resolves.toEqual({
      quiet_hours: null,
      active: true,
      invalid: true,
    })
    expect(
      await service.listForUser({ tenantId: TENANT_ID, userId: USER_ID, state: 'toast_pending' })
    ).toEqual({ notifications: [], next_cursor: null })

    await expect(service.setQuietHours(TENANT_ID, USER_ID, null)).resolves.toEqual({
      quiet_hours: null,
      active: false,
      invalid: false,
    })
    expect(
      await service.listForUser({ tenantId: TENANT_ID, userId: USER_ID, state: 'toast_pending' })
    ).toEqual({ notifications: [], next_cursor: null })

    // Clearing only recurring quiet hours must not clear the independent explicit pause.
    await service.setDeliveryPause(TENANT_ID, USER_ID, null)
    expect(
      (
        await service.listForUser({
          tenantId: TENANT_ID,
          userId: USER_ID,
          state: 'toast_pending',
        })
      ).notifications
    ).toHaveLength(1)
  })

  it('rejects invalid IANA zones, equal times, and malformed day selections', async () => {
    const { db } = fakeDatabase()
    const service = new NotificationService(db as any)

    await expect(
      service.setQuietHours(TENANT_ID, USER_ID, { ...overnight, timezone: 'Mars/Olympus' })
    ).rejects.toThrow(/valid IANA time zone/)
    await expect(
      service.setQuietHours(TENANT_ID, USER_ID, { ...overnight, end_local: '22:00' })
    ).rejects.toThrow(/must differ/)
    await expect(
      service.setQuietHours(TENANT_ID, USER_ID, { ...overnight, days_of_week: [1, 1] })
    ).rejects.toThrow(/unique day numbers/)
  })
})
