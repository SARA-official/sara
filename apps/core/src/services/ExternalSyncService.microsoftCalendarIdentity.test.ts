import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => {
  const state = { enqueue: vi.fn(), account: null as any, currentAccount: null as any, rows: [] as any[], changedRows: false,
    restoreRow: null as any, removedMaster: false, destination: null as any,
    inTransaction: false, transactions: 0, writes: [] as Array<{ table: string; values: any; where: any[] }>,
    register: vi.fn(async () => undefined), translate: vi.fn(), token: vi.fn(async () => 'scoped-token'), audit: vi.fn(async () => undefined),
    resolveSeries: vi.fn((row: any) => ({ series_key: row.series_master_source_object_id === 'master' ? 'canonical-old-series' : 'canonical-new-series' })) }
  const db: any = {
    selectFrom(table: string) {
      let idOnly = false
      const chain: any = { select: () => { idOnly = true; return chain }, selectAll: () => chain, where: () => chain, orderBy: () => chain, forUpdate: () => chain,
        executeTakeFirst: async () => table === 'external_container' ? state.destination : table === 'calendar_event'
          ? idOnly ? state.removedMaster ? { id: 'removed-master' } : undefined : state.restoreRow
          : state.inTransaction ? state.currentAccount || state.account : state.account,
        execute: async () => table === 'calendar_event' ? state.rows.map(row => state.inTransaction && state.changedRows ? { ...row, raw: { changed: true } } : row) : [] }
      return chain
    },
    updateTable(table: string) {
      let values: any
      const where: any[] = []
      const chain: any = { set: (input: any) => { values = input; return chain }, where: (...condition: any[]) => { where.push(condition); return chain },
        execute: async () => { state.writes.push({ table, values, where }); if (table === 'calendar_event' && state.restoreRow) state.restoreRow = { ...state.restoreRow, ...values } } }
      return chain
    },
    transaction: () => ({ execute: async (work: any) => {
      state.transactions += 1; state.inTransaction = true
      try { return await work(db) } finally { state.inTransaction = false }
    } }),
  }
  return { state, db }
})

vi.mock('../queues', () => ({ getHeartbeatConnectorQueue: () => ({ add: harness.state.enqueue }) }))
vi.mock('../config/database', () => ({ getDatabase: () => harness.db }))
vi.mock('./prepared-metadata', () => ({ preparedObjectRegistrationService: { registerCalendarEventById: harness.state.register } }))
vi.mock('./AssetService', () => ({ assetService: {} }))
vi.mock('./CalendarPreparedSemanticsService', () => ({ resolveCalendarSeriesKey: harness.state.resolveSeries }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: { logMutation: harness.state.audit } }))
vi.mock('./IntegrationAccountService', () => ({ integrationAccountService: { getValidAccessToken: harness.state.token } }))
vi.mock('@microsoft/microsoft-graph-client', async importOriginal => ({
  ...(await importOriginal<any>()), Client: { initWithMiddleware: () => ({ api: (path: string) => {
  if (path !== '/me/translateExchangeIds') throw new Error('Unexpected provider endpoint')
  return { post: harness.state.translate }
} }) } }))

import { externalSyncService } from './ExternalSyncService'

const scope = { tenantId: 'tenant', userId: 'owner', accountId: 'account' }
beforeEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  harness.state.restoreRow = null; harness.state.removedMaster = false; harness.state.destination = { source_container_id: 'destination-calendar' }
  harness.state.transactions = 0; harness.state.writes = []; harness.state.changedRows = false; harness.state.currentAccount = null
  harness.state.account = { id: scope.accountId, tenant_id: scope.tenantId, user_id: scope.userId, provider: 'microsoft', status: 'active',
    enabled_products: { calendar: true }, delta_cursor: { calendar: { cal: { strategy: 'calendar_view_delta', deltaLink: 'old', window_start: '2025-10-23', window_end: '2028-04-23' } }, mail: { deltaLink: 'mail-kept' } } }
  harness.state.rows = ['event-1', 'event-2'].map((id, index) => ({ id: `local-${index}`, source_object_id: id,
    series_master_source_object_id: 'master', raw: { id, seriesMasterId: 'master', type: index ? 'exception' : 'occurrence' }, deleted_at: index ? new Date('2026-10-01') : null }))
  harness.state.translate.mockImplementation(async ({ inputIds }) => ({ value: inputIds.map((sourceId: string) => ({ sourceId, targetId: `immutable-${sourceId}` })) }))
})

