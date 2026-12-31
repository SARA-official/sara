import { describe, expect, it } from 'vitest'
import { compareSeriesInstances, type SaraSeriesInstance, type GraphSeriesInstance } from './calendarSeriesParity'

const scope = {
  seriesMasterId: 'series-a',
  windowStart: '2026-11-15T16:00:00.000Z',
  windowEnd: '2027-05-14T16:00:00.000Z',
}
const sara = (id: string, patch: Partial<SaraSeriesInstance> = {}): SaraSeriesInstance => ({
  source_object_id: id, series_master_source_object_id: scope.seriesMasterId,
  starts_at: '2026-11-16T10:00:00Z', ...patch,
})
const graph = (id: string, patch: Partial<GraphSeriesInstance> = {}): GraphSeriesInstance => ({
  id, seriesMasterId: scope.seriesMasterId,
  start: { dateTime: '2026-11-16T10:00:00.0000000', timeZone: 'UTC' }, ...patch,
})

describe('compareSeriesInstances', () => {
  it('compares equal ID sets regardless of order or duplicates', () => {
    expect(compareSeriesInstances([sara('b'), sara('a'), sara('a')], [graph('a'), graph('b')], scope))
      .toEqual({ sara: 2, microsoft: 2, onlySara: [], onlyMicrosoft: [] })
  })

  it('reports missing instances in both directions, even when counts match', () => {
    expect(compareSeriesInstances([sara('a'), sara('b')], [graph('a'), graph('c')], scope))
      .toEqual({ sara: 2, microsoft: 2, onlySara: ['b'], onlyMicrosoft: ['c'] })
  })

  it('excludes cancelled and deleted instances and exposes a still-active cancelled occurrence', () => {
    expect(compareSeriesInstances([
      sara('active'), sara('cancelled', { status: 'cancelled' }),
      sara('exception', { is_cancelled_instance: true }),
      sara('deleted', { deleted_at: '2026-11-15T16:00:00Z' }),
      sara('tombstone', { sync_state: 'tombstoned' }),
    ], [graph('active'), graph('cancelled', { isCancelled: true, start: undefined })], scope))
      .toEqual({ sara: 1, microsoft: 1, onlySara: [], onlyMicrosoft: [] })
    expect(compareSeriesInstances([sara('cancelled')], [graph('cancelled', { isCancelled: true })], scope).onlySara)
      .toEqual(['cancelled'])
  })

  it('excludes foreign series and starts outside the half-open measurement window', () => {
    const rows = [sara('first', { starts_at: scope.windowStart }),
      sara('past', { starts_at: '2026-11-15T15:59:59Z' }),
      sara('end', { starts_at: scope.windowEnd }),
      sara('foreign', { series_master_source_object_id: 'series-b', starts_at: null })]
    const instances = [graph('first', { start: { dateTime: scope.windowStart } }),
      graph('past', { start: { dateTime: '2026-11-15T15:59:59Z' } }),
      graph('end', { start: { dateTime: scope.windowEnd } }),
      graph('foreign', { seriesMasterId: 'series-b', start: undefined })]
    expect(compareSeriesInstances(rows, instances, scope))
      .toEqual({ sara: 1, microsoft: 1, onlySara: [], onlyMicrosoft: [] })
  })

  it('refuses malformed active data rather than reporting false parity', () => {
    expect(() => compareSeriesInstances([], [graph('a', { start: undefined })], scope)).toThrow('start time')
    expect(() => compareSeriesInstances([], [graph('a', {
      start: { dateTime: '2026-11-16T10:00:00', timeZone: 'Europe/Vienna' },
    })], scope)).toThrow('UTC')
    expect(() => compareSeriesInstances([], [], { ...scope, windowEnd: scope.windowStart })).toThrow('window')
  })
})
