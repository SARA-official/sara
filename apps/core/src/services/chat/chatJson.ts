import { sql, type RawBuilder } from 'kysely'

function toJsonSafeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null

  const valueType = typeof value
  if (valueType === 'string' || valueType === 'boolean') return value
  if (valueType === 'number') return Number.isFinite(value) ? value : null
  if (valueType === 'bigint') return value.toString()
  if (valueType === 'undefined' || valueType === 'function' || valueType === 'symbol') {
    return undefined
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }

  if (typeof value !== 'object') return String(value)
  if (seen.has(value)) return null

  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => toJsonSafeValue(item, seen) ?? null)
    }

    const result: Record<string, unknown> = {}
    for (const [key, nestedValue] of Object.entries(value)) {
      const normalized = toJsonSafeValue(nestedValue, seen)
      if (normalized !== undefined) result[key] = normalized
    }
    return result
  } finally {
    seen.delete(value)
  }
}

export function toJsonSafeArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) return []

  try {
    const normalized = value.map((item) => toJsonSafeValue(item, new WeakSet()) ?? null)
    const roundTripped = JSON.parse(JSON.stringify(normalized))
    return Array.isArray(roundTripped) ? roundTripped : []
  } catch {
    return []
  }
}

export function jsonbArray(value: unknown): RawBuilder<unknown[]> {
  return sql<unknown[]>`${JSON.stringify(toJsonSafeArray(value))}::jsonb`
}

/**
 * A stored jsonb value written back exactly. Never hand the value itself to the driver: it turns a
 * JS array into a Postgres array literal, and a string scalar arrives unquoted.
 */
export function jsonbValue<T>(value: T): RawBuilder<T> | null {
  return value === null || value === undefined ? null : sql<T>`${JSON.stringify(value)}::jsonb`
}
