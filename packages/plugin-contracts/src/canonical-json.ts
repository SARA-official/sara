import { createHash } from 'node:crypto'
import type { JsonValue } from './common'

const canonicalizeValue = (value: JsonValue): JsonValue => {
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right, 'en'))
        .map(([key, child]) => [key, canonicalizeValue(child)])
    )
  }
  return value
}

export const canonicalizeJson = (value: JsonValue): string =>
  JSON.stringify(canonicalizeValue(value))

export const sha256CanonicalJson = (value: JsonValue): string =>
  createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex')
