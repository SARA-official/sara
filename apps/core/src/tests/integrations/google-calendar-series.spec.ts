import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fakes = vi.hoisted(() => {
  const state = { rows: [] as any[], updates: [] as any[], queries: [] as any[],
    calendarList: vi.fn(), list: vi.fn(), instances: vi.fn(), cursor: vi.fn(), complete: vi.fn(),
    audit: vi.fn(), brief: vi.fn(), invalidate: vi.fn(), register: vi.fn() }
  const equal = (a: any, b: any) => a instanceof Date || b instanceof Date ? new Date(a).getTime() === new Date(b).getTime() : a === b
  const evaluate = (row: any, [field, op, value]: any[]) => op === 'is' ? row[field] == null : op === 'is not' ? row[field] != null : op === '=' ? equal(row[field], value) : false
  const db: any = {
    selectFrom(table: string) {
      const predicates: Array<(row: any) => boolean> = []
      const query = { table, conditions: [] as any[] }; state.queries.push(query)
      const chain: any = { select: () => chain, selectAll: () => chain, forUpdate: () => chain,
        where: (...args: any[]) => {
          query.conditions.push(args)
          if (typeof args[0] === 'function') {
            const eb: any = (...condition: any[]) => (row: any) => evaluate(row, condition)
            eb.or = (conditions: any[]) => (row: any) => conditions.some(test => test(row))
            predicates.push(args[0](eb))
          } else if (args.length === 1) predicates.push(row => Boolean(row.raw?.sara_provider_deletion))
          else predicates.push(row => evaluate(row, args))
          return chain
        },
        execute: async () => table === 'calendar_event' ? state.rows.filter(row => predicates.every(test => test(row))).map(row => ({ ...row })) : [],
        executeTakeFirst: async () => (await chain.execute())[0],
      }; return chain
    },
    updateTable(table: string) {
      let values: any; const conditions: any[] = []
      const chain: any = { set: (input: any) => { values = input; return chain },
        where: (...condition: any[]) => { conditions.push(condition); return chain },
        execute: async () => {
          state.updates.push({ table, values, conditions })
          for (const row of state.rows) if (conditions.every(condition => evaluate(row, condition))) Object.assign(row, values)
        } }; return chain
    },
    insertInto(table: string) {
      let values: any
      const chain: any = { values: (input: any) => { values = input; return chain },
        onConflict: () => chain, returning: () => chain,
        executeTakeFirstOrThrow: async () => ({ id: 'container' }),
        execute: async () => {
          if (table === 'calendar_event' && !state.rows.some(row => row.tenant_id === values.tenant_id && row.user_id === values.user_id && row.source_provider === values.source_provider && row.source_account_id === values.source_account_id && row.source_object_id === values.source_object_id))
            state.rows.push({ ...values, id: 'hidden-master' })
        } }; return chain
    },
    transaction: () => ({ execute: async (work: any) => work(db) }),
  }
  return { state, db }
})

vi.mock('../../services/AssetService', () => ({ assetService: {} }))
vi.mock('../../config/database', () => ({ getDatabase: () => fakes.db }))
vi.mock('googleapis', () => ({ google: { calendar: () => ({ calendarList: { list: fakes.state.calendarList }, events: { list: fakes.state.list, instances: fakes.state.instances } }) } }))
vi.mock('../../services/IntegrationAccountService', () => ({ integrationAccountService: {
  startSyncRun: vi.fn(async () => 'run'), completeSyncRun: fakes.state.complete, updateDeltaCursor: fakes.state.cursor,
  createSyncItemBatch: () => ({ add: vi.fn(), flush: async () => {} }),
} }))
vi.mock('../../services/prepared-metadata', () => ({ preparedObjectRegistrationService: { registerCalendarEventById: fakes.state.register } }))
vi.mock('../../services/CalendarPreparedSemanticsService', () => ({ CalendarPreparedSemanticsService: class {
  removePreparedBriefForEvent = fakes.state.brief
} }))
vi.mock('../../services/logging/AuditLogService', () => ({ auditLogService: { logMutation: fakes.state.audit } }))
vi.mock('../../services/KnowledgeJobService', () => ({ getKnowledgeJobService: () => ({ invalidatePrimaryEntity: fakes.state.invalidate }) }))

