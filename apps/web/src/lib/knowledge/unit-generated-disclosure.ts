/**
 * Reads the Atomic-Units compatibility disclosure out of a knowledge record's `metadata_json`.
 *
 * The Atomic-Units projection writer stamps `metadata_json.projection_origin === 'atomic_units'`
 * on the records it writes, alongside `included_unit_ids: string[]` and
 * `omissions: { count: number, reasons: string[], continuation_ref: string | null }`. Legacy
 * records (written before the writer existed) carry none of these keys.
 */
export interface UnitGeneratedDisclosure {
  units: number
  omitted: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Returns `null` for a legacy record — no `metadata_json`, or `projection_origin` absent or set
 * to anything other than `'atomic_units'` — so the caller renders nothing.
 *
 * Once the origin flag says `'atomic_units'`, the two counts are read defensively: a malformed
 * `included_unit_ids` (not an array) or a malformed `omissions.count` (not a number) falls back
 * to 0 rather than suppressing the line, because the origin flag itself is what this line
 * discloses — a record that says it was generated from units must say so even if the writer's
 * own counters are broken.
 */
export function readUnitGeneratedDisclosure(metadata: unknown): UnitGeneratedDisclosure | null {
  if (!isPlainObject(metadata)) return null
  if (metadata.projection_origin !== 'atomic_units') return null

  const includedUnitIds = metadata.included_unit_ids
  const units = Array.isArray(includedUnitIds) ? includedUnitIds.length : 0

  const omissions = metadata.omissions
  const omitted =
    isPlainObject(omissions) && typeof omissions.count === 'number' ? omissions.count : 0

  return { units, omitted }
}