describe('manual Microsoft calendar identity conversion', () => {
  it('defaults to a complete preview with no transaction or marker activation', async () => {
    const result = await externalSyncService.convertMicrosoftCalendarIds(scope)
    expect(result).toMatchObject({ applied: false, events: 2 })
    expect(result.mappings).toHaveLength(3)
    expect(harness.state.transactions).toBe(0)
    expect(harness.state.writes).toEqual([])
    expect(harness.state.account.delta_cursor.calendar._sara_microsoft_id_type).toBeUndefined()
    expect(harness.state.token).toHaveBeenCalledWith(harness.state.account)
  })
  it('rewrites all event/master identities and canonical brief keys before atomic marker/cursor activation', async () => {
    harness.state.currentAccount = { ...harness.state.account, delta_cursor: { ...harness.state.account.delta_cursor, mail: { deltaLink: 'newer-mail-kept' } } }
    const result = await externalSyncService.convertMicrosoftCalendarIds({ ...scope, apply: true })
    expect(result.applied).toBe(true)
    const events = harness.state.writes.filter(write => write.table === 'calendar_event')
    expect(events).toHaveLength(2)
    for (const [index, write] of events.entries()) {
      expect(write.values).toEqual({ source_object_id: `immutable-event-${index + 1}`, series_master_source_object_id: 'immutable-master',
        raw: { ...harness.state.rows[index].raw, id: `immutable-event-${index + 1}`, seriesMasterId: 'immutable-master' } })
      expect(write.where).toContainEqual(['id', '=', `local-${index}`])
      expect(write.where).toContainEqual(['tenant_id', '=', scope.tenantId])
      expect(write.where).toContainEqual(['user_id', '=', scope.userId])
      expect(write.where).toContainEqual(['source_account_id', '=', scope.accountId])
    }
    expect(harness.state.writes.filter(write => write.table.startsWith('prepared_')).map(write => [write.table, write.values]))
      .toEqual([['prepared_calendar_series_brief', { series_key: 'canonical-new-series' }], ['prepared_schedule_brief', { series_key: 'canonical-new-series' }]])
    const last = harness.state.writes.at(-1)!
    expect(last.table).toBe('integration_account')
    expect(last.values.delta_cursor).toEqual({ mail: { deltaLink: 'newer-mail-kept' }, calendar: { _sara_microsoft_id_type: 'restImmutableEntryId',
      cal: { strategy: 'calendar_view_delta', deltaLink: null, window_start: '2025-10-23', window_end: '2028-04-23', series_reconcile_enqueued_day: null } } })
    expect(harness.state.audit).toHaveBeenCalledTimes(2)
  })
  it('does not start a write transaction when translation leaves any identity unproven', async () => {
    harness.state.translate.mockResolvedValue({ value: [{ sourceId: 'event-1', targetId: 'one-only' }] })
    await expect(externalSyncService.convertMicrosoftCalendarIds({ ...scope, apply: true })).rejects.toThrow('incomplete')
    expect(harness.state.transactions).toBe(0)
    expect(harness.state.writes).toEqual([])
  })
  it('rejects a concurrent source change before any transaction writes', async () => {
    harness.state.changedRows = true
    await expect(externalSyncService.convertMicrosoftCalendarIds({ ...scope, apply: true })).rejects.toThrow('events changed')
    expect(harness.state.writes).toEqual([])
  })
  it('does not request credentials or translation again for an already converted account', async () => {
    harness.state.account.delta_cursor.calendar._sara_microsoft_id_type = 'restImmutableEntryId'
    expect(await externalSyncService.convertMicrosoftCalendarIds({ ...scope, apply: true })).toMatchObject({ alreadyConverted: true, applied: false })
    expect(harness.state.token).not.toHaveBeenCalled()
    expect(harness.state.translate).not.toHaveBeenCalled()
  })
})