import { CALENDAR_PROCESSING_CUTOFF_POLICY } from '../../workers/processingCutoff'
import { externalSyncService } from '../../services/ExternalSyncService'
const service = externalSyncService as any
const syncItems = { add: vi.fn(), flush: async () => {} }
const scope = { tenantId: 'tenant', userId: 'owner', account: { id: 'account', tenant_id: 'tenant', user_id: 'owner', provider: 'google', delta_cursor: { calendar: {} } }, containerId: 'container', syncItems }
const event = (id: string, extra: any = {}) => ({ id, status: 'confirmed', summary: id, created: '2026-10-23T00:00:00Z',
  start: { dateTime: '2027-01-01T10:00:00Z' }, end: { dateTime: '2027-01-01T11:00:00Z' }, ...extra })
const row = (id: string, extra: any = {}) => ({ id: `local-${id}`, tenant_id: 'tenant', user_id: 'owner', source_provider: 'google', source_account_id: 'account',
  calendar_container_id: 'container', source_object_id: id, series_master_source_object_id: 'master', title: `Preserved ${id}`,
  start_time: new Date('2027-01-01T10:00:00Z'), end_time: new Date('2027-01-01T11:00:00Z'), start_date: null, end_date: null,
  deleted_at: null, updated_at: new Date('2026-10-01T00:00:00Z'), sync_state: 'active', status: 'confirmed', raw: {}, ...extra })
const result = () => ({ success: true, synced_count: 0, created: 0, updated: 0, deleted: 0, skipped: 0, errors: [] })
beforeEach(() => {
  vi.restoreAllMocks(); vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-10-30T09:00:00Z'))
  fakes.state.rows = []; fakes.state.updates = []; fakes.state.queries = []
  vi.spyOn(service, 'withMicrosoftCalendarSeriesLock').mockImplementation(async (_scope: any, work: any) => work())
  fakes.state.calendarList.mockResolvedValue({ data: { items: [{ id: 'provider-cal', summary: 'Calendar', timeZone: 'Europe/Vienna' }] } })
})

afterEach(() => vi.useRealTimers())

describe('Google canonical series tombstones and mapper', () => {
  it('cascades a cancelled master with audit/brief cleanup while preserving foreign scopes and content', async () => {
    const allowed = [row('one'), row('exception'), row('already-deleted', { deleted_at: new Date('2026-10-01') })]
    const foreign = [row('tenant', { tenant_id: 'other' }), row('owner', { user_id: 'other' }), row('account', { source_account_id: 'other' }),
      row('calendar', { calendar_container_id: 'other' }), row('provider', { source_provider: 'microsoft' }), row('series', { series_master_source_object_id: 'other' })]
    fakes.state.rows.push(...allowed, ...foreign)
    const tally = result()
    await service.applyGoogleCalendarEvent({ ...scope, event: { id: 'master', status: 'cancelled' }, result: tally })
    expect(tally.deleted).toBe(2)
    expect(allowed.every(item => item.deleted_at && item.title.startsWith('Preserved'))).toBe(true)
    expect(allowed[2].deleted_at?.toISOString()).toBe('2026-10-01T00:00:00.000Z')
    expect(foreign.every(item => item.deleted_at === null)).toBe(true)
    expect(fakes.state.brief).toHaveBeenCalledTimes(3)
    expect(fakes.state.audit).toHaveBeenCalledTimes(2)
    expect(fakes.state.audit.mock.calls[0][2].revisions[0]).toMatchObject({ before: { status: 'confirmed', deleted_at: null }, after: { status: 'cancelled', sync_state: 'tombstoned' } })
    expect(allowed[0].raw.sara_provider_deletion).toMatchObject({ reason: 'provider_series_deleted' })
    expect(fakes.state.invalidate).toHaveBeenCalledWith('tenant', 'calendar_event', 'local-one')
  })
  it('cancels only the explicit instance and never replaces its title with Untitled', async () => {
    const target = row('one'); const sibling = row('two'); fakes.state.rows.push(target, sibling)
    await service.applyGoogleCalendarEvent({ ...scope, event: { id: 'one', recurringEventId: 'master', status: 'cancelled' }, result: result() })
    expect(target.deleted_at).toBeInstanceOf(Date)
    expect(sibling.deleted_at).toBeNull()
    expect(target.title).toBe('Preserved one')
  })
  it('hides a legacy master as projection and maps instances through the existing UUID upsert', async () => {
    const master = row('master', { series_master_source_object_id: null }); fakes.state.rows.push(master)
    const upsert = vi.spyOn(service, 'upsertCalendarEvent').mockResolvedValue({ eventId: 'same-local-uuid', type: 'updated' })
    vi.spyOn(service, 'replaceCalendarAttendees').mockResolvedValue(undefined)
    await service.applyGoogleCalendarEvent({ ...scope, event: event('master', { recurrence: ['RRULE:FREQ=WEEKLY'] }), result: result() })
    expect(master.deleted_at).toBeInstanceOf(Date)
    expect(master.status).toBe('confirmed')
    expect(master.raw.sara_provider_deletion).toBeUndefined()
    expect(master.raw.sara_series_projection.reason).toBe('series_head_projected')
    expect(upsert).not.toHaveBeenCalled()
    await service.applyGoogleCalendarEvent({ ...scope, event: event('instance', { recurringEventId: 'master' }), result: result() })
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ sourceObjectId: 'instance', seriesMasterSourceObjectId: 'master' }))
    expect(fakes.state.register).toHaveBeenCalledWith('tenant', 'same-local-uuid')
  })
  it('does not insert late active instances after a proven cancelled master', async () => {
    fakes.state.rows.push(row('master', { deleted_at: new Date(), raw: { sara_provider_deletion: { reason: 'beim Anbieter gelöscht' } } }))
    const upsert = vi.spyOn(service, 'upsertCalendarEvent')
    const tally = result()
    await service.applyGoogleCalendarEvent({ ...scope, event: event('late', { recurringEventId: 'master' }), result: tally })
    expect(upsert).not.toHaveBeenCalled()
    expect(tally.skipped).toBe(1)
  })
})

