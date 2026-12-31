import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

const state = vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgresql://unit:unit@127.0.0.1:1/unit'
  process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = '2026-09-29T00:00:00Z'
  return { db: null as any, existing: undefined as any, statements: [] as CompiledQuery[],
    calendars: vi.fn(), events: vi.fn(), cursor: vi.fn(), start: vi.fn(), complete: vi.fn(), item: vi.fn(),
    register: vi.fn() }
})
vi.mock('../config/database', () => ({ getDatabase: () => new Proxy({}, { get: (_target, key) => {
  const value = state.db?.[key]
  return typeof value === 'function' ? value.bind(state.db) : value
} }) }))
vi.mock('./AssetService', () => ({ assetService: {} }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: { registerCalendarEventById: state.register } }))
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: {
  startSyncRun: state.start, completeSyncRun: state.complete, updateDeltaCursor: state.cursor,
  createSyncItemBatch: (runId: string) => ({ add: (...args: unknown[]) => state.item(runId, ...args), flush: async () => {} }),
} }))
vi.mock('googleapis', () => ({ google: { calendar: () => ({ calendarList: { list: state.calendars }, events: { list: state.events } }) } }))

import { ExternalSyncService } from './ExternalSyncService'

let service: any
const input = (overrides = {}) => ({ tenantId: 'tenant-a', userId: 'user-a', provider: 'google',
  sourceAccountId: 'account-a', sourceObjectId: 'series-a', calendarContainerId: 'calendar-a',
  title: 'Test series', startDateTime: '2026-11-02T09:00:00Z', endDateTime: '2026-11-02T09:15:00Z',
  status: 'confirmed', recurrenceRaw: ['RRULE:FREQ=WEEKLY;COUNT=6'], deleted: false,
  raw: { id: 'series-a' }, ...overrides })

beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  state.existing = undefined
  state.statements = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    state.statements.push(query)
    if (query.sql.startsWith('select * from "calendar_event"')) return { rows: state.existing ? [state.existing] : [] }
    if (query.sql.startsWith('insert into "calendar_event"')) {
      const columns = query.sql.match(/^insert into "calendar_event" \((.*?)\) values/)![1]!.split(', ')
      const row = Object.fromEntries(columns.map((column, i) => [column.replaceAll('"', ''), query.parameters[i]]))
      if (typeof row.recurrence_raw === 'string') row.recurrence_raw = JSON.parse(row.recurrence_raw)
      state.existing = { ...row, id: 'persisted-event' }
      return { rows: [{ id: 'persisted-event' }], numAffectedRows: 1n }
    }
    return { rows: [], numAffectedRows: 1n }
  }, streamQuery: async function* () { throw Error('unused') } }) as never
  state.db = new Kysely({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  service = new ExternalSyncService()
  state.start.mockResolvedValue('sync-run')
  state.calendars.mockResolvedValue({ data: { items: [{ id: 'calendar-a' }, { id: 'calendar-b' }] } })
  state.events.mockImplementation(async ({ calendarId }) => ({ data: { items: [{ id: calendarId + '-event',
    summary: 'Test', start: { dateTime: '2026-11-02T09:00:00Z' }, end: { dateTime: '2026-11-02T09:15:00Z' },
    created: '2026-10-30T07:00:00Z', updated: '2026-10-30T07:00:00Z' }], nextSyncToken: calendarId + '-next' } }))
})
afterEach(async () => { await state.db.destroy() })

describe('calendar JSONB binding', () => {
  it('binds recurrence as JSON on create and update while keeping unchanged replay write-free', async () => {
    expect(await service.upsertCalendarEvent(input())).toMatchObject({ type: 'created' })
    const create = state.statements.find(q => q.sql.startsWith('insert into "calendar_event"'))!
    const encoded = JSON.stringify(input().recurrenceRaw)
    expect(create.parameters.filter(p => p === encoded)).toHaveLength(2) // INSERT and conflict UPDATE
    expect(create.parameters.some(Array.isArray)).toBe(false)
    expect(state.existing.recurrence_raw).toEqual(input().recurrenceRaw)
    state.statements = []
    expect(await service.upsertCalendarEvent(input())).toMatchObject({ type: 'unchanged' })
    expect(state.statements.every(q => q.sql.startsWith('select'))).toBe(true)
    state.statements = []
    const recurrence = ['RRULE:FREQ=WEEKLY;COUNT=3']
    expect(await service.upsertCalendarEvent(input({ recurrenceRaw: recurrence }))).toMatchObject({ type: 'updated' })
    const update = state.statements.find(q => q.sql.startsWith('insert into "calendar_event"'))!
    expect(update.parameters.filter(p => p === JSON.stringify(recurrence))).toHaveLength(2)
  })

  it.each([null, { pattern: { type: 'weekly', interval: 1 } }])('preserves non-array provider recurrence %j', async recurrence => {
    await service.upsertCalendarEvent(input({ provider: 'microsoft', recurrenceRaw: recurrence }))
    expect(state.existing.recurrence_raw).toEqual(recurrence)
  })

  it('uses the JSON representation on cancellation without dropping tenant/account guards', async () => {
    await service.upsertCalendarEvent(input())
    state.statements = []
    await service.upsertCalendarEvent(input({ deleted: true, status: 'cancelled' }))
    const tombstone = state.statements.find(q => q.sql.startsWith('update "calendar_event"'))!
    expect(tombstone.parameters).toContain(JSON.stringify(input().recurrenceRaw))
    expect(tombstone.sql).toContain('"tenant_id" =')
    expect(tombstone.sql).toContain('"user_id" =')
    expect(tombstone.sql).toContain('"source_account_id" =')
  })
})

describe('Google delta checkpoint after event persistence', () => {
  async function sync(failFirst: boolean) {
    vi.spyOn(service, 'ensureExternalContainer').mockResolvedValue('container')
    const persist = vi.spyOn(service, 'upsertCalendarEvent').mockResolvedValue({ eventId: 'event', type: 'created' })
    if (failFirst) persist.mockRejectedValueOnce(Error('fixture persistence failure'))
    vi.spyOn(service, 'replaceCalendarAttendees').mockResolvedValue(undefined)
    return service.syncGoogleCalendar('tenant-a', 'user-a', {
      id: 'account-a', tenant_id: 'tenant-a', user_id: 'user-a', provider: 'google', delta_cursor: {},
    }, 'fixture-token', { rangeMode: 'all' })
  }

  it('retains the existing checkpoint when one event fails even if another calendar succeeds', async () => {
    const result = await sync(true)
    expect(result).toMatchObject({ success: false, created: 1 })
    expect(result.errors).toHaveLength(1)
    expect(state.events).toHaveBeenCalledTimes(2)
    expect(state.cursor).not.toHaveBeenCalled()
    expect(state.complete).toHaveBeenCalledWith('sync-run', 'partial', expect.anything(), expect.anything())
  })

  it('commits all new calendar checkpoints after an error-free traversal', async () => {
    const result = await sync(false)
    expect(result).toMatchObject({ success: true, created: 2, errors: [] })
    expect(state.cursor).toHaveBeenCalledTimes(1)
    expect(state.cursor).toHaveBeenCalledWith(expect.objectContaining({ id: 'account-a', tenant_id: 'tenant-a' }), 'calendar', expect.objectContaining({
      'calendar-a': 'calendar-a-next', 'calendar-b': 'calendar-b-next',
    }), 'delta')
  })
})
