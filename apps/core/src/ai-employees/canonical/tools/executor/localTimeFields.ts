import { DEFAULT_TIME_ZONE, isValidTimeZone } from '@sara/contracts'
import { loadCanonicalPromptPreferences } from '../../promptContext'
import type { CanonicalAgentExecutorContext } from './shared'

/**
 * Deterministic local-time labels for read results. The model was converting UTC instants to the
 * user's zone itself and did so inconsistently (Demo 2026-10-18: one of four mail times left as
 * raw UTC under a "Vienna" heading). Core now writes `<key>_local` next to each UTC instant so the
 * model copies a finished value instead of computing offsets. UTC fields stay untouched.
 */
const INSTANT_KEYS = new Set([
  'timestamp', 'effective_at', 'sent_at', 'received_at',
  'starts_at', 'ends_at', 'start_at', 'end_at', 'start_time', 'end_time',
  'occurred_at', 'last_message_at',
])
// Chat source dates are evidence dates too (1.16). Keep these additions scoped to
// canonical chat refs rather than adding creation/update labels to every domain.
const CHAT_INSTANT_KEYS = new Set(['created_at', 'updated_at', 'matched_message_at'])
// A full instant with an explicit zone (Z or numeric offset). Date-only and unzoned text stay as-is.
const ZONED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/
const MAX_DEPTH = 5
const ZONE_CACHE_TTL_MS = 60_000
const zoneCache = new Map<string, { zone: string; at: number }>()

export function formatLocalTimeLabel(instant: string, timeZone: string, includeZone = true): string | null {
  if (!ZONED_INSTANT.test(instant)) return null
  const parsed = new Date(instant)
  if (!Number.isFinite(parsed.getTime())) return null
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(parsed)
  return includeZone ? `${local} (${timeZone})` : local
}

/** Same settings source as the chat prompt's time_zone; Europe/Vienna when none is configured. */
export async function resolveToolResultTimeZone(ctx: CanonicalAgentExecutorContext): Promise<string> {
  const userId = ctx.input.userId ?? null
  if (!userId) return DEFAULT_TIME_ZONE
  const key = `${ctx.input.tenantId}:${userId}`
  const cached = zoneCache.get(key)
  if (cached && Date.now() - cached.at < ZONE_CACHE_TTL_MS) return cached.zone
  let zone = DEFAULT_TIME_ZONE
  try {
    const preferences = await loadCanonicalPromptPreferences(ctx.db as any, ctx.input.tenantId, userId)
    if (isValidTimeZone(preferences.settings_time_zone)) zone = preferences.settings_time_zone
  } catch {
    // Fail soft: a label in the default zone is still explicitly labelled with that zone.
  }
  zoneCache.set(key, { zone, at: Date.now() })
  return zone
}

function addLocalFields(value: unknown, timeZone: string, depth: number): unknown {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => addLocalFields(item, timeZone, depth + 1))
  const source = value as Record<string, unknown>
  const chatSource = typeof source.ref === 'string' &&
    (source.ref.startsWith('chat_thread:') || source.ref.startsWith('chat_message:'))
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(source)) {
    out[key] = addLocalFields(field, timeZone, depth + 1)
    const localKey = `${key}_local`
    if ((INSTANT_KEYS.has(key) || (chatSource && CHAT_INSTANT_KEYS.has(key))) &&
      typeof field === 'string' && !(localKey in source)) {
      const label = formatLocalTimeLabel(field, timeZone)
      if (label) out[localKey] = label
    }
  }
  return out
}

/** Lagebild's lossless tables store values by column, beyond the generic object walk. */
function addLocalLagebildTable(value: any, timeZone: string): any {
  if (!value || !Array.isArray(value.columns) || !Array.isArray(value.rows)) return value
  const columns: string[] = value.columns
  const instants = columns.flatMap((column, index) => INSTANT_KEYS.has(column) &&
    !columns.includes(`${column}_local`) ? [{column, index}] : [])
  // JSONB/table order may put end before start. Supply one explicitly ordered event range,
  // including when the table already carries its separate local-time columns.
  const pair = [['start_at', 'end_at'], ['start_time', 'end_time'], ['starts_at', 'ends_at']]
    .find(([start, end]) => columns.includes(start) && columns.includes(end))
  const range = pair && !columns.includes('time_range_local')
    ? pair.map(column => columns.indexOf(column)) : null
  if (!instants.length && !range) return value
  const absent = { ...value.absent }
  const rows = value.rows.map((row: unknown[], rowIndex: number) => {
    const missing: number[] = [...(absent[rowIndex] ?? [])]
    const labels: Array<string | null> = []
    if (range) {
      if (range.some(index => missing.includes(index))) missing.push(columns.length)
      const start = typeof row[range[0]] === 'string' ? formatLocalTimeLabel(row[range[0]] as string, timeZone, false) : null
      const end = typeof row[range[1]] === 'string' ? formatLocalTimeLabel(row[range[1]] as string, timeZone, false) : null
      labels.push(start && end ? `${start}–${start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end}` : null)
    }
    labels.push(...instants.map(({index}, offset) => {
      if (missing.includes(index)) missing.push(columns.length + (range ? 1 : 0) + offset)
      // The table shares snapshot.local_time_zone; repeating it in every cell wastes the read budget.
      return typeof row[index] === 'string' ? formatLocalTimeLabel(row[index] as string, timeZone, false) : null
    }))
    if (missing.length) absent[rowIndex] = missing
    return [...row, ...labels]
  })
  return { ...value, columns: [...columns, ...(range ? ['time_range_local'] : []), ...instants.map(({column}) => `${column}_local`)], rows,
    ...(Object.keys(absent).length ? { absent } : {}) }
}

function addLocalLagebildFields(snapshot: any, timeZone: string): unknown {
  const payload = (data: any) => data && { ...data,
    items: addLocalLagebildTable(data.items, timeZone),
    test_items: addLocalLagebildTable(data.test_items, timeZone) }
  return addLocalFields({ local_time_zone: timeZone, ...snapshot, hints: payload(snapshot.hints),
    sections: snapshot.sections.map((section: any) => ({ ...section,
      ...(typeof section.as_of === 'string' ? {as_of_local: formatLocalTimeLabel(section.as_of, timeZone, false)} : {}),
      data: payload(section.data),
    })),
  }, timeZone, 0)
}

/** Returns a copy of a Tool Broker read output whose `result.records` carry `<key>_local` labels. */
export function withLocalTimeFields<T>(output: T, timeZone: string): T {
  if (!output || typeof output !== 'object') return output
  const result = (output as Record<string, unknown>).result
  if (!result || typeof result !== 'object' || Array.isArray(result)) return output
  const records = (result as Record<string, unknown>).records
  if (!Array.isArray(records)) return output
  return {
    ...output,
    result: {
      ...(result as Record<string, unknown>),
      local_time_zone: timeZone,
      records: records.map((record) => record?.format === 'sara.lagebild.model-view.v1'
        ? addLocalLagebildFields(record, timeZone) : addLocalFields(record, timeZone, 0)),
    },
  } as T
}
