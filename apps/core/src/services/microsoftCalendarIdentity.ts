export const MICROSOFT_CALENDAR_ID_TYPE_KEY = '_sara_microsoft_id_type'
export const MICROSOFT_CALENDAR_IMMUTABLE_ID_TYPE = 'restImmutableEntryId' as const
export type MicrosoftCalendarIdType = 'restId' | typeof MICROSOFT_CALENDAR_IMMUTABLE_ID_TYPE

/** The existing calendar cursor is the account's committed identity-format authority. */
export function microsoftCalendarIdType(account: { delta_cursor?: Record<string, any> }): MicrosoftCalendarIdType {
  const format = account.delta_cursor?.calendar?.[MICROSOFT_CALENDAR_ID_TYPE_KEY]
  if (format === undefined || format === 'restId') return 'restId'
  if (format === MICROSOFT_CALENDAR_IMMUTABLE_ID_TYPE) return format
  throw new Error('Unknown Microsoft calendar identity format')
}

export function microsoftCalendarPreferHeader(idType: MicrosoftCalendarIdType = 'restId'): string {
  return idType === MICROSOFT_CALENDAR_IMMUTABLE_ID_TYPE
    ? 'outlook.timezone="UTC", IdType="ImmutableId"'
    : 'outlook.timezone="UTC"'
}

export interface MicrosoftCalendarIdentityRow {
  id: string
  source_object_id: string
  series_master_source_object_id: string | null
  raw: unknown
}

function rawRecord(raw: unknown): Record<string, any> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, any> : null
}

export function microsoftCalendarIdsToTranslate(rows: MicrosoftCalendarIdentityRow[]): string[] {
  const ids = new Set<string>()
  for (const row of rows) {
    if (!row.source_object_id?.trim()) throw new Error('Stored Microsoft calendar event has no source identity')
    ids.add(row.source_object_id)
    if (row.series_master_source_object_id) ids.add(row.series_master_source_object_id)
    const raw = rawRecord(row.raw)
    for (const key of ['id', 'seriesMasterId']) if (typeof raw?.[key] === 'string' && raw[key]) ids.add(raw[key])
  }
  return [...ids]
}

/** Graph's limit is 1000 inputs per request; every batch must prove every input exactly once. */
export async function translateMicrosoftCalendarIds(
  ids: string[],
  translate: (inputIds: string[]) => Promise<unknown>
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(ids)]
  const identities = new Map<string, string>()
  for (let offset = 0; offset < uniqueIds.length; offset += 1000) {
    const batch = uniqueIds.slice(offset, offset + 1000)
    const response = await translate(batch) as { value?: unknown }
    if (!Array.isArray(response?.value)) throw new Error('Microsoft calendar ID translation is incomplete')
    const expected = new Set(batch)
    for (const item of response.value) {
      if (!item || !expected.has(item.sourceId) || identities.has(item.sourceId) || item.errorDetails ||
          typeof item.targetId !== 'string' || !item.targetId.trim())
        throw new Error('Microsoft calendar ID translation is missing, invalid or ambiguous')
      identities.set(item.sourceId, item.targetId)
    }
    if (batch.some(id => !identities.has(id))) throw new Error('Microsoft calendar ID translation is incomplete')
  }
  return identities
}

export function convertMicrosoftCalendarIdentityRows<T extends MicrosoftCalendarIdentityRow>(
  rows: T[], identities: Map<string, string>
): T[] {
  const convert = (id: string): string => {
    const target = identities.get(id)
    if (!target) throw new Error('Microsoft calendar ID translation is incomplete')
    return target
  }
  const storedIds = new Set(rows.map(row => row.source_object_id))
  const targets = new Set<string>()
  return rows.map(row => {
    const sourceId = convert(row.source_object_id)
    if (targets.has(sourceId) || (sourceId !== row.source_object_id && storedIds.has(sourceId)))
      throw new Error('Microsoft calendar ID conversion collides with another local event')
    targets.add(sourceId)
    const existingRaw = rawRecord(row.raw)
    const raw = existingRaw ? { ...existingRaw } : row.raw
    if (existingRaw) for (const key of ['id', 'seriesMasterId']) {
      if (typeof existingRaw[key] === 'string' && existingRaw[key]) (raw as Record<string, any>)[key] = convert(existingRaw[key])
    }
    return { ...row, source_object_id: sourceId,
      series_master_source_object_id: row.series_master_source_object_id ? convert(row.series_master_source_object_id) : null, raw }
  })
}

/** Preserve the established range; only continuation and daily-dispatch state are reset. */
export function immutableMicrosoftCalendarCursor(cursor: Record<string, any>): Record<string, any> {
  const converted: Record<string, any> = { ...cursor, [MICROSOFT_CALENDAR_ID_TYPE_KEY]: MICROSOFT_CALENDAR_IMMUTABLE_ID_TYPE }
  for (const [calendarId, value] of Object.entries(cursor)) {
    if (calendarId === MICROSOFT_CALENDAR_ID_TYPE_KEY) continue
    converted[calendarId] = typeof value === 'string'
      ? { strategy: 'events_delta', deltaLink: null }
      : { ...value, deltaLink: null, series_reconcile_enqueued_day: null }
  }
  return converted
}
