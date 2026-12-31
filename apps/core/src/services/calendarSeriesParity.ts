/** Read-only F3 comparison. Call once per account-scoped series. */
export interface SaraSeriesInstance {
  source_object_id: string
  series_master_source_object_id: string | null
  starts_at: string | Date | null
  deleted_at?: string | Date | null
  status?: string
  sync_state?: string
  is_cancelled_instance?: boolean
}

export interface GraphSeriesInstance {
  id: string
  seriesMasterId: string
  isCancelled?: boolean
  start?: { dateTime: string; timeZone?: string }
}

export function compareSeriesInstances(
  saraRows: readonly SaraSeriesInstance[],
  graphInstances: readonly GraphSeriesInstance[],
  scope: { seriesMasterId: string; windowStart: string; windowEnd: string }
): { sara: number; microsoft: number; onlySara: string[]; onlyMicrosoft: string[] } {
  const from = Date.parse(scope.windowStart)
  const to = Date.parse(scope.windowEnd)
  if (!scope.seriesMasterId || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    throw new Error('A series ID and a valid comparison window are required')
  }
  const inWindow = (start: string | Date | null | undefined) => {
    const time = start instanceof Date ? start.getTime() : Date.parse(start ?? '')
    if (!Number.isFinite(time)) throw new Error('An active instance has no valid start time')
    return time >= from && time < to
  }
  const id = (value: string) => {
    if (typeof value !== 'string' || !value) throw new Error('An active instance has no ID')
    return value
  }
  const sara = new Set<string>()
  for (const row of saraRows) {
    if (row.series_master_source_object_id !== scope.seriesMasterId || row.deleted_at ||
        row.status === 'cancelled' || row.sync_state === 'tombstoned' || row.is_cancelled_instance) continue
    if (inWindow(row.starts_at)) sara.add(id(row.source_object_id))
  }
  const microsoft = new Set<string>()
  for (const instance of graphInstances) {
    if (instance.seriesMasterId !== scope.seriesMasterId || instance.isCancelled) continue
    let start = instance.start?.dateTime
    // Graph dateTime can omit its offset. Only a UTC response is unambiguous here.
    if (start && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(start)) {
      if (instance.start?.timeZone !== 'UTC') throw new Error('Graph export must use UTC start times')
      start += 'Z'
    }
    if (inWindow(start)) microsoft.add(id(instance.id))
  }
  return {
    sara: sara.size,
    microsoft: microsoft.size,
    onlySara: [...sara].filter(value => !microsoft.has(value)).sort(),
    onlyMicrosoft: [...microsoft].filter(value => !sara.has(value)).sort(),
  }
}