it('denies a changed series/time snapshot before an absence tombstone', async () => {
  const target = row('one'); fakes.state.rows.push(target)
  const expected = { ...target }
  target.series_master_source_object_id = 'changed-master'
  expect(await service.tombstoneCalendarEvent({ tenantId: 'tenant', userId: 'owner', sourceAccountId: 'account',
    calendarContainerId: 'container', sourceObjectId: 'one', series: false, syncItems, provider: 'google', expectedWindowRow: expected })).toBe(0)
  target.series_master_source_object_id = 'master'; target.start_time = new Date('2028-01-01')
  expect(await service.tombstoneCalendarEvent({ tenantId: 'tenant', userId: 'owner', sourceAccountId: 'account',
    calendarContainerId: 'container', sourceObjectId: 'one', series: false, syncItems, provider: 'google', expectedWindowRow: expected })).toBe(0)
  expect(target.deleted_at).toBeNull()
  expect(fakes.state.audit).not.toHaveBeenCalled()
})


const today = () => new Date().toISOString().slice(0, 10)
function account(metadata: any = {}) {
  return { ...scope.account, delta_cursor: { calendar: { '__cutoff_policy': CALENDAR_PROCESSING_CUTOFF_POLICY,
    'provider-cal': 'old-token', _sara_google_series_v1: { 'provider-cal': { initialized: true,
      master_ids: [], last_reconciled_day: today(), range_mode: 'months', months_back: 6,
      window_start: '2026-04-23T00:00:00Z', window_end: '2028-10-30T09:00:00Z', forward_months: 24, ...metadata } } } } }
}
const sync = (input = account()) => service.syncGoogleCalendar('tenant', 'owner', input, 'mock-scoped-token', { rangeMode: 'months', monthsBack: 6 })