describe('ImmutableId provider move restoration', () => {
  const service = externalSyncService as any
  function moved() {
    harness.state.account.delta_cursor.calendar._sara_microsoft_id_type = 'restImmutableEntryId'
    const deletedAt = new Date('2026-10-23T22:00:00Z')
    const existing = { id: 'same-local-uuid', source_object_id: 'immutable-event', calendar_container_id: 'old-container',
      deleted_at: deletedAt, sync_state: 'tombstoned', status: 'cancelled', raw: { id: 'immutable-event',
        '@removed': { reason: 'deleted' }, sara_provider_deletion: { deleted_at: deletedAt.toISOString() } } }
    harness.state.restoreRow = existing
    const proof = { id: 'immutable-event', isCancelled: false, type: 'singleInstance', subject: 'Moved event', showAs: 'busy',
      isAllDay: false, createdDateTime: '2026-10-23T21:00:00Z',
      start: { dateTime: '2030-10-24T10:00:00Z', timeZone: 'UTC' }, end: { dateTime: '2030-10-24T11:00:00Z', timeZone: 'UTC' } }
    const readCurrentEvent = vi.fn(async () => proof)
    return { input: { tenantId: scope.tenantId, userId: scope.userId, account: harness.state.account,
      containerId: 'new-container', sourceObjectId: 'immutable-event', existing, readCurrentEvent }, proof, readCurrentEvent }
  }
  it('restores removal-first moves through the same UUID, scoped destination proof and normal mapper', async () => {
    const { input, proof, readCurrentEvent } = moved()
    const upsert = vi.spyOn(service, 'upsertCalendarEvent').mockResolvedValue({ eventId: 'same-local-uuid', type: 'unchanged' })
    await service.applyMicrosoftCalendarEvent({ ...input, event: proof, syncItems: { add: vi.fn() }, result: { added: 0, updated: 0, deleted: 0, skipped: 0, errors: [] } })
    expect(readCurrentEvent).toHaveBeenCalledTimes(1)
    expect(readCurrentEvent).toHaveBeenCalledWith('destination-calendar', 'immutable-event')
    const restoration = harness.state.writes[0]
    expect(restoration.values).toMatchObject({ deleted_at: null, sync_state: 'active', calendar_container_id: 'new-container' })
    expect(restoration.values).not.toHaveProperty('ingested_at')
    for (const condition of [['tenant_id', '=', 'tenant'], ['user_id', '=', 'owner'], ['source_account_id', '=', 'account'],
      ['id', '=', 'same-local-uuid'], ['calendar_container_id', '=', 'old-container']]) expect(restoration.where).toContainEqual(condition)
    expect(restoration.where).toContainEqual(['deleted_at', '=', input.existing.deleted_at])
    expect(harness.state.audit.mock.calls[0][2]).toMatchObject({ action: 'restore', entityId: 'same-local-uuid' })
    expect(harness.state.register).toHaveBeenCalledTimes(1)
    expect(harness.state.register).toHaveBeenCalledWith('tenant', 'same-local-uuid')
    expect(upsert).toHaveBeenCalledTimes(1)
    expect(upsert.mock.calls[0][0]).toMatchObject({ sourceObjectId: 'immutable-event', calendarContainerId: 'new-container' })
  })
  it('does not restore manual deletions, historical provider markers, same-calendar or legacy rows', async () => {
    for (const change of [
      (input: any) => { input.existing.raw = {} },
      (input: any) => { input.existing.deleted_at = null; input.existing.sync_state = 'active' },
      (input: any) => { input.existing.deleted_at = new Date('2026-10-23T23:00:00Z') },
      (input: any) => { input.containerId = 'old-container' },
      (input: any) => { delete input.account.delta_cursor.calendar._sara_microsoft_id_type },
    ]) {
      const { input, readCurrentEvent } = moved(); change(input)
      expect(await service.restoreMovedMicrosoftCalendarEvent(input)).toBeNull()
      expect(readCurrentEvent).not.toHaveBeenCalled()
    }
    expect(harness.state.writes).toEqual([])
  })
  it('leaves the tombstone intact on failed, cancelled, removed or mismatched destination reads', async () => {
    for (const proof of [new Error('404'), new Error('429'), { id: 'other', isCancelled: false },
      { id: 'immutable-event', isCancelled: true }, { id: 'immutable-event', isCancelled: false, '@removed': {} },
      { id: 'immutable-event' }]) {
      const { input, readCurrentEvent } = moved()
      if (proof instanceof Error) readCurrentEvent.mockRejectedValue(proof)
      else readCurrentEvent.mockResolvedValue(proof as any)
      await expect(service.restoreMovedMicrosoftCalendarEvent(input)).rejects.toThrow()
    }
    expect(harness.state.transactions).toBe(0)
    expect(harness.state.writes).toEqual([])
  })
  it('rejects a tombstoned master under the canonical series lock before restoration', async () => {
    const { input, proof } = moved()
    Object.assign(proof, { seriesMasterId: 'master' })
    harness.state.removedMaster = true
    const lock = vi.spyOn(service, 'withMicrosoftCalendarSeriesLock').mockImplementation(async (_scope: any, work: any) => work())
    await expect(service.restoreMovedMicrosoftCalendarEvent(input)).rejects.toThrow('tombstoned series master')
    expect(lock).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant', sourceAccountId: 'account', containerId: 'new-container', seriesId: 'master' }), expect.any(Function))
    expect(harness.state.transactions).toBe(0)
    expect(harness.state.writes).toEqual([])
  })
})


