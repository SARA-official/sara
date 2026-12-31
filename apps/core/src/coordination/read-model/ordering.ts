export function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function canonicalJson(value: unknown, ancestors: Set<object>): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError('Read-model source contains a non-finite number.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new TypeError('Read-model source contains a cycle.')
    ancestors.add(value)
    const result = `[${value.map((item) => canonicalJson(item, ancestors)).join(',')}]`
    ancestors.delete(value)
    return result
  }
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>
    const prototype = Object.getPrototypeOf(object)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Read-model source contains a non-plain object.')
    }
    if (ancestors.has(object)) throw new TypeError('Read-model source contains a cycle.')
    ancestors.add(object)
    const result = `{${Object.keys(object)
      .sort(compareCodeUnits)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key], ancestors)}`)
      .join(',')}}`
    ancestors.delete(object)
    return result
  }
  throw new TypeError('Read-model source contains a non-JSON value.')
}

export function canonicalReadModelJson(value: unknown): string {
  return canonicalJson(value, new Set())
}

export function sortedUniqueStrings<Value extends string>(values: readonly Value[]): Value[] {
  return [...new Set<Value>(values)].sort(compareCodeUnits)
}
