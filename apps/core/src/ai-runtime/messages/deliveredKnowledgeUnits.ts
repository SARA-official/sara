import { createHash } from 'node:crypto'
import { isDeliveredKnowledgeUnitRow } from '../../ai-employees/canonical/runtime/chatToolModelView'

/** The provider view of a canonical transcript. Only `content` is read and rewritten. */
export interface DeliveredKnowledgeMessage {
  role: string
  content: string
}

interface ParsedEnvelope {
  payload: Record<string, unknown>
  prefix: string
}

const RESULT_MARKER = 'Result payload:'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const row = asRecord(value)
  if (!row) return JSON.stringify(value) ?? 'null'
  return `{${Object.keys(row).sort()
    .map(key => `${JSON.stringify(key)}:${stableJson(row[key])}`)
    .join(',')}}`
}

/** A row counts as the same delivered unit only with the same revision. Without a revision
 * field the checksum of the whole row names the revision. */
function rowSignature(row: Record<string, unknown>): string {
  if (typeof row.revision === 'string' && row.revision.length) return `revision:${row.revision}`
  return `sha256:${createHash('sha256').update(stableJson(row)).digest('hex')}`
}

function deliveredUnitLine(row: Record<string, unknown>, messageNumber: number): Record<string, unknown> {
  return {
    ref: row.ref,
    ...(typeof row.label === 'string' ? { label: row.label } : {}),
    bereits_geliefert: messageNumber,
  }
}

function parseEnvelope(content: string): ParsedEnvelope | null {
  const markerIndex = content.indexOf(RESULT_MARKER)
  if (markerIndex >= 0) {
    const payload = asRecord(tryParseJson(content.slice(markerIndex + RESULT_MARKER.length).trim()))
    return payload
      ? { payload, prefix: `${content.slice(0, markerIndex + RESULT_MARKER.length)} ` }
      : null
  }
  const payload = asRecord(tryParseJson(content))
  return payload ? { payload, prefix: '' } : null
}

type UnitVisit = (row: Record<string, unknown>) => Record<string, unknown> | null

/** Walks every knowledge unit row of a tool result, including rows that live inside the JSON
 * strings the tool broker serializes (`result`). Untouched values keep their exact bytes. */
function transformUnits(value: unknown, visit: UnitVisit): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const trimmed = value.trimStart()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return { value, changed: false }
    const parsed = tryParseJson(value)
    if (parsed === undefined) return { value, changed: false }
    const inner = transformUnits(parsed, visit)
    return inner.changed ? { value: JSON.stringify(inner.value), changed: true } : { value, changed: false }
  }
  if (Array.isArray(value)) {
    let changed = false
    const items = value.map(item => {
      const result = transformUnits(item, visit)
      if (result.changed) changed = true
      return result.value
    })
    return changed ? { value: items, changed: true } : { value, changed: false }
  }
  const row = asRecord(value)
  if (!row) return { value, changed: false }
  if (isDeliveredKnowledgeUnitRow(row)) {
    const replacement = visit(row)
    return replacement ? { value: replacement, changed: true } : { value, changed: false }
  }
  let changed = false
  const entries = Object.entries(row).map(([key, entry]) => {
    const result = transformUnits(entry, visit)
    if (result.changed) changed = true
    return [key, result.value] as const
  })
  return changed ? { value: Object.fromEntries(entries), changed: true } : { value, changed: false }
}

/** F14: a knowledge unit that an earlier, still visible message of this provider
 * view already carries is sent again only as its reference line, and the result head names how
 * many lines that affected. Earlier messages stay byte for byte unchanged; the function reads
 * nothing but the messages it is given, so the same history always yields the same bytes.
 * A message removed by compaction is not part of this list, so its units come back in full. */
export function dedupeDeliveredKnowledgeUnits<T extends DeliveredKnowledgeMessage>(messages: readonly T[]): T[] {
  const delivered = new Map<string, { signature: string; message: number }>()
  return messages.map((message, index) => {
    if (message.role !== 'user') return message
    const parsed = parseEnvelope(message.content)
    if (!parsed) return message
    if (parsed.payload.type !== 'tool_result' && parsed.payload.type !== 'tool_results') return message

    let replaced = 0
    const transformed = transformUnits(parsed.payload, row => {
      if (typeof row.ref !== 'string') return null
      const earlier = delivered.get(row.ref)
      if (!earlier || earlier.signature !== rowSignature(row)) return null
      replaced += 1
      return deliveredUnitLine(row, earlier.message)
    })
    const output = asRecord(transformed.value)
    if (!output) return message

    // Only units that stay in full become the earlier occurrence for later messages; an
    // already replaced line keeps pointing at the earliest visible message.
    transformUnits(output, row => {
      if (typeof row.ref === 'string' && !delivered.has(row.ref)) {
        delivered.set(row.ref, { signature: rowSignature(row), message: index + 1 })
      }
      return null
    })

    if (replaced > 0) {
      output.bereits_oben_geliefert = replaced
      return { ...message, content: `${parsed.prefix}${JSON.stringify(output)}` }
    }
    return message
  })
}