it('reacquires the fresh master lock after restoration changed the incoming series identity', async () => {
  const service = externalSyncService as any
  const input = { tenantId: 'tenant', userId: 'owner', account: harness.state.account, containerId: 'new-container',
    event: { id: 'immutable-event', seriesMasterId: 'old-master', subject: 'Partial',
      createdDateTime: '2026-10-23T21:00:00Z', start: { dateTime: '2030-10-24T10:00:00Z' }, end: { dateTime: '2030-10-24T11:00:00Z' } },
    seriesLockHeld: true, syncItems: { add: vi.fn() }, result: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: [] } }
  harness.state.restoreRow = { id: 'same-local-uuid' }
  vi.spyOn(service, 'loadMicrosoftSeriesMasterFallback').mockResolvedValue(null)
  vi.spyOn(service, 'restoreMovedMicrosoftCalendarEvent').mockResolvedValue({ ...input.event, seriesMasterId: 'new-master' })
  const lock = vi.spyOn(service, 'withMicrosoftCalendarSeriesLock').mockResolvedValue(undefined)
  await service.applyMicrosoftCalendarEvent(input)
  expect(lock).toHaveBeenCalledTimes(1)
  expect(lock).toHaveBeenCalledWith(expect.objectContaining({ seriesId: 'new-master' }), expect.any(Function))
})

it('reconciles both scopes of an immutable series move in the same run with stable retry identities', async () => {
  const account = harness.state.account
  account.delta_cursor.calendar._sara_microsoft_id_type = 'restImmutableEntryId'
  const enqueue = (containerId: string) => (externalSyncService as any).enqueueMicrosoftCalendarSeries({
    ...scope, account, containerId, calendarId: 'calendar-' + containerId,
    seriesIds: new Set(['same-immutable-id']), scanStored: false, syncRunId: 'same-run',
    windowStart: '2026-10-01', windowEnd: '2027-10-01',
  })
  await enqueue('source')
  await enqueue('destination')
  await enqueue('source')
  const calls = harness.state.enqueue.mock.calls
  expect(calls).toHaveLength(3)
  for (const [index, containerId] of ['source', 'destination'].entries()) {
    expect(calls[index]![1]).toMatchObject({
      tenant_id: scope.tenantId, user_id: scope.userId, item_id: scope.accountId,
      calendar_series_reconcile: { calendarId: 'calendar-' + containerId, containerId,
        seriesId: 'same-immutable-id', idType: 'restImmutableEntryId' },
    })
  }
  const ids = calls.map(call => call[2].jobId)
  expect(ids[0]).not.toBe(ids[1])
  expect(ids[0]).toBe(ids[2])
})
