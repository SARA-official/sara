import { todayResponseSchema, type TodayDeferredResponse, type TodayResponse } from '@sara/contracts'

const ALLOWED = /^(page\.[A-Za-z_]+(\.[A-Za-z_]+)?|test_items)$/

/**
 * Puts one fetched deferred part into the answer: the value REPLACES its path completely (no append),
 * the descriptor is removed, the result must still be a valid Today answer. Returns null when the part
 * does not belong to this answer (other snapshot, unknown path, invalid result); the caller then keeps
 * the answer as it is, with the part still pending.
 */
export function applyDeferredPart(current: TodayResponse, part: TodayDeferredResponse): TodayResponse | null {
  const descriptor = current.deferred?.parts[part.part]
  if (!current.deferred || current.deferred.snapshot !== part.snapshot || !descriptor) return null
  if (descriptor.path !== part.path || !ALLOWED.test(part.path)) return null
  const next = JSON.parse(JSON.stringify(current)) as Record<string, any>
  const keys = part.path.split('.')
  const last = keys.pop()!
  let parent: any = next
  for (const key of keys) parent = parent?.[key]
  if (!parent || typeof parent !== 'object') return null
  if (part.value === undefined || part.value === null) delete parent[last]
  else parent[last] = part.value
  const rest = { ...next.deferred.parts }
  delete rest[part.part]
  if (Object.keys(rest).length > 0) next.deferred = { ...next.deferred, parts: rest }
  else delete next.deferred
  const parsed = todayResponseSchema.safeParse(next)
  return parsed.success ? parsed.data : null
}