describe('Google full/delta/retro calendar reconciliation', () => {
  it('forces the first retro full read, expands every instance page and removes only proven missing in-window rows', async () => {
    const ghost = row('ghost'); const outside = row('outside', { start_time: new Date('2030-01-01'), end_time: new Date('2030-01-02') })
    const foreign = row('foreign', { user_id: 'other' }); fakes.state.rows.push(ghost, outside, foreign)
    fakes.state.calendarList.mockResolvedValueOnce({ data: { items: [], nextPageToken: 'more-calendars' } })
      .mockResolvedValueOnce({ data: { items: [{ id: 'provider-cal', timeZone: 'Europe/Vienna' }] } })
    fakes.state.list.mockResolvedValue({ data: { items: [event('master', { recurrence: ['RRULE:FREQ=WEEKLY'] })], nextSyncToken: 'full-token' } })
    fakes.state.instances.mockImplementationOnce(async () => {
      expect(ghost.deleted_at).toBeNull()
      return { data: { items: [event('one', { recurringEventId: 'master' })], nextPageToken: 'last' } }
    }).mockImplementationOnce(async () => {
      expect(ghost.deleted_at).toBeNull()
      return { data: { items: [event('two', { recurringEventId: 'master' })] } }
    })
    const upsert = vi.spyOn(service, 'upsertCalendarEvent').mockResolvedValue({ eventId: 'same-local-uuid', type: 'updated' })
    vi.spyOn(service, 'replaceCalendarAttendees').mockResolvedValue(undefined)
    expect((await sync(account({ initialized: false }))).success).toBe(true)
    expect(fakes.state.list.mock.calls[0][0]).not.toHaveProperty('syncToken')
    expect(fakes.state.calendarList.mock.calls[1][0]).toHaveProperty('pageToken', 'more-calendars')
    expect(upsert.mock.calls.map(([input]) => (input as any).sourceObjectId)).toEqual(['one', 'two'])
    expect(ghost.deleted_at).toBeInstanceOf(Date)
    expect(outside.deleted_at).toBeNull(); expect(foreign.deleted_at).toBeNull()
    expect(fakes.state.cursor.mock.calls[0][2]).toMatchObject({ 'provider-cal': 'full-token',
      _sara_google_series_v1: { 'provider-cal': { initialized: true, master_ids: ['master'], last_reconciled_day: today() } } })
  })
  it.each([410, 400])('completes a%s full read before absence deletion and replaces the token only afterwards', async code => {
    const ghost = row('ghost'); fakes.state.rows.push(ghost)
    fakes.state.list.mockRejectedValueOnce({ code, message: 'Invalid sync token value.' }).mockImplementationOnce(async request => {
      expect(request).not.toHaveProperty('syncToken'); expect(request).not.toHaveProperty('pageToken')
      expect(ghost.deleted_at).toBeNull()
      return { data: { kind: 'calendar#events', nextSyncToken: 'after410' } }
    })
    expect((await sync(account({ master_ids: ['master'] }))).success).toBe(true)
    expect(ghost.deleted_at).toBeInstanceOf(Date)
    expect(fakes.state.instances).not.toHaveBeenCalled()
    expect(fakes.state.cursor.mock.calls[0][2]['provider-cal']).toBe('after410')
  })
  it.each([410, 400])('does not tombstone or save a token/marker after a failed%s fallback page', async code => {
    const ghost = row('ghost'); fakes.state.rows.push(ghost)
    fakes.state.list.mockRejectedValueOnce({ code, message: 'Invalid sync token value.' }).mockResolvedValueOnce({ data: { items: [], nextPageToken: 'later' } })
      .mockRejectedValueOnce(new Error('partial full read'))
    expect((await sync()).success).toBe(false)
    expect(ghost.deleted_at).toBeNull(); expect(fakes.state.updates).toEqual([])
    expect(fakes.state.cursor).not.toHaveBeenCalled()
    expect(fakes.state.complete).toHaveBeenCalledWith('run', 'error', expect.any(Object), expect.objectContaining({ message: 'partial full read' }))
  })
  it('does not authorize deletion or marker/token advancement after a failed instances page', async () => {
    const ghost = row('ghost'); fakes.state.rows.push(ghost)
    fakes.state.list.mockResolvedValue({ data: { items: [event('master', { recurrence: ['RRULE:FREQ=WEEKLY'] })], nextSyncToken: 'unsafe' } })
    fakes.state.instances.mockResolvedValueOnce({ data: { items: [event('one', { recurringEventId: 'master' })], nextPageToken: 'later' } })
      .mockRejectedValueOnce(new Error('instances429'))
    const upsert = vi.spyOn(service, 'upsertCalendarEvent')
    expect((await sync()).success).toBe(false)
    expect(ghost.deleted_at).toBeNull(); expect(fakes.state.updates).toEqual([])
    expect(fakes.state.cursor).not.toHaveBeenCalled(); expect(upsert).not.toHaveBeenCalled()
  })
  it('does not authorize absence or marker advancement after a mapper failure', async () => {
    const ghost = row('ghost'); fakes.state.rows.push(ghost)
    fakes.state.list.mockResolvedValue({ data: { items: [event('single')], nextSyncToken: 'unsafe' } })
    vi.spyOn(service, 'upsertCalendarEvent').mockRejectedValue(new Error('write failed'))
    expect((await sync(account({ initialized: false }))).success).toBe(false)
    expect(ghost.deleted_at).toBeNull(); expect(fakes.state.cursor).not.toHaveBeenCalled()
  })
  it('uses only the instances tail on a window advance and full instances on changed heads', async () => {
    fakes.state.list.mockResolvedValue({ data: { items: [], nextSyncToken: 'night' } })
    fakes.state.instances.mockResolvedValue({ data: { items: [] } })
    expect((await sync(account({ master_ids: ['master'], last_reconciled_day: '2026-10-29', window_end: '2028-10-29T09:00:00Z' }))).success).toBe(true)
    expect(fakes.state.instances).toHaveBeenCalledTimes(1)
    expect(fakes.state.cursor.mock.calls[0][2]._sara_google_series_v1['provider-cal'].master_ids).toEqual(['master'])
    fakes.state.instances.mockClear()
    expect((await sync(account({ master_ids: ['master'] }))).success).toBe(true)
    expect(fakes.state.instances).not.toHaveBeenCalled()
    fakes.state.list.mockResolvedValue({ data: { items: [event('master', { recurrence: ['RRULE:FREQ=DAILY'] })], nextSyncToken: 'changed' } })
    expect((await sync(account({ master_ids: ['master'] }))).success).toBe(true)
    expect(fakes.state.instances).toHaveBeenCalledTimes(1)
  })
  it('separates400 from410 and denies a foreign account before SDK reads', async () => {
    fakes.state.list.mockRejectedValue({ code: 400 })
    expect((await sync()).success).toBe(false)
    expect(fakes.state.list).toHaveBeenCalledTimes(1); expect(fakes.state.cursor).not.toHaveBeenCalled()
    fakes.state.calendarList.mockClear()
    await expect(sync({ ...account(), user_id: 'foreign' })).rejects.toThrow('account scope')
    expect(fakes.state.calendarList).not.toHaveBeenCalled()
  })
  it('initializes the approved 24-month horizon before the first recurring read', async () => {
    fakes.state.list.mockResolvedValue({ data: { items: [event('master', { recurrence: ['RRULE:FREQ=WEEKLY'] })], nextSyncToken: 'unsafe' } })
    fakes.state.instances.mockResolvedValue({ data: { items: [] } })
    const now = new Date()
    const expected = new Date(now); expected.setMonth(expected.getMonth() + 24)
    const outcome = await sync(account({ window_end: null }))
    expect(outcome.success).toBe(true)
    const requestedEnd = Date.parse(fakes.state.instances.mock.calls[0][0].timeMax)
    expect(Math.abs(requestedEnd - expected.getTime())).toBeLessThan(1000)
    expect(fakes.state.list.mock.calls[0][0]).toHaveProperty('syncToken', 'old-token')
    expect(fakes.state.cursor.mock.calls[0][2]._sara_google_series_v1['provider-cal'])
      .toMatchObject({ forward_months: 24, initialized: true })
  })
  it('keeps two consecutive cycles token-based with no heads bounds at different hours', async () => {
    fakes.state.list.mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'first-next' } })
      .mockResolvedValueOnce({ data: { items: [], nextSyncToken: 'second-next' } })
    const initial = account({ master_ids: ['master'] })
    expect((await sync(initial)).success).toBe(true)
    const calendar = fakes.state.cursor.mock.calls[0][2]
    vi.setSystemTime(new Date('2026-10-30T18:27:43Z'))
    expect((await sync({ ...initial, delta_cursor: { calendar } })).success).toBe(true)
    expect(fakes.state.list.mock.calls.map(([r]) => r.syncToken)).toEqual(['old-token', 'first-next'])
    for (const [r] of fakes.state.list.mock.calls) {
      expect(r).not.toHaveProperty('timeMin'); expect(r).not.toHaveProperty('timeMax')
    }
    expect(fakes.state.instances).not.toHaveBeenCalled()
  })
  it('advances only the instances tail and never deletes older cached occurrences', async () => {
    const older = row('older-cached')
    const missingTail = row('missing-tail', { start_time: new Date('2028-10-30T18:00:00Z'), end_time: new Date('2028-10-30T19:00:00Z') })
    const outside = row('outside', { start_time: new Date('2028-11-02T10:00:00Z'), end_time: new Date('2028-11-02T11:00:00Z') })
    fakes.state.rows.push(older, missingTail, outside)
    fakes.state.list.mockResolvedValue({ data: { items: [], nextSyncToken: 'rolled' } })
    fakes.state.instances.mockResolvedValue({ data: { items: [] } })
    vi.setSystemTime(new Date('2026-10-31T09:00:00Z'))
    const outcome = await sync(account({ master_ids: ['master'], last_reconciled_day: '2026-10-30' }))
    expect(outcome.success).toBe(true)
    expect(fakes.state.list.mock.calls[0][0]).toHaveProperty('syncToken', 'old-token')
    expect(fakes.state.list.mock.calls[0][0]).not.toHaveProperty('timeMax')
    expect(fakes.state.instances.mock.calls[0][0]).toMatchObject({ timeMin: '2028-10-30T09:00:00.000Z', timeMax: '2028-10-31T09:00:00.000Z' })
    expect(older.deleted_at).toBeNull(); expect(outside.deleted_at).toBeNull()
    expect(missingTail.deleted_at).toBeInstanceOf(Date)
    expect(fakes.state.cursor.mock.calls[0][2]._sara_google_series_v1['provider-cal'].window_end)
      .toBe('2028-10-31T09:00:00.000Z')
  })
  it('retains the token and instance window after a failed tail page with zero tombstones', async () => {
    const older = row('older-cached'); fakes.state.rows.push(older)
    fakes.state.list.mockResolvedValue({ data: { items: [], nextSyncToken: 'unsafe' } })
    fakes.state.instances.mockResolvedValueOnce({ data: { items: [], nextPageToken: 'partial' } }).mockRejectedValueOnce(new Error('tail read failed'))
    vi.setSystemTime(new Date('2026-10-31T09:00:00Z'))
    const initial = account({ master_ids: ['master'], last_reconciled_day: '2026-10-30' })
    expect((await sync(initial)).success).toBe(false)
    expect(fakes.state.cursor).not.toHaveBeenCalled(); expect(fakes.state.updates).toEqual([])
    expect(older.deleted_at).toBeNull()
    expect(initial.delta_cursor.calendar['provider-cal']).toBe('old-token')
    expect(initial.delta_cursor.calendar._sara_google_series_v1['provider-cal'].window_end).toBe('2028-10-30T09:00:00Z')
  })
  it('keeps the heads token on an instances range change', async () => {
    fakes.state.list.mockResolvedValue({ data: { items: [], nextSyncToken: 'range-next' } })
    fakes.state.instances.mockResolvedValue({ data: { items: [] } })
    const outcome = await sync(account({ master_ids: ['master'], months_back: 3 }))
    expect(outcome.success).toBe(true)
    expect(fakes.state.list.mock.calls[0][0]).toHaveProperty('syncToken', 'old-token')
    expect(fakes.state.list.mock.calls[0][0]).not.toHaveProperty('timeMin')
    const expectedLookback = new Date('2026-10-30T09:00:00Z')
    expectedLookback.setMonth(expectedLookback.getMonth() - 6) // Existing local-calendar-month policy preserves DST.
    expect(fakes.state.instances.mock.calls[0][0]).toMatchObject({ timeMin: expectedLookback.toISOString() })
  })
  it('retains cursor and live rows when a missing candidate changed after the read started', async () => {
    const recent = row('new-during-read', { updated_at: new Date(Date.now() + 60_000) })
    fakes.state.rows.push(recent)
    fakes.state.list.mockResolvedValue({ data: { items: [], nextSyncToken: 'new-token' } })
    const outcome = await sync(account({ initialized: false }))
    expect(outcome.success).toBe(false)
    expect(recent.deleted_at).toBeNull()
    expect(fakes.state.cursor).not.toHaveBeenCalled()
  })
})


it('attaches real deletion proof to a previously projected head without refreshing its first date', async () => {
  const firstDate = new Date('2026-10-01')
  const master = row('master', { deleted_at: firstDate, sync_state: 'tombstoned', series_master_source_object_id: null,
    raw: { sara_series_projection: { reason: 'projected' } } })
  fakes.state.rows.push(master, row('child'))
  await service.applyGoogleCalendarEvent({ ...scope, event: { id: 'master', status: 'cancelled' }, result: result() })
  expect(master.deleted_at).toBe(firstDate)
  expect(master.raw.sara_provider_deletion).toMatchObject({ deleted_at: firstDate.toISOString() })
  expect(master.status).toBe('cancelled')
  const upsert = vi.spyOn(service, 'upsertCalendarEvent')
  await service.applyGoogleCalendarEvent({ ...scope, event: event('late', { recurringEventId: 'master' }), result: result() })
  expect(upsert).not.toHaveBeenCalled()
})
