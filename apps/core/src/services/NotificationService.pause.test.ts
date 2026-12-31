import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))

import { NotificationService, NOTIFICATION_DELIVERY_PAUSE_KEY } from './NotificationService'

const NOW = new Date('2026-09-28T12:00:00.000Z')
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '33333333-3333-4333-8333-333333333333'

function notification(id: string) {
  return {
    id,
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
    dedupe_key: `task:${id}`,
    read_at: null,
    dismissed_at: null,
    resolved_at: null,
    toast_shown_at: null,
    created_at: NOW,
    updated_at: NOW,
  }
}

function fakeDatabase(initialValue: unknown) {
  const state = {
    storedValue: initialValue,
    hasSetting: initialValue !== undefined,
    notifications: [notification('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')],
    notificationListExecutions: 0,
    settingScopes: [] as Array<Array<[string, string, unknown]>>,
    writes: [] as Array<Record<string, unknown>>,
    conflict: null as { columns: string[]; update: Record<string, unknown> } | null,
    toastAcks: [] as Array<Record<string, unknown>>,
  }

  const db = {
    selectFrom(table: string) {
      const predicates: Array<[string, string, unknown]> = []
      const query: any = {
        select: () => query,
        selectAll: () => query,
        where: (...args: [string, string, unknown]) => {
          predicates.push(args)
          return query
        },
        orderBy: () => query,
        limit: () => query,
        executeTakeFirst: async () => {
          state.settingScopes.push(predicates)
          const key = predicates.find(([column]) => column === 'key')?.[2]
          return table === 'user_settings' &&
            state.hasSetting &&
            key === NOTIFICATION_DELIVERY_PAUSE_KEY
            ? { value: state.storedValue }
            : undefined
        },
        execute: async () => {
          if (table === 'user_notification') state.notificationListExecutions += 1
          if (table !== 'user_notification') return []
          return state.notifications.filter((row) =>
            predicates.every(([column, operator, value]) => {
              if (typeof column !== 'string' || !(column in row)) return true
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
          state.storedValue = values.value
          state.hasSetting = true
          return query
        },
        onConflict: (callback: (builder: any) => unknown) => {
          callback({
            columns: (columns: string[]) => ({
              doUpdateSet: (update: Record<string, unknown>) => {
                state.conflict = { columns, update }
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
    updateTable(table: string) {
      const predicates: Array<[string, string, unknown]> = []
      let values: Record<string, unknown> = {}
      const update: any = {
        set: (nextValues: Record<string, unknown>) => {
          values = nextValues
          state.toastAcks.push({ table, values: nextValues })
          return update
        },
        where: (...args: [string, string, unknown]) => {
          predicates.push(args)
          return update
        },
        execute: async () => {
          if (table !== 'user_notification') return
          for (const row of state.notifications) {
            const matches = predicates.every(([column, operator, value]) => {
              const current = (row as any)[column]
              if (operator === 'is' && value === null) return current === null
              if (operator === '=') return current === value
              if (operator === 'in' && Array.isArray(value)) return value.includes(current)
              return true
            })
            if (matches) Object.assign(row, values)
          }
        },
      }
      return update
    },
  }

  return { db, state }
}

describe('NotificationService delivery pause', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('uses atomic tenant/user/key upsert and accepts only canonical UTC pauses up to 90 days', async () => {
    const { db, state } = fakeDatabase(undefined)
    const service = new NotificationService(db as any)
    const pauseUntil = '2026-10-01T12:00:00.000Z'

    await expect(service.setDeliveryPause(TENANT_ID, USER_ID, pauseUntil)).resolves.toEqual({
      pause_until: pauseUntil,
      active: true,
    })
    expect(state.writes[0]).toMatchObject({
      tenant_id: TENANT_ID,
      user_id: USER_ID,
      key: NOTIFICATION_DELIVERY_PAUSE_KEY,
      value: { pause_until: pauseUntil },
      is_encrypted: false,
    })
    expect(state.conflict).toMatchObject({
      columns: ['tenant_id', 'user_id', 'key'],
      update: { value: { pause_until: pauseUntil }, updated_at: NOW },
    })

    await expect(
      service.setDeliveryPause(TENANT_ID, USER_ID, '2026-10-01T14:00:00+02:00')
    ).rejects.toThrow(/canonical UTC ISO/)
    await expect(
      service.setDeliveryPause(TENANT_ID, USER_ID, '2026-12-28T12:00:00.001Z')
    ).rejects.toThrow(/90 days/)
  })

  it('suppresses only toast_pending while paused and keeps display acknowledgements valid', async () => {
    const { db, state } = fakeDatabase({ pause_until: '2026-09-29T12:00:00.000Z' })
    const service = new NotificationService(db as any)
    const suppressed = await service.listForUser({
      tenantId: TENANT_ID,
      userId: USER_ID,
      state: 'toast_pending',
    })

    expect(suppressed).toEqual({ notifications: [], next_cursor: null })
    expect(state.notificationListExecutions).toBe(0)
    expect(state.settingScopes).toContainEqual([
      ['tenant_id', '=', TENANT_ID],
      ['user_id', '=', USER_ID],
      ['key', '=', NOTIFICATION_DELIVERY_PAUSE_KEY],
    ])

    const active = await service.listForUser({ tenantId: TENANT_ID, userId: USER_ID })
    expect(active.notifications).toHaveLength(1)
    expect(state.notificationListExecutions).toBe(1)

    // A toast displayed immediately before a pause can still be acknowledged afterward; otherwise
    // it would be delivered a second time when the pause expires.
    await service.markToastShown(TENANT_ID, USER_ID, [active.notifications[0]!.id])
    expect(state.toastAcks).toHaveLength(1)
    await service.setDeliveryPause(TENANT_ID, USER_ID, null)
    expect(
      await service.listForUser({ tenantId: TENANT_ID, userId: USER_ID, state: 'toast_pending' })
    ).toMatchObject({ notifications: [], next_cursor: null })
  })

  it('fails closed on corrupt stored policy, exposes a clearable state, and resumes after clear/expiry', async () => {
    const { db, state } = fakeDatabase({ pause_until: 'tomorrow' })
    const service = new NotificationService(db as any)

    await expect(service.getDeliveryPause(TENANT_ID, USER_ID)).resolves.toEqual({
      pause_until: null,
      active: true,
    })
    expect(
      await service.listForUser({ tenantId: TENANT_ID, userId: USER_ID, state: 'toast_pending' })
    ).toEqual({ notifications: [], next_cursor: null })

    await expect(service.setDeliveryPause(TENANT_ID, USER_ID, null)).resolves.toEqual({
      pause_until: null,
      active: false,
    })
    expect(
      (
        await service.listForUser({
          tenantId: TENANT_ID,
          userId: USER_ID,
          state: 'toast_pending',
        })
      ).notifications
    ).toHaveLength(1)
    state.storedValue = { pause_until: '2026-09-28T11:59:59.999Z' }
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
})
